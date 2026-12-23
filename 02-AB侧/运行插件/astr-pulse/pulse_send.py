# pulse_send.py —— pulse 的外发门禁、配额预留、四态发送与撤回(SendMixin)
# 做什么:napcat_delete 下沉实现、check_send_gates 纯门禁、_commit_send 落盘与四态 _send / _recall_last
# 入口:class SendMixin、check_send_gates、napcat_delete、SEND_OK/SEND_FAIL/SEND_UNKNOWN/SEND_SUPPRESS
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试外发门禁与单线程异步落盘
# 变更:2026-12-14(Gemini 4 Neon): 承接外发职责与 napcat_delete，异步热路径经 _run_db 串行落盘；QUIET_HOURS 兼容跨零点区间
# 踩过:免配额(reminder/boot_notice)不得覆写 last_msg_id/at/umo；CancelledError 在 _in_flight 时不得丢配额占位
# 依赖:abshared、pluginlog、pulse_breaker、pulse_drives、pulse_rules、pulse_store、pulse_text、标准库
# 被谁用:main(AstrPulse Mixin)、pulse_beat、pulse_compose、pulse_engine
from datetime import timedelta
import asyncio
import json
import logging
import random

from astrbot.api.event import MessageChain
from astrbot.api.message_components import Plain

from . import abshared as _abshared
from .abnet import CircuitOpenError, anapcat_post
from .abshared import (
    _napcat_post,
    _napcat_token,
    archive_direct,
    intimate_phase,
    last_napcat_sent_text,
    outgoing_text,
    swallow,
)
from .pluginlog import exc, info, warn
from .pulse_breaker import FAIL_LIMIT, PAUSE_HOURS, note_fail
from .pulse_drives import DEFAULTS
from .pulse_rules import (
    ASK_DECLINE_MIN,
    CLOCK_RE,
    COOLDOWN_RANGE,
    DAILY_SEND_CAP,
    DECIDE_GAP_S,
    FLOOR_MIN_GAP_SEC,
    PRESENCE_MINUTES,
    QUIET_HOURS,
    SHAPE_SILENT_S,
    SLOT_HOURS,
    exempt_flags,
    is_chat_reason,
    is_monologue,
    mono_window_blocked,
    slot_allow,
    slot_of,
)
from .pulse_store import _parse_proactive_batch
from .pulse_text import (
    MIN_INTERVAL_S,
    _now,
    _parse,
    _window,
)

# === 常量与状态枚举 ===
_log = logging.getLogger(__name__)

# ── 发送四态常量 ──────────────────────────────────────────────────────────
SEND_OK = True
SEND_FAIL = False
SEND_UNKNOWN = "unknown"
SEND_SUPPRESS = "suppress"

_NAPCAT_NOT_SENT_TOKENS = ("connectionrefused", "refused", "拒绝")

_RELIEF_MAP = {
    "miss": ("attachment", 28.0),
    "joy": ("joy", 12.0),
    "curious": ("curiosity", 26.0),
    "down": ("stress", 22.0),
    "long_absent": ("attachment", 20.0),
}


# === 消息撤回接口 ===
def napcat_delete(message_id, timeout=8):
    """撤回一条私聊消息（同步兼容版）：返回 True；失败 raise。"""
    mid = str(message_id or "").strip()
    if not mid.isdigit():
        raise ValueError("napcat_delete: message_id 必须是数字（拿到的是 %r）" % (message_id,))
    tok = _napcat_token()
    try:
        payload = _napcat_post("/delete_msg", {"message_id": int(mid)}, timeout=timeout, token=tok)
    except Exception as e:
        _log.error("napcat_delete 失败 mid=%s err=%s: %s", mid, type(e).__name__, e)
        raise RuntimeError("napcat_delete 失败：%s: %s" % (type(e).__name__, e))
    if str(payload.get("status") or "").lower() != "ok" or int(payload.get("retcode") or 0) != 0:
        raise RuntimeError("napcat_delete 被拒：%r" % (payload,))
    _log.info("napcat_delete ok message_id=%s", mid)
    return True


async def anapcat_delete(message_id, timeout: float = 8.0) -> bool:
    """异步撤回一条私聊消息（写操作 retry_read=False，绝不重试）：返回 True；失败 raise。"""
    mid = str(message_id or "").strip()
    if not mid.isdigit():
        raise ValueError("napcat_delete: message_id 必须是数字（拿到的是 %r）" % (message_id,))
    try:
        payload = await anapcat_post(
            "/delete_msg", {"message_id": int(mid)}, timeout=float(timeout), retry_read=False
        )
    except asyncio.CancelledError:
        raise
    except Exception as e:
        _log.error("napcat_delete 失败 mid=%s err=%s: %s", mid, type(e).__name__, e)
        raise RuntimeError("napcat_delete 失败：%s: %s" % (type(e).__name__, e))
    if not isinstance(payload, dict) or str(payload.get("status") or "").lower() != "ok" or int(payload.get("retcode") or 0) != 0:
        raise RuntimeError("napcat_delete 被拒：%r" % (payload,))
    _log.info("napcat_delete ok message_id=%s", mid)
    return True


# === 截止与间隔共享判定 ===
def deadline_state(raw, now, max_sec):
    """统一校验截止时间状态: none / active / expired / overflow"""
    ts = _parse(raw) if raw is not None else None
    if ts is None:
        return "none"
    delta = (ts - now).total_seconds()
    if delta <= 0.0:
        return "expired"
    if delta > max_sec:
        return "overflow"
    return "active"


def send_gap_ok(st, now=None, need=FLOOR_MIN_GAP_SEC):
    """统一校验距 last_send 与 last_boot_notice_at 最新时刻是否已满 need 秒，返回 (ok, gap_seconds)"""
    st = st or {}
    now_dt = now or _now()
    cands = []
    for _k in ("last_send", "last_boot_notice_at"):
        _ts = _parse(st.get(_k) or "")
        if _ts is not None:
            cands.append(_ts)
    if not cands:
        return True, float("inf")
    gap = (now_dt - max(cands)).total_seconds()
    if gap < 0.0:
        return True, gap
    return gap >= need, gap


# === 发送前闸门检查 ===
def check_send_gates(
    st,
    *,
    now=None,
    umo="",
    umo_kind="",
    reason="",
    force=False,
    is_burst=False,
    relax_presence=False,
    early=False,
    quota=None,
):
    """纯函数门禁判定，供 pulse_beat 早闸与 _send 共用。

    返回 (blocked_reason, meta, bypasses, stale_updates)：
    - blocked_reason: 空串表示放行，否则为命中门禁名
    - meta: 日志/决策元信息
    - bypasses: [(gate_name, kwargs), ...]（早闸模式为空）
    - stale_updates: 过期拒绝对退避字段清理字典（无副作用，由调用方落盘）
    """
    st = st or {}
    now_dt = now or _now()
    exempt_slot, exempt_quiet = exempt_flags(reason) if reason else (False, False)
    bypasses = []
    stale_updates = {}

    if umo and umo_kind == "group":
        return "group_blocked", {
            "gate": "private_only_early" if early else "private_only",
            "umo": umo,
        }, bypasses, stale_updates

    if umo and not exempt_slot and intimate_phase(umo) != "off":
        return ("intimate_active" if early else "intimate"), {
            "gate": "intimate_early" if early else "intimate",
            "umo": umo,
        }, bypasses, stale_updates

    if early and force:
        return "", {}, bypasses, stale_updates

    if not early:
        _sil_raw = st.get("decline_silent_until") or ""
        _sil_st = deadline_state(_sil_raw, now_dt, SHAPE_SILENT_S * 2)
        if not exempt_slot and not force and _sil_st == "active":
            return "decline_silent", {"gate": "decline", "until": str(_sil_raw)}, bypasses, stale_updates
        if _sil_st in ("expired", "overflow") and int(st.get("decline_n") or 0):
            stale_updates.update({"decline_n": 0, "decline_silent_until": ""})
        _dec_raw = st.get("ask_decline_until") or ""
        _dec_max = max(ASK_DECLINE_MIN * 60 * 2, 3600)
        _dec_st = deadline_state(_dec_raw, now_dt, _dec_max)
        if not exempt_slot and not force and _dec_st == "active":
            return "decline_cooldown", {"gate": "decline", "until": str(_dec_raw)}, bypasses, stale_updates
        _dec = _parse(_dec_raw)
        if _dec and (now_dt - _dec).total_seconds() >= 7 * 86400 and int(st.get("decline_n") or 0) and _sil_st != "active":
            stale_updates["decline_n"] = 0
    else:
        _try_dt = _parse(str(st.get("last_try") or ""))
        if _try_dt is not None and (now_dt - _try_dt).total_seconds() < DECIDE_GAP_S:
            return "decide_gap", {}, bypasses, stale_updates

    _ok_i, _gap_i = send_gap_ok(st, now=now_dt, need=MIN_INTERVAL_S)
    if not _ok_i:
        if not early and (exempt_slot or force):
            bypasses.append(("min_interval", {
                "reason_src": str(reason), "gap": round(float(_gap_i), 1),
                "need": MIN_INTERVAL_S, "force": bool(force),
            }))
        if not exempt_slot and not is_burst and not force:
            return "min_interval", {
                "gate": "send_interval_early" if early else "send_interval",
                "gap": round(float(_gap_i), 1), "need": MIN_INTERVAL_S,
            }, bypasses, stale_updates

    _h = now_dt.hour
    # 静默时段兼容跨零点区间(如(23,7)): lo<hi走原判断,lo>hi为晚上到次日凌晨
    _qlo, _qhi = QUIET_HOURS[0], QUIET_HOURS[1]
    _in_quiet = (_qlo <= _h < _qhi) if _qlo < _qhi else ((_h >= _qlo or _h < _qhi) if _qlo > _qhi else False)
    if _in_quiet:
        if not early and (exempt_quiet or force):
            bypasses.append(("quiet_hours", {
                "reason_src": str(reason), "hour": _h, "force": bool(force),
            }))
        if not exempt_quiet and not force:
            return "quiet_hours", {
                "gate": "time_gate_early" if early else "time_gate", "hour": _h,
            }, bypasses, stale_updates

    _lm = _parse(st.get("last_user_msg") or "")
    _relax = bool(relax_presence or str(reason or "") == "over_taste")
    _pres_limit = (PRESENCE_MINUTES * 30) if _relax else (PRESENCE_MINUTES * 60)
    if _lm:
        _elapsed = (now_dt - _lm).total_seconds()
        if not early and (exempt_quiet or force) and _elapsed < PRESENCE_MINUTES * 60:
            bypasses.append(("user_recent", {"reason_src": str(reason), "force": bool(force)}))
        if not exempt_quiet and not force and _elapsed < _pres_limit:
            return "user_recent", {
                "gate": "time_gate_early" if early else "time_gate",
                "gap_min": round(_elapsed / 60),
            }, bypasses, stale_updates

    _today = now_dt.strftime("%Y-%m-%d")
    _sent_today = int(st.get("sent_count") or 0) if str(st.get("sent_day") or "")[:10] == _today else 0
    if _sent_today >= DAILY_SEND_CAP:
        if not early and (exempt_quiet or force):
            bypasses.append(("daily_cap", {
                "reason_src": str(reason), "sent": _sent_today, "force": bool(force),
            }))
        if not exempt_quiet and not force:
            return "daily_cap", {
                "gate": "daily_cap_early" if early else "daily_cap",
                "sent": _sent_today, "cap": DAILY_SEND_CAP,
            }, bypasses, stale_updates

    if not early and quota is not None and not exempt_slot and not is_burst and not force:
        _slots = (quota or {}).get("slots") or {}
        _slotk0 = str(_h // SLOT_HOURS)
        if not slot_allow(_slots.get(_slotk0) or 0):
            return "slot_full", {
                "gate": "slot_cap", "slot": _slotk0, "sent": int(_slots.get(_slotk0) or 0),
            }, bypasses, stale_updates

    return "", {}, bypasses, stale_updates


# === 异常与结果分类 ===
def _outgoing_err_kind(err):
    """区分 outgoing_text 文本拦截(suppress)、normalizer 未注册(not_ready)与通道故障(None)。"""
    if not isinstance(err, ValueError):
        return None
    s = str(err)
    if "未注册" in s:
        return "not_ready"
    if "outgoing_text" in s or "删空" in s or "空文本" in s:
        return "suppress"
    return None


def _napcat_failure_kind(err):
    """把 napcat_send 抛出的异常分成 SEND_FAIL / SEND_UNKNOWN。"""
    if isinstance(err, (json.JSONDecodeError, ValueError)):
        return SEND_UNKNOWN
    if isinstance(err, (CircuitOpenError, FileNotFoundError, PermissionError, ConnectionRefusedError)):
        return SEND_FAIL
    s = str(err)
    low = s.lower()
    if "状态失败(retcode=" in s:
        return SEND_FAIL
    if any(k in low for k in ("http 401", "http 403", "http 404", "status=401", "status=403", "status=404", "401 unauthorized", "403 forbidden", "404 not found")):
        return SEND_FAIL
    for _tok in _NAPCAT_NOT_SENT_TOKENS:
        if _tok in low or _tok in s:
            return SEND_FAIL
    return SEND_UNKNOWN


def _is_ctx_in_flight_unknown(err):
    """context.send_message 在途异常：除连接拒绝外，断连/超时一律判 SEND_UNKNOWN。"""
    if isinstance(err, (ConnectionRefusedError, CircuitOpenError, FileNotFoundError, PermissionError)):
        return False
    s = str(err)
    low = s.lower()
    if any(_tok in low or _tok in s for _tok in _NAPCAT_NOT_SENT_TOKENS):
        return False
    if isinstance(err, (asyncio.TimeoutError, TimeoutError, ConnectionError, EOFError, OSError)):
        return True
    cname = type(err).__name__.lower()
    return any(k in cname for k in ("disconnect", "connection", "closed", "timeout", "clientos", "payload"))


def _napcat_unknown(why):
    return str(why or "").startswith("unknown:")


def _napcat_suppress(why):
    return str(why or "").startswith("suppress:")


def _napcat_not_ready(why):
    return str(why or "").startswith("not_ready:")


class SendMixin:
    # === 通道发送与撤回 ===
    async def _send_via_napcat(self, text, umo=""):
        """NapCat 异步直发（经 abnet.anapcat_post，写操作 retry_read=False；保留 CancelledError 传播）。"""
        _umo_s = str(umo or self._umo or "")
        _parts = _umo_s.split(":")
        _kind = _parts[1] if len(_parts) >= 3 else ""
        if "group" in _kind.lower() or "temp" in _kind.lower():
            return None, "group_umo（主动消息只走私聊；交给 context 回落）"
        uid = _umo_s.rsplit(":", 1)[-1]
        if not uid.isdigit():
            return None, "umo_not_numeric"
        try:
            body_text = outgoing_text(str(text), umo_kind="friend", umo=_umo_s)
            payload = await anapcat_post(
                "/send_private_msg",
                {"user_id": int(uid), "message": body_text},
                timeout=8.0,
                retry_read=False,
            )
            if not isinstance(payload, dict):
                raise RuntimeError("napcat_send 响应异常：%r" % (payload,))
            _rc = payload.get("retcode")
            if _rc is not None:
                _rc_i = int(_rc)
                if _rc_i != 0:
                    raise RuntimeError("napcat_send 状态失败(retcode=%d)：%r" % (_rc_i, payload))
            if str(payload.get("status") or "").lower() != "ok":
                raise RuntimeError("napcat_send 响应状态不明：%r" % (payload,))
            raw_mid = (payload.get("data") or {}).get("message_id")
            if not raw_mid:
                raise RuntimeError("napcat_send 没拿到 message_id：%r" % (payload,))
            mid = int(raw_mid)
            box = _abshared._pack_box()
            with box._init_lock:
                box.last_napcat_sent = (mid, body_text)
                _abshared._put_bounded(
                    "last_napcat_sent_map", str(mid), body_text,
                    _abshared._NAPCAT_SENT_MAX, box=box, locked=True,
                )
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            _why = "%s: %s" % (type(e).__name__, str(e)[:120])
            _okind = _outgoing_err_kind(e)
            if _okind == "suppress":
                return None, "suppress:" + _why
            if _okind == "not_ready":
                return None, "not_ready:" + _why
            _fkind = _napcat_failure_kind(e)
            return None, ("unknown:" + _why) if _fkind == SEND_UNKNOWN else _why
        return int(mid), ""

    def _umo_kind(self, umo=""):
        _parts = str(umo or self._umo or "").split(":")
        _kind = _parts[1] if len(_parts) >= 3 else ""
        return "group" if ("group" in _kind.lower() or "temp" in _kind.lower()) else "friend"

    RECALL_WINDOW_S = 120

    async def _recall_last(self, umo=""):
        """撤回上一条主动消息：弹出 proactive_batch 末条并按发出时刻退回配额。"""
        try:
            st = await self._run_db(self._load) or {}
        except Exception as e:  # noqa: BLE001
            exc("_recall_last.load", e)
            return False, "状态读不到：%s" % type(e).__name__
        mid = str(st.get("last_msg_id") or "")
        at = _parse(st.get("last_msg_at") or "")
        receipt_umo = str(st.get("last_msg_umo") or "")
        current_umo = str(umo or self._umo or "")
        if not mid:
            return False, "没有可撤的消息"
        if not at:
            return False, "没记时间，撤不了"
        if not receipt_umo or receipt_umo != current_umo:
            return False, "回执不属于当前会话，撤不了"
        gap = (_now() - at).total_seconds()
        if gap > self.RECALL_WINDOW_S:
            return False, "过了两分钟窗口（%.0f 秒）" % gap
        try:
            await anapcat_delete(int(mid))
        except Exception as e:  # noqa: BLE001
            exc("_recall_last.delete", e)
            return False, "撤回通道拒绝：%s" % str(e)[:80]
        _day = _now().strftime("%Y-%m-%d")
        _sent_day = at.strftime("%Y-%m-%d")
        _sent_win = _window(at.hour)
        _sent_slot = str(slot_of(at.hour))
        def _commit_rollback():
            # Gemini 4 Neon: 删除网络调用后再读最新快照计算回滚字段, 防止覆盖期间并发更新
            _fresh = self._load() or st
            _batch = _parse_proactive_batch(_fresh.get("proactive_batch"), now=_now())
            if _batch:
                _batch.pop()
            _prev_ts = _batch[-1][0] if _batch else ""
            _prev_txt = _batch[-1][1] if _batch else ""
            _fresh_mid = str(_fresh.get("last_msg_id") or "")
            _roll = {
                "last_send": _prev_ts,
                "last_proactive_text": _prev_txt,
                "last_proactive_at": _prev_ts,
                "last_proactive_replied": -1 if not _prev_txt else int(_fresh.get("last_proactive_replied") or 0),
                "proactive_batch": json.dumps(_batch, ensure_ascii=False),
            }
            if not _fresh_mid or _fresh_mid == mid:
                _roll.update(last_msg_id="", last_msg_at="", last_msg_umo="")
            _cur_na = _parse(_fresh.get("next_allowed") or "")
            _sent_dt = _parse(str(_fresh.get("last_msg_at") or st.get("last_msg_at") or ""))
            if _cur_na is not None and _sent_dt is not None and (_cur_na - _sent_dt).total_seconds() <= 3.5 * 3600:
                _roll["next_allowed"] = ""
            if _sent_day == _day:
                _roll["sent_count"] = max(0, int(_fresh.get("sent_count") or 0) - 1)
            try:
                _q = self._quota(_fresh)
                if isinstance(_q, dict) and int(_q.get(_sent_win) or 0) > 0:
                    _q[_sent_win] = max(0, int(_q.get(_sent_win) or 0) - 1)
                    _slots = _q.get("slots")
                    if isinstance(_slots, dict) and int(_slots.get(_sent_slot) or 0) > 0:
                        _slots[_sent_slot] = max(0, int(_slots.get(_sent_slot) or 0) - 1)
                    _roll["quota"] = json.dumps(_q, ensure_ascii=False)
            except Exception as _eq:  # noqa: BLE001
                exc("_recall_last.quota_rollback", _eq)
            _lmr = getattr(self, "_last_msg_reserved", None)
            _was_reserved = (not isinstance(_lmr, tuple)) or _lmr[0] != mid or bool(_lmr[1])
            if _was_reserved:
                self._release_quota((_sent_day, _sent_win))
            self.save_fields(_fresh, **_roll)

        await self._run_db(_commit_rollback)
        return True, ""

    # === 配额记账与发送主流程 ===
    def _bump_slot(self, text, reason, st=None):
        if not is_chat_reason(reason):
            return
        try:
            _st = st if isinstance(st, dict) else (self._load() or {})
            try:
                _all = json.loads(_st.get("slot_stat") or "{}")
            except ValueError:
                _all = {}
            if not isinstance(_all, dict):
                _all = {}
            _day = _now().strftime("%Y-%m-%d")
            _key = "%s-%d" % (_day, slot_of(_now().hour))
            _cur = dict(_all.get(_key) or {"sent": 0, "mono": 0})
            _cur["sent"] = int(_cur.get("sent") or 0) + 1
            _mono_now = 1 if is_monologue(text) else 0
            if _mono_now:
                _cur["mono"] = int(_cur.get("mono") or 0) + 1
            _all = {k: v for k, v in _all.items() if str(k).startswith(_day)}
            _all[_key] = _cur
            try:
                _h = json.loads(_st.get("mono_hist") or "[]")
            except ValueError:
                _h = []
            _h = (list(_h) + [_mono_now])[-10:]
            self.save_fields(_st, slot_stat=json.dumps(_all, ensure_ascii=False),
                             mono_hist=json.dumps(_h))
        except Exception as e:  # noqa: BLE001
            exc("_bump_slot", e)

    def _commit_send(
        self, st, text, reason, drives, target_umo, *,
        tier, reason_src, exempt, reserved, uncertain=False,
        msg_id=None, via_context=False,
    ):
        """合并发送后落盘与 quota 更新（同步执行，供正常/uncertain/CancelledError 共用）。"""
        now_dt = _now()
        now_iso = now_dt.isoformat(timespec="seconds")
        save_kw = {}
        if not uncertain:
            save_kw["send_fail_n"] = 0
            save_kw["send_pause_until"] = ""
        if not exempt:
            if msg_id is not None:
                save_kw.update(last_msg_id=str(msg_id), last_msg_at=now_iso, last_msg_umo=target_umo)
                self._last_msg_reserved = (str(msg_id), bool(reserved))
            elif via_context:
                save_kw.update(last_msg_id="", last_msg_at="", last_msg_umo="")
                self._last_msg_reserved = None
        self._log_decision(reason, tier, target_umo, "unknown" if uncertain else "ok", text, drives)
        try:
            _src = "reminder" if str(reason) == "reminder" else (reason_src or "band")
            _dom, _top = self._dominant(drives)
            _qh = 0.0
            try:
                _lm = _parse(st.get("last_user_msg") or "")
                if _lm:
                    _qh = round((now_dt - _lm).total_seconds() / 3600, 2)
            except Exception:  # noqa: BLE001
                swallow("pulse_send._commit_send")
            self._log(
                ("unknown:%s" if uncertain else "sent:%s") % _src,
                drives,
                "[%s|%s=%.0f] %s" % (str(reason), _dom, _top, str(text)[:180]),
                meta={
                    "reason": str(reason), "src": _src, "quiet_h": _qh,
                    "delivery": "unknown" if uncertain else "confirmed",
                    "dom": _dom, "top": round(_top, 1),
                    "quota": self._quota(st), "noreply": self._noreply(st),
                    "boost": round(float(st.get("boost") or 0.0), 3),
                    "thr": self._last_thr_all,
                },
            )
        except Exception:  # noqa: BLE001
            self._log("unknown" if uncertain else "sent", drives, text)
        try:
            if CLOCK_RE.search(str(text)):
                save_kw["last_clock_at"] = now_dt.isoformat()
        except Exception:  # noqa: BLE001
            swallow("pulse_send._commit_send")
        key, amt = _RELIEF_MAP.get(reason, ("", 0.0))
        if key and not uncertain:
            drives = dict(drives)
            _base = float(DEFAULTS.get(key, {}).get("base", 0.0))
            _before = float(drives.get(key, 0.0))
            _target = max(_base, _before - amt)
            if _before - _target >= 0.5:
                drives[key] = self._clamp(_target)
                info("shape", what="relief", before=_before, after=float(drives[key]), base=_base, why=str(reason))
                self._log("relief", drives, "%s −%.1f（%s）" % (key, _before - _target, reason),
                          meta={"reason": reason, "before": round(_before, 2),
                                "after": round(float(drives[key]), 2), "base": _base})
            drives = self._balance(drives)
            save_kw["drives"] = json.dumps(drives)
        if not exempt or reserved:
            _now_day = now_dt.strftime("%Y-%m-%d")
            if isinstance(reserved, (tuple, list)) and len(reserved) >= 2 and reserved[0] and reserved[1]:
                _today1, _win = str(reserved[0]), str(reserved[1])
            else:
                _today1, _win = _now_day, _window()
            if not exempt:
                _cd = random.uniform(*COOLDOWN_RANGE.get(_win, (1.0, 3.0)))
                _new_na = (now_dt + timedelta(hours=_cd)).isoformat(timespec="seconds")

                def _keep_later_na(cur, _cand=_new_na):
                    _prev_na = str((cur or {}).get("next_allowed") or "")
                    _prev_dt = _parse(_prev_na)
                    _cand_dt = _parse(_cand)
                    if _prev_dt is not None and _cand_dt is not None:
                        return _prev_na if _prev_dt > _cand_dt else _cand
                    return _prev_na if _prev_na > _cand else _cand

                save_kw.update(
                    last_send=now_iso,
                    next_allowed=_keep_later_na,
                    last_reason=reason,
                )
            _acct_day = _now_day
            _acct_win = _win if _today1 == _now_day else _window(now_dt.hour)
            _slot = str(now_dt.hour // SLOT_HOURS)

            def _upd_quota(cur, _ad=_acct_day, _aw=_acct_win, _sl=_slot):
                _q = self._quota(cur)
                _q["date"] = _ad
                _q[_aw] = int(_q.get(_aw, 0)) + 1
                _slots = _q.get("slots") if isinstance(_q.get("slots"), dict) else {}
                _slots[_sl] = int(_slots.get(_sl, 0)) + 1
                _q["slots"] = _slots
                return json.dumps(_q, ensure_ascii=False)

            _sent_cnt = int(st.get("sent_count") or 0) if str(st.get("sent_day") or "")[:10] == _acct_day else 0
            if not uncertain and not exempt:
                _sent_cnt += 1
            save_kw.update(
                sent_day=_acct_day,
                sent_count=_sent_cnt,
                quota=_upd_quota,
            )
        if save_kw:
            self.save_fields(st, **save_kw)
        if not exempt and not uncertain:
            self._bump_slot(text, reason, st=st)
            if getattr(self, "_abandoned_hint_pending", 0.0):
                _ab_used = float(self._abandoned_hint_pending)
                self._abandoned_hint_pending = 0.0
                self._abandoned_hint_used = _ab_used
                _abshared.consume_intimate_abandoned(target_umo)

    async def _send(self, text, reason, drives, respect_quota=True, umo="", is_burst=False,
                    tier=None, reason_src=None, force=False):
        try:
            target_umo = str(umo or self._umo or "")
            _reserved = None
            _cur_tier = str(tier if tier is not None else (self._last_tier or "daily"))
            _cur_src = str(reason_src if reason_src is not None else self._last_reason_src)
            self._last_sent_text = ""
            if not target_umo:
                return False
            _exempt_slot, _ = exempt_flags(reason)
            _exempt = _exempt_slot
            _kind = self._umo_kind(target_umo)

            def _pre_send():
                st = self._load() or {}
                if not str(text or "").strip():
                    if _kind == "group":
                        info("skip", reason="group_blocked", gate="private_only", umo=target_umo)
                        return st, None, False
                    info("skip", reason="guard_empty", gate="reply_guard", umo=target_umo, reason_src=str(reason))
                    self._log_decision(reason, _cur_tier, target_umo, "guard_empty", text, drives)
                    return st, None, SEND_SUPPRESS
                _blocked, _meta, _bypasses, _stale = check_send_gates(
                    st,
                    now=_now(),
                    umo=target_umo,
                    umo_kind=_kind,
                    reason=str(reason or ""),
                    force=force,
                    is_burst=is_burst,
                    quota=self._quota(st),
                )
                if _stale:
                    self.save_fields(st, **_stale)
                for _bg, _bm in _bypasses:
                    info("bypass", gate=_bg, **_bm)
                if _blocked:
                    _log_kw = dict(_meta)
                    if _blocked == "min_interval":
                        _log_kw.update(skip_reason="min_interval", reason_src=str(reason), umo=target_umo)
                    info("skip", reason=_blocked, **_log_kw)
                    if _blocked != "group_blocked":
                        self._log_decision(reason, _cur_tier, target_umo, _blocked, text, drives)
                    return st, None, False
                _resv = None
                if respect_quota and not force:
                    _w0 = _window()
                    _lo0, _hi0 = self._quota_limits(st, _w0)
                    _resv = self._reserve_quota(_w0, _hi0)
                    if not _resv:
                        info("skip", reason="quota_full", gate="send_reserve", quota="%s>=%d" % (_w0, _hi0))
                        self._log_decision(reason, _cur_tier, target_umo, "quota_full", text, drives)
                        return st, None, False
                if is_monologue(text) and not _exempt and not force:
                    try:
                        _hist = json.loads(st.get("mono_hist") or "[]")
                    except ValueError:
                        _hist = []
                    if mono_window_blocked(_hist, True):
                        info("skip", reason="mono_ratio", gate="mono", win=len(_hist), window=10)
                        self._log_decision(reason, _cur_tier, target_umo, "mono_ratio", text, drives)
                        self._release_quota(_resv)
                        return st, None, False
                return st, _resv, None

            # 关停期 _run_db 返回 None 时直接 fail-closed 退出外发
            _pre = await self._run_db(_pre_send)
            if _pre is None:
                return SEND_FAIL
            st, _reserved, _early_ret = _pre
            if _early_ret is not None:
                return _early_ret
            _sent_ok = False
            _uncertain = False
            _in_flight = ""
            _msg_id = None
            _via_context = False
            _unknown_chan = ""
            def _record_send_fail():
                _fresh = self._load() or {}
                _brk = dict(_fresh)
                if note_fail(_brk, _now()):
                    warn("breaker", action="open", fails=FAIL_LIMIT, hours=PAUSE_HOURS)
                self.save_fields(
                    _fresh,
                    send_fail_n=int(_brk.get("send_fail_n") or 0),
                    send_pause_until=str(_brk.get("send_pause_until") or ""),
                )
                self._release_quota(_reserved)

            try:
                _in_flight = "napcat"
                _mid, _why = await self._send_via_napcat(text, target_umo)
                _in_flight = ""
                if _mid is not None:
                    _sent_ok = True
                    _msg_id = _mid
                    _actual = last_napcat_sent_text(_mid)
                    if _actual:
                        text = _actual
                    self._last_sent_text = text
                    info("send", via="napcat", mid=_mid, umo=target_umo, chars=len(text))
                elif _napcat_suppress(_why):
                    info("skip", reason="outgoing_suppress", gate="outgoing_text", why=_why, umo=target_umo)
                    def _on_nap_sup():
                        self._log_decision(reason, _cur_tier, target_umo, "outgoing_suppress", text, drives)
                        self._release_quota(_reserved)
                    await self._run_db(_on_nap_sup)
                    return SEND_SUPPRESS
                elif _napcat_not_ready(_why):
                    warn("send", via="napcat_not_ready", why=_why, umo=target_umo)
                    await self._run_db(self._release_quota, _reserved)
                    return SEND_FAIL
                elif _napcat_unknown(_why):
                    _uncertain = True
                    _sent_ok = True
                    _unknown_chan = "napcat"
                    self._last_sent_text = text
                    warn("send", via="napcat_unknown", why=_why, umo=target_umo)
                else:
                    warn("send", via="napcat", why=_why, umo=target_umo)
                    _same_onebot = any(k in str(target_umo) for k in ("FriendMessage", "GroupMessage", "aiocqhttp"))
                    _conn_dead = any(k in str(_why) for k in ("Cannot connect", "ConnectionRefused", "ClientConnectorError", "CircuitOpenError"))
                    if _same_onebot and _conn_dead:
                        await self._run_db(_record_send_fail)
                        return SEND_FAIL
                    _ctx_in_flight = False
                    try:
                        _fb_text = outgoing_text(str(text), umo_kind=_kind, umo=target_umo)
                        _in_flight = "context"
                        _ctx_in_flight = True
                        await self.context.send_message(target_umo, MessageChain([Plain(_fb_text)]))
                        _sent_ok = True
                        _via_context = True
                        _in_flight = ""
                        _ctx_in_flight = False
                        text = _fb_text
                        self._last_sent_text = text
                        info("send", via="context_fallback", umo=target_umo, chars=len(text))
                    except Exception as _e2:  # noqa: BLE001
                        _in_flight = ""
                        _okind2 = _outgoing_err_kind(_e2)
                        if _sent_ok:
                            exc("_send.context_bookkeeping", _e2)
                        elif _okind2 == "suppress":
                            info("skip", reason="outgoing_suppress", gate="outgoing_text",
                                 why=str(_e2)[:120], umo=target_umo)
                            def _on_ctx_sup():
                                self._log_decision(reason, _cur_tier, target_umo, "outgoing_suppress", text, drives)
                                self._release_quota(_reserved)
                            await self._run_db(_on_ctx_sup)
                            return SEND_SUPPRESS
                        elif _okind2 == "not_ready":
                            warn("send", via="context_not_ready", why=str(_e2)[:120], umo=target_umo)
                            await self._run_db(self._release_quota, _reserved)
                            return SEND_FAIL
                        elif _ctx_in_flight and _is_ctx_in_flight_unknown(_e2):
                            _uncertain = True
                            _sent_ok = True
                            _unknown_chan = "context"
                            self._last_sent_text = text
                            warn("send", via="context_unknown", err=type(_e2).__name__, umo=target_umo)
                        else:
                            warn("send", via="context_fallback", err=type(_e2).__name__,
                                 msg=str(_e2)[:120], umo=target_umo)
                            await self._run_db(_record_send_fail)
                            return SEND_FAIL

                _eff_reserved = _reserved

                def _post_send():
                    if _uncertain and _unknown_chan and str(reason) != "reminder":
                        self._add_unknown(str(reason), target_umo, text, _unknown_chan, reserved=_eff_reserved)
                    self._commit_send(
                        st, text, reason, drives, target_umo,
                        tier=_cur_tier, reason_src=_cur_src,
                        exempt=_exempt, reserved=_eff_reserved,
                        uncertain=_uncertain, msg_id=_msg_id, via_context=_via_context,
                    )

                await asyncio.shield(self._run_db(_post_send, _allow_closing=True))
                if not _uncertain:
                    try:
                        await asyncio.to_thread(
                            archive_direct, target_umo, "assistant", str(text),
                            receipt=str(_msg_id) if _msg_id is not None else "",
                            src="ab-pulse-direct" if _msg_id is not None else "ab-pulse-fallback",
                        )
                    except Exception as _e_ar:  # noqa: BLE001
                        exc("_send.archive", _e_ar)
                if not _exempt and not _uncertain:
                    await self._remember(text, st=st)
                return SEND_UNKNOWN if _uncertain else SEND_OK
            except asyncio.CancelledError:
                if not _sent_ok:
                    if _in_flight:
                        warn("send", via="%s_cancelled" % _in_flight, umo=target_umo)
                        _cancel_reserved = _reserved
                        def _on_cancel():
                            if str(reason) != "reminder":
                                self._add_unknown(str(reason), target_umo, text, _in_flight, reserved=_cancel_reserved)
                            self._commit_send(
                                st, text, reason, drives, target_umo,
                                tier=_cur_tier, reason_src=_cur_src,
                                exempt=_exempt, reserved=_cancel_reserved,
                                uncertain=True,
                            )
                        await asyncio.shield(self._run_db(_on_cancel, _allow_closing=True))
                    else:
                        await asyncio.shield(self._run_db(self._release_quota, _reserved, _allow_closing=True))
                raise
            except Exception as e:  # noqa: BLE001
                if _sent_ok:
                    exc("_send.bookkeeping", e)
                    return SEND_UNKNOWN if _uncertain else SEND_OK
                exc("_send", e)
                await self._run_db(self._release_quota, _reserved)
                return SEND_FAIL
        finally:
            self._abandoned_hint_pending = 0.0
