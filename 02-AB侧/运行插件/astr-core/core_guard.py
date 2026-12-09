# core_guard.py —— 输出侧规范器:半角标点/全角斜杠/Markdown/尾巴问句/密文打码 + 同回合去重 + 泄漏思考块兜底
# 做什么:出口规范器——标点归一、去 Markdown 残迹、尾巴问句、密文打码、同回合去重、跨回合重复闸与思考块兜底
# 入口:class OutputGuard、normalize/fix_punct/_protect/_restore/_is_dup_send/_close_bracket_has_cjk
# 判据:compileall 与 spec/test-core-vnext.py 通过；仅在 guard 跑单次 normalize，代码块与行内码完好
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构——polish_response 仅剥 _is_think_blob 严禁调 normalize，fix_punct 改配对括号内汉字检测保护 arr[0], arr[1] / foo(bar).，empty_reply_fallback 在 reject_en/not cand 统一兜底「我在」，清理 _is_peak/_norm_log/4条只记正则/_reply_guard_fn/og_log；2026-12-03(Gemini 4 Neon):出站句号闸——fix_punct 停转 "." 为 "。"，normalize._clean_body 将剩余句中 "。" 统一替换为 "." 并记 hits
# 踩过:polish_response 与 guard 双跑 normalize 会剥掉围栏并破坏代码块 # 注释；fix_punct 扫整段前缀会误改代码标点
# 依赖:core_const、core_intimate、abshared(reply_guard/last_user_text/remember_user_text/archive_direct)、pluginlog、标准库
# 被谁用:main
# 不许做:不改结构、不另发消息、不碰 req、不写库

import difflib
import json
import re
import time

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent

from .abshared import (
    archive_direct as _ab_archive_direct,
    last_user_text,
    remember_user_text,
    reply_guard,
)
from .core_const import (
    OG_MAX_LEN,
    SECRETS,
    _CJK_RE,
    _DEDUP_WINDOW_S,
    _DUP_SEND_MIN_LEN,
    _DUP_SEND_SIM,
    _DUP_SEND_WINDOW_S,
    _FULL,
    _PATH_RE,
    _TERMS_SORTED,
    _THINK_INLINE_RE,
    _is_think_blob,
)
from .core_intimate import (
    active as intimate_active,
    phase as intimate_phase,
    sess_key as _sess_key,
)
from .pluginlog import exc, info

# ── 同回合去重与跨回合同内容闸 ────────────────────────────────────────
_SENT: dict[str, tuple[list[str], float]] = {}
_PENDING: dict = {}
_PENDING_TTL_S = 120.0
_RECENT: dict[str, list[str]] = {}
_RECENT_KEEP = 6
_LAST_SENT: dict[str, tuple[str, float]] = {}
_REPEAT_ASK_RE = re.compile(r"没看清|没听清|再说一|再说|重复|重发|啥意思|你说啥|说什么")
_BRACKET_OPEN = {")": "(", "]": "[", "）": "（", "】": "【", "」": "「", "》": "《"}
# 2026-12-02(Gemini 4 Neon): 出站剥离 XML 思考/提醒标签、句中 JSON 思考片段与行首系统块标记
_XML_THINK_TAG_RE = re.compile(
    r"<(?:think|thought|system_reminder)\b[^>]*>[\s\S]*?(?:</(?:think|thought|system_reminder)>|$)",
    re.I,
)
_SYS_BLOCK_LINE_RE = re.compile(
    r"(?m)^[ \t]*(?:【运营口径】|【场景设定】|【此刻相关的设定】|【条件口径】|【亲密段】|"
    r"【余韵】|【衔接】|【强制载入】|【本轮节奏避让】|【此刻状态】|【你还记得】)[^\n]*\n?"
)
_CODE_SAFE_SECRET_NAMES = frozenset(("进程号", "端口号", "进程号-中文语境"))
# 2026-12-07(Gemini 4 Neon): 优先保护含中文/参数 URL，避免 ?/, 被改全角或前后空格粘连
_URL_RE = re.compile(r"https?://[^\s<>\"'，。；：！？（）【】「」]+")


def _with_fences_masked(text: str, fn):
    """2026-12-07(Gemini 4 Neon): 统一围栏代码块拆装，偶数个保护完整块，奇数个额外保护最后一个 ``` 到文末半截代码块。"""
    if not isinstance(text, str) or "```" not in text:
        return fn(text)
    fences = []

    def _hold(m):
        fences.append(m.group(0))
        return "\x00FENCE%d\x00" % (len(fences) - 1)

    masked = re.sub(r"```[\s\S]*?```", _hold, text)
    if "```" in masked:
        masked = re.sub(r"```[\s\S]*$", _hold, masked)
    out = fn(masked)
    if isinstance(out, tuple):
        head, *rest = out
        if isinstance(head, str):
            for idx, fb in enumerate(fences):
                head = head.replace("\x00FENCE%d\x00" % idx, fb)
        return (head, *rest)
    if isinstance(out, str):
        for idx, fb in enumerate(fences):
            out = out.replace("\x00FENCE%d\x00" % idx, fb)
    return out


def _strip_leaked_tags(text: str) -> tuple[str, list[str]]:
    """剥离围栏代码块外的 XML 思考/提醒标签、句中 JSON 思考片段与行首系统块标记。"""
    if not isinstance(text, str) or not text:
        return text, []

    def _strip(work: str):
        hits = []
        if _XML_THINK_TAG_RE.search(work):
            work = _XML_THINK_TAG_RE.sub("", work)
            hits.append("XML思考/提醒标签")
        if _THINK_INLINE_RE.search(work):
            work = _THINK_INLINE_RE.sub("", work)
            hits.append("JSON思考片段")
        if _SYS_BLOCK_LINE_RE.search(work):
            work = _SYS_BLOCK_LINE_RE.sub("", work)
            hits.append("系统块标记")
        return work, hits

    return _with_fences_masked(text, _strip)


def _prune_pending(now=None) -> None:
    """淘汰超期未回执的待记账项，防 _PENDING 无限增长。"""
    t = time.time() if now is None else now
    stale = [k for k, v in list(_PENDING.items()) if t - float((v or {}).get("ts", 0) or 0) > _PENDING_TTL_S]
    for k in stale:
        _PENDING.pop(k, None)


def _squeeze_ws(t: str) -> str:
    return re.sub(r"\s+", "", t or "")


def _looks_like_indexed(raw) -> list:
    """返回 [(原索引, 文本, 文本键)]，过滤空项后保留原索引。"""
    out = []
    if isinstance(raw, list):
        for i, m in enumerate(raw):
            if isinstance(m, str):
                s, key = m, None
            elif isinstance(m, dict):
                key = "text" if isinstance(m.get("text"), str) else (
                    "content" if isinstance(m.get("content"), str) else None)
                s = str(m.get(key) or "") if key else ""
            else:
                continue
            if s and s.strip():
                out.append((i, s, key))
    elif isinstance(raw, str) and raw.strip():
        out.append((0, raw, None))
    return out


def _is_dup_send(event, joined: str) -> bool:
    """本回合 send_message_to_user 发过同样内容 ⇒ True（respond 应跳过）。"""
    key = _sess_key(event)
    got = _SENT.get(key)
    if not got:
        return False
    texts, ts = got
    if (time.time() - ts) > _DEDUP_WINDOW_S:
        return False
    j = _squeeze_ws(joined)
    for t in texts:
        n = _squeeze_ws(t)
        if not n or not j:
            continue
        if n == j:
            return True
        if len(n) < 8 or len(j) < 8:
            continue
        if n.startswith(j):
            return True
        if j.startswith(n) and not j[len(n):].strip():
            return True
    return False


def _sim_ratio(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, _squeeze_ws(a), _squeeze_ws(b)).ratio()


def _dup_of_last_sent(event, text: str) -> bool:
    """与上一轮真正发出去的那段比：同会话、窗口内、够长、够像 ⇒ True。"""
    if _REPEAT_ASK_RE.search(str(getattr(event, "message_str", "") or "")):
        return False
    prev = _LAST_SENT.get(_sess_key(event))
    if not prev:
        return False
    prev_text, ts = prev
    if (time.time() - ts) > _DUP_SEND_WINDOW_S:
        return False
    if len(_squeeze_ws(text)) <= _DUP_SEND_MIN_LEN:
        return False
    return _sim_ratio(text, prev_text) >= _DUP_SEND_SIM


def _remember_sent(event, text: str) -> None:
    if not _squeeze_ws(text):
        return
    skey = _sess_key(event)
    _LAST_SENT[skey] = (text, time.time())
    bucket = _RECENT.setdefault(skey, [])
    bucket.append(text)
    del bucket[:-_RECENT_KEEP]


def _umo_kind(event) -> str:
    """私聊=friend / 群聊=group；判定失败按 group(fail-closed)。"""
    try:
        return "friend" if event.is_private_chat() else "group"
    except Exception as e:  # noqa: BLE001
        exc("OutputGuard.umo_kind", e)
        return "group"


def _blank_texts(chain) -> None:
    """只清文本组件，不抹掉同回合的图片/语音/文件。"""
    for c in chain:
        if isinstance(getattr(c, "text", None), str):
            try:
                c.text = ""
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.blank_texts", e)


def _recent_sent_texts(event) -> list:
    return list(_RECENT.get(_sess_key(event)) or [])[-_RECENT_KEEP:]


def _protect(text: str):
    """抽出受保护片段（行内代码、URL、路径、专有术语），返回 (占位后文本, 原表)。"""
    holds = []

    def _stash(m):
        holds.append(m.group(0))
        return f"@@C{len(holds) - 1}@@"

    def _stash_url(m):
        holds.append(m.group(0))
        return f"@@U{len(holds) - 1}U@@"

    t = text.replace("@@C", "@@CC").replace("@@U", "@@UU")
    t = re.sub(r"`[^`]*`", _stash, t)
    # 2026-12-07(Gemini 4 Neon): _URL_RE 优先于 _PATH_RE，独立占位符防前后空格被删粘连
    t = _URL_RE.sub(_stash_url, t)
    t = _PATH_RE.sub(_stash, t)
    for term in _TERMS_SORTED:
        if term in t:
            t = t.replace(term, f"@@C{len(holds)}@@")
            holds.append(term)
    return t, holds


def _restore(text: str, holds) -> str:
    out = re.sub(
        r"@@(?:C(\d+)|U(\d+)U)@@",
        lambda m: (
            holds[int(m.group(1) or m.group(2))]
            if int(m.group(1) or m.group(2)) < len(holds)
            else m.group(0)
        ),
        text,
    )
    return out.replace("@@UU", "@@U").replace("@@CC", "@@C")


def _last_nonspace_idx(text: str, i: int) -> int:
    j = i - 1
    while j >= 0 and text[j].isspace():
        j -= 1
    return j


def _next_nonspace(text: str, i: int) -> str:
    j = i + 1
    n = len(text)
    while j < n and text[j].isspace():
        j += 1
    return text[j] if j < n else ""


def _close_bracket_has_cjk(text: str, li: int) -> bool:
    """仅检查与 text[li] 配对的括号内部是否含汉字，保护 arr[0], arr[1] 与 foo(bar).。"""
    if li < 0 or li >= len(text):
        return False
    close_ch = text[li]
    open_ch = _BRACKET_OPEN.get(close_ch)
    if not open_ch:
        return False
    depth = 1
    k = li - 1
    while k >= 0:
        ch = text[k]
        if ch == close_ch:
            depth += 1
        elif ch == open_ch:
            depth -= 1
            if depth == 0:
                return bool(_CJK_RE.search(text[k + 1:li]))
        k -= 1
    return False


def fix_punct(text: str) -> str:
    """2026-12-03(Gemini 4 Neon): 半角标点出现在中文语境 → 全角（不含 "."，保留 ... → …）；代码/路径/英文括号内容保留半角。"""
    if not text:
        return text
    text = re.sub(r"\.{3,}", "…", text)
    out = []
    for i, ch in enumerate(text):
        if ch in _FULL:
            li = _last_nonspace_idx(text, i)
            l = text[li] if li >= 0 else ""
            r = _next_nonspace(text, i)
            l_cjk = bool(_CJK_RE.match(l)) if l else False
            if not l_cjk and li >= 0 and _close_bracket_has_cjk(text, li):
                l_cjk = True
            r_cjk = bool(_CJK_RE.match(r)) if r else False
            l_an = l.isascii() and l.isalnum() if l else False
            r_an = r.isascii() and r.isalnum() if r else False
            if (l_cjk or r_cjk) and not (l_an and r_an):
                if not l_cjk and r_an:
                    out.append(ch)
                else:
                    out.append(_FULL[ch])
            else:
                out.append(ch)
        else:
            out.append(ch)
    return "".join(out)


def normalize(text: str, intimate: bool = False) -> tuple[str, list[str]]:
    """单次规范化：先剥泄漏标签并做 SECRETS 打码（代码块豁免 pid/port），再在非保护段清洗格式。"""
    hits = []
    text, tag_hits = _strip_leaked_tags(text)
    hits.extend(tag_hits)
    long = len(text) > OG_MAX_LEN
    for name, rx in SECRETS:
        if name in _CODE_SAFE_SECRET_NAMES:
            continue
        if rx.search(text):
            hits.append(name)
            text = rx.sub("【已打码】", text)
    def _mask_code_safe(seg: str) -> str:
        for name, rx in SECRETS:
            if name not in _CODE_SAFE_SECRET_NAMES:
                continue
            if rx.search(seg):
                hits.append(name)
                seg = rx.sub("【已打码】", seg)
        return seg

    text = _with_fences_masked(text, _mask_code_safe)
    if long:
        hits.append("超长跳过正则（%d 字符）" % len(text))
        return text.replace("／", "/"), hits

    def _clean_body(seg: str) -> str:
        body, holds = _protect(seg)
        md = re.search(r"(\*\*|##?\s|^\s*[-*]\s)", body, re.M)
        if md:
            hits.append("Markdown记号:" + repr(md.group(0))[:20])
        if body.count("**") % 2 == 0:
            body = re.sub(r"\*\*(.+?)\*\*", r"\1", body)
        else:
            body = body.replace("**", "")
        body = re.sub(r"(?m)^#{1,6}\s*", "", body)
        body = re.sub(r"(?m)^\s*[-*]\s+", "", body)
        body = fix_punct(body)

        if "／" in body:
            hits.append("全角斜杠")
        if "（" in body or "）" in body:
            hits.append("全角括号")
        body = body.replace("／", "/").replace("（", "(").replace("）", ")")

        # 2026-12-07(Gemini 4 Neon): 先将 3 个及以上连续全角句号转为省略号 "…"，再清句末与句中句号
        if re.search(r"。{3,}", body):
            body = re.sub(r"。{3,}", "…", body)
        if re.search(r"。[ \t]*$", body, re.M):
            hits.append("句末句号")
        body = re.sub(r"。([ \t]*)$", r"\1", body, flags=re.M)
        # 2026-12-03(Gemini 4 Neon): 剩余句中全角句号统一转半角 "."，确保出站正文零全角 "。"
        if "。" in body:
            hits.append("全角句号")
            body = body.replace("。", ".")

        if re.search(r"[~～]+[ \t]*$", body, re.M) or re.search(r"[~～]+(?=[，。、；：！？])", body):
            hits.append("波浪号")
        body = re.sub(r"[~～]+([ \t]*)$", r"\1", body, flags=re.M)
        body = re.sub(r"[~～]+(?=[，。、；：！？])", "", body)

        tail_words = (
            r"需要我进一步|需要我帮您|如果您?需要|有任何(?:其他)?(?:问题|需要)|"
            r"随时告诉我|随时(?:联系|吩咐)我|请(?:您)?确认一下|需要(?:我|您)?确认一下|"
            r"还有什么(?:可以|需要|能)帮"
        )
        tail_rx = r"(?:^|\n)[ \t]*[^\n]{0,12}(?:" + tail_words + r")[^\n]*[ \t]*$"
        tm = re.search(tail_rx, body)
        if tm:
            cand = body[:tm.start()].rstrip()
            if cand:
                hits.append("尾巴邀请问句")
                body = cand

        # 2026-12-07(Gemini 4 Neon): 保留 URL 占位符 @@U<n>U@@ 前后空格，防正文与链接粘连
        body = re.sub(r"([\u4e00-\u9fff，。、；：？！（）「」《》【】])[ \t]+(?!@@U\d+U@@)", r"\1", body)
        body = re.sub(r"(?<!U@@)[ \t]+([\u4e00-\u9fff，。、；：？！（）「」《》【】])", r"\1", body)
        body = re.sub(r"(?<!U@@)[ \t]+(\([^()\n]*[\u4e00-\u9fff][^()\n]*\)|\[[^\[\]\n]*[\u4e00-\u9fff][^\[\]\n]*\])", r"\1", body)
        body = re.sub(r"(\([^()\n]*[\u4e00-\u9fff][^()\n]*\)|\[[^\[\]\n]*[\u4e00-\u9fff][^\[\]\n]*\])[ \t]+(?!@@U\d+U@@)", r"\1", body)
        body = re.sub(r"[ \t]{2,}", " ", body)

        # 仅清非保护段的散落反引号，保护段（代码块/行内码）经 _restore 原样保留
        if "`" in body:
            hits.append("反引号")
            body = body.replace("`", "")

        return _restore(body, holds)

    out = _with_fences_masked(text, _clean_body).strip()
    return out, hits


class OutputGuard:
    def __init__(self, context: star.Context) -> None:
        self.context = context

    @staticmethod
    def _tool_name(tool) -> str:
        name = getattr(tool, "name", None)
        if name is None and isinstance(tool, dict):
            name = tool.get("name")
        return str(name or "")

    def _call_key(self, event, tool, args) -> tuple:
        try:
            fp = json.dumps(args or {}, ensure_ascii=False, sort_keys=True, default=str)
        except (TypeError, ValueError):
            fp = ""
        return (_sess_key(event), self._tool_name(tool), fp)

    @staticmethod
    def _tool_failed(result) -> bool:
        if result is None:
            return True
        if bool(getattr(result, "isError", False)):
            return True
        content = getattr(result, "content", None)
        parts = []
        if isinstance(content, list):
            for b in content:
                t = getattr(b, "text", None)
                if isinstance(t, str):
                    parts.append(t)
        elif isinstance(content, str):
            parts.append(content)
        return any(p.strip().lower().startswith("error:") for p in parts)

    @staticmethod
    def _peek_prev_user_text(ev, umo: str) -> str:
        """取本轮稳定可见的上一轮用户原话，防同轮直发后再进 guard 自我污染。"""
        get_ex = getattr(ev, "get_extra", None)
        set_ex = getattr(ev, "set_extra", None)
        if callable(get_ex):
            try:
                cached = get_ex("_ab_prev_user_text", None)
                if isinstance(cached, str):
                    return cached
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard._peek_prev_user_text.get", e)
        prev = last_user_text(umo)
        if callable(set_ex):
            try:
                set_ex("_ab_prev_user_text", prev)
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard._peek_prev_user_text.set", e)
        return prev

    def _box(self, ev) -> dict:
        umo = str(getattr(ev, "unified_msg_origin", "") or "")
        return {
            "umo_kind": _umo_kind(ev),
            "umo": umo,
            "recent": _recent_sent_texts(ev),
            "intimate": intimate_active(_sess_key(ev)),
            "intimate_phase": intimate_phase(_sess_key(ev)),
            "user_text": str(getattr(ev, "message_str", "") or ""),
            "prev_user_text": self._peek_prev_user_text(ev, umo),
        }

    def _safe_direct_text(self, ev, src: str):
        """直发安全层：normalize + reply_guard；异常或删空一律 suppress，绝不回原文。"""
        try:
            norm, hits = normalize(src, intimate=intimate_active(_sess_key(ev)))
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._safe_direct_text.normalize", e)
            info("gate", rule="output", detail="直发规范化异常，原文已拦下不发送")
            return "", []
        try:
            new, mk = reply_guard(norm, self._box(ev))
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._safe_direct_text.reply_guard", e)
            info("gate", rule="output", detail="直发表达闸异常，原文已拦下不发送")
            return "", list(hits)
        out = new if isinstance(new, str) else ""
        return out, list(hits) + list(mk or [])

    async def remember_send(self, event: AstrMessageEvent, tool, tool_args) -> None:
        """工具调用前：过闸改写参数并登 _PENDING，待真实回执后再记 _SENT。"""
        try:
            name = self._tool_name(tool)
            kw = tool_args if isinstance(tool_args, dict) else {}
            if name.endswith("generate_speech"):
                speech = str(kw.get("text") or "").strip()
                if speech:
                    new, _hits = self._safe_direct_text(event, speech)
                    remember_user_text(
                        str(getattr(event, "message_str", "") or ""),
                        str(getattr(event, "unified_msg_origin", "") or ""),
                    )
                    kw["text"] = new
                    _prune_pending()
                    _PENDING[self._call_key(event, tool, kw)] = {
                        "texts": [new], "name": name, "args": dict(kw), "ts": time.time(),
                    }
                return
            if name != "send_message_to_user":
                return
            texts = self._gate_direct(event, kw)
            remember_user_text(
                str(getattr(event, "message_str", "") or ""),
                str(getattr(event, "unified_msg_origin", "") or ""),
            )
            baseline = 0
            try:
                got = event.get_extra("_send_message_to_user_current_session_plain_texts", [])
                baseline = len(got) if isinstance(got, list) else 0
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.remember_send.baseline", e)
            if texts:
                _prune_pending()
                _PENDING[self._call_key(event, tool, kw)] = {
                    "texts": texts, "name": name, "args": dict(kw),
                    "baseline": baseline, "ts": time.time(),
                }
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.remember_send", e)
            info("gate", rule="output", detail=f"直发过闸异常，参数已保持原有改写状态：{e}")

    def _gate_direct(self, ev, kw):
        bucket = (kw or {}).get("messages")
        pairs = _looks_like_indexed(bucket)
        if not pairs:
            return []
        out, mk_all = [], []
        for _i, src, _key in pairs:
            new, hits = self._safe_direct_text(ev, src)
            out.append(new)
            mk_all.extend(hits)
        if mk_all:
            info("gate", rule="output", detail="直发过闸：" + ",".join(str(m) for m in mk_all[:6]))
        if isinstance(bucket, list):
            for (i, _src, key), new in zip(pairs, out):
                item = bucket[i]
                if key:
                    item[key] = new
                elif isinstance(item, str):
                    bucket[i] = new
        elif isinstance(bucket, str):
            kw["messages"] = out[0]
        return [x for x in out if x]

    async def tool_respond(self, event, tool, tool_args, tool_result) -> None:
        """真实回执后 pop _PENDING、同窗追加 _SENT（排除 generate_speech）并补档。"""
        key = self._call_key(event, tool, tool_args)
        _prune_pending()
        pending = _PENDING.pop(key, None)
        if not pending or self._tool_failed(tool_result):
            return
        texts = list(pending.get("texts") or [])
        if pending.get("name") == "send_message_to_user":
            try:
                got = event.get_extra("_send_message_to_user_current_session_plain_texts", [])
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.tool_respond.extra", e)
                got = []
            if isinstance(got, list):
                real = [str(x) for x in got[int(pending.get("baseline") or 0):] if x]
                if real:
                    texts = real
        texts = [str(x) for x in texts if str(x or "").strip()]
        if not texts:
            return
        pname = str(pending.get("name") or "")
        if not pname.endswith("generate_speech"):
            skey = _sess_key(event)
            now = time.time()
            prev = _SENT.get(skey)
            if prev and (now - float(prev[1] or 0)) <= _DEDUP_WINDOW_S:
                merged = list(prev[0]) + list(texts)
            else:
                merged = list(texts)
            _SENT.pop(skey, None)
            _SENT[skey] = (merged, now)
            while len(_SENT) > 64:
                _SENT.pop(next(iter(_SENT)))
        _remember_sent(event, "\n".join(texts))
        info("gate", rule="output", detail="记下已发：%s %d 段（真实回执后）" % (pname, len(texts)))
        if pname == "send_message_to_user":
            self._archive_direct(event, pending.get("args") or {}, texts)

    def _archive_direct(self, ev, kw, texts) -> None:
        try:
            from .core_archive import _arch_out_receipt
            umo = str(getattr(ev, "unified_msg_origin", "") or "")
            sess = str(kw.get("session") or "").strip()
            if sess and sess != umo:
                umo = sess
            receipt = _arch_out_receipt(ev)
            for txt in texts:
                t = str(txt or "").strip()
                if t:
                    _ab_archive_direct(umo, "assistant", t, receipt=receipt, src="ab-direct")
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._archive_direct", e)

    async def empty_reply_fallback(self, event, response) -> None:
        """空正文且非工具/非直发轮时，从 reasoning_content 末标记捞草稿，无可用草稿统一兜底「我在」。"""
        try:
            cur = getattr(response, "completion_text", None)
            if isinstance(cur, str) and cur.strip():
                return
            if (
                getattr(response, "tools_call_name", None)
                or getattr(response, "tools_call_args", None)
                or getattr(response, "tool_calls", None)
                or str(getattr(response, "role", "") or "").lower() == "tool"
            ):
                return
            get_extra = getattr(event, "get_extra", None)
            if callable(get_extra):
                direct_sent = get_extra("_send_message_to_user_current_session_plain_texts", None)
                if isinstance(direct_sent, list) and any(str(x or "").strip() for x in direct_sent):
                    return
            rc = str(getattr(response, "reasoning_content", None) or "")
            if not rc.strip():
                # 2026-12-03(Gemini 4 Neon): 空正文且无思考内容时同步兜底「我在」，防静默空回
                info("gate", rule="empty_reply", hits=0, action="empty_rc", chars=0)
                response.completion_text = "我在"
                return
            ms = list(re.finditer(r"(?im)^[ \t]*(?:end|END|草稿[:：]|最终回复[:：]|回复[:：])[ \t]*$", rc))
            m = ms[-1] if ms else None
            if not m:
                info("gate", rule="empty_reply", hits=0, action="no_marker", chars=len(rc))
                response.completion_text = "我在"
                return
            cand = rc[m.end():].split("\n[想]")[0].strip()
            if cand:
                alpha = sum(1 for c in cand if c.isascii() and c.isalpha())
                if alpha / max(1, len(cand)) > 0.35:
                    info("gate", rule="empty_reply", hits=0, action="reject_en", chars=len(cand))
                    response.completion_text = "我在"
                    return
            if not cand:
                info("gate", rule="empty_reply", hits=0, action="no_fallback", chars=len(rc))
                response.completion_text = "我在"
                return
            response.completion_text = cand
            info("gate", rule="empty_reply", hits=1, action="fallback", chars=len(cand))
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.empty_reply_fallback", e)

    async def polish_response(self, event, response) -> None:
        """priority=0：剥泄漏的思考块/XML标签/系统块标记，严禁在此调用 normalize()。"""
        try:
            chain = getattr(getattr(response, "result_chain", None), "chain", None)
            if chain:
                for comp in chain:
                    txt = getattr(comp, "text", None)
                    if not isinstance(txt, str) or not txt:
                        continue
                    if _is_think_blob(txt):
                        info("gate", rule="output", detail="剥掉泄漏思考块（dict repr）%d 字符" % len(txt))
                        # 2026-12-02(Gemini 4 Neon): 外层已有统一 try/except，删冗余内层 try
                        comp.text = ""
                        event.set_extra("astr_think_blob", True)
                        continue
                    cleaned, thits = _strip_leaked_tags(txt)
                    if thits:
                        info("gate", rule="output", detail="剥掉泄漏标签（%s）%d→%d 字符" % (",".join(thits), len(txt), len(cleaned)))
                        comp.text = cleaned.strip()
                        if not comp.text:
                            event.set_extra("astr_think_blob", True)
            ct = getattr(response, "completion_text", None)
            if isinstance(ct, str) and ct:
                if _is_think_blob(ct):
                    info("gate", rule="output", detail="剥掉泄漏思考块（completion_text）%d 字符" % len(ct))
                    response.completion_text = ""
                    event.set_extra("astr_think_blob", True)
                else:
                    cleaned_ct, ct_hits = _strip_leaked_tags(ct)
                    if ct_hits:
                        info("gate", rule="output", detail="剥掉泄漏标签（completion_text:%s）" % ",".join(ct_hits))
                        response.completion_text = cleaned_ct.strip()
                        if not response.completion_text:
                            event.set_extra("astr_think_blob", True)
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.polish_response", e)

    async def guard(self, event: AstrMessageEvent) -> None:
        """on_decorating_result：唯一一次 normalize() → 跨回合重复闸 → reply_guard。"""
        try:
            result = event.get_result()
            if result is None:
                return
            chain = getattr(result, "chain", None)
            if chain is None:
                return
            joined = "".join([c.text for c in chain if isinstance(getattr(c, "text", None), str)]).strip()
            if joined and _is_dup_send(event, joined):
                info("gate", rule="output", detail="同回合去重：respond 跳过（本回合工具已发同样内容）")
                _blank_texts(chain)
                return
            for comp in chain:
                txt = getattr(comp, "text", None)
                if not isinstance(txt, str) or not txt:
                    continue
                try:
                    new, hits = normalize(txt, intimate=intimate_active(_sess_key(event)))
                except Exception as e:  # noqa: BLE001
                    exc("OutputGuard.normalize", e)
                    info("gate", rule="output", detail="规范化异常，原文已拦下不发送")
                    try:
                        comp.text = "这条我没发出去"
                    except Exception as e2:  # noqa: BLE001
                        exc("OutputGuard.guard", e2)
                    continue
                if new != txt:
                    comp.text = new
                if hits:
                    info("gate", rule="output", detail=f"规范化命中 {','.join(hits)}｜长度 {len(txt)}→{len(new)}")

            vis_txt = "".join([c.text for c in chain if isinstance(getattr(c, "text", None), str)]).strip()
            if vis_txt and _dup_of_last_sent(event, vis_txt):
                info("gate", rule="output", detail="dup_send：30 秒内同内容已发过一次，本次拦下｜长度 %d" % len(vis_txt))
                _blank_texts(chain)
                return

            if vis_txt:
                # 2026-12-02(Gemini 4 Neon): 复用 _box(event) 单一真源构造 reply_guard 上下文
                rg_ctx = self._box(event)
                remember_user_text(rg_ctx["user_text"], rg_ctx["umo"])
                rg_marks: list = []
                for comp in chain:
                    t = getattr(comp, "text", None)
                    if not isinstance(t, str) or not t:
                        continue
                    try:
                        nt, mk = reply_guard(t, rg_ctx)
                    except Exception as e:  # noqa: BLE001
                        exc("OutputGuard.reply_guard", e)
                        try:
                            comp.text = ""
                        except Exception as e2:  # noqa: BLE001
                            exc("OutputGuard.reply_guard.blank", e2)
                        continue
                    if isinstance(nt, str) and nt != t:
                        comp.text = nt
                        info("gate", rule="output", detail="表达闸改写 %d→%d 字" % (len(t), len(nt)))
                    if mk:
                        rg_marks.extend(list(mk))
                if rg_marks:
                    info("gate", rule="output", detail="表达闸标记：" + ",".join(str(m) for m in rg_marks[:6]))

            vis2 = "".join([c.text for c in chain if isinstance(getattr(c, "text", None), str)]).strip()
            if not vis2 and vis_txt:
                try:
                    from astrbot.api.message_components import Plain
                    chain.append(Plain("我在"))
                    vis2 = "我在"
                    info("gate", rule="output", detail="表达闸把正文删空 ⇒ 补一句短话")
                except Exception as e:  # noqa: BLE001
                    info("gate", rule="output", detail=f"补短话失败：{e}")
            _remember_sent(event, vis2 or vis_txt)

            try:
                leaked = bool(event.get_extra("astr_think_blob"))
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.guard", e)
                leaked = False
            if leaked:
                vis = "".join([c.text for c in chain if isinstance(getattr(c, "text", None), str)]).strip()
                if not vis:
                    try:
                        from astrbot.api.message_components import Plain
                        chain.append(Plain("刚才那句我这边没接住，你再说一遍"))
                        info("gate", rule="output", detail="泄漏思考块把正文吃空 ⇒ 补一句短话（不静默）")
                    except Exception as e:  # noqa: BLE001
                        info("gate", rule="output", detail=f"补短话失败：{e}")
        except Exception as e:  # noqa: BLE001
            info("gate", rule="output", detail=f"异常：{e}")
