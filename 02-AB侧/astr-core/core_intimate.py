# -*- coding: utf-8 -*-
# 做什么:亲密段状态三态持久化——intimate(点亮续窗)/afterglow(熄灯后余韵25分)/off；出口据此决定粗话放不放行
# 入口:sess_key(event)/apply_classified(key,new_phase,new_role)/phase(key)/active(key)/role(key)/consume_abandoned(key)/flush_sync()
# 判据:compile OK；apply_classified 正确切换三态与角色锁；静音超时直转 off 并记 abandoned；重启后状态仍在
# 变更:2026-12-22(Gemini 4 Neon): 移除已下岗的 mark() 与全部正则/词表启发式，完全交由 core_intent.py 单次语义分类驱动
# 变更:2026-12-22(Gemini 4 Neon): 修 off 误清 abandoned 死链、损坏 JSON 重复读盘、删死字段 quiet_turns/glow_turns、抽单一 _expire_rec
# 变更:2026-12-25(Gemini 4 Neon): apply_classified 禁止 off 直接跃迁至 afterglow(仅允许从 intimate/afterglow 进入或延续)，杜绝余韵永动死循环
# 变更:2026-12-26(Gemini 4 Neon): 引入显式转移白名单 _ALLOWED_TRANSITIONS、余韵 15 分/4 轮双顶与只读 snapshot()，为状态机减法重构铺轨
# 依赖:标准库 atexit/contextlib/json/os/threading/time/uuid
# 被谁用:core_intent(入站写入三态)、core_guard(出口取状态与会话键)、core_inject(段内注入亲密块)
# 不许做:不写库、不发消息、不判业务对错；仅落本地 intimate_state.json
import atexit
import contextlib
import json
import os
import sys
import threading
import time
import uuid

from .abshared import replace_retry

# === 窗口常量与持久化状态 ===
_WIN = 20 * 60                  # 点亮后二十分钟内仍算在段内：段里那句「嗯」不该熄灯
_AFTERGLOW_WIN = 15 * 60        # 熄灯后转余韵15分钟（配轮次硬顶防长驻，后续切两态可直接置0下线）
_AFTERGLOW_MAX_TURNS = 4        # 余韵最多持续 4 轮，超出自动自然收口回 off
_ABANDON_WIN = 6 * 3600         # 亲密中途静音断联标记，供 45m 后主动搭话带轻埋怨/不满(6h 有效)
_ALLOWED_TRANSITIONS = {
    "off": ("off", "intimate"),
    "intimate": ("intimate", "afterglow", "off"),
    "afterglow": ("afterglow", "intimate", "off"),
}
_ACTIVE_FIELDS = ("state", "start", "role")
_GLOW_FIELDS = ("afterglow", "glow_turns")
_STATE_PATH = os.environ.get("AST_CORE_INTIMATE_STATE") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "intimate_state.json")
_PERSIST_FIELDS = (
    ("state", float),
    ("start", float),
    ("afterglow", float),
    ("glow_turns", int),
    ("abandoned", float),
    ("role", str),
)
# 单状态 dict: 会话键 -> {"state": exp, "start": ts, "afterglow": exp, "glow_turns": n, "abandoned": exp, "role": "dom"|"default"}
_sessions: dict[str, dict] = {}
_loaded = False
_STATE_LOCK = threading.RLock()
_SAVE_COND = threading.Condition(_STATE_LOCK)
_SAVE_DEBOUNCE_S = 0.08
_save_seq = 0
_written_seq = 0
_flush_req = False
_stop_writer = False
_writer_thread: threading.Thread | None = None


def _expire_rec(rec: dict, key: str, now: float, stamp_abandoned: bool = True) -> bool:
    """统一清理单条记录的过期字段与孤儿字段；静音超时按需补写 abandoned，返回是否新写入 abandoned"""
    changed = False
    exp = rec.get("state")
    if exp is not None and exp <= now:
        if (
            stamp_abandoned
            and not key.startswith("anon:")
            and now - exp <= _ABANDON_WIN
            and rec.get("abandoned", 0) <= now
        ):
            rec["abandoned"] = exp + _ABANDON_WIN
            changed = True
        rec.pop("state", None)
        rec.pop("start", None)
        rec.pop("role", None)
    if "state" not in rec:
        rec.pop("start", None)
        rec.pop("role", None)
    if rec.get("afterglow", 0) <= now:
        rec.pop("afterglow", None)
        rec.pop("glow_turns", None)
    if rec.get("abandoned", 0) <= now:
        rec.pop("abandoned", None)
    return changed


def _load() -> None:
    """进程首访从盘恢复未过期三态(兼容列式主格式与旧版行式；损坏按空表启动并置 _loaded 防止重复读盘)"""
    global _loaded
    if _loaded:
        return
    try:
        with open(_STATE_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except FileNotFoundError:
        _loaded = True
        return
    except (OSError, ValueError) as e:
        try:
            from .pluginlog import warn
            warn("intimate_state", where="load", err=f"{type(e).__name__}: {e}")
        except Exception as _log_e:  # noqa: BLE001
            sys.stderr.write(f"[core_intimate] load warn failed: {type(_log_e).__name__}: {_log_e}\n")
        _loaded = True
        return
    _loaded = True
    if not isinstance(raw, dict):
        return
    now = time.time()
    _field_types = dict(_PERSIST_FIELDS)
    _is_field_major = any(
        isinstance(raw.get(fld), dict) for fld in _field_types
    )
    if _is_field_major:
        by_key: dict[str, dict] = {}
        for fld, typ in _PERSIST_FIELDS:
            bucket = raw.get(fld)
            if not isinstance(bucket, dict):
                continue
            for k, v in bucket.items():
                if not isinstance(k, str) or k.startswith("anon:") or v is None:
                    continue
                try:
                    by_key.setdefault(k, {})[fld] = typ(v)
                except (TypeError, ValueError):
                    continue
    else:
        by_key = {}
        for k, rec in raw.items():
            if not isinstance(k, str) or k.startswith("anon:") or not isinstance(rec, dict):
                continue
            cleaned = {}
            for fld, typ in _PERSIST_FIELDS:
                v = rec.get(fld)
                if v is None:
                    continue
                try:
                    cleaned[fld] = typ(v)
                except (TypeError, ValueError):
                    continue
            if cleaned:
                by_key[k] = cleaned
    for k, cleaned in by_key.items():
        _expire_rec(cleaned, k, now, stamp_abandoned=False)
        if cleaned:
            _sessions[k] = cleaned


def _prune_locked(now: float) -> None:
    """落盘前清脏键:静音超时直转 off 并记 abandoned(不补 afterglow)，清孤儿 start/role 与 anon"""
    for k, rec in list(_sessions.items()):
        if k.startswith("anon:"):
            _sessions.pop(k, None)
            continue
        _expire_rec(rec, k, now, stamp_abandoned=True)
        if not rec:
            _sessions.pop(k, None)


def _write_payload(path: str, payload: dict) -> bool:
    """原子落盘:唯一临时文件+原子替换；写失败记 warn 并清理临时文件，不拦消息链"""
    tmp = ""
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        replace_retry(tmp, path)
        return True
    except OSError as e:
        try:
            from .pluginlog import warn
            warn("intimate_state", where="save", err=f"{type(e).__name__}: {e}")
        except Exception as _log_e:  # noqa: BLE001
            sys.stderr.write(f"[core_intimate] save warn failed: {type(_log_e).__name__}: {_log_e}\n")
        if tmp:
            with contextlib.suppress(OSError):
                os.remove(tmp)
        return False


def _writer_loop() -> None:
    """后台异步去抖落盘线程:合并高频状态变动，仅落最新快照"""
    global _written_seq, _flush_req
    while True:
        with _SAVE_COND:
            while _written_seq == _save_seq and not _stop_writer:
                _SAVE_COND.wait()
            if _stop_writer and _written_seq == _save_seq:
                return
            if not _flush_req and not _stop_writer:
                _SAVE_COND.wait(timeout=_SAVE_DEBOUNCE_S)
            if _stop_writer and _written_seq == _save_seq:
                return
            seq = _save_seq
            _prune_locked(time.time())
            # 保持列式持久化 schema（{"abandoned": {key: exp}, ...}），与 pulse_compose.py 跨插件读取对齐
            payload: dict[str, dict] = {}
            for fld, _ in _PERSIST_FIELDS:
                bucket = {k: rec[fld] for k, rec in _sessions.items() if fld in rec}
                if bucket:
                    payload[fld] = bucket
            path = _STATE_PATH
        ok = _write_payload(path, payload)
        with _SAVE_COND:
            if ok and seq > _written_seq:
                _written_seq = seq
            if _written_seq == _save_seq or not ok:
                _flush_req = False
                _SAVE_COND.notify_all()
            if not ok:
                if _stop_writer:
                    return
                _SAVE_COND.wait(timeout=_SAVE_DEBOUNCE_S)


def _ensure_writer_locked() -> None:
    global _writer_thread, _stop_writer
    if _writer_thread is None or not _writer_thread.is_alive():
        _stop_writer = False
        _writer_thread = threading.Thread(target=_writer_loop, name="intimate-state-writer", daemon=True)
        _writer_thread.start()


def _save() -> None:
    """标记脏状态并唤醒后台落盘线程(非阻塞)；不阻塞事件循环。"""
    global _save_seq
    with _SAVE_COND:
        _prune_locked(time.time())
        _save_seq += 1
        _ensure_writer_locked()
        _SAVE_COND.notify_all()


def flush_sync(timeout: float = 2.0) -> None:
    """同步刷盘:等待挂起写盘完成(atexit 与测试收口用)。"""
    global _flush_req
    deadline = time.monotonic() + max(0.05, float(timeout))
    with _SAVE_COND:
        if _written_seq == _save_seq:
            return
        _flush_req = True
        _ensure_writer_locked()
        _SAVE_COND.notify_all()
        while _written_seq < _save_seq:
            remain = deadline - time.monotonic()
            if remain <= 0:
                break
            _SAVE_COND.wait(timeout=remain)


def stop_sync(timeout: float = 2.0) -> None:
    """优雅停止后台落盘线程:置位退出标志、唤醒并 join"""
    global _stop_writer, _flush_req, _writer_thread
    with _SAVE_COND:
        _stop_writer = True
        _flush_req = True
        th = _writer_thread
        _SAVE_COND.notify_all()
    if th is not None and th.is_alive() and th is not threading.current_thread():
        th.join(timeout=max(0.05, float(timeout)))
    with _SAVE_COND:
        if _writer_thread is th and (th is None or not th.is_alive()):
            _writer_thread = None


atexit.register(flush_sync)


# === 会话键与三态读写 ===
def sess_key(event) -> str:
    """会话键：与出口闸同一把，umo 取不到退 session_id。"""
    for attr in ("unified_msg_origin", "session_id"):
        v = getattr(event, attr, None)
        if v:
            return str(v)
    return "anon:%d" % id(event)


def _clear_fields(rec: dict, fields) -> None:
    for fld in fields:
        rec.pop(fld, None)


def apply_classified(key: str, new_phase: str, new_role: str = "default") -> str:
    """由语义分类器直接写入三态(intimate/afterglow/off)与角色锁，返回切换前旧态"""
    now = time.time()
    target = new_phase if new_phase in ("intimate", "afterglow", "off") else "off"
    role_val = "dom" if new_role == "dom" else "default"
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        abandoned_stamped = False
        if rec is not None:
            abandoned_stamped = _expire_rec(rec, key, now, stamp_abandoned=True)
            if not rec:
                _sessions.pop(key, None)
                rec = None
        if rec and rec.get("state", 0) > now:
            old_phase = "intimate"
        elif rec and rec.get("afterglow", 0) > now:
            old_phase = "afterglow"
        else:
            old_phase = "off"
        if target not in _ALLOWED_TRANSITIONS.get(old_phase, ("off",)):
            target = "off"
        if target == "afterglow":
            next_glow = (int(rec.get("glow_turns", 0)) + 1) if (rec and old_phase == "afterglow") else 1
            if _AFTERGLOW_MAX_TURNS <= 0 or next_glow > _AFTERGLOW_MAX_TURNS:
                target = "off"
        if target == "intimate":
            if rec is None:
                rec = {}
                _sessions[key] = rec
            if "start" not in rec or old_phase != "intimate":
                rec["start"] = now
            rec["state"] = now + _WIN
            rec["role"] = role_val
            _clear_fields(rec, (*_GLOW_FIELDS, "abandoned"))
            _save()
        elif target == "afterglow":
            if rec is None:
                rec = {}
                _sessions[key] = rec
            prev_glow = int(rec.get("glow_turns", 0)) if old_phase == "afterglow" else 0
            _clear_fields(rec, (*_ACTIVE_FIELDS, "abandoned"))
            rec["afterglow"] = now + _AFTERGLOW_WIN
            rec["glow_turns"] = prev_glow + 1
            _save()
        else:
            # 切 off 时保留未消费的 abandoned 标记，供后续 consume_abandoned 一次性衔接
            dirty = abandoned_stamped
            if rec is not None:
                before = set(rec.keys())
                _clear_fields(rec, (*_ACTIVE_FIELDS, *_GLOW_FIELDS))
                if set(rec.keys()) != before:
                    dirty = True
                if not rec:
                    _sessions.pop(key, None)
            if dirty:
                _save()
        return old_phase


def phase(key: str) -> str:
    """三态:intimate / afterglow / off；静音超时不再补转余韵，直接退 off 并写 abandoned"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if not rec:
            return "off"
        if _expire_rec(rec, key, now, stamp_abandoned=True):
            _save()
        if not rec:
            _sessions.pop(key, None)
            return "off"
        if rec.get("state", 0) > now:
            return "intimate"
        if rec.get("afterglow", 0) > now:
            return "afterglow"
        return "off"


def role(key: str) -> str:
    """返回亲密段角色锁('dom' 或 'default')；非亲密段恒返回 'default'"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if not rec:
            return "default"
        if _expire_rec(rec, key, now, stamp_abandoned=True):
            _save()
        if not rec:
            _sessions.pop(key, None)
            return "default"
        if rec.get("state", 0) > now:
            return rec.get("role", "default")
        return "default"


def consume_abandoned(key: str) -> bool:
    """一次性消费静音断联标记：若未过期则弹出并立即落盘返回 True"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if rec and rec.get("abandoned", 0) > now:
            rec.pop("abandoned", None)
            if not rec:
                _sessions.pop(key, None)
            _save()
            return True
        return False


def active(key: str) -> bool:
    """该会话此刻是否在亲密段内(余韵不算，粗话不放行)"""
    return phase(key) == "intimate"


def snapshot(key: str) -> dict:
    """返回当前会话只读状态快照（供分类器与后续状态机减法重构统一消费）。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if rec and _expire_rec(rec, key, now, stamp_abandoned=True):
            _save()
        if rec is not None and not rec:
            _sessions.pop(key, None)
            rec = None
        if rec and rec.get("state", 0) > now:
            cur_phase = "intimate"
            cur_role = rec.get("role", "default")
            glow_turns = 0
        elif rec and rec.get("afterglow", 0) > now:
            cur_phase = "afterglow"
            cur_role = "default"
            glow_turns = int(rec.get("glow_turns", 0))
        else:
            cur_phase = "off"
            cur_role = "default"
            glow_turns = 0
        return {
            "phase": cur_phase,
            "role": cur_role,
            "in_intimate": cur_phase == "intimate",
            "glow_turns": glow_turns,
            "glow_max_turns": _AFTERGLOW_MAX_TURNS,
        }
