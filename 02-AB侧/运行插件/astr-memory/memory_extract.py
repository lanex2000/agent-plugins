# -*- coding: utf-8 -*-
# memory_extract.py —— 从对话里抽可记的事实，判值不值得记（Layer 2）
# 做什么:从近期对话抽长期事实，过敏感/注入/机制/外形过滤并写入 memory_store
# 入口:run_extract _gen_facts _scrub_upstream _MECH_RE _SELF_LOOK_RE
# 判据:python3 -m compileall -q astr-memory && python3 scripts/check-memory-filters.py
# 变更:2026-12-02(Gemini 4 Neon): 移除 bind()、全局 _chat 与 _FALLBACK_WRITE_LOCK，改为 Layer 2 单向依赖；
#   4 条过滤正则下沉至 memory_const（本模块重导保门禁脚本兼容）；移除重复日期戳拼接，统一交 _stamp_body
# 踩过:scripts/check-memory-filters.py 直接读取本模块 _MECH_RE 与 _SELF_LOOK_RE，须在模块顶层导入保留
# 依赖:标准库 + astrbot.api.logger + .pluginlog + .memory_const + .memory_store

import hashlib
import re

from astrbot.api import logger

from .pluginlog import exc, info
from .memory_const import (
    CAP_ADULT, CAP_SELF, KNOW_PROMPT, MAX_ENTRIES, MAX_NEW_PER_RUN, PUB_MARK, SECTIONS,
    _INJECT_RE, _LIMIT_RE, _MECH_RE, _SELF_LOOK_RE, _SENSITIVE_RE, umo_hash,
)
from .memory_store import mid, superseded_ids
from .memory_store import (
    _active_count, _assertion, _load_sections, _put, _route, _save, _usage, _worth_recording, write_lock,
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
    # 2026-12-02(Gemini 4 Neon): 兼容模型省略「- 」直接输出「[组] ...」或「1. [组] ...」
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


async def run_extract(pairs, umo="", chat_fn=None) -> None:
    """一次抽取的完整流水：闸门校验 → 调模型抽事实 → 过滤 → 锁内写入并落盘。"""
    blob = "\n".join("用户：%s\n助手：%s" % (u, a) for u, a in pairs)
    ok, why = _worth_recording(blob)
    if not ok:
        logger.debug(f"[astr-memory] 跳过提取：{why}")
        info("extract_skip", branch="not_worth", umo=umo_hash(umo), len=len(blob), why=why)
        return
    # 2026-12-03(Gemini 4 Neon): 过滤作废旧条，按本段对话关键词相关性取 top30 + 最新 10 条「近况」喂给【已知】
    _secs_now = _load_sections()
    _dead = superseded_ids()
    _zh_b = re.findall(r"[\u4e00-\u9fff]", blob)
    _bkeys = set(re.findall(r"[A-Za-z0-9_]{3,}", blob.lower()))
    for _i in range(len(_zh_b) - 1):
        _bkeys.add(_zh_b[_i] + _zh_b[_i + 1])
    for _i in range(len(_zh_b) - 2):
        _bkeys.add(_zh_b[_i] + _zh_b[_i + 1] + _zh_b[_i + 2])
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
    facts = await _gen_facts(blob, _known, umo, chat_fn=chat_fn)
    if not facts:
        info("extract_skip", branch="empty_facts", umo=umo_hash(umo), len=len(blob))
        return
    facts = [f for f in facts if not _LIMIT_RE.search(str(f))]
    kept = []
    for f in facts:
        if _MECH_RE.search(str(f)):
            logger.info(f"[astr-memory] 拦下内部机制读数，不入库：len={len(str(f))}")
            continue
        kept.append(f)
    facts = kept
    with write_lock():
        secs = _load_sections()
        added = []
        pending_assertions = []
        if _active_count(secs) >= MAX_ENTRIES:
            logger.info(f"[astr-memory] 已达上限 {MAX_ENTRIES} 条，本轮不记")
            return
        # 2026-12-07(Gemini 4 Neon): 遍历全部 facts，成功写入达 MAX_NEW_PER_RUN 再 break，不在过滤前截断
        for f in facts:
            if _active_count(secs) >= MAX_ENTRIES:
                logger.info(f"[astr-memory] 本轮中途到上限 {MAX_ENTRIES} 条，余下不记")
                break
            f = _clip120(str(f).strip().lstrip("- ").strip())
            if not f or f == "无":
                continue
            if _SENSITIVE_RE.search(f):
                logger.info(f"[astr-memory] 拦下敏感内容，不入库：len={len(f)}")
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
                logger.info(f"[astr-memory] 拦下注入式条目，不入库：len={len(str(f))}")
                continue
            if not who:
                group = _route(f)
            if group == "她自己" and _SELF_LOOK_RE.search(f):
                logger.info(f"[astr-memory] 外形/来历归人设，不入她自己段：len={len(f)}")
                continue
            self_cap = (group == "她自己")
            used = _active_count(secs, self_cap=self_cap)
            if used >= (CAP_SELF if self_cap else CAP_ADULT):
                logger.debug(f"[astr-memory] 通道已满（{group}），跳过：len={len(f)}")
                continue
            _ev = {"turn": len(pairs), "src": _src_hash(pairs), "umo": umo_hash(umo)}
            # 日期戳统一交由 memory_store._stamp_body 单口处理
            if _put(secs, group, f, ev=_ev, defer_assertions=pending_assertions):
                added.append(f)
                if len(added) >= MAX_NEW_PER_RUN:
                    break
        if not added:
            return
        # 2026-12-07(Gemini 4 Neon): 先原子替换 memory.md，成功后再在锁内统一追加 assertions.jsonl
        _save(secs)
        for _rec in pending_assertions:
            _assertion(_rec)
    logger.info(f"[astr-memory] 自动记下 {len(added)} 条")
    _usage("extract", added=len(added))
