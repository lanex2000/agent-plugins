# -*- coding: utf-8 -*-
# memory_extract.py —— 从对话里抽可记的事实，判值不值得记（Layer 2）
# 做什么:从近期对话抽长期事实，过敏感/注入/机制/外形过滤并走 commit_facts 单一写事务入库
# 入口:run_extract _gen_facts _scrub_upstream _MECH_RE _SELF_LOOK_RE
# 判据:python3 -m compileall -q astr-memory 通过；敏感/注入/机制/外形过滤不误伤正常句
# 变更:2026-12-12[Neon小姐]: 写入统一走 memory_store.commit_facts；相关词抽取复用 memory_const.extract_terms
# 踩过:外部校验可能直接读取本模块 _MECH_RE 与 _SELF_LOOK_RE，须在模块顶层导入保留
# 依赖:标准库 + .pluginlog + .memory_const + .memory_store

import asyncio
import hashlib
import re


from .pluginlog import debug, exc, info
from .memory_const import (
    KNOW_PROMPT, MAX_NEW_PER_RUN, PUB_MARK, SECTIONS,
    _INJECT_RE, _LIMIT_RE, _MECH_RE, _SELF_LOOK_RE, _SENSITIVE_RE, extract_terms, umo_hash,
)
from .memory_store import (
    _load_sections, _route, _usage, _worth_recording, commit_facts, mid, superseded_ids,
)


def _clip120(s: str) -> str:
    """超长句截到最后一个句界(。！？)再收；找不着句界才硬截 120。"""
    t = str(s or "")
    if len(t) <= 120:
        return t
    head = t[:120]
    cut = max(head.rfind("。"), head.rfind("！"), head.rfind("？"))
    return head[:cut + 1] if cut >= 20 else head


def _src_hash(pairs) -> str:
    """用户侧原文哈希（sha12）：只留哈希，不留原句，供回溯对账。"""
    u = "\n".join(str(x[0]) for x in (pairs or []) if x)
    return hashlib.sha1(u.encode("utf-8", "replace")).hexdigest()[:12]


def _scrub_upstream(text: str) -> str:
    """上行脱敏：外发前把手机号/证件/门牌/密钥命中段替换掉。"""
    s = str(text or "")
    if not s:
        return s
    try:
        return _SENSITIVE_RE.sub("【已遮蔽】", s)
    except Exception as e:  # noqa: BLE001
        exc("_scrub_upstream", e)
        return s


async def _gen_facts(text, known=None, umo="", chat_fn=None):
    """调一次模型抽事实：显式通过 chat_fn 回调框架 provider。"""
    if not callable(chat_fn):
        return []
    blob = _scrub_upstream(str(text or ""))[:6000]
    known_lines = "\n".join("- " + _scrub_upstream(k) for k in (known or [])[:40]) or "（暂无）"
    user_prompt = "【已知】\n" + known_lines + "\n\n【对话】\n" + blob
    out = await chat_fn(umo=umo, system_prompt=KNOW_PROMPT, user_prompt=user_prompt)
    if not out:
        return []
    facts = []
    for line in out.splitlines():
        s = line.strip()
        if not s or s == "无":
            continue
        b = ""
        if s.startswith("- "):
            b = s[2:].strip()
        else:
            m_line = re.match(r"^(?:[*•·]\s+|\d+[.、)）]\s*)?(\[[^\]]{1,6}\]\s*.+)$", s)
            if m_line:
                b = m_line.group(1).strip()
            else:
                m_bullet = re.match(r"^(?:[*•·]\s+|\d+[.、)）]\s*)(.+)$", s)
                if m_bullet:
                    b = m_bullet.group(1).strip()
        if b and b != "无":
            facts.append(b)
    return facts[:6]


def _prepare_known(blob: str) -> list:
    """在工作线程读取现有记忆与作废集，挑出与当前对话最相关的已知条目。"""
    _secs_now = _load_sections()
    _dead = superseded_ids()
    _bkeys = extract_terms(blob, en_min=3, max_n=3, by_run=True)
    _rel_cands = []
    for _g, _bodies in _secs_now.items():
        for _b in _bodies:
            if mid(_b) in _dead:
                continue
            _low = str(_b).lower()
            _sc = sum(2 if len(k) >= 3 else 1 for k in _bkeys if k in _low)
            _rel_cands.append((_sc, _g, _b))
    _rel_cands.sort(key=lambda x: -x[0])
    _known = []
    _seen_k = set()
    for _sc, _g, _b in _rel_cands:
        if len(_known) >= 30:
            break
        if _sc <= 0 and len(_known) >= 15:
            break
        _m = mid(_b)
        if _m not in _seen_k:
            _seen_k.add(_m)
            _known.append(_b)
    for _b in reversed(_secs_now.get("近况") or []):
        if len(_known) >= 40:
            break
        _m = mid(_b)
        if _m not in _dead and _m not in _seen_k:
            _seen_k.add(_m)
            _known.append(_b)
    return _known


async def run_extract(pairs, umo="", chat_fn=None) -> None:
    """一次抽取的完整流水：用户侧门控校验 → 调模型抽事实 → 过滤 → commit_facts 单一写事务落盘。"""
    user_blob = "\n".join(str(u or "") for u, _a in (pairs or ()) if u)
    ok, why = await asyncio.to_thread(_worth_recording, user_blob, 36)
    blob = "\n".join("用户：%s\n助手：%s" % (u, a) for u, a in pairs)
    if not ok:
        debug(f"[astr-memory] 跳过提取：{why}")
        info("extract_skip", branch="not_worth", umo=umo_hash(umo), len=len(user_blob), why=why)
        return
    _known = await asyncio.to_thread(_prepare_known, blob)
    facts = await _gen_facts(blob, _known, umo, chat_fn=chat_fn)
    if not facts:
        info("extract_skip", branch="empty_facts", umo=umo_hash(umo), len=len(blob))
        return
    candidates = []
    for raw in facts:
        raw_s = str(raw or "")
        if _LIMIT_RE.search(raw_s):
            continue
        if _MECH_RE.search(raw_s):
            info(f"[astr-memory] 拦下内部机制读数，不入库：len={len(raw_s)}")
            continue
        if _SENSITIVE_RE.search(raw_s):
            info(f"[astr-memory] 拦下敏感内容，不入库：len={len(raw_s)}")
            continue
        f = _clip120(raw_s.strip().lstrip("- ").strip())
        if not f or f == "无":
            continue
        who = ""
        group = ""
        m2 = re.match(r"^\[([^\]]{1,6})\]\s*(.+)$", f)
        if m2:
            tag, body_txt = m2.group(1).strip(), m2.group(2).strip()
            if tag in ("她", "她自己"):
                group = "她自己"
            elif tag in ("大人", "我们") or tag in SECTIONS:
                group = tag
            if group:
                who, f = tag, body_txt
            else:
                f = body_txt
        if not f:
            continue
        f = re.sub(r"[\r\n]+", " ", f).replace(PUB_MARK, "").strip()
        if not f or _INJECT_RE.search(f):
            info(f"[astr-memory] 拦下注入式条目，不入库：len={len(str(f))}")
            continue
        if not who:
            group = _route(f)
        if group == "她自己" and _SELF_LOOK_RE.search(f):
            info(f"[astr-memory] 外形/来历归人设，不入她自己段：len={len(f)}")
            continue
        candidates.append((group, f))
    if not candidates:
        return
    _ev = {"turn": len(pairs), "src": _src_hash(pairs), "umo": umo_hash(umo)}
    added = await asyncio.to_thread(commit_facts, candidates, _ev, max_new=MAX_NEW_PER_RUN)
    if not added:
        return
    info(f"[astr-memory] 自动记下 {len(added)} 条")
    await asyncio.to_thread(_usage, "extract", added=len(added))
