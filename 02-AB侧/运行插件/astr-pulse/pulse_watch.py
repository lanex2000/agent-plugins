# pulse_watch.py —— 掉线看护:读 NapCat 日志尾，记「刚才掉线过」，下一轮注入提示(P6)
# 做什么:读 NapCat 日志尾认出掉线时刻、写本目录 data/offline.json、30 分钟内给一行注入提示
# 入口:scan_offline tail_lines note_offline offline_hint(自检:py -3 pulse_watch.py --self-test)
# 判据:py -3 pulse_watch.py --self-test → 造 3 行日志能认出离线时刻、状态往返一致、提示文本含「掉线」
# 变更:2026-10-29(P6，AB 聊天问题修复):10:58:44「收到重启 Bot 请求」→ 离线 4 秒丢一条消息，会话里毫无提示
# 变更:2026-11-27(E组) last_offline_at 改从日志行头解析，不再写「发现时间」
# 变更:2026-12-02(Gemini 4 Neon): note_offline 改为唯一 .tmp 原子写盘，offline_hint 修复 naive 时间比较
# 踩过:本件要能单文件跑自检，包上下文缺失时 from .pulse_alert import note 会失败——已 try/except 退化为空函数
# 依赖:仅标准库 json/os/time/datetime；被谁用:main.py 的 inject_mood(读 state → 注入一行)
# 不许做:不重启任何进程、不写 pulse.db(状态落本目录 data/offline.json)、不删件、不联网
#         加轻量看护:每次请求顺手读日志尾 200 行，命中离线标记就记时刻；30 分钟内再问就注入一句「刚掉线过」
"""掉线看护（只读日志、只写本目录状态文件）。"""

import json
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone

try:  # 单文件自检（py -3 pulse_watch.py --self-test）时没有包上下文
    from .pulse_alert import note
except ImportError:  # pragma: no cover
    def note(*_a, **_k):
        return False

TZ = timezone(timedelta(hours=8))
TAIL_N = 200              # count：每次只看日志尾这么多行（够覆盖一次重启）
HINT_WINDOW_MIN = 30      # minutes：掉线后这么多分钟内继续提示
STATE_NAME = "offline.json"

# 2026-12-06(Neon P1): 对话热路径每轮都读日志尾 64KB, 改成按 (路径, mtime, size) 缓存 20 秒;
# 日志没动就不重复读盘, 只做两次 stat
SCAN_CACHE_S = 20.0
_SCAN_CACHE = {"at": 0.0, "key": None, "line": ""}

# NapCat 的掉线标记(不同版本措辞不同，宁可多认几种；只用于「记一笔」，不据此做破坏性动作)
# 2026-10-29(女仆长口径):离线行「账号状态变更为离线」，重连行「正在快速登录」——两种都算「掉过线」
OFF_MARKS = ("账号状态变更为离线", "账号状态变为离线", "状态变更为离线", "账号已离线", "掉线重连", "正在快速登录")


_NOW_OVERRIDE = None   # 探针/仿真用：设成可调用或 datetime 即可打假钟；单文件跑仍走真钟


def _now():
    """当前时间：默认 datetime.now(TZ)；_NOW_OVERRIDE 非空时取它（本件不 import pulse_text，保单文件自检）。"""
    if _NOW_OVERRIDE is not None:
        return _NOW_OVERRIDE() if callable(_NOW_OVERRIDE) else _NOW_OVERRIDE
    return datetime.now(TZ)


def data_dir() -> str:
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")


def state_path() -> str:
    return os.path.join(data_dir(), STATE_NAME)


_BOT_LOG_DIR = r"C:\ProgramData\NapCatQQ Desktop\logs\bots\bots"
_BOT_ID = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
DEFAULT_LOG = os.path.join(_BOT_LOG_DIR, "%s.log" % _BOT_ID) if _BOT_ID else ""


def log_candidates():
    """候选日志路径：环境变量 AB_NAPCAT_LOG 优先 → 按 BOT_ID 推导默认日志。"""
    out, seen = [], set()
    env_p = os.environ.get("AB_NAPCAT_LOG", "").strip()
    bid = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
    derived = os.path.join(_BOT_LOG_DIR, "%s.log" % bid) if bid else DEFAULT_LOG
    for p in (env_p, derived):
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out

def tail_lines(path: str, n: int = TAIL_N):
    """读文件尾 n 行（容错编码）。文件不在就回空表。"""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            back = min(size, 64 * 1024)
            fh.seek(size - back)
            raw = fh.read()
    # 可吞:日志还没生成或正被轮转，本拍按"无输出"算
    except OSError:
        return []
    text = raw.decode("utf-8", "replace")
    return text.splitlines()[-int(n):]


def scan_offline(lines):
    """纯函数：从日志行里找最后一次离线标记，返回该行原文（找不到回 None）。"""
    hit = None
    for ln in lines or ():
        if any(m in ln for m in OFF_MARKS):
            hit = ln.strip()
    return hit


# NapCat bot 日志行头：`11-25 03:26:35 [info] ...`（无年份）
_LOG_TS_RE = re.compile(r"^\s*(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?!\d)")


def parse_offline_time(line, now=None):
    """从日志事件行解析离线时刻（带 +08:00）；解析不出返回 None。

    ⚠ 不得用「发现时间」顶替：日志里 07:08 掉线、11:00 才扫到，记 11:00 会把离线时长算错。
    日志无年份：按当前年补；若算出比 now 晚一天以上，按跨年（去年）处理。
    """
    m = _LOG_TS_RE.search(str(line or ""))
    if not m:
        return None
    now = now or _now()
    try:
        dt = datetime(int(now.year), int(m.group(1)), int(m.group(2)),
                      int(m.group(3)), int(m.group(4)), int(m.group(5)), tzinfo=TZ)
    except ValueError:
        return None
    if dt - now > timedelta(days=1):
        try:
            dt = dt.replace(year=dt.year - 1)
        except ValueError:
            return None
    return dt


def note_offline() -> str:
    """探一次日志；命中就记**日志事件行**的离线时刻（同一行不重复记）。返回该时刻或空串。

    2026-10-29：两处日志都不在（或读不动）⇒ 直接回空串，**不抛错**——看护不能挡住对话。
    2026-11-27(E组)：last_offline_at 只认日志行解析出的时刻；解析不出就留空，不写发现时间。
    """
    key_parts = []
    for p in log_candidates():
        try:
            st = os.stat(p)
        except OSError:
            continue
        key_parts.append((p, st.st_mtime_ns, st.st_size))
    key = tuple(key_parts)
    now_mono = time.monotonic()
    if key and _SCAN_CACHE["key"] == key and now_mono - _SCAN_CACHE["at"] < SCAN_CACHE_S:
        line = _SCAN_CACHE["line"]
    else:
        line = ""
        for p in log_candidates():
            if os.path.exists(p):
                line = scan_offline(tail_lines(p)) or ""
                if line:
                    break
        _SCAN_CACHE.update({"at": now_mono, "key": key, "line": line})
    if not line:
        return ""
    event_at = parse_offline_time(line)
    want_at = event_at.isoformat(timespec="seconds") if event_at else ""
    prev = load_state()
    # 同一行且已存的是「事件时刻」才直接复用；旧版写的发现时间会被重算覆盖
    # 2026-12-07(Gemini 4 Neon): 写盘已截断 line[:200]，去重比对同步截断，避免长日志行重复 fsync
    if prev.get("line") == line[:200] and str(prev.get("last_offline_at") or "") == want_at:
        return want_at
    if event_at is None:
        note("watch.time_parse", "offline_line_unparsed", line=line[:80])
        rec = {"last_offline_at": "", "line": line[:200]}
    else:
        rec = {"last_offline_at": want_at, "line": line[:200]}
    sp = state_path()
    tmp = "%s.tmp.%d.%s" % (sp, os.getpid(), uuid.uuid4().hex[:8])
    try:
        os.makedirs(data_dir(), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(rec, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, sp)
    # 可吞:状态盘写不进去不影响返回，回内存里那份；留一行让下次排查看得见，不静默
    except OSError as e:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError as _rm_e:
                note("watch.tmp_cleanup", "offline tmp 清理失败", why=str(_rm_e)[:80])
        note("watch.state_write", "offline.json 写入失败", why=str(e)[:80])
    return rec["last_offline_at"]


def load_state() -> dict:
    try:
        with open(state_path(), encoding="utf-8") as fh:
            got = json.load(fh)
        return got if isinstance(got, dict) else {}
    except (OSError, ValueError) as e:
        note("watch.load_state", "state_unreadable", err=str(e)[:80])
        return {}


def offline_hint(window_min: int = HINT_WINDOW_MIN) -> str:
    """掉线窗口内给一行注入提示；否则回空串。"""
    rec = load_state()
    raw = str(rec.get("last_offline_at") or "")
    if not raw:
        return ""
    try:
        at = datetime.fromisoformat(raw)
        if at.tzinfo is None:
            at = at.replace(tzinfo=TZ)
        mins = (_now() - at).total_seconds() / 60.0
    # 可吞:时间戳是脏值或时区不兼容就当没有离线记录
    except (ValueError, TypeError):
        return ""
    if mins < 0 or mins > window_min:
        return ""
    return ("掉线：%d 分钟前这边掉过线（看到的最后一行是「%s」）。那几秒的消息可能根本没到——"
            "她要说「刚才那句呢」，先按「没收到」处理，别认成自己没发出去。"
            % (int(mins), str(rec.get("line") or "")[:40]))


def _self_test() -> None:
    lines = ["11-25 03:26:30 [info] 接收 <- 私聊 x",
             "11-25 03:26:35 [info] 账号状态变更为离线",
             "11-25 03:26:40 [info] 登录成功"]
    got = scan_offline(lines)
    assert got and "离线" in got, got
    assert scan_offline(["11-25 03:26:30 [info] 接收 <- 私聊 x"]) is None
    ev = parse_offline_time(got, now=datetime(2026, 11, 27, 12, 0, tzinfo=TZ))
    assert ev and ev.isoformat(timespec="seconds") == "2026-11-25T03:26:35+08:00", ev
    rec = {"last_offline_at": ev.isoformat(timespec="seconds"), "line": got}
    os.makedirs(data_dir(), exist_ok=True)
    with open(state_path(), "w", encoding="utf-8") as fh:
        json.dump(rec, fh, ensure_ascii=False)
    hint = offline_hint()
    assert "掉线" in hint and "没收到" in hint, hint
    old = {"last_offline_at": (_now() - timedelta(minutes=HINT_WINDOW_MIN + 5)).isoformat(timespec="seconds"),
           "line": got}
    with open(state_path(), "w", encoding="utf-8") as fh:
        json.dump(old, fh, ensure_ascii=False)
    assert offline_hint() == "", "超窗口不该再提示"
    print("CASE1 命中离线行:", got)
    print("CASE2 状态往返 + 提示:", hint[:60], "...")
    print("CASE3 超窗口静默: OK")
    print("ALL PASS")


if __name__ == "__main__":
    import sys
    if "--self-test" in sys.argv:
        _self_test()
    else:
        print("用法：py -3 pulse_watch.py --self-test")
