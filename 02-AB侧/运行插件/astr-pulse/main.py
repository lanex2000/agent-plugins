# main.py —— pulse 插件壳:插件类(钩子/命令/生命周期)+三个扩展位钩子
# 做什么:插件壳——注册钩子/命令/后台心跳，把 store/remind/engine/send/compose 五个 mixin 拼成 AstrPulse
# 入口:class AstrPulse；is_intimate；on_tick/on_select/on_send
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试单线程异步与优雅退出
# 变更:2026-12-12(Gemini 4 Neon): 承接 is_intimate；Mixin 链扩充至 5 件；__init__ 显式保存 self.config 并释放主线程连接；terminate 优雅关闭 DB 池；_MainModule 补 pulse_send/pulse_remind
# 变更:2026-12-22(Gemini 4 Neon): away_until 满 3 轮自动解除时同步回调 next_allowed；_last_touch_mid 加固为短窗 (mid, text_hash) 去重
# 变更:2026-12-25(Gemini 4 Neon): _on_msg 补 _BUSY_HOLD_RE 兜底，明确交代「先自己待着/别催/等我自己找你」时同步进 away_until 静默
# 变更:2026-12-29: 触碰包收口: 删 _inc 补刀与 reply_landed 数值，间隔档改读 touch_scale，正向统一 damp_up，兜底改 DEFAULTS
# 变更:2026-12-29: 她回复落账时把 proactive_batch 收成最新一条，旧批次不再回灌
# 变更:2026-12-29: 主动回声余量改落 pulse_state(recall_key/recall_left)，删内存账本与清理分支
# 变更:2027-01-02(P1-5): 外出连聊满 AWAY_AUTO_HOME_CHAT_N 条或 away_until 到期/超时自动回 home 并清 away 系字段；away_ask_pending 仅静默到期置位，用户再说话即取消
# 判据:自动回 home 统一走 _run_db 内 save_fields(CAS)，仅明确回家才写 return_confirmed_at；away 到期后无消息才排「回来了吗」
# 踩过:卸载钩子必须是类体内的 async def terminate(self)；__init__ 须显式设 self.config = config
from datetime import timedelta
import asyncio
import hashlib
import json
import os
import re
import sys as _sys
import time
import types as _types

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
from astrbot.api.message_components import Plain

from . import pulse_hooks as _hooks
from . import pulse_weekly as _weekly
from .abshared import intimate_phase
from .pluginlog import exc, info
from .pulse_alert import note
from .pulse_arbiter import _umo_is_group
from .pulse_beat import _deadline_active
from .pulse_compose import ComposeMixin
from .pulse_drives import DEFAULTS, OVER_NEED, damp_up, touch_scale
from .pulse_engine import EngineMixin
from .pulse_remind import RemindMixin
from .pulse_rules import (
    AWAY_AUTO_HOME_CHAT_N,
    AWAY_SILENT_HOURS,
    DATA_DIR,
    MIN_QUIET_HOURS,
    TICK_SECONDS,
    away_home_fields,
)
from .pulse_send import SendMixin
from .pulse_store import StoreMixin, _close_conn, _parse_proactive_batch, parse_unknown_target
from .pulse_text import _now, _parse, _scene


# === 辅助工具函数 ===
_BUSY_HOLD_RE = re.compile(
    r"别催|别打扰|先自己待着|等我自己找你|等我忙完再?找你|忙完再找你|先别找我|有事情[^\n]{0,8}先[^\n]{0,4}待着"
)
_RETURN_RE = re.compile(r"回来了|回来啦|回来喽|回来咯|到家了|到家啦|到家喽|到家咯|到家|到楼下|进家门|回屋了|忙完了|忙完啦|忙完喽|忙完咯|忙完")
_RETURN_NEG_RE = re.compile(r"(?:不|没|没有|未|别|甭|还没|还没有|尚未|赶不|回不|来不)$")
_RETURN_OTHER_RE = re.compile(r"(?:他|她|它|他们|她们|你们|你|您|别人|人家)(?:刚|才|也|都|已经|已)?$")
_RETURN_SUFFIX_RE = re.compile(r"^(?:吗|么|没|不|吧|再|就|以后|之后|后|？|\?)")
_RETURN_ASK_RE = re.compile(r"几点|什么时候|啥时候|何时|多久|哪里|哪儿|怎么|是否|能不能|会不会|要不要|是不是|有没有|吗|什么")
_RETURN_FUTURE_RE = re.compile(r"明天|后天|明早|明晚|待会|等会|等下|一会儿|晚点|马上|快要|快|就要|准备|这就|要")
_RETURN_OBJ_RE = re.compile(r"快递|包裹|外卖|东西|行李|衣服|文件|信件|物件")
_RETURN_TIME_PRE_RE = re.compile(
    r"\d{1,2}\s*(?:点|时|:|：)|[零一二两三四五六七八九十]{1,3}\s*(?:点|时)"
    r"|今天|明天|后天|今早|今晚|明早|明晚|早上|上午|中午|下午|傍晚|晚上|凌晨"
)
_RETURN_BARE_OK_RE = re.compile(r"^(?:[了啦喽咯](?:$|[，,。.!！~～\s])|[，,。.!！~～\s]|$)")


def _is_return_signal(text):
    s = str(text or "")
    for m in _RETURN_RE.finditer(s):
        _tok = m.group(0)
        pre = s[max(0, m.start() - 8):m.start()]
        post = s[m.end():m.end() + 4]
        if _RETURN_NEG_RE.search(pre[-4:]) or _RETURN_OTHER_RE.search(pre[-4:]):
            continue
        if _RETURN_OBJ_RE.search(pre):
            continue
        if _RETURN_ASK_RE.search(pre) or _RETURN_FUTURE_RE.search(pre):
            continue
        if not _tok.endswith(("了", "啦", "喽", "咯")):
            # 无完成语气词的「到家/忙完」只在独立成句或带标点时才确认，避免「到家给你发」「忙完这个再说」误判
            if _RETURN_TIME_PRE_RE.search(pre) or not _RETURN_BARE_OK_RE.search(post):
                continue
        if _RETURN_SUFFIX_RE.search(post):
            continue
        return True
    return False


def _return_text_plan(text):
    """明显是行程/问句口吻的「到家/忙完」不算已回家确认。"""
    s = str(text or "")
    if "？" in s or "?" in s or _RETURN_ASK_RE.search(s) or _RETURN_FUTURE_RE.search(s):
        return True
    for m in _RETURN_RE.finditer(s):
        pre = s[max(0, m.start() - 8):m.start()]
        if _RETURN_OBJ_RE.search(pre):
            return True
        if m.group(0).endswith(("了", "啦", "喽", "咯")):
            continue
        if _RETURN_TIME_PRE_RE.search(pre):
            return True
    return False


_AWAY_ETA_RE = re.compile(
    r"(今天|今晚|今早|明天|明早|明晚|后天)?\s*"
    r"(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)?\s*"
    r"(\d{1,2}|[零一二两三四五六七八九十]{1,3})\s*(?:点|时|:|：)\s*"
    r"(半|\d{1,2})?\s*分?\s*(?:左右|前后)?\s*(?:才|才能|就)?\s*(?:回|回来|到家)"
)
_CN_NUM = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}


def _cn_int(raw):
    s = str(raw or "")
    if s.isdigit():
        return int(s)
    if s == "十":
        return 10
    if "十" in s:
        left, right = s.split("十", 1)
        l = _CN_NUM.get(left, 0) if left else 1
        r = _CN_NUM.get(right, 0) if right else 0
        return l * 10 + r
    return _CN_NUM.get(s)


def _parse_away_eta(text, now_dt):
    """从明确回程句解析 ETA；仅说「下午回」这类模糊表述返回空串，不猜时间."""
    try:
        m = _AWAY_ETA_RE.search(str(text or ""))
        if not m:
            return ""
        day_word, period, hh_raw, mm_raw = m.groups()
        _implied_period = {"今晚": "晚上", "明晚": "晚上", "明早": "上午", "今早": "上午"}.get(day_word or "", "")
        if not period:
            period = _implied_period
        hh = _cn_int(hh_raw)
        if hh is None or hh < 0 or hh > 23:
            return ""
        if mm_raw == "半":
            mm = 30
        elif mm_raw:
            if not str(mm_raw).isdigit():
                return ""
            mm = int(mm_raw)
        else:
            mm = 0
        if mm < 0 or mm > 59:
            return ""
        _midnight_roll = False
        if period in ("晚上", "夜里") and hh == 12:
            hh = 0
            _midnight_roll = True
        elif period in ("下午", "傍晚", "晚上", "夜里") and hh < 12:
            hh += 12
        elif period == "中午" and hh < 11:
            hh += 12
        elif period == "凌晨" and hh == 12:
            hh = 0
        elif period in ("早上", "早晨", "上午") and hh == 12:
            hh = 0
        elif not period and hh < 12:
            return ""
        day_offset = {"今晚": 0, "今早": 0, "今天": 0, "明天": 1, "明早": 1, "明晚": 1, "后天": 2}.get(day_word or "", 0)
        if _midnight_roll:
            day_offset += 1
        eta = now_dt.replace(hour=hh, minute=mm, second=0, microsecond=0) + timedelta(days=day_offset)
        if eta <= now_dt:
            return ""
        return eta.isoformat(timespec="seconds")
    except Exception:  # noqa: BLE001
        # 可吞: ETA 仅辅助信息，解析失败按无 ETA 处理
        return ""


def is_intimate(umo="") -> bool:
    """统一查询当前是否处于亲密态；未注册或异常一律 fail-closed 返回 False"""
    return intimate_phase(umo) == "intimate"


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


# === 插件主类与初始化 ===
class AstrPulse(StoreMixin, RemindMixin, EngineMixin, SendMixin, ComposeMixin, star.Star):
    """轻量 16 维驱动条与 LLM 直生主动搭话插件。"""

    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config
        os.makedirs(DATA_DIR, exist_ok=True)
        self._task = None
        self._stopping = False
        self._terminated = False
        self._closing = False
        self._manual_tasks = set()
        self._bg_tasks = set()
        self._db_executor = None
        self._umo_private = None
        self._umo_group = None
        self._peak_state = {}
        self._last_reply_asked = False
        self._last_touch_mid = ""
        self._recent_touch_mids = {}
        self._last_tier = "daily"
        self._last_over = None
        self._last_line = ""
        self._last_reason_src = ""
        self._last_thr_all = []
        self._quota_floor = False
        self._over_pending = {}
        self._reply_shapes = {}
        self._burst_task = None
        self._td_log = None
        self._skip_log_at = None
        self._skip_log_key = ""
        self._pos_pending = None
        self._last_worth_net_skip = False
        self._last_sent_text = ""
        try:
            self._init_db()
            _st = self._load()
            if _st and _st.get("umo"):
                self._umo_private = _st["umo"]
            if _st and _st.get("umo_group"):
                self._umo_group = _st["umo_group"]
        finally:
            _close_conn()

    @filter.llm_tool(name="check_state")
    async def check_state(self, event: AstrMessageEvent, mode: str = "feel"):
        """查自己此刻的状态。参数 mode：feel（默认）只答感受，full 给完整状态条；返回一段文本。
Args:
 mode(string): feel(默认只答感受) / full(完整状态条)"""
        return await _hooks.check_state(self, event, mode)

    @filter.on_llm_request(priority=-40)
    async def inject_mood(self, event: AstrMessageEvent, req) -> None:
        return await _hooks.inject_mood(self, event, req)

    @filter.on_llm_response(priority=-10)
    async def scene_shape_on_reply(self, event: AstrMessageEvent, response) -> None:
        return await _hooks.scene_shape_on_reply(self, event, response)

    # === 主循环与生命周期 ===
    async def _loop(self):
        while True:
            _cancelled = False
            try:
                await asyncio.sleep(TICK_SECONDS)
                await self._beat()
            except asyncio.CancelledError:
                _cancelled = True
                return
            except Exception as e:  # noqa: BLE001
                exc("_loop", e)
            finally:
                if not _cancelled and not self._terminated and not self._stopping:
                    try:
                        await self._run_db(self._snapshot)
                    except Exception as e:  # noqa: BLE001
                        exc("_loop.snapshot", e)

    OVERDRIVE = list(OVER_NEED)

    def _start_loop(self):
        if self._stopping or self._terminated or (self._task and not self._task.done()):
            return
        self._task = asyncio.create_task(self._loop())
        info("started", ver="2", beat=TICK_SECONDS)

    @filter.on_plugin_loaded()
    async def _on_plugin_loaded(self, *args, **kwargs):
        self._start_loop()

    @filter.on_astrbot_loaded()
    async def _on_loaded(self, *args, **kwargs):
        self._start_loop()

    async def terminate(self) -> None:
        self._stopping = True
        self._closing = True
        tasks = [t for t in (self._task, self._burst_task, *list(self._manual_tasks),
                             *list(getattr(self, "_bg_tasks", ())),
                             *list(getattr(self, "_ctx_review_tasks", ())))
                 if t is not None and not t.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            try:
                await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=5.0)
            except asyncio.TimeoutError:
                note("unload", "gather_timeout", count=len(tasks))
        self._task = None
        self._burst_task = None
        self._manual_tasks.clear()
        if hasattr(self, "_bg_tasks"):
            self._bg_tasks.clear()
        if hasattr(self, "_ctx_review_tasks"):
            self._ctx_review_tasks.clear()
        self._terminated = True
        self._last_reply_asked = False
        try:
            from . import abshared as _abs, pulse_memory as _pm
            for _k in [k for k in list(_abs.SWALLOWED) if str(k).startswith("pulse_")]:
                _abs.SWALLOWED.pop(_k, None)
            _pm._reset_for_test()
            ex = self._db_executor
            self._db_executor = None
            if ex is not None:
                loop = asyncio.get_running_loop()
                try:
                    await asyncio.wait_for(loop.run_in_executor(ex, _close_conn), timeout=3.0)
                finally:
                    try:
                        ex.shutdown(wait=False, cancel_futures=True)
                    except TypeError:
                        ex.shutdown(wait=False)
            _close_conn()
        except Exception as e:  # noqa: BLE001
            note("unload", "cleanup_failed", err=str(e)[:80])

    # === 消息事件处理 ===
    @filter.event_message_type(filter.EventMessageType.ALL)
    async def _on_msg(self, event: AstrMessageEvent):
        """对方说话＝一次触碰：驱动条往松的方向走，批次收成最新一条并置 last_proactive_replied=1"""
        _txt = str(getattr(event, "message_str", "") or "")
        if _txt.lstrip().startswith("/"):
            return
        umo = getattr(event, "unified_msg_origin", None) or getattr(event, "session", None)
        try:
            _is_priv = bool(event.is_private_chat())
        except Exception as e:  # noqa: BLE001
            exc("_on_msg.is_private_chat", e)
            return
        if not _is_priv:
            if umo and str(umo) != self._umo_group:
                self._umo_group = str(umo)

                def _save_group(g_umo):
                    _st_g = self._load() or {}
                    self.save_fields(_st_g, umo_group=g_umo)

                try:
                    await self._run_db(_save_group, self._umo_group)
                except Exception as e:  # noqa: BLE001
                    exc("_on_msg.save_group", e)
            return
        if _umo_is_group(umo) or not _hooks.is_master_sender(event):
            return
        _fn_sid = getattr(event, "get_sender_id", None)
        _fn_bid = getattr(event, "get_self_id", None)
        _sid = str((_fn_sid() if callable(_fn_sid) else "") or "")
        _bid = str((_fn_bid() if callable(_fn_bid) else "") or "")
        if _sid and _bid and _sid == _bid:
            return
        _stopped = getattr(event, "is_stopped", None)
        if (callable(_stopped) and _stopped()) or getattr(event, "_is_stopped", False):
            return
        if umo and not (_bid and str(umo).rsplit(":", 1)[-1] == _bid):
            self._umo_private = str(umo)
        _t_strip = _txt.strip()
        if not _t_strip:
            _comps = getattr(getattr(event, "message_obj", None), "message", None) or []
            if not any(type(c).__name__ in ("Image", "Record", "Face", "Video") for c in _comps):
                return
        _mid = str(getattr(getattr(event, "message_obj", None), "message_id", "") or "")
        if _mid:
            _now_mono = time.monotonic()
            _recent_mids = getattr(self, "_recent_touch_mids", None)
            if not isinstance(_recent_mids, dict):
                _recent_mids = {}
                self._recent_touch_mids = _recent_mids
            _touch_key = (_mid, hashlib.blake2b(_t_strip.encode("utf-8", "replace"), digest_size=6).hexdigest())
            _prev_at = _recent_mids.get(_touch_key)
            if _prev_at is not None and (_now_mono - _prev_at) < 120.0:
                return
            if len(_recent_mids) >= 64:
                for _k in [k for k, ts in _recent_mids.items() if (_now_mono - ts) >= 120.0]:
                    _recent_mids.pop(_k, None)
                while len(_recent_mids) >= 64:
                    _recent_mids.pop(next(iter(_recent_mids)), None)
            _recent_mids[_touch_key] = _now_mono
            self._last_touch_mid = _mid
        _imo = str(getattr(event, "unified_msg_origin", "") or "")
        _is_intimate_now = is_intimate(_imo)

        def _apply_msg():
            st = self._load()
            if not st:
                return False
            prev = _parse(st.get("last_user_msg") or "")
            gap = max(0.0, (_now() - prev).total_seconds()) if prev else 9999.0
            _raw_tone = getattr(event, "_ab_intent_tone", ("neutral",))
            if isinstance(_raw_tone, str):
                _tones = {t.strip().lower() for t in _raw_tone.split(",") if t.strip()}
            elif isinstance(_raw_tone, (list, tuple, set, frozenset)):
                _tones = {str(t or "").strip().lower() for t in _raw_tone if str(t or "").strip()}
            else:
                _tones = set()
            warm = "warm" in _tones
            _st_d0 = json.loads(st["drives"])
            _pre_msg = {k: float(_st_d0.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
            _joke = "joke" in _tones
            _cold_rej = (not _joke) and ("cold_reject" in _tones)
            _coax_now = (not _cold_rej) and ("coax" in _tones)
            _pen = {}
            if _cold_rej:
                drives = dict(_st_d0)
                drives["sulk"] = self._clamp(float(drives.get("sulk", DEFAULTS["sulk"]["base"]) or 0.0) + 4.0)
                _, _pen = self._joy_pen(st, drives, 2.0, "冷拒")
                _t_scale = 0.0
            else:
                drives = self._touch(
                    _st_d0, gap, warm=warm, coax=_coax_now,
                    is_intimate=_is_intimate_now,
                )
                _t_scale = touch_scale(gap)
            _praised_now = "praise" in _tones
            _answering = bool(self._last_reply_asked) or bool(st.get("awaiting_aq"))
            self._last_reply_asked = False
            _is_cold_filler = "cold_filler" in _tones
            _low = False
            if (
                _is_cold_filler
                and not _joke and not _cold_rej
                and not warm and not _coax_now and not _praised_now
                and not _answering and not _is_intimate_now
            ):
                _ca = _parse(st.get("cold_at") or "")
                _in_10m = bool(_ca and (_now() - _ca).total_seconds() <= 600.0)
                _cs = (int(st.get("cold_streak") or 0) + 1) if _in_10m else 1
                fields_low = {
                    "low_effort": 1 if _cs >= 2 else 0,
                    "cold_streak": _cs,
                    "cold_at": _now().isoformat(timespec="seconds"),
                }
                if _cs >= 2:
                    _low = True
                    _, _pen = self._joy_pen(st, drives, 3.0, "敷衍（%s）" % (_t_strip[:8] or "空消息"))
                    drives["sulk"] = self._clamp(drives.get("sulk", DEFAULTS["sulk"]["base"]) + 2.5 * min(_cs - 1, 3))
            else:
                fields_low = {"low_effort": 0, "cold_streak": 0, "cold_at": ""}
            if _praised_now and not _cold_rej:
                _p_mul = max(0.5, _t_scale if _t_scale > 0 else 0.5)
                _pr0 = float(drives.get("pride", DEFAULTS["pride"]["base"]) or 0.0)
                _sh0 = float(drives.get("shy", DEFAULTS["shy"]["base"]) or 0.0)
                _jy0 = float(drives.get("joy", 0.0) or 0.0)
                _gr0 = float(drives.get("gratitude", DEFAULTS["gratitude"]["base"]) or 0.0)
                drives["pride"] = self._clamp(_pr0 + damp_up(_pr0, 14.0 * _p_mul))
                drives["shy"] = self._clamp(_sh0 + damp_up(_sh0, 5.0 * _p_mul))
                drives["joy"] = self._clamp(_jy0 + damp_up(_jy0, 3.0 * _p_mul))
                drives["gratitude"] = self._clamp(_gr0 + damp_up(_gr0, 8.0 * _p_mul))
                self._pos_pending = {"at": time.monotonic(), "baseline": _pre_msg, "tag": "praise", "slot": "-"}
            _distress = (not _cold_rej) and ("distress" in _tones)
            if _distress:
                drives["sulk"] = self._clamp(float(drives.get("sulk", 0.0) or 0.0) - 6.0)
            drives = self._balance(drives)
            fields = dict(
                drives=json.dumps(drives),
                last_user_msg=_now().isoformat(timespec="seconds"),
                umo=self._umo_private or "",
                awaiting_aq=0,
            )
            fields.update(_pen)
            if _distress:
                fields["empathy_until"] = (_now() + timedelta(minutes=5)).isoformat(timespec="seconds")
            if int(st.get("noreply") or 0):
                fields["noreply"] = 0
            _at = _parse(st.get("last_proactive_at") or "")
            if _at and not st.get("last_proactive_replied"):
                _mins = round(max(0.0, (_now() - _at).total_seconds()) / 60.0, 1)
                try:
                    self._mark_proactive_replied_log(st.get("last_proactive_at"), _mins)
                except Exception as _e:  # noqa: BLE001
                    exc("_on_msg.replied", _e)
            _now_m = _now()
            _na = _parse(st.get("next_allowed") or "")
            _move = str(getattr(event, "_ab_intent_move", "") or "").lower()
            _is_return = _is_return_signal(_t_strip) or (_move == "return" and not _return_text_plan(_t_strip))
            _is_away = (not _is_return) and ((_move == "away") or bool(_BUSY_HOLD_RE.search(_t_strip)))
            if _is_away:
                _away_kind = "trip" if _move == "away" else "busy_hold"
                _away_eta = _parse_away_eta(_t_strip, _now_m) if _away_kind == "trip" else ""
                _away_until = _now_m + timedelta(hours=AWAY_SILENT_HOURS)
                _eta_dt = _parse(_away_eta or "")
                if _eta_dt and _eta_dt > _away_until:
                    _away_until = min(_eta_dt, _now_m + timedelta(hours=12))
                if not _na or _na < _away_until:
                    fields["next_allowed"] = _away_until.isoformat(timespec="seconds")
                fields["away_until"] = _away_until.isoformat(timespec="seconds")
                fields["away_chat_n"] = 0
                fields["away_state"] = "away"
                fields["away_since"] = _now_m.isoformat(timespec="seconds")
                fields["away_kind"] = _away_kind
                fields["away_note"] = str(_t_strip or "")[:80]
                fields["away_eta"] = _away_eta
                fields["return_confirmed_at"] = ""
                fields["away_ask_pending"] = 0
                fields["away_ask_at"] = ""
                info("decide", what="away_quiet", why="她说了出门/去忙，静默 %.0f 小时不打扰" % AWAY_SILENT_HOURS,
                     away_kind=_away_kind, away_until=fields["away_until"], away_eta=_away_eta or "-")
            elif _is_return:
                fields["next_allowed"] = (_now_m + timedelta(hours=MIN_QUIET_HOURS)).isoformat(timespec="seconds")
                fields["away_until"] = ""
                fields["away_chat_n"] = 0
                fields["away_state"] = "home"
                fields["away_since"] = ""
                fields["away_eta"] = ""
                fields["away_note"] = ""
                fields["away_kind"] = ""
                fields["return_confirmed_at"] = _now_m.isoformat(timespec="seconds")
                fields["away_ask_pending"] = 0
                fields["away_ask_at"] = ""
                info("decide", what="away_return_confirm", why="明确听到她回家/到家，解除外出标记")
            else:
                _min_until = _now_m + timedelta(hours=MIN_QUIET_HOURS)
                if not _na or _na < _min_until:
                    fields["next_allowed"] = _min_until.isoformat(timespec="seconds")
                _aw_cur = _parse(st.get("away_until") or "")
                _away_on = str(st.get("away_state") or "home") == "away"
                if _deadline_active(_aw_cur, _now_m, 12 * 3600):
                    if not _away_on:
                        fields["away_state"] = "away"
                    _acn = int(st.get("away_chat_n") or 0) + 1
                    if _acn >= AWAY_AUTO_HOME_CHAT_N:
                        fields.update(away_home_fields(ask_pending=0))
                        # 同步回调由 away 推迟的 next_allowed，不误清短冷却或更长的独立锁定
                        if _na and _min_until < _na <= _aw_cur:
                            fields["next_allowed"] = _min_until.isoformat(timespec="seconds")
                        info("decide", what="away_auto_home", why="外出中连聊%d条，自动回 home" % AWAY_AUTO_HOME_CHAT_N, ask_pending=0)
                    else:
                        fields["away_chat_n"] = _acn
                        if int(st.get("away_ask_pending") or 0):
                            fields["away_ask_pending"] = 0
                            fields["away_ask_at"] = ""
                elif _away_on:
                    fields.update(away_home_fields(ask_pending=0))
                    info("decide", what="away_auto_home", why="away_until 到期/超时，收到她的消息，自动回 home", ask_pending=0)
                elif int(st.get("away_ask_pending") or 0):
                    fields["away_ask_pending"] = 0
                    fields["away_ask_at"] = ""
                    info("decide", what="away_ask_cancel", why="她已主动说话，取消回来了吗询问")
            if (bool(st.get("last_proactive_text")) or bool(_parse_proactive_batch(st.get("proactive_batch")))) and st.get("last_proactive_replied") in (0, -1):
                fields["last_proactive_replied"] = 1
                fields["noreply"] = 0
                _b_trim = _parse_proactive_batch(st.get("proactive_batch"), now=_now())
                if _b_trim:
                    fields["proactive_batch"] = json.dumps([_b_trim[-1]], ensure_ascii=False)
                info("decide", what="reply_landed", why="她接了上次那条，情绪往松的方向走")
            if _hooks._USER_STOP_RE.search(_t_strip):
                # 叫停后清掉主动回声批次，免得旧话题靠接茬提示继续进注入
                fields["proactive_batch"] = "[]"
                fields["last_proactive_text"] = ""
                fields["last_proactive_at"] = ""
                fields["last_proactive_replied"] = 0
                fields["recall_key"] = ""
            fields.update(fields_low)
            self.save_fields(st, **fields)
            return True

        try:
            _ok = await self._run_db(_apply_msg)
        except Exception as e:  # noqa: BLE001
            exc("_on_msg.db", e)
            return
        if _ok and _t_strip and not (
            getattr(self, "_stopping", False)
            or getattr(self, "_closing", False)
            or getattr(self, "_terminated", False)
        ):
            async def _bg_scan(_t=_txt, _u=str(umo or "")):
                try:
                    await self._scan_reminder(_t, _u)
                except Exception as e:  # noqa: BLE001
                    exc("_on_msg.reminder", e)

            _task = asyncio.create_task(_bg_scan())
            _bg_set = getattr(self, "_bg_tasks", None)
            if _bg_set is None:
                _bg_set = set()
                self._bg_tasks = _bg_set
            _bg_set.add(_task)
            _task.add_done_callback(_bg_set.discard)

    # === 命令入口处理 ===
    @filter.command("pulse")
    async def pulse_cmd(self, event: AstrMessageEvent, arg: str = ""):
        """/pulse 看状态 ｜ on / off / now / recall / unknown / ack / got / miss / week"""
        if not _hooks.is_master_private(event):
            return
        _stop = getattr(event, "stop_event", None)
        if callable(_stop):
            _stop()
        a = (arg or "").strip().lower()
        st = await self._run_db(self._load)
        if st is None:
            await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
            return
        drives = json.loads(st.get("drives") or "{}")
        if a == "on":
            if await self._run_db(self.save_fields, st, enabled=1) is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            await event.send(MessageChain([Plain("开着了.")]))
            return
        if a == "off":
            if await self._run_db(self.save_fields, st, enabled=0) is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            await event.send(MessageChain([Plain("先闭着.")]))
            return
        if a == "now":
            if self._stopping or self._closing or self._terminated:
                return
            _t = asyncio.create_task(self._beat(force=True))
            self._manual_tasks.add(_t)
            _t.add_done_callback(self._manual_tasks.discard)
            try:
                await _t
            except asyncio.TimeoutError:
                await event.send(MessageChain([Plain("这拍超时了，看日志.")]))
                return
            await event.send(MessageChain([Plain("试了一拍，看日志.")]))
            return
        if a in ("recall", "撤回"):
            _ok, _why = await self._recall_last(str(getattr(event, "unified_msg_origin", "") or ""))
            await event.send(MessageChain([Plain("撤了." if _ok else "没撤成：" + _why)]))
            return
        if a in ("unknown", "待对账"):
            # 关停期 _run_db 返回 None 时优雅返回
            _res_u = await self._run_db(
                lambda: (self._list_unknown(only_pending=True), self._list_reminder_unknown(limit=200))
            )
            if _res_u is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            _rows_u, _rows_r = _res_u
            if not _rows_u and not _rows_r:
                await event.send(MessageChain([Plain(
                    "没有待对账记录（主动/开机 unknown 与提醒都为空）.")]))
                return
            _body = format_unknown_rows(_rows_u, _rows_r)
            await event.send(MessageChain([Plain(
                _body + "\n（到达：/pulse got U<号> 或 /pulse got <提醒号>；"
                        "未到达：/pulse miss 同一编号；ack 只忽略主动/开机挂账，不代表核对送达）")]))
            return
        if a in ("ack", "清账"):
            _n = await self._run_db(self._ack_unknowns)
            if _n is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            await event.send(MessageChain([Plain(
                "已忽略 %d 条主动/开机挂账（只是不再跟，不代表核对过送达）；提醒仍需 got/miss."
                % int(_n))]))
            return
        if a.startswith("got ") or a.startswith("miss "):
            _got = a.startswith("got ")
            try:
                _kind, _num = parse_unknown_target(a.split(None, 1)[1])
            except Exception:  # noqa: BLE001
                await event.send(MessageChain([Plain(
                    "格式：/pulse got U<号>（主动/开机）或 /pulse got <提醒号>；miss 同理.")]))
                return
            if _kind == "unknown":
                _hit = await self._run_db(self._resolve_unknown, _num, _got)
                if _hit is None:
                    await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                    return
                await event.send(MessageChain([Plain(
                    ("记下了：U#%d 已到达." if _got else "记下了：U#%d 未到达.") % _num
                    if _hit else "没这条待对账的主动/开机记录：U#%d." % _num)]))
                return
            _hit = await self._run_db(self._resolve_reminder, _num, _got)
            if _hit is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            await event.send(MessageChain([Plain(
                ("记下了：提醒 #%d 已到达." if _got else "记下了：提醒 #%d 未到达，已放回待发队列.") % _num
                if _hit else "没这条待对账提醒：#%d." % _num)]))
            return
        if a == "week":
            _lines = await self._run_db(
                _weekly.build_weekly,
                umo=str(getattr(event, "unified_msg_origin", "") or ""),
            )
            if _lines is None:
                await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
                return
            _txt = _weekly.weekly_text(_lines)
            await event.send(MessageChain([Plain(_txt or "这周你说过的话还不满三条.")]))
            return
        _mood_res = await self._run_db(self._mood_now, drives, st)
        if _mood_res is None:
            await event.send(MessageChain([Plain("状态库正在关闭，稍后再试.")]))
            return
        mood, _hint = _mood_res
        await event.send(MessageChain([Plain("%s\n心情：%s\n开关：%s" % (
            _scene(st, drives), mood, "开" if st.get("enabled") else "关"))]))


# === 兼容导出与动态代理 ===
def on_tick(drives, st, dt_hours):
    return drives


def on_select(snap, ranked):
    return ranked


def on_send(snap, text):
    return text


class _MainModule(_types.ModuleType):
    def __setattr__(self, name, value):
        if name == "_now":
            for _sub in (
                "pulse_text", "pulse_store", "pulse_remind", "pulse_engine",
                "pulse_beat", "pulse_send", "pulse_compose", "pulse_hooks",
            ):
                _mod = _sys.modules.get(__package__ + "." + _sub)
                if _mod is not None:
                    _mod._now = value
        super().__setattr__(name, value)


_sys.modules[__name__].__class__ = _MainModule
