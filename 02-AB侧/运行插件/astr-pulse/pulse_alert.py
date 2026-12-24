# pulse_alert.py —— 静默 except 的留痕闸(B-S3):同一 key 每天至多一条
# 做什么:给「可吞」的异常补一行日志，但按 key 每天限流——5 秒拍路径一天 53.6 万行的事故不许重演
# 入口:note(key, event, level="warn", **kv) -> bool(True＝本条真的写出去了)
# 判据:python3 -m compileall -q astr-pulse；同一 key 连调 N 次只出 1 行，跨 key 各出 1 行
# 变更:2026-12-02(Gemini 4 Neon): _today 改用 abshared.now_bj() 统一东八区
# 踩过:限流计数只在进程内——重启会重置，这是有意的(重启本身就是一次需要看见的事件)
# 不变:不吞掉原异常、不改调用方返回值；写日志失败也静默(日志不许挡业务)
from .abshared import now_bj
from .pluginlog import info, warn

_SEEN = {}
_LAST_PRUNE_DAY = ""


def _today():
    return now_bj().strftime("%Y-%m-%d")


def note(key, event, level="warn", **kv):
    """同一 key 每天至多写一行；返回是否写出"""
    global _LAST_PRUNE_DAY
    day = _today()
    if day != _LAST_PRUNE_DAY:
        for k in [k for k, v in _SEEN.items() if not v or v[0] != day]:
            _SEEN.pop(k, None)
        _LAST_PRUNE_DAY = day
    slot = _SEEN.get(key)
    if slot and slot[0] == day:
        _SEEN[key] = (day, slot[1] + 1)
        return False
    if len(_SEEN) >= 256:
        for k in [k for k, v in _SEEN.items() if not v or v[0] != day]:
            _SEEN.pop(k, None)
        while len(_SEEN) >= 256:
            _SEEN.pop(next(iter(_SEEN)), None)
    prev = slot[1] if slot else 0
    _SEEN[key] = (day, 1)
    fn = info if level == "info" else warn
    try:
        fn(event, src="alert", key=key, prev_day_n=prev, **kv)
    except Exception:  # 留痕本身失败不许挡业务
        return False
    return True
