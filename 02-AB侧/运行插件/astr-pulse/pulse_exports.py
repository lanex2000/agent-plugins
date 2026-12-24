# pulse_exports.py —— 心情与「此刻」的出口:内存构建只读快照并通知已注册回调（mood_state.json 无消费者已停写盘）
# 做什么:publish_mood 组装五档心情、到期时刻与此刻块并叫一遍已注册回调；emit 保留供显式快照导出
# 入口:MOOD_STATE_PATH / register_sink(fn) / emit(kind, payload, path) / publish_mood(tier, hint, until, drives)
# 判据:publish_mood 返回含 kind/tier/until/updated_at/drives 的 dict 并触发已注册回调，不触发无意义写盘
# 变更:2026-12-02(Gemini 4 Neon): 改用 abshared.now_bj() 与唯一 .tmp 原子替换；2026-12-23: 停写无消费者的 mood_state.json
# 依赖:标准库 json/os/uuid；abshared(now_bj/swallow)；pulse_rules(DATA_DIR)
# 被谁用:pulse_hooks(算完心情通知回调)
# 不许做:不写库、不发消息、不改 st
import json
import os
import time
import uuid

from .abshared import now_bj, swallow
from .pulse_rules import DATA_DIR

# === 状态路径与接收器 ===
MOOD_STATE_PATH = os.path.join(DATA_DIR, "mood_state.json")

_SINKS = []


def register_sink(fn):
    """注册一个出口回调（fn(payload: dict)）；同一个函数重复注册只留一份"""
    if not callable(fn):
        return False
    if fn not in _SINKS:
        _SINKS.append(fn)
    return True


def unregister_sink(fn):
    """注销已注册的出口回调；存在并移除时返回 True"""
    if fn in _SINKS:
        _SINKS.remove(fn)
        return True
    return False


# === 事件分发出口 ===
def emit(kind, payload, path):
    """把一份载荷写到 path（临时件再 os.replace）并叫一遍回调；返回写下的载荷"""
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
        for attempt in range(4):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if attempt >= 3:
                    raise
                time.sleep(0.02 * (attempt + 1))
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


# === 情绪状态发布 ===
def publish_mood(tier, hint="", until="", drives=None):
    """返回心情快照并通知已注册回调（mood_state.json 无下游消费者，已停写盘）"""
    out = {
        "kind": "mood",
        "tier": str(tier or ""),
        "hint": str(hint or ""),
        "until": str(until or ""),
        "drives": dict(drives or {}),
        "updated_at": now_bj().strftime("%Y-%m-%dT%H:%M:%S"),
    }
    for fn in list(_SINKS):
        try:
            fn(dict(out))
        except Exception:  # noqa: BLE001
            swallow("pulse_exports.publish_mood.sink")
    return out
