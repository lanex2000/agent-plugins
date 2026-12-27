# -*- coding: utf-8 -*-
# memory_store.py —— 记忆文件读写、侧车管理、过期判定与溯源(Layer 1)
# 做什么:管理 memory.md 与 5 侧车读写、单一写事务 commit_facts、原子落盘、/mem 命令、复活去重与双版本戳
# 入口:_ensure _load _entries _load_sections _render _route _put commit_facts _save _append_if_absent
#   _load_counts _bump_count _flush_counts _stale_load _stale_flush _stale_touch _stamp_body _entry_stale
#   _usage _today_written _worth_recording _write_off_skip file_stamp superseded_ids health_report mem_cmd_text write_lock
# 判据:python3 -m compileall -q astr-memory
# 踩过:复活仅写 assertions.jsonl 不改 memory.md，file_stamp 必须返回 (mem_mtime, assertions_mtime) 双戳
# 依赖:标准库 + .abshared + .pluginlog + .memory_const

import contextlib
import io
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime


from .abshared import BJ_TZ, now_bj
from .pluginlog import exc, info, warn
from .memory_const import (
    CAP_ADULT, CAP_SELF, DAILY_CAP, JINKUANG_TTL, MAX_ENTRIES, MIN_BLOB, PUB_MARK, SECTIONS, STALE_DAYS, WRITE_OFF,
    _COUNTS_MAX_KEYS, _COUNTS_WRITE_MIN_GAP, _DATE_STAMP_RE,
    count_key, days_since, mid, pub_stripped, similar, squeeze_punct, strip_date_stamp, topic_key,
)

# === 路径与并发锁 ===
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
MEM = os.path.join(DATA, "memory.md")
USAGE = os.path.join(DATA, "usage.jsonl")
ASSERTIONS = os.path.join(DATA, "assertions.jsonl")
STALE = os.path.join(DATA, "stale.json")
CUTOVER = os.path.join(DATA, "cap-cutover.txt")
COUNTS = os.path.join(DATA, "usage_counts.json")
KEYS = os.path.join(DATA, "usage_keys.json")

_USAGE_MAX_BYTES = 256 * 1024   # bytes：usage.jsonl 触发截断的体积阈值
_USAGE_KEEP_LINES = 1000        # lines：usage.jsonl 截断后保留的尾部行数

_OFF_LOGGED = {"done": False}
_TODAY = {"day": "", "n": 0}
_TODAY_LOCK = threading.RLock()
_ASSERT_LOCK = threading.RLock()
_W_LOCK = threading.RLock()

# 兼容别名(供 check-usage-keys.py 同源正则校验及旧名引用)
_squeeze_punct = squeeze_punct
_mid = mid


# === 边车存储与健康检查 ===
class _JsonSidecar:
    """进程内缓存 + 限频原子落盘的 JSON dict 侧车。"""

    def __init__(self, path_fn, tag: str, min_gap: float = _COUNTS_WRITE_MIN_GAP):
        self._path_fn = path_fn
        self.tag = tag
        self.min_gap = float(min_gap)
        self.lock = threading.RLock()
        self._data = None
        self._dirty = False
        self._last_write = 0.0

    def _raw_locked(self) -> dict:
        if self._data is None:
            try:
                with io.open(self._path_fn(), encoding="utf-8") as f:
                    d = json.loads(f.read() or "{}")
            except FileNotFoundError:
                d = {}
            except Exception as e:  # noqa: BLE001
                exc(self.tag + ".load", e)
                d = {}
            self._data = d if isinstance(d, dict) else {}
        return self._data

    def load(self) -> dict:
        with self.lock:
            return dict(self._raw_locked())

    def mark_dirty(self) -> None:
        with self.lock:
            self._dirty = True

    def flush(self, force: bool = False, pre_write=None) -> bool:
        with self.lock:
            if not self._dirty or self._data is None:
                return False
            now = time.time()
            if not force and now - self._last_write < self.min_gap:
                return False
            target = dict(self._data)
            if callable(pre_write):
                res = pre_write(target)
                if isinstance(res, dict):
                    target = res
            try:
                _atomic_write(self._path_fn(), json.dumps(target, ensure_ascii=False))
            except Exception as e:  # noqa: BLE001
                exc(self.tag + ".flush", e)
                return False
            self._data = target
            self._dirty = False
            self._last_write = now
            return True


_counts_sc = _JsonSidecar(lambda: COUNTS, "_counts")
_stale_sc = _JsonSidecar(lambda: STALE, "_stale")


def _write_off_skip(where: str) -> None:
    """停写期间唯一的留痕点：gate=write_off，一行 skip。"""
    if _OFF_LOGGED["done"]:
        return
    _OFF_LOGGED["done"] = True
    info("skip", gate="write_off", where=where)


def health_report(now=None):
    """记忆入口体检：有效条目数与最近 inject 距今时长，区分 empty/idle/stale/ok(Gemini 4 Neon)"""
    now = now or now_bj()
    try:
        with io.open(MEM, encoding="utf-8") as f:
            entries = _active_count(_parse_sections(f.read()))
    except (OSError, UnicodeError, TypeError):
        entries = 0

    def _align_tz(dt):
        if dt is not None and dt.tzinfo is None and now.tzinfo is not None:
            return dt.replace(tzinfo=now.tzinfo)
        return dt

    last = None
    last_any = None
    try:
        with io.open(USAGE, encoding="utf-8") as f:
            for ln in f:
                s = ln.strip()
                if not s:
                    continue
                try:
                    rec = json.loads(s)
                    if not isinstance(rec, dict):
                        continue
                    ts_raw = rec.get("ts")
                    if not ts_raw:
                        continue
                    ts = _align_tz(datetime.fromisoformat(str(ts_raw)))
                except (ValueError, KeyError, TypeError):
                    continue
                if last_any is None or ts > last_any:
                    last_any = ts
                if rec.get("event") == "inject" and (last is None or ts > last):
                    last = ts
    except (OSError, UnicodeError, TypeError):
        last = None
        last_any = None
    if last is not None and last.tzinfo is not None and now.tzinfo is None:
        now = now.replace(tzinfo=last.tzinfo)
    elif last_any is not None and last_any.tzinfo is not None and now.tzinfo is None:
        now = now.replace(tzinfo=last_any.tzinfo)
    age_h = None if last is None else (now - last).total_seconds() / 3600.0
    if entries == 0:
        status = "empty"
    elif last is None:
        # 有其他运行记录但从未发生 inject 才是真 stale，全新库/空流水记为 idle(Gemini 4 Neon)
        status = "stale" if last_any is not None else "idle"
    elif age_h <= 24.0:
        status = "ok"
    elif last_any is not None and last_any > last:
        # 停注期间仍有 extract 等新活动发生才判真 stale，单纯停聊 >24h 记为 idle(Gemini 4 Neon)
        status = "stale"
    else:
        status = "idle"
    return {
        "entries": entries,
        "last_inject": None if last is None else last.isoformat(),
        "age_hours": None if age_h is None else round(age_h, 1),
        "status": status,
    }


_WARNED_BAD_USAGE: dict[str, None] = {}


def _trim_usage_if_needed() -> None:
    """usage.jsonl 超过滞回体积阈值时截断，优先保留当日 extract 记录与尾部 _USAGE_KEEP_LINES 行"""
    try:
        if os.path.getsize(USAGE) <= int(_USAGE_MAX_BYTES * 1.2):
            return
        with io.open(USAGE, encoding="utf-8") as f:
            lines = f.readlines()
        today = now_bj().strftime("%Y-%m-%d")
        today_items: list[tuple[str, int]] = []
        other_items: list[tuple[str, int]] = []
        for ln in lines:
            s = ln.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
                if isinstance(rec, dict):
                    is_today_extract = (
                        rec.get("event") == "extract" and str(rec.get("ts", ""))[:10] == today
                    )
                    line_str = s + "\n"
                    line_bytes = len(line_str.encode("utf-8", "replace"))
                    if is_today_extract:
                        today_items.append((line_str, line_bytes))
                    else:
                        other_items.append((line_str, line_bytes))
            except (ValueError, TypeError):
                continue
        # today_lines 单独超限时也保留尾部上限，防止反复重写死循环
        if len(today_items) > _USAGE_KEEP_LINES:
            today_items = today_items[-_USAGE_KEEP_LINES:]
        today_bytes = sum(b for _, b in today_items)
        while len(today_items) > 1 and today_bytes > _USAGE_MAX_BYTES:
            drop = max(1, len(today_items) // 4)
            dropped = today_items[:drop]
            today_items = today_items[drop:]
            today_bytes -= sum(b for _, b in dropped)
        keep_other_max = max(0, _USAGE_KEEP_LINES - len(today_items))
        other_tail = other_items[-keep_other_max:] if keep_other_max > 0 else []
        other_bytes = sum(b for _, b in other_tail)
        # 优先保留当日 extract；仅当非当日记录存在时先裁非当日记录
        while other_tail and (today_bytes + other_bytes) > _USAGE_MAX_BYTES:
            drop = max(1, len(other_tail) // 4)
            dropped = other_tail[:drop]
            other_tail = other_tail[drop:]
            other_bytes -= sum(b for _, b in dropped)
        kept = [x for x, _ in other_tail] + [x for x, _ in today_items]
        _atomic_write(USAGE, "".join(kept))
    except (OSError, UnicodeError, TypeError) as e:
        exc("_trim_usage", e)


def _usage(event, **detail):
    """生效流水：记录 inject/extract 事件并顺手维护当日自动写入计数缓存。"""
    try:
        _now = now_bj()
        today = _now.strftime("%Y-%m-%d")
        rec = {
            "ts": _now.isoformat(timespec="seconds"),
            "component": "astr-memory",
            "event": event,
        }
        rec.update(detail)
        with _TODAY_LOCK:
            if event == "extract" and _TODAY["day"] != today:
                _TODAY["day"] = today
                _TODAY["n"] = _scan_today()
            os.makedirs(DATA, exist_ok=True)
            with io.open(USAGE, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            _trim_usage_if_needed()
            if event == "extract":
                _TODAY["n"] += int(detail.get("added") or 0)
    except Exception as e:  # noqa: BLE001
        exc("_usage", e)


# === 初始化与记录加载 ===
SEED = """# 长期记忆

> 每行一条，以减号加空格开头。# 开头的是分组。可直接用记事本改。
> 写法：一条一句完整的话，带具体细节；同主题合成一条，别拆碎。
> 人称：关于大人写「她」，关于我自己写「我」。
> 例：- 她在做营山县的老旧小区改造项目

## 大人

## 她自己

## 我们

## 偏好

## 近况

## 事务

## 世界书

## 日常

## 事实
"""


def _ensure():
    if WRITE_OFF:
        _write_off_skip("_ensure")
        return
    os.makedirs(DATA, exist_ok=True)
    if not os.path.exists(MEM):
        with io.open(MEM, "w", encoding="utf-8") as f:
            f.write(SEED)


class MemoryReadError(RuntimeError):
    """记忆文件存在但读不出来：调用方必须停手，不得按空库处理。"""


def _load():
    _ensure()
    try:
        with io.open(MEM, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError:
        return ""
    except Exception as e:  # noqa: BLE001
        raise MemoryReadError("记忆文件读取失败:%s: %s" % (type(e).__name__, e)) from e


def _replay_assertion(dead: set, rec: dict) -> None:
    """按断言状态机单步更新 dead 集合（superseded_ids 与 commit_facts 共用）。"""
    ev = rec.get("ev")
    if ev == "supersede":
        if rec.get("supersedes"):
            dead.add(str(rec["supersedes"]))
        if rec.get("id"):
            dead.discard(str(rec["id"]))
    elif ev == "add" and rec.get("id"):
        dead.discard(str(rec["id"]))
    elif ev == "del" and rec.get("id"):
        dead.add(str(rec["id"]))


_SUPERSEDED_CACHE: dict = {"stamp": None, "ids": frozenset()}


def superseded_ids() -> set:
    """被新条目取代的旧条 id 集合：带 (mtime_ns, size) 缓存，瞬时读盘失败沿用上次成功快照，仅文件不存在返空集"""
    with _ASSERT_LOCK:
        try:
            st = os.stat(ASSERTIONS)
            stamp = (st.st_mtime_ns, st.st_size)
        except FileNotFoundError:
            _SUPERSEDED_CACHE["stamp"] = None
            _SUPERSEDED_CACHE["ids"] = frozenset()
            return set()
        except (OSError, TypeError):
            return set(_SUPERSEDED_CACHE["ids"])
        if _SUPERSEDED_CACHE["stamp"] == stamp:
            return set(_SUPERSEDED_CACHE["ids"])
        ids = set()
        try:
            with io.open(ASSERTIONS, encoding="utf-8") as f:
                for line in f:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        rec = json.loads(s)
                    except (ValueError, TypeError):
                        continue
                    if isinstance(rec, dict):
                        _replay_assertion(ids, rec)
        except FileNotFoundError:
            _SUPERSEDED_CACHE["stamp"] = None
            _SUPERSEDED_CACHE["ids"] = frozenset()
            return set()
        except (OSError, UnicodeError, TypeError):
            return set(_SUPERSEDED_CACHE["ids"])
        _SUPERSEDED_CACHE["stamp"] = stamp
        _SUPERSEDED_CACHE["ids"] = frozenset(ids)
        return ids


def file_stamp() -> tuple[tuple[int, int], tuple[int, int]]:
    """返回 ((mem_mtime_ns, mem_size), (assertions_mtime_ns, assertions_size)) 双版本戳，与 superseded_ids 对齐精度"""
    try:
        st_mem = os.stat(MEM)
        mem_stamp = (st_mem.st_mtime_ns, st_mem.st_size)
    except OSError:
        mem_stamp = (0, 0)
    try:
        st_as = os.stat(ASSERTIONS)
        assertions_stamp = (st_as.st_mtime_ns, st_as.st_size)
    except OSError:
        assertions_stamp = (0, 0)
    return (mem_stamp, assertions_stamp)


def _entries(text):
    """返回 [(分组, 内容)]，只取 - 开头的非空行。"""
    out = []
    group = ""
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("#"):
            group = s.lstrip("#").strip()
            continue
        if s.startswith("- "):
            body = s[2:].strip()
            if body:
                out.append((group, body))
    return out


def _cutover_ts() -> str:
    """规则切换点：这个时间之前的记账不算。"""
    try:
        with io.open(CUTOVER, encoding="utf-8") as fh:
            return fh.read().strip()
    except FileNotFoundError:
        return ""
    except Exception as e:  # noqa: BLE001
        exc("_cutover_ts", e)
        return ""


def _scan_today() -> int:
    """全量扫 usage.jsonl，汇总「今天的、切换点之后的」added（逐行容错坏 JSON 与空行）。"""
    n = 0
    today = now_bj().strftime("%Y-%m-%d")
    cut = _cutover_ts()
    try:
        fh = io.open(USAGE, encoding="utf-8")
    except FileNotFoundError:
        info("skip", gate="count", reason="no_usage_file")
        return 0
    with fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
                if not isinstance(rec, dict):
                    continue
                ts = str(rec.get("ts", ""))
                if rec.get("event") != "extract" or ts[:10] != today:
                    continue
                if cut and ts < cut:
                    continue
                n += int(rec.get("added") or 0)
            except Exception as e:  # noqa: BLE001
                _sig = s[:64]
                if _sig not in _WARNED_BAD_USAGE:
                    while len(_WARNED_BAD_USAGE) >= 256:
                        _WARNED_BAD_USAGE.pop(next(iter(_WARNED_BAD_USAGE)))
                    _WARNED_BAD_USAGE[_sig] = None
                    warn("usage.bad_line", etype=type(e).__name__, preview=s[:40])
                continue
    return n


def _today_written() -> int:
    """今天自动记了几条（进程内按日缓存，跨日才全量扫一次）。"""
    today = now_bj().strftime("%Y-%m-%d")
    with _TODAY_LOCK:
        if _TODAY["day"] != today:
            _TODAY["day"] = today
            _TODAY["n"] = _scan_today()
        return _TODAY["n"]


def _worth_recording(blob: str, min_chars: int = MIN_BLOB) -> tuple[bool, str]:
    """按需记的闸门：太短不记、配额满不记、总条数满不记(场景与耐久由 LLM 抽取端判定, Gemini 4 Neon)"""
    s = str(blob or "")
    if len(s.strip()) < int(min_chars):
        return False, "对话太短"
    _written = _today_written()
    if _written >= DAILY_CAP:
        info(f"[astr-memory] 今日配额已满（{_written}/{DAILY_CAP}），本轮跳过抽取")
        return False, "今日配额已满(%d)" % DAILY_CAP
    if _active_count(_load_sections()) >= MAX_ENTRIES:
        return False, "记忆已满(%d 条)，不再新增" % MAX_ENTRIES
    return True, ""


# === 计数与陈旧度管理 ===
def _load_counts() -> dict:
    """计数表（进程内缓存；首次调用读盘一次）。"""
    return _counts_sc.load()


def _prune_counts_and_keys(d: dict) -> None:
    """计数落盘前裁剪超限键并同步刷新 usage_keys.json 对账表。"""
    if len(d) > _COUNTS_MAX_KEYS:
        for k2, _ in sorted(d.items(), key=lambda kv: -kv[1])[_COUNTS_MAX_KEYS:]:
            d.pop(k2, None)
    try:
        live = _entry_key_map()
        for k2 in [k for k in d if k not in live]:
            d.pop(k2, None)
        _atomic_write(KEYS, json.dumps(live, ensure_ascii=False))
    except Exception as e:  # noqa: BLE001
        exc("_flush_counts.keys", e)


def _flush_counts(force: bool = False) -> bool:
    """把脏计数落盘；默认 60 秒最多一次。"""
    return _counts_sc.flush(force=force, pre_write=_prune_counts_and_keys)


def _stale_load() -> dict:
    """「最近被提及」侧车(sha12 → epoch 秒)；读不到按空表。"""
    return _stale_sc.load()


def _stale_flush(force: bool = False) -> bool:
    """落盘降权侧车；默认 60 秒最多一次。"""
    return _stale_sc.flush(force=force)


def _stale_touch(bodies) -> int:
    """条目被提及(命中/写入) ⇒ 刷新最近提及时刻；降权随之解除。"""
    now = time.time()
    n = 0
    with _stale_sc.lock:
        d = _stale_sc._raw_locked()
        for b in bodies or ():
            d[mid(b)] = now
            n += 1
        if n:
            _stale_sc.mark_dirty()
    if n:
        _stale_flush()
    return n


def _stamp_body(group, body) -> str:
    """近况统一补〔MM-DD〕戳：先剥/保留 [[公]] 再匹配/补齐，已有戳不重复加。"""
    b = str(body or "").strip()
    if str(group) != "近况":
        return b
    is_pub = b.startswith(PUB_MARK)
    inner = pub_stripped(b) if is_pub else b
    if not _DATE_STAMP_RE.match(inner):
        inner = "〔%s〕%s" % (now_bj().strftime("%m-%d"), inner)
    return (PUB_MARK + inner) if is_pub else inner


def _safe_bj_date(year: int, mm: int, dd: int) -> datetime:
    try:
        return datetime(year, mm, dd, tzinfo=BJ_TZ)
    except ValueError:
        if mm == 2 and dd == 29:
            return datetime(year, 2, 28, tzinfo=BJ_TZ)
        raise


def _entry_stale(body, group, now_ts=None, stale_map=None) -> bool:
    """降权判定(只压排序，不剔除)：近况超 JINKUANG_TTL，或超 STALE_DAYS 未提及。"""
    now_ts = time.time() if now_ts is None else now_ts
    s = str(body or "")
    if str(group) == "近况":
        m = _DATE_STAMP_RE.match(pub_stripped(s))
        if m:
            today = datetime.fromtimestamp(float(now_ts), tz=BJ_TZ)
            mm, dd = int(m.group(1)), int(m.group(2))
            try:
                d = _safe_bj_date(today.year, mm, dd)
                if d > today:
                    d = _safe_bj_date(today.year - 1, mm, dd)
                if (today - d).days > JINKUANG_TTL:
                    return True
            except ValueError:
                pass
    smap = _stale_load() if stale_map is None else stale_map
    age = days_since(smap.get(mid(s)), now_ts)
    return bool(age is not None and age > STALE_DAYS)


def _entry_key_map() -> dict:
    """现存条目 sha12 → 归一后前 60 字（对账用；先剥 PUB_MARK 与选条侧同源）。"""
    out = {}
    for _g, lines in _load_sections().items():
        for b in lines:
            sb = pub_stripped(b)
            out[count_key(sb)] = squeeze_punct(sb)[:60]
    return out


def _bump_count(body: str) -> None:
    """某条记忆被注入一次就 +1。"""
    try:
        with _counts_sc.lock:
            d = _counts_sc._raw_locked()
            k = count_key(body)
            d[k] = int(d.get(k, 0)) + 1
            _counts_sc.mark_dirty()
            _flush_counts()
    except Exception as e:  # noqa: BLE001
        exc("_bump_count", e)


# === 分区路由与断言 ===
def _route(fact: str) -> str:
    """按内容路由分组：事务 > 偏好 > 近况 > 世界书 > 她自己 > 日常 > 大人。"""
    s = str(fact or "")
    if re.search(r"项目|工作|上班|图纸|交付|截止|期限|待办|要做|赶|甲方|方案|软件|代码|插件|脚本|测试", s):
        return "事务"
    if re.search(r"喜欢|讨厌|爱吃|不爱吃|偏好|嫌|忌口|过敏|口味|受不了", s):
        return "偏好"
    if re.search(r"今天|最近|这两天|这会儿|现在|这周|今晚|刚刚|昨天", s):
        return "近况"
    if re.search(r"设定|世界|规矩|口径|机器|屋子|家里|叫LANE|跑着", s):
        return "世界书"
    if re.search(r"短发|疤|衬衫|女仆装|围裙|内衣|肩带|身高|一米|体重|扎头", s):
        return "她自己"
    if re.search(r"每天|习惯|一般|通常|作息|夜里|早上|睡前", s):
        return "日常"
    return "大人"


def _parse_sections(text: str) -> dict:
    secs = {n: [] for n in SECTIONS}
    cur = "事实"
    for line in str(text or "").splitlines():
        s = line.strip()
        if s.startswith("#"):
            name = s.lstrip("#").strip()
            if name == "长期记忆":
                continue
            secs.setdefault(name, [])
            cur = name
            continue
        if s.startswith("- "):
            body = s[2:].strip()
            if body:
                secs.setdefault(cur, []).append(body)
    return secs


def _load_sections() -> dict:
    return _parse_sections(_load())


def _render(secs: dict) -> str:
    out = [
        "# 长期记忆", "",
        "> 每行一条，以减号加空格开头。# 开头的是分组。可直接用记事本改。",
        "> 写法：一条一句完整的话，带具体细节；同主题合成一条，别拆碎。",
        "> 人称：关于大人写「她」，关于我自己写「我」。", "",
    ]
    for name in SECTIONS:
        out.append("## " + name)
        out.append("")
        for body in secs.get(name, []):
            out.append("- " + body)
        out.append("")
    for name, items in secs.items():
        if name in SECTIONS:
            continue
        out.append("## " + name)
        out.append("")
        for body in items:
            out.append("- " + body)
        out.append("")
    return "\n".join(out)


def _append_assertions(recs: list) -> None:
    """侧车批量追加（单次 _ASSERT_LOCK 与文件打开）；写失败向上抛错供事务回滚。"""
    if not recs:
        return
    try:
        ts = now_bj().strftime("%Y-%m-%dT%H:%M:%S")
        lines = []
        for r in recs:
            rec = dict(r)
            rec.setdefault("ts", ts)
            lines.append(json.dumps(rec, ensure_ascii=False) + "\n")
        with _ASSERT_LOCK:
            os.makedirs(DATA, exist_ok=True)
            with io.open(ASSERTIONS, "a", encoding="utf-8") as f:
                f.writelines(lines)
    except Exception as e:  # noqa: BLE001
        exc("_append_assertions", e)
        raise


def _compact_assertions(live_ids: set) -> tuple[int, int]:
    """压缩 assertions.jsonl：仅保留仍存活条目的最新一条断言，清除归档旧条与冗余历史"""
    with _ASSERT_LOCK:
        try:
            with io.open(ASSERTIONS, encoding="utf-8") as f:
                raw_lines = [ln.strip() for ln in f if ln.strip()]
        except (OSError, UnicodeError, TypeError) as e:
            exc("_compact_assertions", e)
            return 0, 0
        latest = {}
        order = []
        changed = False
        for s in raw_lines:
            try:
                rec = json.loads(s)
            except (ValueError, TypeError):
                changed = True
                continue
            if not isinstance(rec, dict):
                changed = True
                continue
            rid = str(rec.get("id") or "")
            if not rid or rid not in live_ids:
                changed = True
                continue
            rec = dict(rec)
            if rec.get("ev") == "supersede" and str(rec.get("supersedes") or "") not in live_ids:
                rec["ev"] = "add"
                rec.pop("supersedes", None)
                rec.pop("old", None)
                changed = True
            if rid in latest:
                order.remove(rid)
                changed = True
            latest[rid] = rec
            order.append(rid)
        kept_lines = [json.dumps(latest[rid], ensure_ascii=False) + "\n" for rid in order]
        if changed or len(kept_lines) != len(raw_lines):
            _atomic_write(ASSERTIONS, "".join(kept_lines))
            _SUPERSEDED_CACHE["stamp"] = None
            _SUPERSEDED_CACHE["ids"] = frozenset()
        return len(raw_lines), len(kept_lines)


def _active_count(secs: dict, self_cap=None, dead=None) -> int:
    """统计有效记忆条数（剔除 superseded_ids 已作废旧条）。"""
    _dead = superseded_ids() if dead is None else dead
    total = 0
    for k, items in (secs or {}).items():
        if self_cap is not None and (k == "她自己") != bool(self_cap):
            continue
        total += sum(1 for b in (items or ()) if mid(b) not in _dead)
    return total


def _append_if_absent(secs: dict, group: str, body: str) -> bool:
    """跨全组查 mid(x) == mid(body)：同组已存在不重复追加（返回 False），跨组存在则迁入 group，否则新增。"""
    target = mid(body)
    for g, items in secs.items():
        for i, x in enumerate(items):
            if mid(x) == target:
                if g == group:
                    return False
                items.pop(i)
                secs.setdefault(group, []).append(body)
                return True
    secs.setdefault(group, []).append(body)
    return True


def _put(secs: dict, group: str, body: str, ev: dict = None, dead: set = None):
    """纯内存变换：去重/同组同主题取代/新增，返回待写断言 dict（跳过则返回 None）；不触盘(极性反转交由 LLM 抽取端判定, Gemini 4 Neon)"""
    ev = dict(ev or {})
    body = _stamp_body(group, body)
    body_cmp = strip_date_stamp(body)
    _sup = dead if dead is not None else set()
    key = topic_key(body)

    # 先全库去重(跳过已作废旧条，允许改口后复活)
    for items in secs.values():
        for old in items:
            if mid(old) not in _sup and similar(body_cmp, strip_date_stamp(old)):
                return None
    # 同组同主题取代
    same_group = list(secs.get(group) or ())
    if key:
        for old in same_group:
            if mid(old) not in _sup and topic_key(old) == key:
                _append_if_absent(secs, group, body)
                return dict(ev, ev="supersede", id=mid(body), supersedes=mid(old), group=group, old=old[:60])
    _append_if_absent(secs, group, body)
    return dict(ev, ev="add", id=mid(body), group=group, body=body[:80])


# === 写入提交与指令文本 ===
def commit_facts(
    items,
    ev: dict = None,
    *,
    max_new: int = None,
    check_channel_cap: bool = True,
    check_daily_cap: bool = True,
) -> list:
    """单一写事务：加锁 → 复检日配额与容量（库满仅拦净增 add）→ 写 memory.md 并保留快照 → 侧车失败自动回滚。"""
    if WRITE_OFF:
        _write_off_skip("commit_facts")
        return []
    pairs = list(items or ())
    if not pairs:
        return []
    with _W_LOCK:
        if check_daily_cap:
            rem_daily = max(0, DAILY_CAP - _today_written())
            if rem_daily <= 0:
                return []
            if max_new is None or rem_daily < max_new:
                max_new = rem_daily
        orig_raw = _load()
        secs = _parse_sections(orig_raw)
        before_secs = {k: list(v) for k, v in secs.items()}
        dead = superseded_ids()
        added = []
        pending = []
        for group, body in pairs:
            if max_new is not None and len(added) >= max_new:
                break
            full_total = _active_count(secs, dead=dead) >= MAX_ENTRIES
            self_cap = (group == "她自己")
            full_chan = check_channel_cap and (
                _active_count(secs, self_cap=self_cap, dead=dead) >= (CAP_SELF if self_cap else CAP_ADULT)
            )
            stamped = _stamp_body(group, body)
            trial = {k: list(v) for k, v in secs.items()} if (full_total or full_chan) else secs
            rec = _put(trial, group, stamped, ev=ev, dead=dead)
            if rec is None:
                continue
            if rec.get("ev") == "add" and (full_total or full_chan):
                continue
            if trial is not secs:
                secs = trial
            _replay_assertion(dead, rec)
            pending.append(rec)
            added.append(stamped)
        if not pending:
            return []
        wrote_mem = secs != before_secs
        if wrote_mem:
            _atomic_write(MEM, _render(secs))
        try:
            _append_assertions(pending)
        except Exception:
            if wrote_mem:
                try:
                    _atomic_write(MEM, orig_raw)
                except Exception as rb_err:  # noqa: BLE001
                    exc("commit_facts.rollback", rb_err)
            raise
        if check_daily_cap:
            _usage("extract", added=len(added))
        _stale_touch(added)
        return added


def _atomic_write(path: str, body: str) -> None:
    """先写同目录唯一临时件、flush+fsync 后 os.replace（含 PermissionError 短退避），避免半份落盘"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = "%s.%d.%d.%s.tmp" % (path, os.getpid(), threading.get_ident(), secrets.token_hex(4))
    try:
        with io.open(tmp, "w", encoding="utf-8") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        for _delay in (0.01, 0.02, 0.04, None):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if _delay is None:
                    raise
                time.sleep(_delay)
    except Exception:
        with contextlib.suppress(OSError):
            if os.path.exists(tmp):
                os.remove(tmp)
        raise


def write_lock():
    """所有记忆写入口共用同一把锁；锁内必须重新读取再修改。"""
    return _W_LOCK


def _save(secs: dict) -> None:
    if WRITE_OFF:
        _write_off_skip("_save")
        return
    with _W_LOCK:
        _atomic_write(MEM, _render(secs))


def mem_cmd_text(arg: str) -> str:
    """记忆管理命令文本生成：/mem | /mem <组名> | /mem add [组名] 内容 | /mem del 序号 | /mem compact。"""
    a = (arg or "").strip()
    secs = _load_sections()
    if not a:
        dead = superseded_ids()
        total = _active_count(secs, dead=dead)
        out = ["记忆 %d 条／上限 %d｜今日自动 %d 条（上限 %d）" % (total, MAX_ENTRIES, _today_written(), DAILY_CAP)]
        for name in list(SECTIONS) + [k for k in secs if k not in SECTIONS]:
            n = sum(1 for b in (secs.get(name) or []) if mid(b) not in dead)
            if n:
                out.append("· %s %d" % (name, n))
        out.append("看某组：/mem 偏好｜记：/mem add 偏好 内容｜删：/mem del 序号｜归档：/mem compact")
        return "\n".join(out)
    if a in secs or a in SECTIONS:
        dead = superseded_ids()
        items = _entries(_load())
        picked = [(i, b) for i, (g, b) in enumerate(items, 1) if g == a and mid(b) not in dead]
        if not picked:
            return "「%s」还没有条目." % a
        body = "\n".join("%2d. %s" % (i, b) for i, b in picked[:30])
        if len(picked) > 30:
            body += "\n…（仅显示前 30 条，共 %d 条）" % len(picked)
        return "【%s】%d 条\n%s" % (a, len(picked), body)
    if a == "compact":
        if WRITE_OFF:
            _write_off_skip("mem_compact")
            return "停写中，未归档（旧件已停用）"
        with _W_LOCK:
            secs = _load_sections()
            dead = superseded_ids()
            archived = []
            kept_secs = {}
            for g, bodies in secs.items():
                keep_list = []
                for b in bodies:
                    if mid(b) in dead:
                        archived.append("[%s] %s" % (g, b))
                    else:
                        keep_list.append(b)
                kept_secs[g] = keep_list
            live_ids = {mid(b) for bodies in kept_secs.values() for b in bodies}
            if archived:
                stamp = now_bj().strftime("%Y-%m-%d %H:%M")
                arc_path = os.path.join(DATA, "memory_archive.md")
                arc_existed = os.path.exists(arc_path)
                prev_arc = ""
                if arc_existed:
                    with open(arc_path, "r", encoding="utf-8") as _af:
                        prev_arc = _af.read()
                chunk = "## 归档 %s（%d 条）\n%s\n\n" % (stamp, len(archived), "\n".join("- " + x for x in archived))
                _atomic_write(arc_path, prev_arc + chunk)
                try:
                    _save(kept_secs)
                except Exception:
                    try:
                        if arc_existed:
                            _atomic_write(arc_path, prev_arc)
                        elif os.path.exists(arc_path):
                            os.remove(arc_path)
                    except Exception as rb_err:  # noqa: BLE001
                        exc("mem_compact.rollback_arc", rb_err)
                    raise
            old_a, new_a = _compact_assertions(live_ids)
            if not archived and old_a == new_a:
                return "没有需要归档的已作废旧条"
        if archived:
            return "已归档 %d 条作废旧条到 memory_archive.md（断言 %d→%d），当前有效 %d 条" % (
                len(archived), old_a, new_a, len(live_ids),
            )
        return "已压缩断言日志（%d→%d 条），当前有效 %d 条" % (old_a, new_a, len(live_ids))
    if a.startswith("add ") or a.startswith("add："):
        rest = a[4:].lstrip("： ").strip()
        group = "事实"
        for name in secs:
            if rest.startswith(name + " ") or rest.startswith(name + "："):
                group = name
                rest = rest[len(name):].lstrip("： ").strip()
                break
        rest = re.sub(r"[\r\n]+", " ", rest).strip()
        if not rest:
            return "用法：/mem add [分组] 内容"
        if WRITE_OFF:
            _write_off_skip("mem_add")
            return "停写中，未记（旧件已停用）：%s" % rest[:30]
        added = commit_facts([(group, rest)], ev={"src": "mem_cmd"}, check_channel_cap=False, check_daily_cap=False)
        if not added:
            if _active_count(_load_sections()) >= MAX_ENTRIES:
                return "记忆已满（%d 条），先删几条再记." % MAX_ENTRIES
            return "已有相近记忆，未重复记录：%s" % rest[:30]
        return "记到「%s」：%s" % (group, added[0][:30])
    if a.startswith("del "):
        try:
            idx = int(a[4:].strip())
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.mem_cmd", e)
            return "用法：/mem del 序号"
        with _W_LOCK:
            raw = _load()
            items = _entries(raw)
            if idx < 1 or idx > len(items):
                return "序号越界，共 %d 条" % len(items)
            target = items[idx - 1][1]
            if WRITE_OFF:
                _write_off_skip("mem_del")
                return "停写中，未删（旧件已停用）：%s" % target[:40]
            out = []
            _seen = 0
            for _line in raw.splitlines():
                _s = _line.strip()
                if _s.startswith("- ") and _s[2:].strip():
                    _seen += 1
                    if _seen == idx:
                        continue
                out.append(_line)
            _atomic_write(MEM, "\n".join(out) + "\n")
            # Gemini 4 Neon: 若 memory.md 中仍保留同文副本则不写 ev=del, 避免把剩余副本一并隐藏
            _target_id = str(mid(target))
            _still_present = any(
                _l.strip().startswith("- ") and str(mid(_l.strip()[2:].strip())) == _target_id
                for _l in out
            )
            try:
                if not _still_present:
                    _append_assertions([{
                        "ev": "del",
                        "id": _target_id,
                        "ts": now_bj().strftime("%Y-%m-%dT%H:%M:%S"),
                    }])
            except Exception:
                try:
                    _atomic_write(MEM, raw)
                except Exception as rb_err:  # noqa: BLE001
                    exc("mem_cmd.del.rollback", rb_err)
                raise
            if not _still_present:
                with _counts_sc.lock:
                    _cd = _counts_sc._raw_locked()
                    if _cd.pop(count_key(target), None) is not None:
                        _counts_sc.mark_dirty()
                        _flush_counts(force=True)
                with _stale_sc.lock:
                    _sd = _stale_sc._raw_locked()
                    _popped_id = _sd.pop(_target_id, None) is not None
                    _popped_ck = _sd.pop(count_key(target), None) is not None
                    if _popped_id or _popped_ck:
                        _stale_sc.mark_dirty()
                        _stale_sc.flush(force=True)
        return "删掉了：%s" % target[:40]
    return "用法：/mem | /mem add 正文 | /mem del 序号"
