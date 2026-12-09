# -*- coding: utf-8 -*-
# memory_store.py —— 记忆文件读写、侧车管理、过期判定与溯源（Layer 1）
# 做什么:管理 memory.md 与 5 侧车读写、原子落盘、/mem 命令、复活去重与双版本戳
# 入口:_ensure _load _entries _load_sections _render _route _put _save _append_if_absent
#   _load_counts _bump_count _flush_counts _stale_load _stale_flush _stale_touch _stamp_body _entry_stale
#   _usage _today_written _worth_recording file_stamp superseded_ids health_report mem_cmd_text write_lock
# 判据:python3 -m compileall -q astr-memory
# 变更:2026-12-02(Gemini 4 Neon): 移除 bind() 改为严格 Layer 1；补 _ASSERT_LOCK；修 _scan_today 逐行容错、
#   _stamp_body/_entry_stale 对 [[公]]+〔MM-DD〕处理、_append_if_absent 复活不重复追加、/mem add 复活断言与双 mtime 版本戳
# 踩过:复活仅写 assertions.jsonl 不改 memory.md，file_stamp 必须返回 (mem_mtime, assertions_mtime) 双戳
# 依赖:标准库 + astrbot.api.logger + .abshared + .pluginlog + .memory_const

import contextlib
import io
import json
import os
import re
import secrets
import threading
import time
from datetime import datetime

from astrbot.api import logger

from .abshared import BJ_TZ, now_bj
from .pluginlog import exc, info
from .memory_const import (
    DAILY_CAP, JINKUANG_TTL, MAX_ENTRIES, MIN_BLOB, PUB_MARK, SECTIONS, STALE_DAYS, WRITE_OFF,
    _COUNTS_MAX_KEYS, _COUNTS_WRITE_MIN_GAP, _DURABLE_RE, _PUT_STOP_BIGRAM, _SCENE_RE,
    bigrams, count_key, days_since, has_neg, mid, pub_stripped, similar, squeeze_punct, topic_key,
)

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
MEM = os.path.join(DATA, "memory.md")
USAGE = os.path.join(DATA, "usage.jsonl")
ASSERTIONS = os.path.join(DATA, "assertions.jsonl")
STALE = os.path.join(DATA, "stale.json")
CUTOVER = os.path.join(DATA, "cap-cutover.txt")
COUNTS = os.path.join(DATA, "usage_counts.json")
KEYS = os.path.join(DATA, "usage_keys.json")

_OFF_LOGGED = {"done": False}
_TODAY = {"day": "", "n": 0}
_TODAY_LOCK = threading.RLock()
_COUNTS = {"d": None, "dirty": False, "last_write": 0.0}
_COUNTS_LOCK = threading.RLock()
_STALE = {"d": None, "last_write": 0.0}
_STALE_LOCK = threading.RLock()
_ASSERT_LOCK = threading.RLock()
_W_LOCK = threading.RLock()

# 兼容别名（供 check-usage-keys.py 同源正则校验及旧名引用）
_squeeze_punct = squeeze_punct
_mid = mid


def _write_off_skip(where: str) -> None:
    """停写期间唯一的留痕点：gate=write_off，一行 skip。"""
    if _OFF_LOGGED["done"]:
        return
    _OFF_LOGGED["done"] = True
    info("skip", gate="write_off", where=where)


def health_report(now=None):
    """记忆入口体检：条目数、最后一次 inject 距今多久，给出 empty/stale/ok。"""
    now = now or now_bj()
    try:
        with io.open(MEM, encoding="utf-8") as f:
            entries = sum(1 for ln in f if ln.strip().startswith("- "))
    except OSError:
        entries = 0
    last = None
    try:
        with io.open(USAGE, encoding="utf-8") as f:
            for ln in f:
                if '"inject"' not in ln:
                    continue
                try:
                    last = datetime.fromisoformat(json.loads(ln)["ts"])
                except (ValueError, KeyError):
                    continue
    except OSError:
        last = None
    if last is not None and last.tzinfo is None and now.tzinfo is not None:
        last = last.replace(tzinfo=now.tzinfo)
    elif last is not None and last.tzinfo is not None and now.tzinfo is None:
        now = now.replace(tzinfo=last.tzinfo)
    age_h = None if last is None else (now - last).total_seconds() / 3600.0
    if entries == 0:
        status = "empty"
    elif age_h is None or age_h > 24.0:
        status = "stale"
    else:
        status = "ok"
    return {
        "entries": entries,
        "last_inject": None if last is None else last.isoformat(),
        "age_hours": None if age_h is None else round(age_h, 1),
        "status": status,
    }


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
            if event == "extract":
                _TODAY["n"] += int(detail.get("added") or 0)
    except Exception as e:  # noqa: BLE001
        exc("_usage", e)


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


def superseded_ids() -> set:
    """被新条目取代的旧条 id 集合：按断言日志时序重放，后续同 id 再次 add 或 supersede 新落即复活。"""
    ids = set()
    with _ASSERT_LOCK:
        try:
            with io.open(ASSERTIONS, encoding="utf-8") as f:
                for line in f:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        rec = json.loads(s)
                    except Exception:  # noqa: BLE001
                        continue
                    if not isinstance(rec, dict):
                        continue
                    ev = rec.get("ev")
                    if ev == "supersede":
                        if rec.get("supersedes"):
                            ids.add(str(rec["supersedes"]))
                        if rec.get("id"):
                            ids.discard(str(rec["id"]))
                    elif ev == "add" and rec.get("id"):
                        ids.discard(str(rec["id"]))
        except FileNotFoundError:
            return set()
    return ids


def file_stamp() -> tuple[float, float]:
    """返回 (mem_mtime, assertions_mtime) 双版本戳，确保复活仅写侧车时缓存立即失效。"""
    try:
        mem_mtime = os.path.getmtime(MEM)
    except OSError:
        mem_mtime = 0.0
    try:
        assertions_mtime = os.path.getmtime(ASSERTIONS)
    except OSError:
        assertions_mtime = 0.0
    return (mem_mtime, assertions_mtime)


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
                exc("_scan_today.line", e)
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


def _worth_recording(blob: str) -> tuple[bool, str]:
    """按需记的闸门：太短不记、场景不记、无耐久词不记、配额满不记、总条数满不记。"""
    s = str(blob or "")
    if len(s) < MIN_BLOB:
        return False, "对话太短"
    if _SCENE_RE.search(s):
        return False, "亲密场景不入长期记忆"
    if not _DURABLE_RE.search(s):
        return False, "这段没有值得长期记住的信息"
    _written = _today_written()
    if _written >= DAILY_CAP:
        logger.info(f"[astr-memory] 今日配额已满（{_written}/{DAILY_CAP}），本轮跳过抽取")
        return False, "今日配额已满(%d)" % DAILY_CAP
    if _active_count(_load_sections()) >= MAX_ENTRIES:
        return False, "记忆已满(%d 条)，不再新增" % MAX_ENTRIES
    return True, ""


def _load_counts() -> dict:
    """计数表（进程内缓存；首次调用读盘一次）。"""
    with _COUNTS_LOCK:
        if _COUNTS["d"] is None:
            try:
                with io.open(COUNTS, encoding="utf-8") as f:
                    d = json.loads(f.read() or "{}")
            except FileNotFoundError:
                d = {}
            except Exception as e:  # noqa: BLE001
                exc("_load_counts", e)
                d = {}
            _COUNTS["d"] = d if isinstance(d, dict) else {}
        return _COUNTS["d"]


def _write_counts(d: dict) -> None:
    """计数表唯一写口。"""
    _atomic_write(COUNTS, json.dumps(d, ensure_ascii=False))


def _flush_counts(force: bool = False) -> bool:
    """把脏计数落盘；默认 60 秒最多一次。"""
    with _COUNTS_LOCK:
        if not _COUNTS["dirty"] or _COUNTS["d"] is None:
            return False
        now = time.time()
        if not force and now - _COUNTS["last_write"] < _COUNTS_WRITE_MIN_GAP:
            return False
        d = _COUNTS["d"]
        if len(d) > _COUNTS_MAX_KEYS:
            for k2, _ in sorted(d.items(), key=lambda kv: -kv[1])[_COUNTS_MAX_KEYS:]:
                d.pop(k2, None)
        # 2026-12-02(Gemini 4 Neon): _entry_key_map 移入 try/except 内防读盘异常中断计数落盘
        try:
            live = _entry_key_map()
            if live:
                for k2 in [k for k in d if k not in live]:
                    d.pop(k2, None)
                _atomic_write(KEYS, json.dumps(live, ensure_ascii=False))
        except Exception as e:  # noqa: BLE001
            exc("_flush_counts.keys", e)
        try:
            _write_counts(d)
        except Exception as e:  # noqa: BLE001
            exc("_flush_counts", e)
            return False
        _COUNTS["dirty"] = False
        _COUNTS["last_write"] = now
        return True


def _stale_load() -> dict:
    """「最近被提及」侧车(sha12 → epoch 秒)；读不到按空表。"""
    with _STALE_LOCK:
        if _STALE["d"] is None:
            try:
                with io.open(STALE, encoding="utf-8") as f:
                    d = json.loads(f.read() or "{}")
            except FileNotFoundError:
                d = {}
            except Exception as e:  # noqa: BLE001
                exc("_stale_load", e)
                d = {}
            _STALE["d"] = d if isinstance(d, dict) else {}
        return _STALE["d"]


def _stale_flush(force: bool = False) -> bool:
    """落盘降权侧车；默认 60 秒最多一次。"""
    with _STALE_LOCK:
        if _STALE["d"] is None:
            return False
        now = time.time()
        if not force and now - _STALE["last_write"] < _COUNTS_WRITE_MIN_GAP:
            return False
        try:
            _atomic_write(STALE, json.dumps(_STALE["d"], ensure_ascii=False))
        except Exception as e:  # noqa: BLE001
            exc("_stale_flush", e)
            return False
        _STALE["last_write"] = now
        return True


def _stale_touch(bodies) -> int:
    """条目被提及(命中/写入) ⇒ 刷新最近提及时刻；降权随之解除。"""
    d = _stale_load()
    now = time.time()
    n = 0
    with _STALE_LOCK:
        for b in bodies or ():
            d[mid(b)] = now
            n += 1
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
    if not re.match(r"^〔\d{2}-\d{2}〕", inner):
        inner = "〔%s〕%s" % (now_bj().strftime("%m-%d"), inner)
    return (PUB_MARK + inner) if is_pub else inner


def _entry_stale(body, group, now_ts=None) -> bool:
    """降权判定(只压排序，不剔除)：近况超 JINKUANG_TTL，或超 STALE_DAYS 未提及。"""
    now_ts = time.time() if now_ts is None else now_ts
    s = str(body or "")
    if str(group) == "近况":
        inner = pub_stripped(s)
        m = re.match(r"^〔(\d{2})-(\d{2})〕", inner)
        if m:
            today = datetime.fromtimestamp(float(now_ts), tz=BJ_TZ)
            try:
                d = datetime(today.year, int(m.group(1)), int(m.group(2)), tzinfo=BJ_TZ)
                if d > today:
                    d = d.replace(year=today.year - 1)
                if (today - d).days > JINKUANG_TTL:
                    return True
            except ValueError:
                return False
    age = days_since(_stale_load().get(mid(s)), now_ts)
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
        with _COUNTS_LOCK:
            d = _load_counts()
            k = count_key(body)
            d[k] = int(d.get(k, 0)) + 1
            _COUNTS["dirty"] = True
            _flush_counts()
    except Exception as e:  # noqa: BLE001
        exc("_bump_count", e)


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


def _load_sections() -> dict:
    secs = {n: [] for n in SECTIONS}
    cur = "事实"
    for line in _load().splitlines():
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


def _assertion(rec: dict) -> None:
    """侧车追加一行（带 _ASSERT_LOCK 锁防并发交错）；失败不挡主流程。"""
    try:
        rec = dict(rec)
        rec.setdefault("ts", now_bj().strftime("%Y-%m-%dT%H:%M:%S"))
        line = json.dumps(rec, ensure_ascii=False) + "\n"
        with _ASSERT_LOCK:
            os.makedirs(DATA, exist_ok=True)
            with io.open(ASSERTIONS, "a", encoding="utf-8") as f:
                f.write(line)
    except Exception as e:  # noqa: BLE001
        exc("_assertion", e)


def _active_count(secs: dict, self_cap=None, dead=None) -> int:
    """2026-12-02(Gemini 4 Neon): 统计有效记忆条数（剔除 superseded_ids 已作废旧条）。"""
    _dead = superseded_ids() if dead is None else dead
    total = 0
    for k, items in (secs or {}).items():
        if self_cap is not None and (k == "她自己") != bool(self_cap):
            continue
        total += sum(1 for b in (items or ()) if mid(b) not in _dead)
    return total


def _append_if_absent(secs: dict, group: str, body: str) -> bool:
    """跨全组查 mid(x) == mid(body)：已存在则不重复追加（返回 False），否则追加到 group。"""
    target = mid(body)
    for items in secs.values():
        for x in items:
            if mid(x) == target:
                return False
    secs.setdefault(group, []).append(body)
    return True


def _put_features(text: str) -> set:
    """2026-12-07(Gemini 4 Neon): 提取极性覆写重叠特征——中文取 2 字滑窗去停用词，连续英文/数字按整词计 1 token。"""
    s = str(text or "").lower()
    feats = set(re.findall(r"[a-z0-9_]+", s))
    for run in re.findall(r"[\u4e00-\u9fff]+", s):
        for idx in range(len(run) - 1):
            bg = run[idx:idx + 2]
            if bg not in _PUT_STOP_BIGRAM:
                feats.add(bg)
    return feats


def _put(secs: dict, group: str, body: str, ev: dict = None, defer_assertions: list = None) -> bool:
    """写入一条：同主题/同组相反极性旧条按过去时保留，新条追加并落 assertions.jsonl；复活不重复追加。"""
    if WRITE_OFF:
        _write_off_skip("_put")
        return False
    ev = dict(ev or {})
    body = _stamp_body(group, body)
    global_list = [(g, i) for g, items in secs.items() for i in range(len(items))]
    key = topic_key(body)
    _sup = set(superseded_ids())
    if defer_assertions:
        for _r in defer_assertions:
            if _r.get("ev") == "supersede" and _r.get("supersedes"):
                _sup.add(str(_r["supersedes"]))
            elif _r.get("ev") == "add" and _r.get("id"):
                _sup.discard(str(_r["id"]))

    def _emit(rec: dict) -> None:
        # 2026-12-07(Gemini 4 Neon): 支持 defer_assertions 延迟追加，确保 memory.md 先落盘再写 assertions.jsonl
        if defer_assertions is not None:
            defer_assertions.append(rec)
        else:
            _assertion(rec)

    # 先去重（跳过已作废旧条，允许改口后复活）
    for g, i in global_list:
        old = secs[g][i]
        if mid(old) in _sup:
            continue
        if similar(body, old):
            return False
    # 2026-12-07(Gemini 4 Neon): 极性覆写仅限同组触发，整词英文 + shared>=3 且覆盖较短句特征 >=50%
    new_neg = has_neg(body)
    new_feats = _put_features(body)
    for old in secs.get(group) or ():
        if mid(old) in _sup:
            continue
        if new_neg != has_neg(old):
            old_feats = _put_features(old)
            shared = new_feats & old_feats
            min_len = min(len(new_feats), len(old_feats))
            if len(shared) >= 3 and min_len > 0 and len(shared) * 2 >= min_len:
                _append_if_absent(secs, group, body)
                _emit(dict(ev, ev="supersede", id=mid(body), supersedes=mid(old), group=group, old=old[:60]))
                _stale_touch([body])
                return True
    # 同主题取代（与极性覆写保持落组一致，统一落入 group）
    for g, i in global_list:
        old = secs[g][i]
        if mid(old) in _sup:
            continue
        if key and topic_key(old) == key:
            _append_if_absent(secs, group, body)
            _emit(dict(ev, ev="supersede", id=mid(body), supersedes=mid(old), group=group, old=old[:60]))
            _stale_touch([body])
            return True
    _append_if_absent(secs, group, body)
    _emit(dict(ev, ev="add", id=mid(body), group=group, body=body[:80]))
    _stale_touch([body])
    return True


def _atomic_write(path: str, body: str) -> None:
    """先写同目录唯一临时件再 os.replace，避免半份落盘。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = "%s.%d.%d.%s.tmp" % (path, os.getpid(), threading.get_ident(), secrets.token_hex(4))
    try:
        with io.open(tmp, "w", encoding="utf-8") as f:
            f.write(body)
        os.replace(tmp, path)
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
    """记忆管理命令文本生成：/mem | /mem <组名> | /mem add [组名] 内容 | /mem del 序号。"""
    a = (arg or "").strip()
    secs = _load_sections()
    if not a:
        # 2026-12-02(Gemini 4 Neon): 概览总数与分组计数统一剔除 superseded_ids()，口径与 _active_count 一致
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
        # 2026-12-02(Gemini 4 Neon): 明细列表同步剔除 superseded_ids()，保留原文件行序以便 /mem del 对齐
        dead = superseded_ids()
        items = _entries(_load())
        picked = [(i, b) for i, (g, b) in enumerate(items, 1) if g == a and mid(b) not in dead]
        if not picked:
            return "「%s」还没有条目。" % a
        body = "\n".join("%2d. %s" % (i, b) for i, b in picked[:30])
        return "【%s】%d 条\n%s" % (a, len(picked), body)
    if a == "compact":
        # 2026-12-03(Gemini 4 Neon): 手动归档已被 supersede 的旧条到 memory_archive.md，保持主库轻快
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
            if not archived:
                return "没有需要归档的已作废旧条"
            stamp = now_bj().strftime("%Y-%m-%d %H:%M")
            # 2026-12-03(Gemini 4 Neon): MEM 为 str，改用 os.path 拼接并读取旧归档
            arc_path = os.path.join(DATA, "memory_archive.md")
            prev_arc = ""
            if os.path.exists(arc_path):
                with open(arc_path, "r", encoding="utf-8") as _af:
                    prev_arc = _af.read()
            chunk = "## 归档 %s（%d 条）\n%s\n\n" % (stamp, len(archived), "\n".join("- " + x for x in archived))
            _atomic_write(arc_path, prev_arc + chunk)
            _save(kept_secs)
        return "已归档 %d 条作废旧条到 memory_archive.md，当前有效 %d 条" % (len(archived), _active_count(kept_secs))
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
        with _W_LOCK:
            secs = _load_sections()
            dead_now = superseded_ids()
            total_now = _active_count(secs, dead=dead_now)
            rest = _stamp_body(group, rest)
            was_dead = mid(rest) in dead_now
            appended = _append_if_absent(secs, group, rest)
            # 2026-12-02(Gemini 4 Neon): 复活旧条同样使有效条数 +1，同步受 MAX_ENTRIES 约束
            if (appended or was_dead) and total_now >= MAX_ENTRIES:
                if appended:
                    secs[group].pop()
                return "记忆已满（%d 条），先删几条再记。" % MAX_ENTRIES
            # 2026-12-07(Gemini 4 Neon): 先落盘 memory.md 再写 assertions.jsonl
            if appended:
                _save(secs)
            if was_dead:
                _assertion({"ev": "add", "id": mid(rest), "group": group, "body": rest[:80], "src": "mem_cmd"})
            _stale_touch([rest])
        return "记到「%s」：%s" % (group, rest[:30])
    if a.startswith("del "):
        try:
            idx = int(a[4:].strip())
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.mem_cmd", e)
            return "用法：/mem del 序号"
        with _W_LOCK:
            items = _entries(_load())
            if idx < 1 or idx > len(items):
                return "序号越界，共 %d 条" % len(items)
            target = items[idx - 1][1]
            if WRITE_OFF:
                _write_off_skip("mem_del")
                return "停写中，未删（旧件已停用）：%s" % target[:40]
            out = []
            _seen = 0
            for _line in _load().splitlines():
                _s = _line.strip()
                if _s.startswith("- ") and _s[2:].strip():
                    _seen += 1
                    if _seen == idx:
                        continue
                out.append(_line)
            _atomic_write(MEM, "\n".join(out) + "\n")
        return "删掉了：%s" % target[:40]
    return "用法：/mem | /mem add 正文 | /mem del 序号"
