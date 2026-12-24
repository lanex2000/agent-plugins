# core_hygiene.py —— 洗历史(前缀/时间戳/思考块/旧拒答/旧工具输出/注入副本)+ 后台扫库 + 人设锚
# 做什么:入站洗历史(四要素剥除/前缀/时间戳/思考块/旧拒答/旧工具输出/注入副本)，另带后台 CAS 扫库、人设锚与预算观测
# 入口:class Hygiene、_strip_block/_strip_think/_sweep_db/_block_len/_budget_check/_strip_inject_tails
# 判据:python3 -m compileall -q astr-core 通过；_block_len 不重复计数且四要素剥除不误伤用户原话
# 踩过:按行首标记截正文会误伤用户手打的「【此刻】…」；四要素全对才剥尾部块；think-only 整条不动防 tool 消息成孤儿
# 依赖:core_const(常量与无状态判定)、abshared(cut_injected_suffix/purge_marks)、pluginlog、标准库
# 被谁用:main
# 不许做:不注入新块、不改 req.prompt、不写 conversations 以外的表、不发消息

import asyncio
import contextlib
import json
import os
import sqlite3
import threading
import time

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent
from astrbot.api.provider import ProviderRequest

from .abshared import cut_injected_suffix, now_bj, purge_marks as _purge_ctx, replace_retry
from .core_const import (
    _DB_PATH,
    _HOST_DATETIME_SR_RE,
    _HOST_DATETIME_TAIL_RE,
    _INJ_BUFFER,
    _INJ_CAPS,
    _INJ_TOTAL_BUDGET,
    _INJ_WARN_GAP_S,
    _KEEP_TAIL_MSGS,
    _MAX_LEN,
    _NEVER_PURGE,
    _PREFIX_RE,
    _SR_OPEN,
    _SWEEP_SECONDS,
    _SYS_MARK_COND,
    _SYS_MARK_INTIMATE,
    _SYS_MARK_RULES,
    _SYS_MARK_SCENE,
    _core_marks,
    _is_refusal,
    _is_think_blob,
    is_private_safe,
)
from .pluginlog import exc, info, warn


# === 文本剥离与库清理 ===
def _strip_block(text: str, live_head: str) -> tuple[str, int]:
    """剥掉旧前缀块，返回 (新文本, 省下字符数)；剥空补单空格防空块被拒。"""
    if not text or len(text) > _MAX_LEN:
        return text, 0
    new = _PREFIX_RE.sub("", text)
    if new == text and live_head and live_head in text:
        new = text.replace(live_head, "")
    if text.strip() and not new.strip():
        new = " "
    return new, len(text) - len(new)


def _strip_think(content) -> tuple[list, int]:
    """剥 assistant 消息里的思考块正文；仅当消息还有其他块时剥（think-only 整条不动）。"""
    if not isinstance(content, list) or not content:
        return content, 0
    has_other = any(
        isinstance(b, dict) and b.get("type") not in (None, "think") for b in content
    )
    if not has_other:
        return content, 0
    kept, saved = [], 0
    for b in content:
        if isinstance(b, dict) and b.get("type") == "think":
            saved += len(b.get("think") or "") + len(b.get("encrypted") or "")
            continue
        kept.append(b)
    if len(kept) == len(content) or not kept:
        return content, 0
    return kept, saved


def _map_msg_texts(msg: dict, fn, text_types=("text",)) -> bool:
    """对单条消息的 str content 或 list 中文本块应用 fn(text) -> (new_text, changed)，返回是否有改动。"""
    content = msg.get("content")
    if isinstance(content, str):
        nt, chg = fn(content)
        if chg:
            msg["content"] = nt
            return True
        return False
    if isinstance(content, list):
        changed = False
        for part in content:
            if not isinstance(part, dict):
                continue
            if str(part.get("type", "")).lower() in text_types and isinstance(part.get("text"), str):
                nt, chg = fn(part["text"])
                if chg:
                    part["text"] = nt
                    changed = True
        return changed
    return False


_CLEAN_CONV_HASHES: dict[str, int] = {}
_CLEAN_CONV_MAX = 2048
_LEGACY_DB_MISSING = False


def _sweep_db(live_head: str = "") -> tuple[int, int]:
    """清会话库里的推理残渣，按原 content CAS 写回；返回 (剥掉段数, 回收字符数)。"""
    if not os.path.exists(_DB_PATH):
        return 0, 0
    stripped = 0
    freed = 0
    conflict = 0
    try:
        conn = sqlite3.connect(_DB_PATH, timeout=10)
    except Exception as e:
        exc("_sweep_db", e)
        return 0, 0

    def _clean_prefix(t: str) -> tuple[str, bool]:
        nt, sv = _strip_block(t, live_head)
        return nt, sv > 0

    try:
        # 2026-12-22 上游 4.30 起会话改为 conversation_events 事件表，旧 conversations 表不再存在
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        legacy_table = "conversations" if "conversations" in tables else None
        global _LEGACY_DB_MISSING
        if legacy_table:
            _LEGACY_DB_MISSING = False
            rows = list(conn.execute("SELECT conversation_id, content FROM conversations"))
        else:
            _LEGACY_DB_MISSING = True
            return 0, 0
        updates = []
        skipped_think = 0
        for cid, raw in rows:
            _cid_k = str(cid)
            _raw_h = hash(raw) if isinstance(raw, str) else None
            if _raw_h is not None and _CLEAN_CONV_HASHES.get(_cid_k) == _raw_h:
                continue
            try:
                hist = json.loads(raw)
            except Exception as e:
                exc("_sweep_db", e)
                continue
            if not isinstance(hist, list):
                continue
            changed = False
            d_stripped = 0
            for msg in hist:
                if not isinstance(msg, dict):
                    continue
                content = msg.get("content")
                if isinstance(content, list) and msg.get("role") == "assistant":
                    has_think = any(isinstance(b, dict) and b.get("type") == "think" for b in content)
                    kept, _sv = _strip_think(content)
                    if kept is not content:
                        d_stripped += len(content) - len(kept)
                        changed = True
                        msg["content"] = kept
                    elif has_think:
                        skipped_think += 1
                if _map_msg_texts(msg, _clean_prefix, text_types=("text", "plain")):
                    d_stripped += 1
                    changed = True
                if msg.get("reasoning_content"):
                    msg.pop("reasoning_content", None)
                    d_stripped += 1
                    changed = True
            if changed:
                new = json.dumps(hist, ensure_ascii=False)
                d_freed = max(0, len(raw) - len(new))
                updates.append((new, cid, raw, d_stripped, d_freed))
                _CLEAN_CONV_HASHES.pop(_cid_k, None)
            elif _raw_h is not None:
                if len(_CLEAN_CONV_HASHES) >= _CLEAN_CONV_MAX:
                    for _old_k in list(_CLEAN_CONV_HASHES)[:_CLEAN_CONV_MAX // 2]:
                        _CLEAN_CONV_HASHES.pop(_old_k, None)
                _CLEAN_CONV_HASHES[_cid_k] = _raw_h
        if skipped_think:
            info("purge", detail="扫库跳过：只有思考块（think-only）的消息保持原样 %d 条" % skipped_think)
        if updates:
            with conn:
                for new, cid, old_raw, d_stripped, d_freed in updates:
                    cur = conn.execute(
                        "UPDATE conversations SET content=? WHERE conversation_id=? AND content=?",
                        (new, cid, old_raw),
                    )
                    if cur.rowcount == 0:
                        conflict += 1
                    else:
                        stripped += d_stripped
                        freed += d_freed
                        if isinstance(new, str):
                            _CLEAN_CONV_HASHES[str(cid)] = hash(new)
            if conflict:
                info("purge", detail="扫库放弃 %d 段：SELECT 之后已被改过（CAS 未命中）" % conflict)
    except Exception as e:  # noqa: BLE001
        info("purge", detail=f"扫库异常：{type(e).__name__}: {e}")
    finally:
        conn.close()
    return stripped, freed


# === 预算检查与消息清洗 ===
_INJ_MARKS = ("【此刻】", "【场景】", "【你还记得】", "〔你刚主动跟她说过〕", "〔你早些时候主动跟她说过〕", "【此刻状态】", "【本轮节奏避让】")
_BLOCK_STOP_MARKS = _INJ_MARKS + (_SYS_MARK_RULES, _SYS_MARK_SCENE, _SYS_MARK_COND, _SYS_MARK_INTIMATE, "【衔接】")
_KEEP_LIVE = 4
_REASON_MAX_BYTES = 512 * 1024
_REASON_KEEP_BYTES = 384 * 1024


def _block_len(text: str, mark: str) -> int:
    """取文本里 mark 开头那一段的长度（到下一个注入或 system 块标记为止，防止重复计数）。"""
    if not text:
        return 0
    i = text.find(mark)
    if i < 0:
        return 0
    end = len(text)
    for m in _BLOCK_STOP_MARKS:
        if m == mark:
            continue
        j = text.find(m, i + len(mark))
        if j >= 0:
            end = min(end, j)
    return max(0, end - i)


def _budget_check(req):
    """返回 (是否超预算, 详情串)。只读 req，不写任何字段。"""
    sp = getattr(req, "system_prompt", "") or ""
    pr = getattr(req, "prompt", "") or ""
    mem = sum(_block_len(t, "【你还记得】") for t in (sp, pr))
    pulse = 0
    for t in (sp, pr):
        for m in ("【此刻】", "【此刻状态】", "【本轮节奏避让】", "〔你刚主动跟她说过〕", "〔你早些时候主动跟她说过〕"):
            pulse += _block_len(t, m)
    persona = sum(
        _block_len(t, m)
        for t in (sp, pr)
        for m in (_SYS_MARK_RULES, _SYS_MARK_SCENE, _SYS_MARK_COND, _SYS_MARK_INTIMATE, "【衔接】")
    )
    total = persona + mem + pulse
    over = (
        total > _INJ_TOTAL_BUDGET
        or persona > _INJ_CAPS["persona"]
        or mem > _INJ_CAPS["memory"]
        or pulse > _INJ_CAPS["pulse"]
    )
    detail = (
        "total=%d/%d persona=%d/%d memory=%d/%d pulse=%d/%d buffer=%d"
        % (total, _INJ_TOTAL_BUDGET, persona, _INJ_CAPS["persona"],
           mem, _INJ_CAPS["memory"], pulse, _INJ_CAPS["pulse"], _INJ_BUFFER)
    )
    return over, detail


def _clean_msg_inject_tails(msg: dict, umo: str = "") -> tuple[int, int, int]:
    """剥单条 user 消息尾部四要素证明成立的注入块。返回 (省下字符, 涉及块数, 未清的提醒块数)。"""
    saved = 0
    touched = 0
    uncleared = 0

    def _cut(text: str) -> tuple[str, bool]:
        nonlocal saved, touched, uncleared
        cur = text
        while True:
            cut = cut_injected_suffix(cur, umo)
            if cut == cur:
                break
            saved += len(cur) - len(cut)
            touched += 1
            cur = cut
            if cut == " ":
                break
        if _SR_OPEN in cur:
            uncleared += cur.count(_SR_OPEN)
        uncleared += sum(cur.count(m) for m in _INJ_MARKS)
        return cur, cur != text

    _map_msg_texts(msg, _cut)
    return saved, touched, uncleared


def _strip_inject_tails(contexts, keep=0, umo=""):
    """剥历史 user 消息尾部四要素证明成立的注入块。返回 (省下字符, 涉及块数, 未清的提醒块数)。"""
    saved = touched = uncleared = 0
    for i in range(max(0, len(contexts) - keep)):
        msg = contexts[i]
        if isinstance(msg, dict) and msg.get("role") == "user":
            s, t, u = _clean_msg_inject_tails(msg, umo)
            saved += s
            touched += t
            uncleared += u
    return saved, touched, uncleared


def _clean_msg_images(msg: dict, near: bool = False, private: bool = True) -> tuple[int, int]:
    """将单条消息中的图片块替换为单一稳定占位文本（避免二次 KV 失效），返回 (省下字符, 张数)。"""
    c = msg.get("content")
    if not isinstance(c, list):
        return 0, 0
    if private:
        ph = "[图：早先的一张图，原图已从上下文移出，需要看时让大人重发]"
    else:
        ph = "[图：早先的一张图，原图已从上下文移出，需要看请对方重发]"
    new = []
    saved = hit = 0
    for blk in c:
        if isinstance(blk, dict) and str(blk.get("type") or "").lower() in ("image_url", "image"):
            u = blk.get("image_url")
            s = u if isinstance(u, str) else json.dumps(u, ensure_ascii=False)
            saved += len(s)
            hit += 1
            new.append({"type": "text", "text": ph})
            continue
        new.append(blk)
    if hit:
        msg["content"] = new
    return saved, hit


def _clean_user_msg(msg: dict, live_head: str) -> tuple[int, int]:
    """单条 user 消息里剥重复前缀与宿主独立时间戳块；返回 (剥掉字符数, 涉及块数)。"""
    saved = touched = 0
    content = msg.get("content")
    if isinstance(content, list):
        is_dt = lambda b: (  # noqa: E731
            isinstance(b, dict)
            and b.get("type") == "text"
            and isinstance(b.get("text"), str)
            and bool(_HOST_DATETIME_SR_RE.match(b["text"].strip()))
        )
        if any(not is_dt(b) for b in content):
            kept = []
            dropped = False
            for blk in content:
                if is_dt(blk):
                    saved += len(blk["text"])
                    touched += 1
                    dropped = True
                    continue
                kept.append(blk)
            if dropped and kept:
                msg["content"] = kept

    def _strip_one(t: str) -> tuple[str, bool]:
        nonlocal saved, touched
        nt, n = _strip_block(t, live_head)
        m_sr = _HOST_DATETIME_TAIL_RE.search(nt) if nt else None
        if m_sr:
            nt2 = nt[:m_sr.start()]
            saved += n + (len(nt) - len(nt2))
            touched += 1
            return nt2, True
        if n > 0:
            saved += n
            touched += 1
            return nt, True
        return t, False

    _map_msg_texts(msg, _strip_one)
    return saved, touched


def _clean_assistant_msg(msg: dict) -> tuple[int, int]:
    """单条 assistant 消息里剥思考块/泄漏思考串/旧拒答；整条剥空则保留原文。"""
    content = msg.get("content")
    if not isinstance(content, list):
        return 0, 0
    kept, n = _strip_think(content)
    kept_ok = []
    for blk in kept:
        if isinstance(blk, dict) and blk.get("type") == "text":
            txt = blk.get("text")
            if _is_think_blob(txt) or _is_refusal(txt):
                n += len(txt or "")
                continue
        kept_ok.append(blk)
    if n > 0 and kept_ok:
        msg["content"] = kept_ok
        return n, 1
    return 0, 0


def _clean_tool_msg(msg: dict) -> tuple[int, int]:
    """单条老 tool 消息输出收成占位，返回 (省下字符, 涉及条数)。"""
    saved = touched = 0
    content = msg.get("content")
    if isinstance(content, str) and len(content) > 80:
        msg["content"] = "[旧工具输出已收（%d 字符）]" % len(content)
        return len(content), 1
    if isinstance(content, list):
        for blk in content:
            if not isinstance(blk, dict) or blk.get("type") not in ("tool_result", "tool"):
                continue
            key = "content" if isinstance(blk.get("content"), str) else "text"
            t = blk.get(key) or ""
            if isinstance(t, str) and len(t) > 80:
                blk[key] = "[旧工具输出已收（%d 字符）]" % len(t)
                saved += len(t)
                touched += 1
    return saved, touched


_REASON_LOCKS_GUARD = threading.Lock()
_REASON_LOCKS: dict[str, threading.Lock] = {}


def _get_reason_lock(path: str) -> threading.Lock:
    norm = os.path.abspath(path)
    with _REASON_LOCKS_GUARD:
        lk = _REASON_LOCKS.get(norm)
        if lk is None:
            lk = threading.Lock()
            _REASON_LOCKS[norm] = lk
        return lk


# === 卫生组件与巡检 ===
class Hygiene:
    def __init__(self, context: star.Context) -> None:
        self.context = context
        self._turns = 0
        self._task = None
        self._saved = 0
        self._saved_think = 0
        self._pinned: dict[str, None] = {}
        self._warned = False
        self._budget_warn_ts = 0.0
        base = os.path.dirname(os.path.abspath(__file__))
        self._reason_path = os.path.join(base, "data", "reasoning.jsonl")
        self._reason_lock = _get_reason_lock(self._reason_path)

    async def hygiene(self, event: AstrMessageEvent, req: ProviderRequest) -> None:
        try:
            priv = is_private_safe(event, "Hygiene.hygiene.is_private_chat", exc)
            self._strip_history(req, umo=str(getattr(event, "unified_msg_origin", "") or ""), private=priv)
        except Exception as e:  # noqa: BLE001
            info("purge", detail=f"strip 异常：{e}")
        try:
            await self._pin_persona(event, req)
        except Exception as e:  # noqa: BLE001
            info("purge", detail=f"pin 异常：{e}")

    def _warn_inject_budget(self, req) -> None:
        """超预算时记一条 WARN（60 秒最多一次）；不超静默。"""
        try:
            over, detail = _budget_check(req)
            if not over:
                return
            now = time.time()
            if now - self._budget_warn_ts < _INJ_WARN_GAP_S:
                return
            self._budget_warn_ts = now
            warn("gate", rule="inject_budget", detail=detail)
        except Exception as e:  # noqa: BLE001
            info("purge", detail=f"预算测量异常：{e}")

    async def _sweep_loop(self) -> None:
        await asyncio.sleep(90)
        while True:
            try:
                n, freed = await asyncio.to_thread(_sweep_db, self._live_head())
                if _LEGACY_DB_MISSING:
                    info("purge", detail="检测到新版会话表结构（无旧 conversations 表），自动停止 20 分钟扫库循环")
                    break
                if n or freed:
                    info("purge", detail=f"扫库：剥去思考块/旧前缀 {n} 段，回收 {freed} 字符")
            except Exception as e:  # noqa: BLE001
                info("purge", detail=f"扫库循环异常：{type(e).__name__}")
            await asyncio.sleep(_SWEEP_SECONDS)

    async def _start_sweeper(self, *args, **kwargs) -> None:
        if self._task and not self._task.done():
            return
        self._task = asyncio.create_task(self._sweep_loop())
        info("purge", detail="扫库任务已起（每 1200 秒一拍）")

    async def _stop_sweeper(self, *args, **kwargs) -> None:
        task = self._task
        self._task = None
        if task and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def close(self) -> None:
        await self._stop_sweeper()

    # === 历史裁剪与人设钉住 ===
    def _live_head(self) -> str:
        """当轮 prompt_prefix 里 {{prompt}} 之前那段。"""
        try:
            cfg = self.context.get_config() or {}
            pre = (cfg.get("provider_settings") or {}).get("prompt_prefix") or ""
            return pre.split("{{prompt}}")[0]
        except Exception as e:  # noqa: BLE001
            exc("Hygiene._live_head", e)
            return ""

    def _strip_history(self, req: ProviderRequest, umo: str = "", private: bool = True) -> None:
        contexts = getattr(req, "contexts", None)
        if not isinstance(contexts, list) or not contexts:
            return
        dropped = _purge_ctx(contexts, _core_marks(), never=_NEVER_PURGE)
        if dropped:
            info("purge", detail=f"清掉历史 system 注入 {dropped} 条（记忆块不归这里清）")

        live_head = self._live_head()
        n = len(contexts)
        img_cut = max(0, n - _KEEP_LIVE)
        tool_cut = max(0, n - _KEEP_TAIL_MSGS)

        saved = touched = 0
        think_saved = think_touched = 0
        inj_saved = inj_touched = inj_uncleared = 0
        img_saved = img_touched = 0
        tool_saved = tool_touched = 0

        for i, msg in enumerate(contexts):
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            if role == "user":
                s, t = _clean_user_msg(msg, live_head)
                saved += s
                touched += t
                s, t, u = _clean_msg_inject_tails(msg, umo)
                inj_saved += s
                inj_touched += t
                inj_uncleared += u
            elif role == "assistant":
                s, t = _clean_assistant_msg(msg)
                think_saved += s
                think_touched += t
            elif role == "tool" and i < tool_cut:
                s, t = _clean_tool_msg(msg)
                tool_saved += s
                tool_touched += t
            if i < img_cut:
                s, t = _clean_msg_images(msg, near=(n - i) <= 6, private=private)
                img_saved += s
                img_touched += t

        if inj_uncleared:
            info("purge", detail="未证明注入块/提醒块留在历史里 %d 处(用户原话优先,不按标记删)" % inj_uncleared)
        if inj_saved or img_saved:
            info("purge", detail="瘦身：注入块 %d 字符（%d 块）｜图片 %d 字符（%d 张）"
                 % (inj_saved, inj_touched, img_saved, img_touched))
        if tool_saved:
            info("purge", detail="旧工具输出收口：%d 字符（%d 条）· 最近 %d 条消息内保留原文"
                 % (tool_saved, tool_touched, _KEEP_TAIL_MSGS))
        self._turns += 1
        if saved or think_saved:
            self._saved += saved
            self._saved_think += think_saved
            info("purge", detail=f"剥离：前缀/过期时间戳 {saved} 字符（{touched} 块）｜思考块 {think_saved} 字符"
                 f"（{think_touched} 条）｜累计 {self._saved + self._saved_think} 字符 / {self._turns} 轮")
        elif self._turns % 50 == 0:
            info("purge", detail=f"例行：{self._turns} 轮无重复可剥，累计已回 {self._saved + self._saved_think} 字符")

    async def _pin_persona(self, event: AstrMessageEvent, req: ProviderRequest) -> None:
        conv = getattr(req, "conversation", None)
        if conv is None or getattr(conv, "persona_id", None):
            return
        cid = getattr(conv, "cid", None) or getattr(conv, "conversation_id", None)
        if not cid:
            return
        cid_key = str(cid)
        if cid_key in self._pinned:
            return
        umo = event.unified_msg_origin
        try:
            cfg = (self.context.get_config() or {}).get("provider_settings") or {}
            persona_id, _persona, _forced, _web = (
                await self.context.persona_manager.resolve_selected_persona(
                    umo=umo,
                    conversation_persona_id=None,
                    platform_name=event.get_platform_name(),
                    provider_settings=cfg,
                )
            )
        except Exception as e:  # noqa: BLE001
            if not self._warned:
                self._warned = True
                info("purge", detail=f"解析人设失败，本轮不钉锚：{e}")
            return
        if not persona_id or persona_id == "[%None]":
            return
        await self.context.conversation_manager.update_conversation(umo, cid, persona_id=persona_id)
        conv.persona_id = persona_id
        if len(self._pinned) >= 512 and cid_key not in self._pinned:
            self._pinned.pop(next(iter(self._pinned)), None)
        self._pinned[cid_key] = None
        info("purge", detail=f"钉人设锚：会话 {cid} → persona_id={persona_id!r}")

    # === 思考记录管理 ===
    async def capture_reasoning(self, event, response) -> None:
        """将本轮 reasoning_content 异步落盘至 reasoning.jsonl。"""
        try:
            rc = getattr(response, "reasoning_content", None)
            if not rc:
                return
            rec = {
                "ts": now_bj().strftime("%Y-%m-%d %H:%M:%S"),
                "umo": getattr(event, "unified_msg_origin", "") or "",
                "chars": len(rc),
                "text": rc,
            }
            await asyncio.to_thread(self._reason_append, rec)
        except Exception as e:  # noqa: BLE001
            exc("Hygiene.capture_reasoning", e)

    def _reason_append(self, rec) -> None:
        """加锁串行化裁尾与追加，防热重载双实例并发写冲突。"""
        with _get_reason_lock(self._reason_path):
            os.makedirs(os.path.dirname(self._reason_path), exist_ok=True)
            self._reason_trim()
            with open(self._reason_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def _reason_trim(self) -> None:
        """超 _REASON_MAX_BYTES 时保留尾部 _REASON_KEEP_BYTES 整行并原子替换；无换行边界时不写半截字节。"""
        try:
            size = os.path.getsize(self._reason_path)
        except OSError:
            return
        if size <= _REASON_MAX_BYTES:
            return
        with open(self._reason_path, "rb") as f:
            f.seek(size - _REASON_KEEP_BYTES)
            tail = f.read()
        cut = tail.find(b"\n")
        tail = tail[cut + 1:] if cut >= 0 else b""
        tmp = "%s.%d.%d.tmp" % (self._reason_path, os.getpid(), time.time_ns())
        try:
            with open(tmp, "wb") as f:
                f.write(tail)
            replace_retry(tmp, self._reason_path)
        except OSError:
            if os.path.exists(tmp):
                with contextlib.suppress(OSError):
                    os.remove(tmp)
            raise
