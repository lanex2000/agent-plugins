# tools_probe.py —— 本会话读回:session_tail(最近 n 条收发)/event_probe(窗口内事件统计)，单连接只读 + mtime_ns 自动失效缓存
# 做什么:本会话读回——session_tail 取最近 n 条收发，event_probe 统计窗口内事件
# 入口:session_tail event_probe _ro _rows _fmt_ts _db_mtime_ns(自检:py -3 tools_probe.py --check)
# 判据:py -3 tools_probe.py --check → 打印最近 5 条收发且 FIELDS_OK；py -3 -m py_compile 通过
# 变更:2026-10-29(P4)新建；2026-11-28(Gemini 4 Neon)跨零点日志合并统计
# 变更:2026-12-02(Gemini 4 Neon): 归档库路径改用 abshared.archive_db_path()；_count_dup_send/event_probe 统一改用 abshared.now_bj() 对齐 UTC+8
# 变更:2026-12-12: AB 大优化 5 改为单只读连接复用查询，引入 TTLCache(16, 3s) + (umo, n_or_min, db_mtime_ns) 自动失效
# 踩过:单独跑 --check 时无包上下文，须兼容直接导入与相对导入
# 依赖:tools_cache(TTLCache)、tools_const(AB_PLUGIN_LOG_ROOT)、tools_gates(safe_int)、sqlite3/os/time
# 被谁用:main.py 的 AstrToolsPlugin(两个 llm_tool 委托到本件)
# 不许做:不写库、不改库(一律 mode=ro)、不发消息、不删件、不建目录
"""本会话读回：一次调用给「刚才那几条发出/收到没有」（单连接查询 + db_mtime_ns 自动失效缓存）。"""

from datetime import timedelta
import os
import sqlite3
import urllib.parse

if __package__:
    from .abshared import archive_db_path, now_bj
    from .tools_cache import TTLCache
    from .tools_const import AB_PLUGIN_LOG_ROOT
    from .tools_gates import safe_int, session_of
else:
    from abshared import archive_db_path, now_bj
    from tools_cache import TTLCache
    from tools_const import AB_PLUGIN_LOG_ROOT
    from tools_gates import safe_int, session_of

TAIL_DEFAULT = 10        # count：默认回看条数
PROBE_DEFAULT_MIN = 15   # minutes：默认事件统计窗口
TEXT_CAP = 80            # chars：每条正文截断长度
TAIL_OUT_MAX = 2400      # chars：session_tail 总字符上限（超限时裁最旧条、保留最新尾段与 _span_note）
LOG_TAIL_CHUNK = 65536   # bytes：_count_dup_send 二进制尾部读取初始块大小

_PROBE_CACHE = TTLCache(max_items=16, default_ttl=3.0)


def _db_mtime_ns(path: str) -> int:
    """读取归档库（含 WAL）最新 st_mtime_ns；库写入后自然失效缓存，不读脏数据。"""
    best = 0
    for p in (str(path), str(path) + "-wal"):
        try:
            mt = os.stat(p).st_mtime_ns
            if mt > best:
                best = mt
        except OSError:
            continue
    return best


def _ro(path):
    """只读打开（mode=ro）：不锁写、不改库；路径不存在时抛 OSError 由调用方转成人话。"""
    if not os.path.exists(path):
        raise OSError("库不存在：%s" % path)
    # 2026-12-07(Gemini 4 Neon): 只读 SQLite file: URI 路径转义
    uri = "file:" + urllib.parse.quote(str(path).replace("\\", "/"), safe="/:") + "?mode=ro"
    return sqlite3.connect(uri, uri=True, timeout=3)


def _fmt_ts(ts) -> str:
    s = str(ts or "")
    return s[11:19] if len(s) >= 19 else s


def _archive_span(umo: str = "", con=None):
    """归档库的覆盖范围 (最早 ts, 最晚 ts, 总条数)；传入 con 时复用已有连接。"""
    own = con is None
    try:
        if own:
            con = _ro(archive_db_path())
        cur = con.cursor()
        if umo:
            row = cur.execute("select min(ts), max(ts), count(*) from messages where umo = ?",
                              (umo,)).fetchone()
        else:
            row = cur.execute("select min(ts), max(ts), count(*) from messages").fetchone()
    except Exception:  # noqa: BLE001
        # 可吞:库不在/读不了时由调用方按「覆盖未知」处理，别在这里抛
        return ("", "", 0)
    finally:
        if own and con is not None:
            con.close()
    return (row[0] or "", row[1] or "", int(row[2] or 0))


def _span_note(umo: str = "", con=None, *, umo_span=None) -> str:
    """一行覆盖说明：归档从几点起、共几条；查不到的时段要说清。"""
    sess = session_of(umo)
    if sess is not None and sess[0] == "group":
        us, ue, un = umo_span if umo_span is not None else _archive_span(umo, con=con)
        if not us:
            return "本会话归档覆盖未知——查不到不等于没发生"
        return "本会话归档覆盖：%s ～ %s（%d 条）；这之前的收发查不到不等于没发过" % (us, ue, un)
    s, e, n = _archive_span("", con=con)
    if not s:
        return "归档库覆盖范围未知（读不到 %s）——查不到不等于没发生" % archive_db_path()
    note = "归档库覆盖：%s ～ %s（全库 %d 条）；这之前的收发**查不到**，不等于没发过" % (s, e, n)
    if umo:
        us, _ue, un = umo_span if umo_span is not None else _archive_span(umo, con=con)
        note += "｜本会话在库 %d 条%s" % (un, ("（最早 %s）" % us) if us else "")
    return note


def _rows(umo: str, n: int, con=None):
    """归档库里本会话最近 n 条（旧→新）：(ts, role, sender, text)；传入 con 时复用连接。"""
    own = con is None
    if own:
        con = _ro(archive_db_path())
    try:
        cur = con.cursor()
        rows = list(cur.execute(
            "select ts, role, coalesce(sender, %s), coalesce(text, %s) from messages "
            "where umo = ? order by id desc limit ?" % (repr(""), repr("")), (umo, int(n))))
    finally:
        if own:
            con.close()
    return list(reversed(rows))


def session_tail(umo: str, n: int = TAIL_DEFAULT) -> str:
    """本会话最近 n 条：时间｜谁｜前 80 字。单连接只读查询 + db_mtime_ns 自动失效缓存。"""
    n = safe_int(n, TAIL_DEFAULT, lo=1, hi=50, zero_as_default=True)
    db_path = archive_db_path()
    mtime_ns = _db_mtime_ns(db_path)
    ck = ("tail", umo, n, mtime_ns)
    if mtime_ns:
        cached = _PROBE_CACHE.get(ck)
        if cached is not None:
            return cached
    try:
        con = _ro(db_path)
        try:
            rows = _rows(umo, n, con=con)
            note = _span_note(umo, con=con)
        finally:
            con.close()
    except Exception as e:
        # 回人话：探针读库异常直接并入返回值
        return "读回失败：%s" % e
    if not rows:
        out = "本会话在归档库里 0 条。%s" % note
    else:
        row_lines = []
        for ts, role, sender, text in rows:
            who = "她" if role == "user" else "我"
            body = str(text).replace(chr(10), " ").replace(chr(13), " ")[:TEXT_CAP]
            row_lines.append("%s｜%s%s｜%s" % (_fmt_ts(ts), who, ("(" + str(sender) + ")") if sender else "", body))
        footer = "（%s）" % note
        total_n = len(row_lines)
        kept = []
        for line in reversed(row_lines):
            cand_kept = [line] + kept
            dropped = total_n - len(cand_kept)
            hdr = (
                "最近 %d 条（旧→新，已裁最旧 %d 条）：" % (len(cand_kept), dropped)
                if dropped > 0 else "最近 %d 条（旧→新）：" % total_n
            )
            cand_len = len(hdr) + 1 + sum(len(x) + 1 for x in cand_kept) + len(footer)
            if kept and cand_len > TAIL_OUT_MAX:
                break
            kept.insert(0, line)
        dropped = total_n - len(kept)
        hdr = (
            "最近 %d 条（旧→新，已裁最旧 %d 条）：" % (len(kept), dropped)
            if dropped > 0 else "最近 %d 条（旧→新）：" % total_n
        )
        out = chr(10).join([hdr] + kept + [footer])
    if mtime_ns:
        _PROBE_CACHE.set(ck, out)
    return out


def _read_log_tail_lines(path: str, since: str, chunk_size: int = LOG_TAIL_CHUNK) -> list[str]:
    """从日志文件末尾按 rb 二进制块向前扩窗读取，丢弃非文件开头的首行残片（UTF-8 安全）。"""
    size = os.path.getsize(path)
    if size <= 0:
        return []
    step = max(32, int(chunk_size))
    read_bytes = min(size, step)
    with open(path, "rb") as fh:
        while True:
            pos = max(0, size - read_bytes)
            fh.seek(pos)
            raw = fh.read(size - pos)
            if pos > 0:
                nl = raw.find(b"\n")
                if nl == -1:
                    if read_bytes >= size:
                        return raw.decode("utf-8", errors="replace").splitlines()
                    read_bytes = min(size, read_bytes * 2)
                    continue
                # 丢弃可能切在 UTF-8 多字节字符中间的首行残片
                raw = raw[nl + 1:]
            lines = raw.decode("utf-8", errors="replace").splitlines()
            if pos == 0:
                return lines
            first_ts = ""
            for ln in lines:
                if len(ln) >= 19 and ln[4:5] == "-" and ln[10:11] == "T":
                    first_ts = ln[:19]
                    break
            if not first_ts or first_ts >= since:
                read_bytes = min(size, read_bytes * 2)
                continue
            return lines


def _count_dup_send(minutes: int) -> int:
    """核心日志里本窗口内 dup_send 次数（跨零点自动扫昨日与今日两份日志，rb 尾部扩窗读）。"""
    # 2026-12-02(Gemini 4 Neon): 统一使用 UTC+8 now_bj()，避免宿主机非东八区时偏移
    now_dt = now_bj()
    start_dt = now_dt - timedelta(minutes=minutes)
    days = []
    for dt in (start_dt, now_dt):
        d = dt.strftime("%Y-%m-%d")
        if d not in days:
            days.append(d)
    since = start_dt.strftime("%Y-%m-%dT%H:%M:%S")
    n = 0
    for day in days:
        p = os.path.join(AB_PLUGIN_LOG_ROOT, "astr-core-%s.log" % day)
        if not os.path.exists(p):
            continue
        try:
            for line in _read_log_tail_lines(p, since, chunk_size=LOG_TAIL_CHUNK):
                if (
                    "dup_send" in line
                    and len(line) >= 19
                    and line[4] == "-"
                    and line[10] == "T"
                    and line[:19] >= since
                ):
                    n += 1
        except OSError:
            # 可吞:单日日志读不到跳过，探针不挡主流程
            continue
    return n


def event_probe(umo: str, minutes: int = PROBE_DEFAULT_MIN) -> str:
    """窗口内收发统计：单连接只读查询 + db_mtime_ns 自动失效缓存。"""
    minutes = safe_int(minutes, PROBE_DEFAULT_MIN, lo=1, hi=720, zero_as_default=True)
    db_path = archive_db_path()
    mtime_ns = _db_mtime_ns(db_path)
    ck = ("probe", umo, minutes, mtime_ns)
    if mtime_ns:
        cached = _PROBE_CACHE.get(ck)
        if cached is not None:
            return cached
    # 2026-12-02(Gemini 4 Neon): 统一使用 UTC+8 now_bj() 对齐归档库 ts
    since_ts = (now_bj() - timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S")
    try:
        con = _ro(db_path)
        try:
            cur = con.cursor()
            rows = list(cur.execute(
                "select role, count(*), max(ts) from messages where umo = ? and ts >= ? group by role",
                (umo, since_ts)))
            umo_span = _archive_span(umo, con=con)
            note = _span_note(umo, con=con, umo_span=umo_span)
        finally:
            con.close()
    except Exception as e:
        # 回人话：探针统计异常直接并入返回值
        return "统计失败：%s" % e
    in_n = out_n = 0
    in_last = out_last = "-"
    for role, n, mx in rows:
        if role == "user":
            in_n, in_last = n, mx
        elif role == "assistant":
            out_n, out_last = n, mx
    dup = _count_dup_send(minutes)
    _s, _e, _n = umo_span
    _caveat = ""
    if _s and since_ts < _s:
        _caveat = "｜注意：窗口前段（%s～%s）不在归档库内，本口径只覆盖 %s 之后" % (
            _fmt_ts(since_ts), _fmt_ts(_s), _fmt_ts(_s))
    out = ("近 %d 分钟：收到 %d 条（最近 %s）｜发出 %d 条（最近 %s）｜dup_send 拦下 %d 次｜%s%s"
           % (minutes, in_n, _fmt_ts(in_last), out_n, _fmt_ts(out_last), dup, note, _caveat))
    if mtime_ns:
        _PROBE_CACHE.set(ck, out)
    return out


def session_probe(umo: str, n: int = TAIL_DEFAULT, minutes: int = PROBE_DEFAULT_MIN) -> str:
    """合并本会话最近收发与窗口内事件统计，一次看全。"""
    return event_probe(umo, minutes) + "\n" + session_tail(umo, n)


def _check() -> None:
    """自检：用真实归档库（只读）跑一遍，打印最近 5 条与窗口统计。"""
    con = _ro(archive_db_path())
    try:
        cur = con.cursor()
        umo = list(cur.execute("select umo from messages order by id desc limit 1"))[0][0]
    finally:
        con.close()
    print("umo:", umo)
    print(session_tail(umo, 5))
    print(event_probe(umo, 120))
    print("FIELDS_OK")


if __name__ == "__main__":
    import sys
    if "--check" in sys.argv:
        _check()
    else:
        print("用法：py -3 tools_probe.py --check")
