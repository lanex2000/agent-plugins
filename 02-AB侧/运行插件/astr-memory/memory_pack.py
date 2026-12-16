# -*- coding: utf-8 -*-
# memory_pack.py —— MemoryPack provider（Layer 3）
# 做什么:把 memory 的「种子/近况/写入」三件能力注册进共享件 abshared，供 pulse 主动消息取用
# 入口:register() -> bool；seed_text()/near_lines(n=5)/write(group, text)
# 判据:register() 后 abshared.get_memory_pack() 非空且三键可调；空库 seed_text()==""；write() 后双文件有痕
# 变更:2026-12-12[Neon小姐]: write() 统一走 memory_store.commit_facts 根治双库撕裂；near_lines 复用 _DATE_STAMP_RE
# 踩过:无
# 依赖:标准库 + .pluginlog + .abshared + .memory_const + .memory_store + .memory_select

import re

from .abshared import set_memory_pack
from .pluginlog import exc
from .memory_const import (
    PUB_MARK, SECTIONS, _DATE_STAMP_RE, _INJECT_RE, _MECH_RE, _SENSITIVE_RE, mid, pub_stripped,
)
from .memory_store import _load_sections, commit_facts, superseded_ids, write_lock
from .memory_select import seed_block


def seed_text() -> str:
    """主动消息的种子文本：走与当轮注入同一套选择器（画像＋近况）。"""
    try:
        return str(seed_block() or "")
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.seed_text", e)
        return ""


def near_lines(n: int = 5) -> list:
    """最近 n 条「近况」正文（剔除已作废旧条，先剥 PUB_MARK 再去 〔MM-DD〕 日期戳）。"""
    try:
        with write_lock():
            dead = superseded_ids()
            rows = [b for b in ((_load_sections() or {}).get("近况") or []) if mid(b) not in dead]
        out = []
        for body in rows[-max(1, int(n or 5)):]:
            s = _DATE_STAMP_RE.sub("", pub_stripped(str(body or "").strip())).strip()
            if s:
                out.append(s)
        return out
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.near_lines", e)
        return []


def write(group: str, text: str) -> bool:
    """供 pulse 写入一条记忆：走 store.commit_facts 单一写事务（带分组、容量与安全拦截）。"""
    g = str(group or "").strip() or "事务"
    if g not in SECTIONS:
        return False
    raw_t = re.sub(r"[\r\n]+", " ", str(text or "")).replace(PUB_MARK, "").strip()
    if not raw_t:
        return False
    if _SENSITIVE_RE.search(raw_t) or _INJECT_RE.search(raw_t) or _MECH_RE.search(raw_t):
        return False
    t = raw_t[:120]
    try:
        return bool(commit_facts([(g, t)], ev={"turn": 0, "src": "memory-pack", "umo": "-"}))
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.write", e)
        return False


def register() -> bool:
    """加载时将 MemoryPack 注册到共享层 abshared。"""
    try:
        return bool(set_memory_pack(seed=seed_text, near=near_lines, write=write))
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.register", e)
        return False
