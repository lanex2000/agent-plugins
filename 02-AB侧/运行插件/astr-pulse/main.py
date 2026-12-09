# main.py —— pulse 插件壳:插件类(钩子/命令/生命周期)+三个扩展位钩子
# 做什么:插件壳——注册钩子/命令/后台心跳，把 store/engine/compose 三个 mixin 拼成 AstrPulse
# 入口:class AstrPulse；on_tick/on_select/on_send
# 判据:python3 -m compileall -q astr-pulse && python3 astr-pulse/spec/test-pulse-vnext.py
# 变更:2026-12-02(Gemini 4 Neon): __init__ 显式保存 self.config，terminate 移除已删 pulse_archive 清理，/pulse ack 停写废弃列，切换导入至 pulse_drives/pulse_rules
# 踩过:卸载钩子必须是类体内的 async def terminate(self)；__init__ 须显式设 self.config = config
from datetime import timedelta
import asyncio
import json
import os
import sys as _sys
import types as _types

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
from astrbot.api.message_components import Plain

from . import pulse_hooks as _hooks
from . import pulse_weekly as _weekly
from .abshared import is_intimate
from .pluginlog import exc, info
from .pulse_alert import note
from .pulse_compose import ComposeMixin
from .pulse_drives import OVER_NEED
from .pulse_engine import EngineMixin, TOUCH_GAIN, _damp_up
from .pulse_rules import (
    DATA_DIR,
    TICK_SECONDS,
    _FILLER_ONLY_RE,
    _PRAISE_RE,
)
from .pulse_store import StoreMixin, _parse_proactive_batch, parse_unknown_target
from .pulse_text import _is_warm, _now, _parse, _scene


def format_unknown_rows(rows_u, rows_r):
    """把主动/boot unknown 与提醒挂账拼成同一份可读清单。"""
    lines = []
    for r in rows_u or ():
        _res = str(r.get("resolution") or "待对账")
        lines.append("U#%s [%s] req=%s reason=%s umo=%s ch=%s hash=%s at=%s"
                     % (r.get("id"), _res, str(r.get("request_id") or "")[:8],
                        r.get("reason") or "-", r.get("umo") or "-", r.get("channel") or "-",
                        str(r.get("text_hash") or "")[:12], r.get("created_at") or "-"))
    for rid, due, text, at in rows_r or ():
        lines.append("#%s 提醒 待对账 due=%s 挂账=%s 正文=%s"
                     % (rid, due or "-", at or "-", str(text or "")[:24]))
    return "\n".join(lines)


class AstrPulse(StoreMixin, EngineMixin, ComposeMixin, star.Star):
    """轻量 16 维驱动条与 LLM 直生主动搭话插件。"""

    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config
        os.makedirs(DATA_DIR, exist_ok=True)
        self._task = None
        self._terminated = False
        self._umo_private = None
        self._umo_group = None
        self._peak_state = {}
        self._last_reply_asked = False
        self._last_touch_mid = ""
        self._last_tier = "daily"
        self._last_over = None
        self._last_line = ""
        self._last_reason_src = ""
        self._last_thr_all = []
        self._quota_floor = False
        self._over_pending = {}
        self._reply_shapes = {}
        self._recall_consumed_map = {}
        self._burst_task = None
        self._td_log = None
        self._skip_log_at = None
        self._skip_log_key = ""
        self._pos_pending = None
        self._last_worth_net_skip = False
        self._last_sent_text = ""
        self._init_db()
        _st = self._load()
        if _st and _st.get("umo"):
            self._umo_private = _st["umo"]
        if _st and _st.get("umo_group"):
            self._umo_group = _st["umo_group"]

    @filter.llm_tool(name="check_state")
    async def check_state(self, event: AstrMessageEvent, mode: str = "feel"):
        return await _hooks.check_state(self, event, mode)

    @filter.on_llm_request(priority=-40)
    async def inject_mood(self, event: AstrMessageEvent, req) -> None:
        return await _hooks.inject_mood(self, event, req)

    @filter.on_llm_response(priority=-10)
    async def scene_shape_on_reply(self, event: AstrMessageEvent, response) -> None:
        return await _hooks.scene_shape_on_reply(self, event, response)

    async def _loop(self):
        while True:
            try:
                await asyncio.sleep(TICK_SECONDS)
                await self._beat()
                _weekly.weekly_tick(self)
            except asyncio.CancelledError:
                return
            except Exception as e:  # noqa: BLE001
                exc("_loop", e)
            finally:
                self._snapshot()

    OVERDRIVE = list(OVER_NEED)

    @filter.on_plugin_loaded()
    async def _on_plugin_loaded(self, *args, **kwargs):
        if self._terminated:
            return
        if self._task and not self._task.done():
            return
        self._task = asyncio.create_task(self._loop())
        info("started", ver="2", beat=TICK_SECONDS)

    @filter.on_astrbot_loaded()
    async def _on_loaded(self, *args, **kwargs):
        if self._terminated:
            return
        if self._task and not self._task.done():
            return
        self._task = asyncio.create_task(self._loop())
        info("started", ver="2", beat=TICK_SECONDS)

    async def terminate(self) -> None:
        self._terminated = True
        tasks = [t for t in (self._task, self._burst_task)
                 if t is not None and not t.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._task = None
        self._burst_task = None
        self._last_reply_asked = False
        try:
            from . import abshared as _abs, pulse_memory as _pm, pulse_store as _ps
            _abs.SWALLOWED.clear()
            _pm._reset_for_test()
            if hasattr(_ps, "_CN"):
                _ps._CN = None
        except Exception as e:  # noqa: BLE001
            note("unload", "cleanup_failed", err=str(e)[:80])

    @filter.event_message_type(filter.EventMessageType.ALL)
    async def _on_msg(self, event: AstrMessageEvent):
        """大人说话＝一次触碰：驱动条往松的方向走，保留 proactive_batch 不清、仅置 last_proactive_replied=1。"""
        try:
            _txt0 = str(getattr(event, "message_str", "") or "")
            if _txt0.lstrip().startswith("/"):
                return
            umo = getattr(event, "unified_msg_origin", None) or getattr(event, "session", None)
            if not event.is_private_chat():
                if umo and str(umo) != self._umo_group:
                    self._umo_group = str(umo)
                    _st_g = self._load() or {}
                    self.save_fields(_st_g, umo_group=self._umo_group)
                return
            if umo:
                self._umo_private = str(umo)
            _sid = str(getattr(event, "get_sender_id", lambda: "")() or "")
            _bid = str(getattr(event, "get_self_id", lambda: "")() or "")
            if _sid and _bid and _sid == _bid:
                return
            _stopped = getattr(event, "is_stopped", None)
            if (callable(_stopped) and _stopped()) or getattr(event, "_is_stopped", False):
                return
            if not _txt0.strip():
                _comps = getattr(getattr(event, "message_obj", None), "message", None) or []
                if not any(type(c).__name__ in ("Image", "Record", "Face", "Video") for c in _comps):
                    return
            _mid = str(getattr(getattr(event, "message_obj", None), "message_id", "") or "")
            if _mid and _mid == self._last_touch_mid:
                return
            if _mid:
                self._last_touch_mid = _mid
            st = self._load()
            if not st:
                return
            prev = _parse(st.get("last_user_msg") or "")
            gap = (_now() - prev).total_seconds() if prev else 9999.0
            _txt = getattr(event, "message_str", "") or ""
            warm = _is_warm(_txt)
            _st_d0 = json.loads(st["drives"])
            _pre_msg = {k: float(_st_d0.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
            drives = self._touch(_st_d0, gap, warm=warm)
            _t_strip = _txt.strip()
            _praised_now = bool(_PRAISE_RE.search(_t_strip))
            _imo = str(getattr(event, "unified_msg_origin", "") or "")
            _answering = bool(self._last_reply_asked) or bool(st.get("awaiting_aq"))
            self._last_reply_asked = False
            _low = (bool(_FILLER_ONLY_RE.fullmatch(_t_strip or ""))
                    and not warm and not _praised_now and not _answering
                    and not is_intimate(_imo))
            fields_low = {"low_effort": 1 if _low else 0}
            _pen = {}
            if _low:
                _, _pen = self._joy_pen(st, drives, 3.0, "敷衍（%s）" % (_txt.strip()[:8] or "空消息"))
                drives["sulk"] = self._clamp(drives.get("sulk", 0) + 2.5)
            else:
                _t_scale = 1.0 if gap >= 180 else (0.4 if gap >= 45 else 0.15)
                _inc = _t_scale * TOUCH_GAIN if _t_strip else 0.0
                drives["joy"] = self._clamp(drives.get("joy", 0) + 2.0 * _inc)
                drives["closeness"] = self._clamp(drives.get("closeness", 0) + 2.0 * _inc)
                drives["trust"] = self._clamp(drives.get("trust", 55.0) + 0.6 * _inc)
            praised = bool(_PRAISE_RE.search(_txt))
            if praised:
                _pr0 = float(drives.get("pride", 28.0) or 0.0)
                _sh0 = float(drives.get("shy", 14.0) or 0.0)
                _jy0 = float(drives.get("joy", 0.0) or 0.0)
                drives["pride"] = self._clamp(_pr0 + _damp_up(_pr0, 14.0))
                drives["shy"] = self._clamp(_sh0 + _damp_up(_sh0, 5.0))
                drives["joy"] = self._clamp(_jy0 + _damp_up(_jy0, 3.0))
                self._pos_pending = {"at": _now(), "baseline": _pre_msg, "tag": "praise", "slot": "-"}
            drives = self._balance(drives)
            fields = dict(
                drives=json.dumps(drives),
                last_user_msg=_now().isoformat(timespec="seconds"),
                umo=self._umo_private or "",
                awaiting_aq=0,
            )
            fields.update(_pen)
            if int(st.get("noreply") or 0):
                fields["noreply"] = 0
            try:
                _at = _parse(st.get("last_proactive_at") or "")
                if _at and not st.get("last_proactive_replied"):
                    _mins = round((_now() - _at).total_seconds() / 60.0, 1)
                    with self._conn() as _c:
                        _row = _c.execute(
                            "select id, meta from pulse_log where kind like 'sent%' "
                            "and ts <= ? order by id desc limit 1",
                            (st.get("last_proactive_at"),)).fetchone()
                        if _row:
                            _m = json.loads(_row[1] or "{}")
                            _m.update({"replied": 1, "reply_min": _mins})
                            _c.execute("update pulse_log set meta=? where id=?",
                                       (json.dumps(_m, ensure_ascii=False), _row[0]))
            except Exception as _e:  # noqa: BLE001
                exc("_on_msg.replied", _e)
            _na = _parse(st.get("next_allowed") or "")
            if _na and _na > _now() + timedelta(minutes=30):
                fields["next_allowed"] = (_now() + timedelta(minutes=30)).isoformat(timespec="seconds")
            # 2026-12-02(Gemini 4 Neon): 避免空数组串 "[]" 判真误奖 reply_landed
            if (bool(st.get("last_proactive_text")) or bool(_parse_proactive_batch(st.get("proactive_batch")))) and st.get("last_proactive_replied") in (0, -1):
                fields["last_proactive_replied"] = 1
                drives["joy"] = self._clamp(drives.get("joy", 0) + 6.0 * TOUCH_GAIN)
                drives["stress"] = self._clamp(drives.get("stress", 0) - 4.0)
                drives["attachment"] = self._clamp(drives.get("attachment", 0) + 3.0 * TOUCH_GAIN)
                drives["trust"] = self._clamp(drives.get("trust", 55.0) + 1.0 * TOUCH_GAIN)
                drives["sulk"] = self._clamp(drives.get("sulk", 10.0) - 4.0)
                fields["noreply"] = 0
                drives = self._balance(drives)
                fields["drives"] = json.dumps(drives)
                info("decide", what="reply_landed", why="她接了上次那条，情绪往松的方向走")
            fields.update(fields_low)
            if _txt.strip():
                await self._scan_reminder(_txt, str(umo or ""))
            self.save_fields(st, **fields)
        except Exception as e:  # noqa: BLE001
            exc("_on_msg", e)

    @filter.command("pulse")
    async def pulse_cmd(self, event: AstrMessageEvent, arg: str = ""):
        """/pulse 看状态 ｜ on / off / now / recall / unknown / ack / got / miss / week"""
        if not event.is_private_chat():
            return
        _stop = getattr(event, "stop_event", None)
        if callable(_stop):
            _stop()
        a = (arg or "").strip().lower()
        st = self._load() or {}
        drives = json.loads(st.get("drives") or "{}")
        if a == "on":
            self.save_fields(st, enabled=1)
            await event.send(MessageChain([Plain("开着了。")]))
            return
        if a == "off":
            self.save_fields(st, enabled=0)
            await event.send(MessageChain([Plain("先闭着。")]))
            return
        if a == "now":
            try:
                await self._beat(force=True)
            except asyncio.TimeoutError:
                await event.send(MessageChain([Plain("这拍超时了，看日志。")]))
                return
            await event.send(MessageChain([Plain("试了一拍，看日志。")]))
            return
        if a in ("recall", "撤回"):
            _ok, _why = await self._recall_last(str(getattr(event, "unified_msg_origin", "") or ""))
            await event.send(MessageChain([Plain("撤了。" if _ok else "没撤成：" + _why)]))
            return
        if a in ("unknown", "待对账"):
            # 2026-12-07(Gemini 4 Neon): /pulse unknown 仅列未结案挂账
            _rows_u = self._list_unknown(only_pending=True)
            _rows_r = self._list_reminder_unknown(limit=200)
            if not _rows_u and not _rows_r:
                await event.send(MessageChain([Plain(
                    "没有待对账记录（主动/开机 unknown 与提醒都为空）。")]))
                return
            _body = format_unknown_rows(_rows_u, _rows_r)
            await event.send(MessageChain([Plain(
                _body + "\n（到达：/pulse got U<号> 或 /pulse got <提醒号>；"
                        "未到达：/pulse miss 同一编号；ack 只忽略主动/开机挂账，不代表核对送达）")]))
            return
        if a in ("ack", "清账"):
            _n = self._ack_unknowns()
            await event.send(MessageChain([Plain(
                "已忽略 %d 条主动/开机挂账（只是不再跟，不代表核对过送达）；提醒仍需 got/miss。"
                % int(_n))]))
            return
        if a.startswith("got ") or a.startswith("miss "):
            _got = a.startswith("got ")
            try:
                _kind, _num = parse_unknown_target(a.split(None, 1)[1])
            except Exception:  # noqa: BLE001
                await event.send(MessageChain([Plain(
                    "格式：/pulse got U<号>（主动/开机）或 /pulse got <提醒号>；miss 同理。")]))
                return
            if _kind == "unknown":
                _hit = self._resolve_unknown(_num, _got)
                await event.send(MessageChain([Plain(
                    ("记下了：U#%d 已到达。" if _got else "记下了：U#%d 未到达。") % _num
                    if _hit else "没这条待对账的主动/开机记录：U#%d。" % _num)]))
                return
            _hit = self._resolve_reminder(_num, _got)
            await event.send(MessageChain([Plain(
                ("记下了：提醒 #%d 已到达。" if _got else "记下了：提醒 #%d 未到达，已放回待发队列。") % _num
                if _hit else "没这条待对账提醒：#%d。" % _num)]))
            return
        if a == "week":
            _txt = _weekly.weekly_text(_weekly.build_weekly(
                umo=str(getattr(event, "unified_msg_origin", "") or "")))
            await event.send(MessageChain([Plain(_txt or "这周你说过的话还不满三条。")]))
            return
        mood, _hint = self._mood_now(drives, st)
        await event.send(MessageChain([Plain("%s\n心情：%s\n开关：%s" % (
            _scene(st, drives), mood, "开" if st.get("enabled") else "关"))]))


def on_tick(drives, st, dt_hours):
    return drives


def on_select(snap, ranked):
    return ranked


def on_send(snap, text):
    return text


class _MainModule(_types.ModuleType):
    def __setattr__(self, name, value):
        if name == "_now":
            for _sub in ("pulse_text", "pulse_store", "pulse_engine", "pulse_beat", "pulse_compose", "pulse_hooks"):
                _mod = _sys.modules.get(__package__ + "." + _sub)
                if _mod is not None:
                    _mod._now = value
        super().__setattr__(name, value)


_sys.modules[__name__].__class__ = _MainModule
