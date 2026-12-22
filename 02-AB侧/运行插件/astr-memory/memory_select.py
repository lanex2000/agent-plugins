# -*- coding: utf-8 -*-
# memory_select.py —— 按关键词挑记忆并组注入块(Layer 2)
# 做什么:按关键词命中挑记忆，去重并按预算拼成不超过 200 字的注入块挂当轮消息末尾；亲密/余韵期停注
# 入口:sha12 purge_injected_turns MemoCache _keys _memo_sig pick_memo_block _pick_memo_block _memo_block seed_block apply_inject _memo_cache
# 判据:python3 -m compileall -q astr-memory
# 踩过:_gseen 若在 MAX_CHARS 预算前递增会导致超长被跳条目误占同组 2 条配额
# 依赖:标准库 + .pluginlog + .abshared + .memory_const + .memory_store

import asyncio
import hashlib
import re
import threading
import time


from .pluginlog import debug, exc, info, warn
from .abshared import (
    cut_injected_suffix,
    intimate_phase,
    purge_marks,
    push_turn as _push_turn,
)
from .memory_const import (
    INJECT_PRIORITY, KEEP_GROUPS, MAX_CHARS, MAX_CHARS_HARD, MAX_INJECT,
    MEM_MARK, PUB_MARK, _KEYS_STOP_EXTRA, _MEMO_WIN,
    count_key, entry_weight, expand_synonyms, extract_terms, is_private_event, mid, pub_stripped,
)
from .memory_store import (
    _bump_count, _entries, _entry_stale, _load, _load_counts, _load_sections,
    _stale_load, _stale_touch, _usage, file_stamp, health_report, superseded_ids, write_lock,
)

# === 常量与缓存结构 ===
_MECH_WORDS = (
    "记忆", "插件", "人设", "脚本", "提示词", "落位表", "情绪系统", "DSH",
    "住在这台机器", "是不是程序", "人工智能",
)
_META_ASK_WORDS = ("程序", "这台机器", "你是谁", "插件", "人设", "提示词", "人工智能", "真实存在")
_META_AI_RE = re.compile(r"(?<![A-Za-z])ai(?![A-Za-z])", re.I)
_MEM_BLOCK_HDR = f"{MEM_MARK}(心里有数即可，与眼前话题真搭上才顺口带出，无关就不提、不照念)"


class MemoCache:
    """按 LRU 上限缓存会话记忆块或近期词项，版本戳绑定 (mem_mtime, assertions_mtime)。"""

    def __init__(self, max_size: int = 64):
        self.max_size = max(1, int(max_size or 64))
        self._data = {}
        self._lock = threading.RLock()

    def get(self, key, default=None):
        with self._lock:
            if key not in self._data:
                return default
            val = self._data.pop(key)
            self._data[key] = val
            return val

    def set(self, key, value) -> None:
        with self._lock:
            self._data.pop(key, None)
            self._data[key] = value
            while len(self._data) > self.max_size:
                self._data.pop(next(iter(self._data)), None)

    def pop(self, key, default=None):
        with self._lock:
            return self._data.pop(key, default)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)

    def __contains__(self, key) -> bool:
        with self._lock:
            return key in self._data


_memo_cache = MemoCache(64)
_READ_ERR_LOG_GAP = 300.0
_READ_ERR_LOGGED = {"ts": 0.0}
_HEALTH_DONE = {"done": False}
# _LAST_KEYS 复用 MemoCache(64) 实现真 LRU；值存 (ts, set[str])，超 150s 过期不借词
_LAST_KEYS = MemoCache(64)
_LAST_KEYS_TTL = 150.0
_LAST_INJECTED_MIDS = MemoCache(64)
_MEDIA_PH_RE = re.compile(r"\[(?:图片|表情|语音|视频|文件|非文本)\]")
# 纯确认词正则已移除，改为读取 event._ab_intent_ack(Gemini 4 Neon)
_KEYS_STOP_BASE = {
    "什么", "怎么", "这个", "那个", "我们", "你们", "他们", "可以", "现在",
    "时候", "一个", "没有", "就是", "还是", "因为", "所以", "但是", "如果",
    "大人", "一下", "有点", "觉得", "知道", "这件", "那件", "事情",
}
_KEYS_STOP = _KEYS_STOP_BASE | _KEYS_STOP_EXTRA


# === 文本剥离与轮次净化 ===
def sha12(s):
    """前 12 位 sha1（None 与 "" 同值，0/False 各得独立键）。"""
    return hashlib.sha1(str(s if s is not None else "").encode("utf-8", "replace")).hexdigest()[:12]


_sha12 = sha12


def _strip_injected_text(text: str, umo: str):
    cur = text
    removed = 0
    while True:
        cut = cut_injected_suffix(cur, umo)
        if cut == cur:
            break
        cur = cut
        removed += 1
        if cut == " ":
            break
    return cur, removed


def purge_injected_turns(contexts, umo=""):
    """从历史 user 消息里只删四要素证明成立的尾部块；返回处理的块数。"""
    if not isinstance(contexts, list) or not umo:
        return 0
    removed = 0
    for msg in contexts:
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            cur, n = _strip_injected_text(content, umo)
            if cur != content:
                msg["content"] = cur
            removed += n
        elif isinstance(content, list):
            for blk in content:
                if not isinstance(blk, dict) or blk.get("type") != "text":
                    continue
                t = blk.get("text")
                if not isinstance(t, str):
                    continue
                cur, n = _strip_injected_text(t, umo)
                if cur != t:
                    blk["text"] = cur
                removed += n
    return removed


_purge_turns = purge_injected_turns


def _memo_sig(keys) -> str:
    return _sha12("\x00".join(sorted(keys)))


# === 记忆挑选与渲染 ===
def pick_memo_block(keys, private, allow_meta=False, is_task=False, *, umo: str = ""):
    """按关键词选记忆并拼块；返回 (块文本, 条数)。空串＝本轮不注入。"""
    with write_lock():
        items = _entries(_load())
        _dead = superseded_ids() if items else set()
    if not items:
        return "", 0
    items = [x for x in items if str(mid(x[1])) not in _dead]
    alias_keys = expand_synonyms(keys)
    scored = []
    for group, body in items:
        if not private and not body.startswith(PUB_MARK):
            continue
        if not allow_meta and any(_w in body for _w in _MECH_WORDS):
            continue
        low = body.lower()
        hit_keys = [k for k in keys if k in low]
        score = sum(2 if len(k) >= 3 else 1 for k in hit_keys)
        if alias_keys:
            score += sum(1 for k in alias_keys if k in low)
        if score >= 2:
            scored.append((score, group, body))
    if not scored:
        return "", 0
    _cnt = _load_counts()
    _stale_map = _stale_load()
    _now_ts = time.time()

    def _sort_key(x):
        _hit, _grp, _body = x
        _w = entry_weight(_hit, _cnt.get(count_key(_body), 0), _entry_stale(_body, _grp, _now_ts, stale_map=_stale_map))
        if is_task:
            if _grp in ("事实", "事务", "近况", "大人"):
                _w += 1.2
            elif _grp in ("我们", "她自己"):
                _w -= 1.0
        _g_bonus = max(0, 3 - INJECT_PRIORITY.get(_grp, 3)) * 0.25
        return (-round(_w + _g_bonus, 4), INJECT_PRIORITY.get(_grp, 3), str(mid(_body)))

    scored.sort(key=_sort_key)
    _cand_n = len(scored)
    _multi_group = len({g for _, g, _ in scored}) > 1
    picked, picked_bodies, _seen_mids, total = [], [], set(), len(_MEM_BLOCK_HDR) + 1
    _gseen = {}
    for _hit, group, body in scored:
        _m = mid(body)
        if _m in _seen_mids:
            continue
        if _multi_group and _gseen.get(group, 0) >= 2:
            continue
        _body = pub_stripped(body)
        line = ("[%s] %s" % (group, _body)) if group else _body
        cost = len(line) + 3
        if total + cost > MAX_CHARS and group not in KEEP_GROUPS:
            continue
        if total + cost > MAX_CHARS_HARD:
            continue
        _seen_mids.add(_m)
        _gseen[group] = _gseen.get(group, 0) + 1
        picked.append(line)
        picked_bodies.append(body)
        total += cost
        if len(picked) >= MAX_INJECT:
            break
    if not picked:
        return "", 0
    umo_k = str(umo or "").strip()
    if umo_k:
        prev_mids = _LAST_INJECTED_MIDS.get(umo_k) or frozenset()
        cur_mids = frozenset(mid(b) for b in picked_bodies)
        fresh_bodies = [b for b in picked_bodies if mid(b) not in prev_mids]
        _LAST_INJECTED_MIDS.set(umo_k, cur_mids)
    else:
        fresh_bodies = picked_bodies
    for _b in fresh_bodies:
        _bump_count(_b)
    if fresh_bodies:
        _stale_touch(fresh_bodies)
    debug("[astr-memory] 候选 %d 条、进注入 %d 条（只有后者记提及）" % (_cand_n, len(picked)))
    return _MEM_BLOCK_HDR + "\n" + "\n".join("- " + x for x in picked), len(picked)


_pick_memo_block = pick_memo_block


def seed_block() -> str:
    """主动消息的种子块：走画像＋近况；只读，不碰缓存与计数。"""
    try:
        with write_lock():
            secs_now = _load_sections() or {}
            dead = superseded_ids()
    except Exception as e:  # noqa: BLE001
        exc("seed_block", e)
        return ""
    now_ts = time.time()
    stale_map = _stale_load()
    picked = []
    seen = set()
    total = len(MEM_MARK)

    def _take(g, limit, fresh_only=False):
        nonlocal total
        got = 0
        for body in reversed(secs_now.get(g) or ()):
            if str(mid(body)) in dead:
                continue
            if fresh_only and _entry_stale(body, g, now_ts, stale_map=stale_map):
                continue
            b = pub_stripped(str(body or "").strip())
            if not b or any(_w in b for _w in _MECH_WORDS):
                continue
            line = ("[%s] " % g) + b
            cost = len(line) + 3
            if total + cost > MAX_CHARS:
                continue
            _k = (g, mid(body))
            if _k in seen:
                continue
            seen.add(_k)
            picked.append(line)
            total += cost
            got += 1
            if got >= limit or len(picked) >= 3:
                break

    _take("近况", 1, fresh_only=True)
    if len(picked) < 3:
        _take("事务", 1, fresh_only=True)
    if len(picked) < 3:
        _take("我们", 1)
    if len(picked) < 3:
        _take("大人", 1)
    if len(picked) < 3:
        _take("偏好", 3 - len(picked))
    if len(picked) < 3:
        _take("近况", 3 - len(picked), fresh_only=False)
    if not picked:
        return ""
    return MEM_MARK + "\n" + "\n".join("- " + x for x in picked)


def _memo_block(keys, private, umo, now, allow_meta=False, is_task=False):
    """本轮要注入的记忆块：窗口内同关键词、场景态与双 mtime 版本戳 ⇒ 复用，否则重选。"""
    umo_k = str(umo or "").strip()
    if not umo_k:
        return pick_memo_block(keys, private, allow_meta=allow_meta, is_task=is_task)
    win = int(now // _MEMO_WIN)
    sig = _memo_sig(keys)
    scene_tag = ("m1" if allow_meta else "m0") + ("t1" if is_task else "t0") + ("p1" if private else "p0")
    with write_lock():
        stamp = file_stamp()
    hit = _memo_cache.get(umo_k)
    if (hit and hit["win"] == win and hit["sig"] == sig
            and hit.get("stamp") == stamp and hit.get("scene") == scene_tag):
        debug(f"[cache] 记忆 复用 窗口={win} 条={hit['n']}")
        return hit["text"], hit["n"]
    with write_lock():
        stamp = file_stamp()
        block, n = pick_memo_block(keys, private, allow_meta=allow_meta, is_task=is_task, umo=umo_k)
    _memo_cache.set(umo_k, {"win": win, "sig": sig, "text": block, "n": n, "stamp": stamp, "scene": scene_tag})
    debug(f"[cache] 记忆 重算 窗口={win} 条={n} 字符={len(block)}")
    return block, n


def _keys(msg):
    """从消息里取关键词：先剥媒体占位符，再按连续片段 2 字＋3 字滑窗取词。"""
    clean = _MEDIA_PH_RE.sub(" ", str(msg or ""))
    return extract_terms(clean, en_min=3, max_n=3, by_run=True, stop=_KEYS_STOP)


def _health_once():
    """每进程喊一次入口体检：空库或最后一次 inject 超 24h 就告警。"""
    if _HEALTH_DONE["done"]:
        return
    _HEALTH_DONE["done"] = True
    try:
        st = health_report()
        if st.get("status") not in ("ok", "idle"):
            warn(
                "[astr-memory] 入口体检 status=%s entries=%s age_hours=%s"
                % (st.get("status"), st.get("entries"), st.get("age_hours"))
            )
    except Exception as e:  # noqa: BLE001
        exc("memory_select._health_once", e)


# === 注入应用入口 ===
_FOLLOWUP_WORDS = ("那个", "上次", "后来", "然后", "结果", "怎么了", "为什么", "比如", "哪件", "啥意思")


async def apply_inject(event, req) -> None:
    """一轮注入：清历史副本 → 取关键词 → 选块 → 用 push_turn 挂到当轮消息末尾。"""
    if not _HEALTH_DONE["done"]:
        await asyncio.to_thread(_health_once)
    try:
        umo = str(getattr(event, "unified_msg_origin", "") or "")
        purge_marks(getattr(req, "contexts", None), (MEM_MARK,))
        _purge_turns(getattr(req, "contexts", None), umo=umo)
        if intimate_phase(umo) != "off":
            return
        msg = ""
        for attr in ("message_str", "message"):
            v = getattr(event, attr, None)
            if v:
                msg = str(v)
                break
        text = str(msg or "").strip()
        if not text:
            return
        raw_keys = _keys(msg)
        keys = set(raw_keys)
        now_ts = time.time()
        # 短追问借词：仅在 len(text) <= 12 且自身缺乏实体关键词时才借用 _LAST_KEYS(Gemini 4 Neon)
        _has_q = ("?" in text or "？" in text)
        _is_pure_ack = bool(getattr(event, "_ab_intent_ack", False))
        if _is_pure_ack:
            is_followup = False
        else:
            is_followup = _has_q or any(w in text for w in _FOLLOWUP_WORDS)
        _lacks_entity = False
        if is_followup and len(text) <= 12:
            _probe = text
            for _w in _FOLLOWUP_WORDS:
                _probe = _probe.replace(_w, " ")
            _lacks_entity = not _keys(_probe)
        if is_followup and _lacks_entity and umo:
            prev = _LAST_KEYS.get(umo)
            if isinstance(prev, tuple) and len(prev) == 2:
                prev_ts, prev_k = prev
                if (now_ts - float(prev_ts)) <= _LAST_KEYS_TTL and prev_k:
                    keys = keys | set(prev_k)
                else:
                    _LAST_KEYS.pop(umo, None)
        if umo and raw_keys and not _is_pure_ack and ((not is_followup and len(text) >= 4) or len(text) >= 10):
            _LAST_KEYS.set(umo, (now_ts, set(raw_keys)))
        if len(text) < 4 and not keys:
            return
        if not keys:
            return
        _private = is_private_event(event, on_err=lambda e: exc("AstrMemory.inject", e))
        _allow_meta = any(w in text for w in _META_ASK_WORDS) or bool(_META_AI_RE.search(text))
        _is_task = (
            "【条件口径】" in str(getattr(req, "system_prompt", "") or "")
            or "【条件口径】" in str(getattr(req, "prompt", "") or "")
        )
        block, n = await asyncio.to_thread(
            _memo_block, keys, _private, umo, now_ts, _allow_meta, _is_task,
        )
        if block and _push_turn(req, block, umo=umo):
            info(f"[astr-memory] 注入 {n} 条记忆")
            await asyncio.to_thread(_usage, "inject", count=n, keys=sorted(keys)[:5])
    except Exception as e:  # noqa: BLE001
        now_err = time.time()
        if now_err - float(_READ_ERR_LOGGED.get("ts") or 0.0) >= _READ_ERR_LOG_GAP:
            _READ_ERR_LOGGED["ts"] = now_err
            warn(f"[astr-memory] 注入失败，本轮不注入: {type(e).__name__}: {e}")
        else:
            debug(f"[astr-memory] 注入失败: {type(e).__name__}: {e}")
