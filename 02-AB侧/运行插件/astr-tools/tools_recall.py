# tools_recall.py —— 撤回判读与执行(两段式:收集候选 → 判读 → 复核执行)
# 做什么:撤回判读与执行两段式——先收集候选，再判，最后复核执行，含 recall_ledger.db 认领记账
# 入口:_parse_recall_ids _cmd_text _cmd_mid classify_recall_scope collect_recall_candidates
#   _fallback_after_model parse_judge_ids _why_no_target _txt_sim _rule_dup_block judge_recall
#   execute_recheck model_recall_judge ledger_claim ledger_record
# 判据:python3 -m compileall -q astr-tools 通过；ID 严格解析与两段式撤回判读链一致
# ⚠ 踩过:离线校验可能单独按 AST 编译 _id_int，独立兜底段不可依赖模块常量
# 依赖:tools_const.py、tools_gates.py(safe_int)、pluginlog、asyncio/json/os/re/sqlite3/time
# 被谁用:tools_napcat.py(recall_messages 调本件判读链与记账)
"""撤回：判读(规则＋模型)与执行(复核)分离；禁止末尾数 N 条。"""

import asyncio
import difflib
import json
import os
import re
import sqlite3
import time

from .pluginlog import exc, warn
from .tools_const import (
    DUP_MIN_N, DUP_SIM_THR, JUDGE_TIMEOUT_S, RECALL_BOOT_MARKS,
    RECALL_CONCL_MARKS, RECALL_JUDGE_SYS,
)
from .tools_gates import safe_int
# === 撤回账本存储 ===
RECALL_LEDGER_DB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "recall_ledger.db")


# 模块级 _SCHEMA_READY 缓存，避免批量撤回重复跑 ALTER TABLE
_SCHEMA_READY = set()


def _ledger_conn():
    db_abs = os.path.abspath(RECALL_LEDGER_DB)
    existed = os.path.exists(db_abs)
    os.makedirs(os.path.dirname(db_abs), exist_ok=True)
    con = sqlite3.connect(db_abs, timeout=5)
    try:
        # 开启 WAL 模式并在初始化异常时显式关闭连接防泄漏
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA busy_timeout=5000")
        if not existed or db_abs not in _SCHEMA_READY:
            con.execute("CREATE TABLE IF NOT EXISTS recall_ledger("
                        "cmd_mid TEXT NOT NULL, msg_id TEXT NOT NULL, ok INTEGER NOT NULL, ts REAL NOT NULL,"
                        "text TEXT, at_iso TEXT, umo TEXT,"
                        "PRIMARY KEY(cmd_mid, msg_id))")
            for _col, _typ in (("text", "TEXT"), ("at_iso", "TEXT"), ("umo", "TEXT")):
                try:
                    con.execute("ALTER TABLE recall_ledger ADD COLUMN %s %s" % (_col, _typ))
                except sqlite3.OperationalError as _e:
                    if "duplicate column" not in str(_e).lower():
                        raise
            _SCHEMA_READY.add(db_abs)
        return con
    except Exception:
        con.close()
        raise


def ledger_claim(cmd_mid, msg_ids, stale_sec=120):
    """原子认领要撤的 id，返回 (认领到的 id 列表, 跳过条数)；ok=-1 认领锁 120s。"""
    if not cmd_mid:
        return [], 0
    con = _ledger_conn()
    now = time.time()
    claimed, skipped = [], 0
    try:
        con.execute("BEGIN IMMEDIATE")
        rows = {str(r[0]): (int(r[1] or 0), float(r[2] or 0))
                for r in con.execute("SELECT msg_id, ok, ts FROM recall_ledger WHERE cmd_mid=?",
                                     (str(cmd_mid),))}
        for mid in msg_ids:
            st = rows.get(str(mid))
            if st is not None:
                ok, ts = st
                if ok == 1 or (ok == -1 and now - ts < stale_sec):
                    skipped += 1
                    continue
            con.execute("INSERT OR REPLACE INTO recall_ledger(cmd_mid,msg_id,ok,ts)"
                        " VALUES(?,?,?,?)", (str(cmd_mid), str(mid), -1, now))
            claimed.append(str(mid))
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()
    return claimed, skipped


def ledger_record(cmd_mid, msg_id, ok, text="", at_iso="", umo=""):
    """记账：除 msg_id 外补三锚（原文、时间、会话）；成功写 ok=1 后不被失败覆盖。"""
    if not cmd_mid:
        return
    con = _ledger_conn()
    try:
        if ok:
            con.execute("INSERT OR REPLACE INTO recall_ledger(cmd_mid,msg_id,ok,ts,text,at_iso,umo)"
                        " VALUES(?,?,?,?,?,?,?)",
                        (str(cmd_mid), str(msg_id), 1, time.time(),
                         str(text or "")[:200], str(at_iso or ""), str(umo or "")))
        else:
            con.execute("UPDATE recall_ledger SET ok=0, ts=?, text=?, at_iso=?, umo=?"
                        " WHERE cmd_mid=? AND msg_id=? AND ok<>1",
                        (time.time(), str(text or "")[:200], str(at_iso or ""),
                         str(umo or ""), str(cmd_mid), str(msg_id)))
        con.commit()
    finally:
        con.close()


# 此处必须字面量:离线校验可能单独编译本函数，运行期委托 safe_int(strict_digits=True)，脱离模块时走内置兜底
# === 目标ID与命令解析 ===
def _id_int(value, default=0, lo=-(10 ** 18), hi=10 ** 18):
    """message_id 解析：有符号整数(OneBot/NapCat 实测有负 ID)；运行期委托 safe_int(strict_digits=True, allow_sign=True)，拒 '123.5'。"""
    fn = globals().get("safe_int")
    if callable(fn):
        try:
            return fn(value, default, lo=lo, hi=hi, strict_digits=True, allow_sign=True)
        except TypeError:
            pass  # 兼容旧签名，落内置解析
    n = None
    if isinstance(value, bool) or value is None:
        n = None
    elif isinstance(value, int):
        n = value
    elif isinstance(value, float):
        if value == value and value not in (float("inf"), float("-inf")):
            n = int(value)
    else:
        s = str(value).strip()
        _body = s[1:] if s[:1] in "+-" else s
        if s.isascii() and _body.isdigit():
            n = int(s)
    if n is None:
        n = default
    if n is not None:
        if lo is not None:
            n = max(lo, n)
        if hi is not None:
            n = min(hi, n)
    return n


def _parse_recall_ids(by_id):
    """解析 by_id：JSON 数组或逗号/空白分隔；返回 (want, err, bad)。"""
    want = ()
    raw_ids = ("" if by_id is None else str(by_id)).strip()
    if raw_ids:
        if raw_ids.startswith("["):
            try:
                parsed = json.loads(raw_ids)
            except Exception as e:
                # 可吞:错误已并进返回值
                return (), "参数不合法：by_id 不是合法 JSON 数组（%s）" % e, []
            if not isinstance(parsed, list):
                return (), "参数不合法：by_id 要数组", []
        else:
            parsed = re.split(r"[,\s]+", raw_ids)
        ids, bad = [], []
        for x in parsed:
            v = _id_int(x)
            if v not in (None, 0):
                ids.append(v)
            elif str(x).strip():
                bad.append(str(x).strip())
        want = tuple(ids)
        if not want:
            return (), "参数不合法：by_id 里没有有效 message_id" + ("（非法项：%s）" % "、".join(bad[:6]) if bad else ""), bad
        return want, "", bad
    return want, "", []


def _cmd_text(event):
    """大人的原话（判读用）。"""
    for attr in ("message_str", "message"):
        v = getattr(event, attr, None)
        if v:
            return str(v)
    return ""


def _cmd_mid(event):
    """撤回令那条消息的 message_id——「令之前」的硬边界。"""
    obj = getattr(event, "message_obj", None)
    mid = getattr(obj, "message_id", None) if obj is not None else None
    return "" if mid is None else str(mid)


# === 分类与候选采集 ===
RECALL_FALLBACK_N = 1

RECALL_SINGLE_WORDS = (
    "这条", "那条", "这句", "那一句", "刚才那条", "刚才那句", "就撤这条", "这个",
    "撤回", "撤掉", "撤销", "撤了", "撤回去", "收回", "删掉", "删了",
)
RECALL_PLURAL_WORDS = (
    "这几条", "这几句", "这段", "都撤", "全撤", "上面的", "那几条", "这几", "全部", "一起撤",
)


def classify_recall_scope(text):
    """判数：'not_recall' / 'plural' / 'single' / 'unknown'。先判否定与复数，再判单数。"""
    s = str(text or "")
    if any(w in s for w in ("不用撤", "不要撤", "别撤", "甭撤", "先别", "别删", "不用删")):
        return "not_recall"
    if any(w in s for w in RECALL_PLURAL_WORDS):
        return "plural"
    if re.search(r"(?:[两二三四五六七八九十几\d]+)\s*[条句个]", s) or "上面" in s:
        return "plural"
    if any(w in s for w in RECALL_SINGLE_WORDS):
        return "single"
    return "unknown"


def collect_recall_candidates(msgs, cmd_mid, now, win, bot_id, cap=None, skip_concl=False):
    """候选集合：**令之前**、窗口内、我方发的、带原文；令之后永不进候选。"""
    idx = None
    for k, m in enumerate(msgs):
        if cmd_mid and str(m.get("message_id")) == str(cmd_mid):
            idx = k
            break
    skip = {"boot": 0, "no_raw": 0, "concl": 0, "busy": 0, "expired": 0, "no_cmd": 0}
    if idx is None:
        skip["no_cmd"] = 1
        return [], skip
    bot_uid = safe_int(bot_id, 0, lo=0, strict_digits=True)
    cands = []
    for j in range(idx - 1, -1, -1):
        m = msgs[j]
        _sid = safe_int((m.get("sender") or {}).get("user_id"), None, strict_digits=True)
        if _sid is None or bot_uid <= 0 or _sid != bot_uid:
            continue
        raw = m.get("raw_message")
        if raw in (None, "", {}):
            skip["no_raw"] += 1
            continue
        _ts = safe_int(m.get("time", 0), None, strict_digits=True)
        if _ts is None:
            skip["no_raw"] += 1
            continue
        age = now - _ts
        if age > win:
            skip["expired"] += 1
            continue
        text = str(raw)
        _src = str(m.get("src") or "")
        if not _src:
            if any(w in text for w in RECALL_BOOT_MARKS):
                _src = "boot_notice"
            elif any(w in text for w in RECALL_CONCL_MARKS):
                _src = "concl"
            else:
                _src = "bot"
        if _src == "boot_notice" or any(w in text for w in RECALL_BOOT_MARKS):
            skip["boot"] += 1
            continue
        if not skip_concl and any(w in text for w in RECALL_CONCL_MARKS):
            skip["concl"] += 1
            continue
        if j + 1 < idx:
            _nxt = msgs[j + 1]
            _nxt_uid = safe_int((_nxt.get("sender") or {}).get("user_id"), 0, strict_digits=True)
            _nxt_is_mine = bot_uid > 0 and _nxt_uid == bot_uid
            _nxt_txt = str(_nxt.get("raw_message") or "")
            if not _nxt_is_mine and "撤" not in _nxt_txt:
                skip["busy"] += 1
                continue
        cands.append({"id": m.get("message_id"), "age": age, "text": text[:80], "src": _src})
        if cap and len(cands) >= cap:
            break
    cands.reverse()
    return cands, skip


# parse_judge_ids 与候选 message_id 统一按 str 比对，兼容 str/int 混用
# === 去重判读与规则 ===
def parse_judge_ids(reply, valid_ids):
    """从模型回复里抠 id，只保留候选内 id；抠不出/越界 ⇒ 空。"""
    valid_map = {str(v): v for v in (valid_ids or ())}
    out, seen = [], set()
    for x in re.findall(r"-?\d{3,}", str(reply or "")):
        k = x if x in valid_map else str(int(x))
        if k not in valid_map and not x.startswith("-"):
            _neg = "-" + str(int(x))
            if _neg in valid_map:
                k = _neg  # 模型漏了负号也认回负 ID（正负同尾数时上面已精确命中优先）
        if k in valid_map and k not in seen:
            seen.add(k)
            out.append(valid_map[k])
    return out


def _why_no_target(skip, win):
    bits = []
    if skip.get("no_cmd"):
        bits.append("找不到这条撤回令在历史里的位置")
    if skip.get("boot"):
        bits.append("%d 条是上线通知（不撤）" % skip["boot"])
    if skip.get("no_raw"):
        bits.append("%d 条拿不到原文" % skip["no_raw"])
    if skip.get("concl"):
        bits.append("%d 条带结论（不撤）" % skip["concl"])
    if skip.get("busy"):
        bits.append("%d 条你正在接话（不撤）" % skip["busy"])
    if skip.get("expired"):
        bits.append("%d 条已超 %d 秒" % (skip["expired"], win))
    return "；".join(bits) or "令之前没有我方消息"


def _txt_sim(a, b):
    """0..1 相似度（difflib，纯本地、毫秒级）。"""
    return difflib.SequenceMatcher(None, str(a or ""), str(b or "")).ratio()


def _rule_dup_block(cands, thr=DUP_SIM_THR, min_n=DUP_MIN_N):
    """规则判重复块：两两相似 ≥thr 的连通分量（≥min_n 条）或前 6 字同模板连发。"""
    n = len(cands)
    parent = list(range(n))

    def _find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(a, b):
        ra, rb = _find(a), _find(b)
        if ra != rb:
            parent[rb] = ra

    for i in range(n):
        for j in range(i + 1, n):
            if _txt_sim(cands[i]["text"], cands[j]["text"]) >= thr:
                _union(i, j)
    groups = {}
    for i in range(n):
        groups.setdefault(_find(i), []).append(cands[i])
    best = max(groups.values(), key=len) if groups else []
    ids = [g["id"] for g in best] if len(best) >= min_n else []
    if ids:
        return ids, "重复块 %d 条（相似 ≥%.2f）" % (len(ids), thr)
    tmpl = {}
    for c in cands:
        k = str(c["text"])[:6]
        tmpl.setdefault(k, []).append(c["id"])
    for k, v in tmpl.items():
        if len(v) >= min_n and k.strip():
            return v, "同模板连发 %d 条（模板=%s）" % (len(v), k)
    return [], ""


def _fallback_after_model(cands, scope, why):
    """模型超时/空返回后的降级兜底：规则再判一次 → 复数令按最新 1 条兜底。"""
    ids2, why2 = _rule_dup_block(cands)
    if ids2:
        return {"ids": ids2, "reason": "rule(after %s): %s" % (why, why2), "conf": 0.9,
                "level": "rule_fallback"}
    if scope == "plural":
        n = min(len(cands), RECALL_FALLBACK_N)
        take = cands[-n:]
        return {"ids": [c["id"] for c in take],
                "reason": "rule: plural_floor 只撤最近%d条（模型判读未给出结果：%s；未能判定复数，剩下的请指定）" % (n, why),
                "conf": 0.6, "level": "rule_fallback"}
    return {"ids": [], "reason": why, "conf": 0.0, "level": "none"}


# === 判读执行与复核 ===
async def judge_recall(user_text, cands, model_call=None, timeout=JUDGE_TIMEOUT_S, scope=None):
    """第一段·判（快）：规则 → 模型 → 规则再判或复数兜底。"""
    if not cands:
        return {"ids": [], "reason": "no_candidates", "conf": 0.0, "level": "none"}
    ids, why = _rule_dup_block(cands)
    if ids:
        return {"ids": ids, "reason": "rule: " + why, "conf": 0.9, "level": "rule"}
    if model_call is None:
        return {"ids": [], "reason": "rule_miss_no_model", "conf": 0.0, "level": "none"}
    try:
        reply = await asyncio.wait_for(model_call(user_text, cands), timeout)
    except asyncio.TimeoutError:
        warn("tool", name="recall.judge", ok=0, err="timeout", ms=int(timeout * 1000))
        return _fallback_after_model(cands, scope, "timeout>%.1fs" % timeout)
    except Exception as e:
        _et = type(e).__name__
        exc("recall.judge.model", e)
        if _et in ("NameError", "AttributeError", "TypeError"):
            warn("tool", name="recall.judge.model", ok=0, err="wiring_broken", etype=_et)
        return _fallback_after_model(cands, scope, "model_error:" + _et)
    ids = parse_judge_ids(reply, {c["id"] for c in cands})
    if ids:
        return {"ids": ids, "reason": "model", "conf": 0.5, "level": "model"}
    return _fallback_after_model(cands, scope, "model_empty")


def execute_recheck(ids, cands, win):
    """第二段·执行前的硬守卫复检。返回 (通过 [(age, id)], [{"id","why"}])。"""
    # 候选 message_id 统一按 str 索引比对
    by_id = {str(c["id"]): c for c in cands}
    ok, bad = [], []
    for i in ids:
        c = by_id.get(str(i))
        if c is None:
            bad.append({"id": i, "why": "不在候选内"})
            continue
        if c.get("src") == "boot_notice":
            bad.append({"id": i, "why": "上线通知"})
            continue
        if c.get("age", 0) > win:
            bad.append({"id": i, "why": "已超 %d 秒" % win})
            continue
        ok.append((c["age"], i))
    return ok, bad


async def model_recall_judge(context, event, user_text, cands):
    """只在规则判不出时才走：只喂 id＋前 20 字，交给当前 provider。"""
    prov = await context.get_using_provider_async(umo=str(getattr(event, "unified_msg_origin", "") or "") or None)
    if prov is None:
        warn("tool", name="recall.judge", ok=0, err="no_provider")
        return ""
    lines = ["id=%s %s" % (c["id"], str(c["text"])[:20]) for c in cands]
    prompt = ("大人的话：" + str(user_text or "") + "\n\n候选（只能从这里挑）：\n"
              + "\n".join(lines) + "\n\n要撤哪些 id？只输出 id，逗号分隔；一个都不撤就输出空。")
    resp = await prov.text_chat(prompt=prompt, system_prompt=RECALL_JUDGE_SYS, contexts=[])
    return getattr(resp, "completion_text", "")
