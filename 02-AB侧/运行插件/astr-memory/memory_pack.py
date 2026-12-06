# -*- coding: utf-8 -*-
# memory_pack.py —— MemoryPack provider（Layer 3）
# 做什么:把 memory 的「种子/近况/写入」三件能力注册进共享件 abshared，供 pulse 主动消息取用
# 入口:register() -> bool；seed_text()/near_lines(n=5)/write(group, text)
# 判据:register() 后 abshared.get_memory_pack() 非空且三键可调；空库 seed_text()==""；write() 后双文件有痕
# 变更:2026-12-02(Gemini 4 Neon): 重构为严格 Layer 3，_INJECT_RE/_MECH_RE 改从 memory_const 导入，彻底断开对 memory_extract 依赖
# 踩过:无
# 依赖:标准库 + .pluginlog + .abshared + .memory_const + .memory_store + .memory_select

import re

from .pluginlog import exc, warn
from .memory_const import (
    CAP_ADULT, CAP_SELF, MAX_ENTRIES, PUB_MARK, SECTIONS,
    _INJECT_RE, _MECH_RE, _SENSITIVE_RE, mid, pub_stripped,
)
from .memory_store import _active_count, _load_sections, _put, _save, superseded_ids, write_lock
from .memory_select import seed_block

_WARNED = {"missing": False}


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
        dead = superseded_ids()
        rows = [b for b in ((_load_sections() or {}).get("近况") or []) if mid(b) not in dead]
        out = []
        for body in rows[-max(1, int(n or 5)):]:
            s = pub_stripped(str(body or "").strip())
            s = re.sub(r"^〔\d{2}-\d{2}〕", "", s).strip()
            if s:
                out.append(s)
        return out
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.near_lines", e)
        return []


def write(group: str, text: str) -> bool:
    """供 pulse 写入一条记忆：复用 store 的 _put/_save（带分组、容量与安全拦截）。"""
    g = str(group or "").strip() or "事务"
    if g not in SECTIONS:
        return False
    t = re.sub(r"[\r\n]+", " ", str(text or "")).replace(PUB_MARK, "").strip()[:120]
    if not t:
        return False
    if _SENSITIVE_RE.search(t) or _INJECT_RE.search(t) or _MECH_RE.search(t):
        return False
    try:
        with write_lock():
            secs = _load_sections()
            dead_now = superseded_ids()
            if _active_count(secs, dead=dead_now) >= MAX_ENTRIES:
                return False
            self_cap = (g == "她自己")
            used = _active_count(secs, self_cap=self_cap, dead=dead_now)
            if used >= (CAP_SELF if self_cap else CAP_ADULT):
                return False
            ok = _put(secs, g, t, ev={"turn": 0, "src": "memory-pack", "umo": "-"})
            if ok:
                _save(secs)
        return bool(ok)
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.write", e)
        return False


def register() -> bool:
    """加载时注册：共享层没有 set_memory_pack 就降级跳过（打一行 warn，不炸）。"""
    try:
        from . import abshared as _ab
    except Exception as e:  # noqa: BLE001
        if not _WARNED["missing"]:
            _WARNED["missing"] = True
            warn("skip", gate="memory_pack", reason="abshared_import_fail", err=str(e)[:80])
        return False
    setter = getattr(_ab, "set_memory_pack", None)
    if not callable(setter):
        if not _WARNED["missing"]:
            _WARNED["missing"] = True
            warn("skip", gate="memory_pack", reason="shared_api_missing")
        return False
    try:
        return bool(setter(seed=seed_text, near=near_lines, write=write))
    except Exception as e:  # noqa: BLE001
        exc("memory_pack.register", e)
        return False
