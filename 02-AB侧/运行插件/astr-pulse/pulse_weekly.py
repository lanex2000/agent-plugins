# pulse_weekly.py —— 一周整理:只读 core 的归档库，把最近七天你说过的话拣出来
# 做什么:build_weekly 查 AB存档的 messages 表(只读)，weekly_tick 每周跑一次并落 weekly_state.json
# 入口:ARCHIVE_DB / WEEKLY_STATE_PATH / build_weekly / weekly_tick
# 判据:python3 -m compileall -q astr-pulse；只读归档库建周报且不写归档库
# 变更:2026-12-02(Gemini 4 Neon): 改用 abshared.now_bj() 与动态 abshared.archive_db_path()
# 踩过:归档库归 core，只开只读连接(uri mode=ro)；默认读写连接会跟 core 抢锁
# 依赖:abshared(archive_db_path/now_bj)/pulse_rules(DATA_DIR)/pulse_exports(emit)；标准库 sqlite3/os/time/urllib.parse/datetime
# 被谁用:main(/pulse week 手动调用，已停 15s 周期写盘)；结果落 weekly_state.json,当前无下游消费者,主动发由上游做；P6 前须确认上游读它,否则只保留 /pulse week 手动入口
# 不许做:不写归档库、不改 core、不发消息(发由上游做)
import os
import sqlite3
import time
import urllib.parse
from datetime import timedelta

from .abshared import archive_db_path as _ab_archive_db_path, now_bj
from .pulse_rules import DATA_DIR
from .pulse_exports import emit


# === 路径与周报常量 ===
def _archive_db_path():
    """归档库：动态委托 abshared.archive_db_path()，避免环境变量变化后路径漂移。"""
    return _ab_archive_db_path()


ARCHIVE_DB = _archive_db_path()

# ⚠ 未接上游:这份 json 目前只写不读(no consumer)，P6 定接或删
WEEKLY_STATE_PATH = os.path.join(DATA_DIR, "weekly_state.json")

WEEKLY_DAYS = 7

WEEKLY_MIN_LINES = 3


# === 只读库连接 ===
def _conn_ro(path):
    """只读连接：core 随时在写这张库，读写模式会抢锁。"""
    # 只读 SQLite file: URI 路径转义
    return sqlite3.connect(
        "file:%s?mode=ro" % urllib.parse.quote(str(path).replace("\\", "/"), safe="/:"),
        uri=True, timeout=1.0,
    )


# === 周报构建与文案 ===
def build_weekly(db_path=None, days=WEEKLY_DAYS, now=None, umo=""):
    """取最近 days 天「你说过」的正文；传 umo 时只读该会话，避免跨私聊泄露。"""
    path = str(db_path or _archive_db_path())
    if not os.path.exists(path):
        return []
    now = now or now_bj()
    cutoff = (now - timedelta(days=int(days))).strftime("%Y-%m-%d %H:%M:%S")
    sql = ("select text from messages where role = 'user' and text is not null "
           "and ts >= ?" + (" and umo = ?" if umo else "") + " order by ts desc limit 400")
    args = (cutoff, str(umo)) if umo else (cutoff,)
    c = _conn_ro(path)
    try:
        rows = c.execute(sql, args).fetchall()
    finally:
        # with 只提交/回滚事务、不关闭连接；这里显式关，别把文件句柄留给 GC
        c.close()
    out, seen = [], set()
    for (text,) in rows:
        s = " ".join(str(text or "").split())
        if len(s) < 2 or s in seen:
            continue
        seen.add(s)
        out.append(s)
    return out


def weekly_text(lines):
    """把行列表拼成一段话；不够三条就说不够，别硬凑。"""
    if len(lines) < WEEKLY_MIN_LINES:
        return ""
    body = "；".join(lines[:7])
    return "这周你说过这些：" + body


# === 周期触发调度 ===
_EMPTY_RETRY_COOLDOWN_S = 1800.0
_empty_retry_at: dict[str, float] = {}


def weekly_tick(pulse):
    """每周跑一次：仅在存在非空私聊 _umo_private 时执行，emit 成功后落 weekly_key；空结果冷却 30 分钟防空转。"""
    umo = str(getattr(pulse, "_umo_private", "") or "").strip()
    if not umo:
        return False
    st = pulse._load() or {}
    key = now_bj().strftime("%G-W%V")
    if str(st.get("weekly_key") or "") == key:
        return False
    now_m = time.monotonic()
    retry_key = f"{umo}|{key}"
    last_empty = _empty_retry_at.get(retry_key)
    if last_empty is not None and (now_m - last_empty) < _EMPTY_RETRY_COOLDOWN_S:
        return False
    lines = build_weekly(umo=umo)
    text = weekly_text(lines)
    if not text:
        for _rk in [k for k, ts in _empty_retry_at.items() if (now_m - ts) >= _EMPTY_RETRY_COOLDOWN_S]:
            _empty_retry_at.pop(_rk, None)
        if len(_empty_retry_at) >= 64:
            _oldest = min(_empty_retry_at, key=_empty_retry_at.get)
            _empty_retry_at.pop(_oldest, None)
        _empty_retry_at[retry_key] = now_m
        return False
    _empty_retry_at.pop(retry_key, None)
    emit("weekly", {"text": text, "lines": lines[:7], "week": key}, WEEKLY_STATE_PATH)
    return bool(pulse.save_fields(st, weekly_key=key))
