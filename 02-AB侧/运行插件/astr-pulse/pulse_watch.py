# pulse_watch.py —— 掉线看护:读 NapCat 日志尾，记「刚才掉线过」，下一轮注入提示(P6)
# 做什么:读 NapCat 日志尾认出掉线时刻、写本目录 data/offline.json、30 分钟内给一行注入提示
# 入口:scan_offline tail_lines note_offline offline_hint refresh_and_hint(自检:py -3 pulse_watch.py --self-test)
# 判据:py -3 pulse_watch.py --self-test → 造 3 行日志能认出离线时刻、状态往返一致、提示文本含「掉线」
# 变更:2026-12-12(Gemini 4 Neon): 按文件 stat 缓存 offline.json、扫描缓存同步存 want_at、新增 refresh_and_hint 消除单轮双读
# 踩过:本件要能单文件跑自检，包上下文缺失时 from .pulse_alert import note 会失败——已 try/except 退化为空函数
# 依赖:仅标准库 json/os/re/tempfile/time/uuid/datetime；被谁用:pulse_hooks.py 的 inject_mood(refresh_and_hint)
# 不许做:不重启任何进程、不写 pulse.db(状态落本目录 data/offline.json)、不删件、不联网
"""掉线看护（只读日志、只写本目录状态文件）。"""

import json
import os
import re
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone

try:  # 单文件自检(py -3 pulse_watch.py --self-test)时没有包上下文
    from .pulse_alert import note
except ImportError:  # pragma: no cover
    def note(*_a, **_k):
        return False

# === 配置常量与缓存 ===
TZ = timezone(timedelta(hours=8))
TAIL_N = 200              # count：每次只看日志尾这么多行(够覆盖一次重启)
HINT_WINDOW_MIN = 30      # minutes：掉线后这么多分钟内继续提示
STATE_NAME = "offline.json"

SCAN_CACHE_S = 20.0
_SCAN_CACHE = {"at": 0.0, "key": None, "line": "", "want_at": ""}
_STATE_CACHE = {"key": None, "rec": {}}
_SEEN_UNPARSED_MAX = 32
_SEEN_UNPARSED_LINES: set[str] = set()

OFF_MARKS = ("账号状态变更为离线", "账号状态变为离线", "状态变更为离线", "账号已离线", "掉线重连", "正在快速登录")

_NOW_OVERRIDE = None


# === 路径与候选日志 ===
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
_BOT_LOG_DIRS = (
    r"C:\ProgramData\SnowLuma\logs\bots\bots",
    r"C:\ProgramData\SnowLuma\logs",
    _BOT_LOG_DIR,
)
_BOT_ID = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
DEFAULT_LOG = os.path.join(_BOT_LOG_DIR, "%s.log" % _BOT_ID) if _BOT_ID else ""


def log_candidates():
    """候选日志路径：环境变量 AB_NAPCAT_LOG 优先 → 按 BOT_ID 推导默认日志。"""
    out, seen = [], set()
    env_p = os.environ.get("AB_NAPCAT_LOG", "").strip()
    bid = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
    derived = next((os.path.join(_d, "%s.log" % bid) for _d in _BOT_LOG_DIRS if os.path.exists(os.path.join(_d, "%s.log" % bid))), os.path.join(_BOT_LOG_DIR, "%s.log" % bid)) if bid else DEFAULT_LOG
    for p in (env_p, derived):
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


# === 日志扫描与时间解析 ===
def tail_lines(path: str, n: int = TAIL_N):
    """读文件尾 n 行（容错编码）；截断读时丢弃残缺首行。文件不在就回空表。"""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            back = min(size, 64 * 1024)
            truncated = size > back
            fh.seek(size - back)
            raw = fh.read()
    except OSError:
        return []
    lines = raw.decode("utf-8", "replace").splitlines()
    if truncated and lines:
        lines = lines[1:]
    return lines[-int(n):]


def scan_offline(lines):
    """纯函数：从日志行里找最后一次离线标记，返回该行原文（找不到回 None）。"""
    hit = None
    for ln in lines or ():
        if any(m in ln for m in OFF_MARKS):
            hit = ln.strip()
    return hit


_LOG_TS_RE = re.compile(
    r"^\s*\[?\s*(?:(\d{4})-)?(\d{2})-(\d{2})[\sT]+(\d{2}):(\d{2}):(\d{2})(?!\d)(?:\.\d+)?\s*\]?"
)


def parse_offline_time(line, now=None):
    """从日志事件行解析离线时刻（带 +08:00）；解析不出返回 None。"""
    m = _LOG_TS_RE.search(str(line or ""))
    if not m:
        return None
    now = now or _now()
    has_year = m.group(1) is not None
    year = int(m.group(1)) if has_year else int(now.year)
    try:
        dt = datetime(year, int(m.group(2)), int(m.group(3)),
                      int(m.group(4)), int(m.group(5)), int(m.group(6)), tzinfo=TZ)
    except ValueError:
        return None
    if not has_year and dt - now > timedelta(days=1):
        try:
            dt = dt.replace(year=dt.year - 1)
        except ValueError:
            return None
    return dt


# === 状态读取与刷新 ===
def _stat_key(sp: str):
    st = os.stat(sp)
    return (sp, st.st_mtime_ns, st.st_size, st.st_ino)


def load_state() -> dict:
    """按 (path, mtime_ns, size, ino) 缓存读取 offline.json，文件未改不重复读盘。"""
    sp = state_path()
    try:
        skey = _stat_key(sp)
    except FileNotFoundError:
        _STATE_CACHE.update({"key": None, "rec": {}})
        return {}
    except OSError as e:
        _STATE_CACHE.update({"key": None, "rec": {}})
        note("watch.load_state", "state_unreadable", err=str(e)[:80])
        return {}
    if _STATE_CACHE["key"] == skey:
        return dict(_STATE_CACHE["rec"])
    try:
        with open(sp, encoding="utf-8") as fh:
            got = json.load(fh)
        rec = got if isinstance(got, dict) else {}
        _STATE_CACHE.update({"key": skey, "rec": dict(rec)})
        return rec
    except (OSError, ValueError) as e:
        note("watch.load_state", "state_unreadable", err=str(e)[:80])
        return {}


def _refresh_state() -> dict:
    """扫描日志并在变化时原子落盘，返回当前最新状态字典（单轮零双读）"""
    key_parts = []
    for p in log_candidates():
        try:
            st = os.stat(p)
        except OSError:
            continue
        key_parts.append((p, st.st_mtime_ns, st.st_size, st.st_ino))
    key = tuple(key_parts)
    now_mono = time.monotonic()
    if key and _SCAN_CACHE["key"] == key and now_mono - _SCAN_CACHE["at"] < SCAN_CACHE_S:
        line = _SCAN_CACHE["line"]
        want_at = _SCAN_CACHE["want_at"]
    else:
        line = ""
        for p in log_candidates():
            if os.path.exists(p):
                line = scan_offline(tail_lines(p)) or ""
                if line:
                    break
        event_at = parse_offline_time(line) if line else None
        want_at = event_at.isoformat(timespec="seconds") if event_at else ""
        _SCAN_CACHE.update({"at": now_mono, "key": key, "line": line, "want_at": want_at})
    prev = load_state()
    if not line:
        return prev
    line_short = line[:200]
    prev_at = str(prev.get("last_offline_at") or "")
    if not want_at:
        if prev.get("line") != line_short and line_short not in _SEEN_UNPARSED_LINES:
            note("watch.time_parse", "offline_line_unparsed", line=line[:80])
            if len(_SEEN_UNPARSED_LINES) >= _SEEN_UNPARSED_MAX:
                _SEEN_UNPARSED_LINES.clear()
            _SEEN_UNPARSED_LINES.add(line_short)
        if prev_at:
            return prev
    else:
        _SEEN_UNPARSED_LINES.clear()
    if prev.get("line") == line_short and prev_at == want_at:
        return prev
    rec = {"last_offline_at": want_at, "line": line_short}
    sp = state_path()
    tmp = "%s.tmp.%d.%s" % (sp, os.getpid(), uuid.uuid4().hex[:8])
    try:
        os.makedirs(data_dir(), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(rec, fh, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(4):
            try:
                os.replace(tmp, sp)
                break
            except PermissionError:
                if attempt >= 3:
                    raise
                time.sleep(0.02 * (attempt + 1))
        try:
            _STATE_CACHE.update({"key": _stat_key(sp), "rec": dict(rec)})
        except OSError:
            _STATE_CACHE.update({"key": None, "rec": dict(rec)})
    except OSError as e:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError as _rm_e:
                note("watch.tmp_cleanup", "offline tmp 清理失败", why=str(_rm_e)[:80])
        note("watch.state_write", "offline.json 写入失败", why=str(e)[:80])
    return rec


# === 离线提示与自检 ===
def _hint_from_rec(rec: dict, window_min: int = HINT_WINDOW_MIN) -> str:
    raw = str((rec or {}).get("last_offline_at") or "")
    if not raw:
        return ""
    try:
        at = datetime.fromisoformat(raw)
        if at.tzinfo is None:
            at = at.replace(tzinfo=TZ)
        mins = (_now() - at).total_seconds() / 60.0
    except (ValueError, TypeError):
        return ""
    if mins < 0 or mins > window_min:
        return ""
    return ("掉线：%d 分钟前这边掉过线（看到的最后一行是「%s」）。那几秒的消息可能根本没到——"
            "她要说「刚才那句呢」，先按「没收到」处理，别认成自己没发出去。"
            % (int(mins), str(rec.get("line") or "")[:40]))


def note_offline() -> str:
    """探一次日志；命中就记日志事件行的离线时刻（同一行不重复记）。返回该时刻或空串。"""
    rec = _refresh_state()
    return str(rec.get("last_offline_at") or "")


def offline_hint(window_min: int = HINT_WINDOW_MIN) -> str:
    """掉线窗口内给一行注入提示；否则回空串。"""
    return _hint_from_rec(load_state(), window_min=window_min)


def refresh_and_hint(window_min: int = HINT_WINDOW_MIN) -> str:
    """单轮合并入口：刷新日志状态并直接生成提示，消除单轮双读 offline.json。"""
    return _hint_from_rec(_refresh_state(), window_min=window_min)


def _self_test() -> None:
    global data_dir, log_candidates, note
    lines = ["11-25 03:26:30 [info] 接收 <- 私聊 x",
             "11-25 03:26:35 [info] 账号状态变更为离线",
             "11-25 03:26:40 [info] 登录成功"]
    got = scan_offline(lines)
    assert got and "离线" in got, got
    assert scan_offline(["11-25 03:26:30 [info] 接收 <- 私聊 x"]) is None
    ev = parse_offline_time(got, now=datetime(2026, 11, 27, 12, 0, tzinfo=TZ))
    assert ev and ev.isoformat(timespec="seconds") == "2026-11-25T03:26:35+08:00", ev
    orig_data_dir = data_dir
    orig_log_candidates = log_candidates
    orig_note = note
    orig_cache = dict(_STATE_CACHE)
    orig_scan_cache = dict(_SCAN_CACHE)
    orig_unparsed = set(_SEEN_UNPARSED_LINES)
    with tempfile.TemporaryDirectory(prefix="pulse-watch-selftest-") as tmpdir:
        def data_dir() -> str:
            return tmpdir

        _STATE_CACHE.update({"key": None, "rec": {}})
        try:
            rec = {"last_offline_at": (_now() - timedelta(minutes=5)).isoformat(timespec="seconds"), "line": got}
            sp = state_path()
            tmp = sp + ".selftest"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(rec, fh, ensure_ascii=False)
            os.replace(tmp, sp)
            hint = offline_hint()
            assert "掉线" in hint and "没收到" in hint, hint
            old = {"last_offline_at": (_now() - timedelta(minutes=HINT_WINDOW_MIN + 5)).isoformat(timespec="seconds"),
                   "line": got}
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(old, fh, ensure_ascii=False)
            os.replace(tmp, sp)
            assert offline_hint() == "", "超窗口不该再提示"
            # CASE4: prev_at 非空且新日志行无法解析时间戳时，A -> B -> A 交替各只告警一次并在正常解析后清空
            log_p = os.path.join(tmpdir, "unparsed.log")
            alerts = []

            def log_candidates():
                return [log_p]

            def note(src, msg, **kw):
                alerts.append((src, msg))
                return True

            _SEEN_UNPARSED_LINES.clear()
            for sample in (
                "BAD-TS-A [info] 账号状态变更为离线\n",
                "BAD-TS-B [info] 账号状态变更为离线\n",
                "BAD-TS-A [info] 账号状态变更为离线\n",
            ):
                with open(log_p, "w", encoding="utf-8") as fh:
                    fh.write(sample)
                _SCAN_CACHE.update({"at": 0.0, "key": None, "line": "", "want_at": ""})
                _refresh_state()
            assert len(alerts) == 2, f"未解析告警 A->B->A 未去重: {alerts}"
            with open(log_p, "w", encoding="utf-8") as fh:
                fh.write(got + "\n")
            _SCAN_CACHE.update({"at": 0.0, "key": None, "line": "", "want_at": ""})
            _refresh_state()
            assert not _SEEN_UNPARSED_LINES, "正常解析后未清空 _SEEN_UNPARSED_LINES"
        finally:
            data_dir = orig_data_dir
            log_candidates = orig_log_candidates
            note = orig_note
            _SEEN_UNPARSED_LINES.clear()
            _SEEN_UNPARSED_LINES.update(orig_unparsed)
            _STATE_CACHE.clear()
            _STATE_CACHE.update(orig_cache)
            _SCAN_CACHE.clear()
            _SCAN_CACHE.update(orig_scan_cache)
    print("CASE1 命中离线行:", got)
    print("CASE2 状态往返 + 提示:", hint[:60], "...")
    print("CASE3 超窗口静默: OK")
    print("CASE4 未解析告警 A->B->A 去重 + 复位: OK")
    print("ALL PASS")


if __name__ == "__main__":
    import sys
    if "--self-test" in sys.argv:
        _self_test()
    else:
        print("用法：py -3 pulse_watch.py --self-test")
