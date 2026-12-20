# pulse_exports.py —— 心情与「此刻」的出口:给上游一份只读快照，另留一个回调位
# 做什么:publish_mood 把五档心情、到期时刻与此刻块写进 data/mood_state.json，并叫一遍已注册回调
# 入口:MOOD_STATE_PATH / register_sink(fn) / publish_mood(tier, hint, until, drives)
# 判据:调用后 data/mood_state.json 可 json.load，键含 tier/until/updated_at/drives
# 变更:2026-12-02(Gemini 4 Neon): 改用 abshared.now_bj() 与唯一 .tmp 原子替换
# 踩过:写文件走临时件再 os.replace，别就地覆盖——读方可能正好在读半截
# 依赖:标准库 json/os/uuid；abshared(now_bj/swallow)；pulse_rules(DATA_DIR)
# 被谁用:pulse_hooks(算完心情发一次)；当前无下游消费者:mood_state.json 与 register_sink 待上游接,P6 定接或删
# 不许做:不写库、不发消息、不改 st
import json
import os
import uuid

from .abshared import now_bj, swallow
from .pulse_rules import DATA_DIR

# ⚠ 未接上游:这份 json 目前只写不读(no consumer)，P6 定接或删
# === 状态路径与接收器 ===
MOOD_STATE_PATH = os.path.join(DATA_DIR, "mood_state.json")

_SINKS = []


def register_sink(fn):
    """注册一个出口回调（fn(payload: dict)）；同一个函数重复注册只留一份。

    ⚠ 未接上游：全仓目前没有调用方（no sink），P6 定接或删
    """
    if not callable(fn):
        return False
    if fn not in _SINKS:
        _SINKS.append(fn)
    return True


# === 事件分发出口 ===
def emit(kind, payload, path):
    """把一份载荷写到 path（临时件再 os.replace）并叫一遍回调；返回写下的载荷。"""
    out = dict(payload or {})
    out["kind"] = str(kind or "")
    out["updated_at"] = now_bj().strftime("%Y-%m-%dT%H:%M:%S")
    os.makedirs(os.path.dirname(os.path.abspath(path)) or DATA_DIR, exist_ok=True)
    tmp = "%s.tmp.%d.%s" % (path, os.getpid(), uuid.uuid4().hex[:8])
    try:
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(out, fp, ensure_ascii=False)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                swallow("pulse_exports.emit.tmp_cleanup")
        raise
    for fn in list(_SINKS):
        try:
            fn(dict(out))
        except Exception:  # noqa: BLE001
            swallow("pulse_exports.emit.sink")
    return out


# 缓存上次写入的 (path, mood, until)，未变化时跳过冗余 mood_state.json fsync
# === 情绪状态发布 ===
_LAST_MOOD_KEY = None
_LAST_MOOD_OUT = None


def publish_mood(tier, hint="", until="", drives=None):
    """写心情快照并叫回调；返回写下的 payload（写失败抛给调用方，不吞）。"""
    global _LAST_MOOD_KEY, _LAST_MOOD_OUT
    t = str(tier or "")
    u = str(until or "")
    key = (MOOD_STATE_PATH, t, u)
    if _LAST_MOOD_KEY == key and _LAST_MOOD_OUT is not None and os.path.exists(MOOD_STATE_PATH):
        return dict(_LAST_MOOD_OUT)
    out = emit("mood", {"tier": t, "hint": str(hint or ""),
                        "until": u, "drives": dict(drives or {})},
               MOOD_STATE_PATH)
    _LAST_MOOD_KEY = key
    _LAST_MOOD_OUT = dict(out)
    return out
