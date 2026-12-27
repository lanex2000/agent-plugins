# core_guard.py —— 输出侧规范器:半角标点/全角斜杠/Markdown/尾巴问句/密文打码 + 同回合去重 + 泄漏思考块兜底
# 做什么:出口规范器——标点归一、去 Markdown 残迹、尾巴问句、密文打码、同回合去重、跨回合重复闸与思考块兜底
# 入口:class OutputGuard、normalize/fix_punct/_protect/_restore/_is_dup_send/_close_bracket_has_cjk
# 判据:python3 -m compileall -q astr-core 通过；仅在 guard 跑单次 normalize，代码块与行内码完好
# 变更:2026-12-22(Gemini 4 Neon): 移除重问语义正则，改读 event._ab_intent_repeat_ask; 修复 _is_dup_send/_URL_RE/_XML_THINK_TAG_RE 并保护 Markdown 链接免受动作括号剥除
# 变更:2026-12-27: 正文出现写作计划/候选旁白（如「就一句话，短。可以说…之类」）时截留第一版并告警
# 踩过:polish_response 与 guard 双跑 normalize 会剥掉围栏并破坏代码块 # 注释；fix_punct 扫整段前缀会误改代码标点
# 依赖:core_const、core_intimate、core_reply_guard(reply_guard)、abshared(last_user_text/remember_user_text/archive_direct)、pluginlog、标准库
# 被谁用:main
# 不许做:不改结构、不另发消息、不碰 req、不写库

from __future__ import annotations

import asyncio
import difflib
import json
import re
import time

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent
from astrbot.api.message_components import Plain

from .abshared import (
    archive_direct as _ab_archive_direct,
    last_user_text,
    remember_user_text,
)
from .core_reply_guard import _META_LEAK_PAREN_RE, reply_guard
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
    is_private_safe,
)
from .core_intimate import (
    active as intimate_active,
    phase as intimate_phase,
    sess_key as _sess_key,
)
from .pluginlog import exc, info, warn

# ── 同回合去重与跨回合同内容闸 ────────────────────────────────────────
# === 常量与正则规则 ===
_CACHE_MAX = 64
_SENT: dict[str, tuple[list[str], float]] = {}
_PENDING: dict = {}
_PENDING_TTL_S = 120.0
_RECENT: dict[str, list[str]] = {}
_RECENT_KEEP = 6
_LAST_SENT: dict[str, tuple[str, float]] = {}
_GUARD_GEN: int = 0
_PAREN_GARBLE_RE = re.compile(r"\(([a-z]{4,16})(?=[\u4e00-\u9fff])")
_PAREN_TECH_ALLOW = frozenset((
    "tts", "api", "pdf", "url", "git", "json", "css", "html", "xml", "sql", "http", "https",
    "ssh", "mcp", "cli", "gui", "log", "cmd", "bat", "exe", "dll", "png", "jpg", "gif",
    "mp3", "wav", "zip", "tar", "rar", "iso", "csv", "txt", "doc", "xls", "ppt", "lua",
    "py", "js", "mjs", "ts", "tsx", "jsx", "md", "yml", "yaml", "ini", "cfg", "env",
    "utf", "gbk", "cpu", "gpu", "ram", "ssd", "hdd", "usb", "lan", "wan", "dns", "tcp",
    "udp", "ssl", "tls", "jwt", "sdk", "ide", "app", "bot", "llm", "ocr", "asr", "rgb",
    "hex", "fps", "dpi", "pid", "uid", "gid", "umo", "cid", "sha", "md5", "crc", "eof",
    "eol", "crlf", "wal", "shm", "bak", "tmp", "dev", "ops", "dsh", "agy", "ron", "pak",
    "mod", "ue",
    # 常见英文技术词，避免误删如 (python脚本)/(docker容器)/(linux内核)/(async函数)/(debug日志)
    "python", "docker", "linux", "async", "await", "debug", "info", "warn", "error", "trace",
    "redis", "nginx", "mysql", "sqlite", "postgres", "mongo", "kafka", "node", "nodejs",
    "react", "angular", "flask", "django", "fastapi", "java", "golang", "rust", "ruby",
    "perl", "bash", "shell", "windows", "macos", "ubuntu", "debian", "centos", "alpine",
    "android", "chrome", "firefox", "safari", "edge", "vscode", "github", "gitlab",
    "jenkins", "ansible", "terraform", "kubernetes", "helm", "grpc", "rest", "graphql",
    "websocket", "oauth", "saml", "ldap", "smtp", "imap", "sftp", "rsync", "cron",
    "systemd", "daemon", "thread", "process", "socket", "proxy", "cache", "queue",
    "stack", "heap", "mutex", "lock", "event", "loop", "hook", "plugin", "addon",
    "patch", "diff", "merge", "branch", "commit", "push", "pull", "clone", "build",
    "test", "mock", "stub", "lint", "format", "deploy", "compose", "image", "volume",
    "network", "port", "host", "path", "file", "folder", "root", "sudo", "admin",
    "user", "token", "cookie", "session", "header", "body", "param", "query", "route",
    "view", "model", "schema", "table", "index", "column", "field", "type", "class",
    "func", "method", "prop", "attr", "enum", "dict", "list", "tuple", "array",
    "string", "char", "byte", "float", "bool", "null", "none", "true", "false",
    "regex", "glob", "ascii", "base", "hash", "hmac", "uuid", "guid", "time", "date",
    "zone", "sync", "pipe", "stream", "chunk", "buffer", "batch", "retry", "timeout",
    "limit", "quota", "rate", "metric", "alert", "backup", "restore", "export", "import",
    "dump", "load", "save", "read", "write", "open", "close", "exec", "eval", "call",
    "send", "recv", "ping", "pong", "init", "main", "core", "util", "utils", "helper",
    "config", "conf", "setting", "option", "flag", "code", "data", "meta", "spec",
    "plan", "task", "note", "docs", "wiki", "demo", "beta", "alpha", "prod", "stage",
    "local", "remote", "cloud", "server", "client", "worker", "master", "mesh", "audio",
    "video", "voice", "text", "font", "icon", "logo", "card", "menu", "tabs", "form",
    "grid", "flex", "sass", "scss", "less", "vite", "webpack", "babel", "pnpm", "yarn",
    "cargo", "conda", "venv", "poetry", "pytest", "unittest", "mypy", "ruff", "black",
    "isort", "pylint", "eslint", "prettier", "curl", "wget", "grep", "find", "chmod",
    "chown", "tmux", "screen", "emacs", "numpy", "pandas", "scipy", "torch", "keras",
    "sklearn", "pillow", "opencv", "ffmpeg", "aiohttp", "asyncio", "httpx", "requests",
    "urllib", "pydantic", "celery", "gunicorn", "uvicorn",
))
_BRACKET_OPEN = {")": "(", "]": "[", "）": "（", "】": "【", "」": "「", "』": "『", "》": "《"}
_FALLBACK_REPLIES = ("嗯？", "我在听", "刚才走神了，你说")
_FALLBACK_IDX = 0


def _next_fallback() -> str:
    global _FALLBACK_IDX
    msg = _FALLBACK_REPLIES[_FALLBACK_IDX % len(_FALLBACK_REPLIES)]
    _FALLBACK_IDX += 1
    return msg

# 闭标签使用反向引用，避免跨标签错配或未闭合时吞掉后续正文
_XML_THINK_TAG_RE = re.compile(
    r"<(think|thought|system_reminder)\b[^>]*>[\s\S]*?</\1>",
    re.I,
)
_SYS_BLOCK_LINE_RE = re.compile(
    r"(?m)^[ \t]*[【\[](?:运营口径|场景设定|此刻相关的设定|条件口径|亲密段|"
    r"余韵|衔接|强制载入|本轮节奏避让|此刻状态|你还记得)[】\]][^\n]*\n?"
)
# 模型把写作计划/候选自检混进正文:从该行到末尾是重写稿，只保留它之前的第一版
_PROSE_DRAFT_META_RE = re.compile(
    r"(?m)^[ \t]*(?:就一句话|短一点|短句|篇幅|字数)[，,。.:：\s][^\n]{0,60}?"
    r"(?:可以说|之类|别用|别复读|不超|开头|括号)[^\n]*(?:\n|$)"
)
_CODE_SAFE_SECRET_NAMES = frozenset(("进程号", "端口号", "进程号-中文语境"))
# 优先保护含中文/参数 URL，避免 ?/, 被改全角或前后空格粘连；排除尾部 ASCII 括号与标点
_URL_RE = re.compile(r"https?://[^\s<>\"'，。；：！？（）【】「」]+(?<![)\],;!?])")

# ── 预编译规范化正则 ──────────────────────────────────────────────────
_FENCE_PAIR_RE = re.compile(r"```[\s\S]*?```")
_FENCE_OPEN_RE = re.compile(r"```[\s\S]*$")
_WS_RE = re.compile(r"\s+")
_INLINE_CODE_RE = re.compile(r"`[^`]*`")
_RESTORE_RE = re.compile(r"@@(?:C(\d+)|U(\d+)U)@@")
_PLACEHOLDER_SPLIT_RE = re.compile(r"(@@(?:C\d+|U\d+U)@@)")
_ELLIPSIS_DOT_RE = re.compile(r"\.{3,}")
_MD_HIT_RE = re.compile(r"(\*\*|##?\s|^\s*[-*]\s)", re.M)
_MD_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
_MD_HEAD_RE = re.compile(r"(?m)^#{1,6}\s*")
_MD_LIST_RE = re.compile(r"(?m)^\s*[-*]\s+")
_TILDE_END_RE = re.compile(r"[~～]+([ \t]*)$", re.M)
_TILDE_PUNCT_RE = re.compile(r"[~～]+(?=[，。、；：！？])")
_ELLIPSIS_CJK_RE = re.compile(r"。{3,}")
_TAIL_PERIOD_RE = re.compile(r"。+(?=[ \t]*(?:$|\n)|[」』”’\"'\)\]】》）])")
_TAIL_INVITE_RE = re.compile(
    r"(?:^|\n)[ \t]*[^\n]{0,12}(?:"
    r"需要我进一步|需要我帮您|如果您?需要|有任何(?:其他)?(?:问题|需要)|"
    r"随时告诉我|随时(?:联系|吩咐)我|请(?:您)?确认一下|需要(?:我|您)?确认一下|"
    r"还有什么(?:可以|需要|能)帮"
    r")[^\n]*[ \t]*$"
)
# 单条非代码正文内中文短动作括号去重（保留第一处，剥除第 2 处及以上；排除说明性括号与占位符）
_CJK_ACTION_BRK_RE = re.compile(
    r"(?:\((?=[^()\n]*[\u4e00-\u9fff])[^()\n]{1,60}\)"
    r"|\[(?=[^\[\]\n]*[\u4e00-\u9fff])[^\[\]\n]{1,60}\])"
)
_BRK_EXPLAIN_SKIP_RE = re.compile(
    r"[：:=]|例如|比如|即|不含|包含|单位|参考|详见|参见|备注|简称|原名"
    r"|^(?:第[一二三四五六七八九十\d]+版|新版|旧版|初版|终版|备用|大件|小件|可选|默认|推荐|临时|已改|未改|待定|选填|必填)$"
)
_ORPHAN_PUNCT_RE = re.compile(r"([，、；])[，、；]+")
_EOL_ORPHAN_PUNCT_RE = re.compile(r"(?m)[，、；]+[ \t]*$")
_LINE_LEAD_PUNCT_RE = re.compile(r"(?m)^[ \t]*[，、；]+")
_EXTRA_NL_RE = re.compile(r"[ \t]*\n[ \t]*\n+")

_DECL_TAIL_Q_RE = re.compile(
    r"((?:我|那我)(?:先|这就|得先|先去|这就去|现在去)?(?:去?忙|去?睡|去?歇|去?洗|去?吃|去?弄|去?做|走|出门|下楼|回屋|回去|回来|关灯|弄好)[^\n，。；！？!?]{0,6}了)[？?]+[ \t]*$"
)
_SP_AFTER_CJK_RE = re.compile(r"([\u4e00-\u9fff，、；：？！「」《》【】])[ \t]+(?!@@U\d+U@@)")
_SP_BEFORE_CJK_RE = re.compile(r"(?<!U@@)[ \t]+([\u4e00-\u9fff，、；：？！「」《》【】])")
_SP_BEFORE_BRK_RE = re.compile(
    r"(?<!U@@)[ \t]+(\([^()\n]*[\u4e00-\u9fff][^()\n]*\)|\[[^\[\]\n]*[\u4e00-\u9fff][^\[\]\n]*\])"
)
_SP_AFTER_BRK_RE = re.compile(
    r"(\([^()\n]*[\u4e00-\u9fff][^()\n]*\)|\[[^\[\]\n]*[\u4e00-\u9fff][^\[\]\n]*\])[ \t]+(?!@@U\d+U@@)"
)
_MULTI_SP_RE = re.compile(r"[ \t]{2,}")
_EMPTY_MARKER_RE = re.compile(r"(?im)^[ \t]*(?:end|END|草稿[:：]|最终回复[:：]|回复[:：])[ \t]*$")
# 剥除中文非代码/非 URL 正文里模型偶发吐出的孤立双斜杠(如「(气贴着你的锁骨)//嗯」)
_STRAY_DSLASH_RE = re.compile(r"(?<![A-Za-z0-9:/\\])//(?![A-Za-z0-9/\\])")


# === 泄漏与重复判定 ===
def _put_fifo(store: dict, key: str, val, cap: int = _CACHE_MAX) -> None:
    """有界 FIFO 写入，超上限淘汰最旧键。"""
    store.pop(key, None)
    store[key] = val
    while len(store) > cap:
        store.pop(next(iter(store)))


def _resolve_target_umo(ev, target_umo: str = "") -> tuple[str, str, bool]:
    """解析目标会话 (umo, skey, is_cross)；优先采用非空 target_umo。"""
    ev_umo = str(getattr(ev, "unified_msg_origin", "") or "")
    sess = str(target_umo or "").strip()
    if sess and sess != ev_umo:
        return sess, sess, True
    return ev_umo, _sess_key(ev), False


def _umo_kind_str(umo: str) -> str:
    """从 umo 字符串判定 friend/group；无法明确识别私聊一律按 group(fail-closed)。"""
    s = str(umo or "").strip()
    parts = s.split(":")
    mid = parts[1].lower() if len(parts) >= 3 else s.lower()
    if "group" in mid or "temp" in mid:
        return "group"
    if "friend" in mid or "private" in mid:
        return "friend"
    return "group"


def _mask_fences(text: str) -> tuple[str, list[str]]:
    """统一围栏代码块拆装：偶数个保护完整块，奇数个额外保护最后一个 ``` 到文末半截代码块。"""
    if not isinstance(text, str) or "```" not in text:
        return text, []
    fences: list[str] = []

    def _hold(m):
        fences.append(m.group(0))
        return "\x00FENCE%d\x00" % (len(fences) - 1)

    masked = _FENCE_PAIR_RE.sub(_hold, text)
    if "```" in masked:
        masked = _FENCE_OPEN_RE.sub(_hold, masked)
    return masked, fences


def _unmask_fences(text: str, fences: list[str]) -> str:
    if not fences or not isinstance(text, str):
        return text
    for idx, fb in enumerate(fences):
        text = text.replace("\x00FENCE%d\x00" % idx, fb)
    return text


def _strip_leaked_tags_raw(work: str) -> tuple[str, list[str]]:
    """在已屏蔽围栏的文本上剥离 XML 思考/提醒标签、句中 JSON 思考片段与行首系统块标记"""
    hits = []
    work, n = _XML_THINK_TAG_RE.subn("", work)
    if n:
        hits.append("XML思考/提醒标签")
    work, n = _THINK_INLINE_RE.subn("", work)
    if n:
        hits.append("JSON思考片段")
    work, n = _SYS_BLOCK_LINE_RE.subn("", work)
    if n:
        hits.append("系统块标记")
    work, n = _META_LEAK_PAREN_RE.subn("", work)
    if n:
        hits.append("元指令括号泄漏")
    return work, hits


def _strip_leaked_tags(text: str) -> tuple[str, list[str]]:
    """剥离围栏代码块外的 XML 思考/提醒标签、句中 JSON 思考片段与行首系统块标记。"""
    if not isinstance(text, str) or not text:
        return text, []
    masked, fences = _mask_fences(text)
    work, hits = _strip_leaked_tags_raw(masked)
    return _unmask_fences(work, fences), hits


def _strip_draft_meta(text: str) -> tuple[str, list[str]]:
    """正文混入写作计划/候选旁白时，从该行起截断，只留第一版已完整的正文。"""
    if not isinstance(text, str) or not text:
        return text, []
    m = _PROSE_DRAFT_META_RE.search(text)
    if not m:
        return text, []
    prefix = text[:m.start()].rstrip()
    if not prefix:
        return text, []
    return prefix, ["正文草稿旁白泄漏"]


def _tool_call_id_of(*objs) -> str:
    """从tool/tool_result/args等尽力取宿主tool_call_id(兼容dict与对象;不取裸id避免误把工具自身id当调用id)。"""
    keys = ("tool_call_id", "toolCallId", "call_id", "callId")
    for obj in objs:
        if obj is None:
            continue
        if isinstance(obj, dict):
            for k in keys:
                v = obj.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
        else:
            for k in keys:
                try:
                    v = getattr(obj, k, None)
                except Exception:  # noqa: BLE001
                    v = None
                if isinstance(v, str) and v.strip():
                    return v.strip()
    return ""


def _prune_pending(now=None) -> None:
    """淘汰超期未回执的待记账项并限容，防 _PENDING 无限增长"""
    t = time.time() if now is None else now
    stale = [k for k, v in list(_PENDING.items()) if t - float((v or {}).get("ts", 0) or 0) > _PENDING_TTL_S]
    for k in stale:
        _PENDING.pop(k, None)
    cap = _CACHE_MAX * 4
    while len(_PENDING) > cap:
        _PENDING.pop(next(iter(_PENDING)), None)


def _squeeze_ws(t: str) -> str:
    return _WS_RE.sub("", t or "")


def _join_texts(chain) -> str:
    """拼接消息链中的全部文本组件并 strip。"""
    return "".join(c.text for c in chain if isinstance(getattr(c, "text", None), str)).strip()


def _strip_leak(event, txt: str, label: str) -> tuple[str, bool]:
    """剥离泄漏思考块或泄漏标签，返回 (新文本, 是否有改动)。"""
    if _is_think_blob(txt):
        info("gate", rule="output", detail="剥掉泄漏思考块（%s）%d 字符" % (label, len(txt)))
        event.set_extra("astr_think_blob", True)
        return "", True
    cleaned, thits = _strip_leaked_tags(txt)
    cleaned, dhits = _strip_draft_meta(cleaned)
    if dhits:
        thits = list(thits) + dhits
    if not thits:
        return txt, False
    new = cleaned.strip()
    info("gate", rule="output", detail="剥掉泄漏标签（%s:%s）%d→%d 字符" % (label, ",".join(thits), len(txt), len(new)))
    if not new:
        event.set_extra("astr_think_blob", True)
    return new, True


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
        if n.startswith(j) and (len(j) / max(1, len(n))) >= 0.85:
            return True
        if j.startswith(n) and not j[len(n):].strip():
            return True
    return False


def _sim_ratio(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, _squeeze_ws(a), _squeeze_ws(b)).ratio()


def _dup_of_last_sent(event, text: str) -> bool:
    """与上一轮真正发出去的那段比：同会话、窗口内、够长、够像 ⇒ True。"""
    if bool(getattr(event, "_ab_intent_repeat_ask", False)):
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


def _remember_sent_key(skey: str, text: str) -> None:
    if not _squeeze_ws(text):
        return
    _put_fifo(_LAST_SENT, skey, (text, time.time()))
    bucket = list(_RECENT.get(skey) or [])
    bucket.append(text)
    _put_fifo(_RECENT, skey, bucket[-_RECENT_KEEP:])


def _remember_sent(event, text: str) -> None:
    _remember_sent_key(_sess_key(event), text)


def _umo_kind(event) -> str:
    """私聊=friend / 群聊=group；判定失败按 group(fail-closed)。"""
    return "friend" if is_private_safe(event, "OutputGuard.umo_kind", exc) else "group"


def _blank_texts(chain) -> None:
    """只清文本组件，不抹掉同回合的图片/语音/文件。"""
    for c in chain:
        if isinstance(getattr(c, "text", None), str):
            try:
                c.text = ""
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.blank_texts", e)


# === 标点修复与归一化 ===
def _protect(text: str):
    """抽出受保护片段（行内代码、URL、路径、专有术语），返回 (占位后文本, 原表)。"""
    holds = []

    def _stash(m):
        holds.append(m.group(0))
        return f"@@C{len(holds) - 1}@@"

    def _stash_url(m):
        holds.append(m.group(0))
        return f"@@U{len(holds) - 1}U@@"

    def _sub_plain(rx, repl, text):
        # 只对占位符之外的普通段跑后续保护正则；已入 holds 的行内代码占位符不得被 URL/PATH 再吞进外层 hold
        parts = _PLACEHOLDER_SPLIT_RE.split(text)
        for i in range(0, len(parts), 2):
            parts[i] = rx.sub(repl, parts[i])
        return "".join(parts)

    t = text.replace("@@C", "@@CC").replace("@@U", "@@UU")
    t = _INLINE_CODE_RE.sub(_stash, t)
    # _URL_RE 优先于 _PATH_RE，独立占位符防前后空格被删粘连
    t = _sub_plain(_URL_RE, _stash_url, t)
    t = _sub_plain(_PATH_RE, _stash, t)
    for term in _TERMS_SORTED:
        if term in t:
            t = t.replace(term, f"@@C{len(holds)}@@")
            holds.append(term)
    return t, holds


def _restore(text: str, holds) -> str:
    def _expand(s: str, depth: int = 0) -> str:
        def _repl(m):
            idx = int(m.group(1) or m.group(2))
            if idx >= len(holds):
                return m.group(0)
            val = holds[idx]
            # 兼容历史/外部已嵌套的 hold：递归还原内层占位符；字面 @@CC/@@UU 已在保护期转义，不会命中
            if depth < 8 and _RESTORE_RE.search(val):
                return _expand(val, depth + 1)
            return val
        return _RESTORE_RE.sub(_repl, s)

    out = _expand(text)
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
    """半角标点出现在中文语境 → 全角（不含 "."，保留 ... → …）；代码/路径/英文括号内容保留半角。"""
    if not text:
        return text
    text = _ELLIPSIS_DOT_RE.sub("…", text)
    out = []
    for i, ch in enumerate(text):
        if ch in _FULL:
            li = _last_nonspace_idx(text, i)
            l = text[li] if li >= 0 else ""
            r = _next_nonspace(text, i)
            l_cjk = bool(_CJK_RE.match(l)) if l else False
            if not l_cjk and l and l in "”’』…":
                l_cjk = True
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
    """单次规范化（单次围栏拆装）：先保护围栏再剥泄漏标签并做 SECRETS 打码，随后在非保护段清洗格式。"""
    hits: list[str] = []
    if not isinstance(text, str) or not text:
        return text, hits

    masked, fences = _mask_fences(text)
    masked, tag_hits = _strip_leaked_tags_raw(masked)
    hits.extend(tag_hits)

    cur_len = len(masked) + sum(len(fb) - len("\x00FENCE%d\x00" % i) for i, fb in enumerate(fences))
    is_long = cur_len > OG_MAX_LEN

    if is_long:
        for name, rx in SECRETS:
            masked, n = rx.subn("【已打码】", masked)
            matched = bool(n)
            if name not in _CODE_SAFE_SECRET_NAMES and fences:
                for idx, fb in enumerate(fences):
                    new_fb, fn = rx.subn("【已打码】", fb)
                    if fn:
                        fences[idx] = new_fb
                        matched = True
            if matched:
                hits.append(name)
        out = _unmask_fences(masked, fences)
        hits.append("超长跳过正则（%d 字符）" % len(out))
        return out.replace("／", "/"), hits

    body, holds = _protect(masked)
    for name, rx in SECRETS:
        body, n = rx.subn("【已打码】", body)
        matched = bool(n)
        if holds:
            for idx, hb in enumerate(holds):
                if name in _CODE_SAFE_SECRET_NAMES and hb.startswith("`"):
                    continue
                new_hb, hn = rx.subn("【已打码】", hb)
                if hn:
                    holds[idx] = new_hb
                    matched = True
        if name not in _CODE_SAFE_SECRET_NAMES and fences:
            for idx, fb in enumerate(fences):
                new_fb, fn = rx.subn("【已打码】", fb)
                if fn:
                    fences[idx] = new_fb
                    matched = True
        if matched:
            hits.append(name)
    md = _MD_HIT_RE.search(body)
    if md:
        hits.append("Markdown记号:" + repr(md.group(0))[:20])
    if body.count("**") % 2 == 0:
        body = _MD_BOLD_RE.sub(r"\1", body)
    else:
        body = body.replace("**", "")
    body = _MD_HEAD_RE.sub("", body)
    body = _MD_LIST_RE.sub("", body)
    body = fix_punct(body)

    if "／" in body:
        hits.append("全角斜杠")
    if "（" in body or "）" in body:
        hits.append("全角括号")
    body = body.replace("／", "/").replace("（", "(").replace("）", ")")
    body, n_ds = _STRAY_DSLASH_RE.subn("", body)
    if n_ds:
        hits.append("孤立双斜杠")
    _n_pg = 0

    def _strip_paren_garble(m: re.Match) -> str:
        nonlocal _n_pg
        if m.group(1) in _PAREN_TECH_ALLOW:
            return m.group(0)
        _n_pg += 1
        return "("

    body = _PAREN_GARBLE_RE.sub(_strip_paren_garble, body)
    if _n_pg:
        hits.append("括号乱码词")

    # 波浪号剥离置于句号剥离前，确保 ~。 与 ~。。。 均能命中
    body, n_te = _TILDE_END_RE.subn(r"\1", body)
    body, n_tp = _TILDE_PUNCT_RE.subn("", body)
    if n_te or n_tp:
        hits.append("波浪号")

    # 3+ 连句号→省略号，剥除行尾及闭引号/闭括号前 。+，双句号收口为省略号，余下句中单句号转全角逗号避免半角 "." 割裂口语
    body = _ELLIPSIS_CJK_RE.sub("…", body)
    body, n_end = _TAIL_PERIOD_RE.subn("", body)
    if n_end:
        hits.append("句末句号")
    if "。。" in body:
        hits.append("双句号")
        body = body.replace("。。", "…")
    if "。" in body:
        hits.append("全角句号")
        body = re.sub(r"，{2,}", "，", body.replace("。", "，"))

    tm = _TAIL_INVITE_RE.search(body)
    if tm:
        cand = body[:tm.start()].rstrip()
        if cand:
            hits.append("尾巴邀请问句")
            body = cand

    body, n_dq = _DECL_TAIL_Q_RE.subn(r"\1", body)
    if n_dq:
        hits.append("陈述尾问号")

    _brk_kept = False
    _brk_dropped = 0

    def _dedup_action_brk(m: re.Match) -> str:
        nonlocal _brk_kept, _brk_dropped
        seg = m.group(0)
        inner = seg[1:-1]
        s = m.string
        if seg.startswith("[") and m.end() < len(s) and s[m.end()] == "(":
            return seg
        if seg.startswith("(") and m.start() > 0 and s[m.start() - 1] == "]":
            return seg
        if "@@C" in inner or "@@U" in inner or "\x00FENCE" in inner:
            return seg
        if _BRK_EXPLAIN_SKIP_RE.search(inner):
            return seg
        if not _brk_kept:
            _brk_kept = True
            return seg
        _brk_dropped += 1
        return ""

    body = _CJK_ACTION_BRK_RE.sub(_dedup_action_brk, body)
    if _brk_dropped:
        hits.append("多余动作括号")
        body = _ORPHAN_PUNCT_RE.sub(r"\1", body)
        body = _EOL_ORPHAN_PUNCT_RE.sub("", body)
        body = _LINE_LEAD_PUNCT_RE.sub("", body)
        body = _EXTRA_NL_RE.sub("\n\n", body)

    # 保留 URL 占位符 @@U<n>U@@ 前后空格，防正文与链接粘连
    body = _SP_AFTER_CJK_RE.sub(r"\1", body)
    body = _SP_BEFORE_CJK_RE.sub(r"\1", body)
    body = _SP_BEFORE_BRK_RE.sub(r"\1", body)
    body = _SP_AFTER_BRK_RE.sub(r"\1", body)
    body = _MULTI_SP_RE.sub(" ", body)

    # 仅清非保护段的散落反引号，保护段(代码块/行内码)经 _restore 原样保留
    if "`" in body:
        hits.append("反引号")
        body = body.replace("`", "")

    out = _unmask_fences(_restore(body, holds), fences).strip()
    return out, hits


# === 输出守卫主体 ===
class OutputGuard:
    def __init__(self, context: star.Context) -> None:
        global _GUARD_GEN
        _GUARD_GEN += 1
        self._gen: int = _GUARD_GEN
        self.context = context

    async def close(self) -> None:
        """停机/重载时清理进程内发送去重与历史缓存；仅当前活跃代际才清空全局表。"""
        if getattr(self, "_gen", 0) != _GUARD_GEN:
            return
        _SENT.clear()
        _PENDING.clear()
        _RECENT.clear()
        _LAST_SENT.clear()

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

    def _box(self, ev, target_umo: str = "") -> dict:
        umo, skey, is_cross = _resolve_target_umo(ev, target_umo)
        kind = _umo_kind_str(umo) if is_cross else _umo_kind(ev)
        is_int = False if kind == "group" else intimate_active(skey)
        int_ph = "off" if kind == "group" else intimate_phase(skey)
        return {
            "umo_kind": kind,
            "umo": umo,
            "recent": list(_RECENT.get(skey) or [])[-_RECENT_KEEP:],
            "intimate": is_int,
            "intimate_phase": int_ph,
            "user_text": "" if is_cross else str(getattr(ev, "message_str", "") or ""),
            "prev_user_text": last_user_text(umo) if is_cross else self._peek_prev_user_text(ev, umo),
        }

    def _safe_direct_text(self, ev, src: str, target_umo: str = ""):
        """直发安全层：按目标会话独立判闸执行 normalize + reply_guard；异常或删空一律 suppress，绝不回原文。"""
        box = self._box(ev, target_umo=target_umo)
        try:
            norm, hits = normalize(src, intimate=box["intimate"])
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._safe_direct_text.normalize", e)
            info("gate", rule="output", detail="直发规范化异常，原文已拦下不发送")
            return "", []
        try:
            new, mk = reply_guard(norm, box)
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._safe_direct_text.reply_guard", e)
            info("gate", rule="output", detail="直发表达闸异常，原文已拦下不发送")
            return "", list(hits)
        out = new if isinstance(new, str) else ""
        return out, list(hits) + list(mk or [])

    # === 发送记录与工具响应 ===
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
                    if not str(new or "").strip():
                        return
                    _prune_pending()
                    entry = {
                        "texts": [new], "name": name, "args": dict(kw), "ts": time.time(),
                        "sid": _sess_key(event), "tool_call_id": _tool_call_id_of(tool, kw),
                    }
                    keys = [self._call_key(event, tool, kw)]
                    if entry["tool_call_id"]:
                        keys.append(("toolcall", _sess_key(event), name, entry["tool_call_id"]))
                    entry["aliases"] = keys
                    for _k in keys:
                        _PENDING[_k] = entry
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
                entry = {
                    "texts": texts, "name": name, "args": dict(kw),
                    "target_umo": str(kw.get("session") or "").strip(),
                    "baseline": baseline, "ts": time.time(),
                    "sid": _sess_key(event), "tool_call_id": _tool_call_id_of(tool, kw),
                }
                call_key = self._call_key(event, tool, kw)
                if entry["tool_call_id"]:
                    tc_key = ("toolcall", _sess_key(event), name, entry["tool_call_id"])
                    keys = [tc_key]
                    if call_key not in _PENDING:
                        keys.append(call_key)
                else:
                    keys = [call_key]
                entry["aliases"] = keys
                for _k in keys:
                    _PENDING[_k] = entry
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.remember_send", e)
            info("gate", rule="output", detail=f"直发过闸异常，参数已保持原有改写状态：{e}")

    def _gate_direct(self, ev, kw):
        bucket = (kw or {}).get("messages")
        pairs = _looks_like_indexed(bucket)
        if not pairs:
            return []
        target_umo = str((kw or {}).get("session") or "").strip()
        out, mk_all = [], []
        for _i, src, _key in pairs:
            new, hits = self._safe_direct_text(ev, src, target_umo=target_umo)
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
        """真实回执后 pop _PENDING、按目标会话写入 _SENT/_LAST_SENT/_RECENT 并补档。"""
        key = self._call_key(event, tool, tool_args)
        _prune_pending()
        cid = _tool_call_id_of(tool_result, tool, tool_args)
        _sid_now = _sess_key(event)
        _tname_now = self._tool_name(tool)
        candidates = []
        if cid:
            candidates.append(("toolcall", _sid_now, _tname_now, cid))
        candidates.append(key)
        pending = None
        for _k in candidates:
            pending = _PENDING.pop(_k, None)
            if pending is not None:
                break
        if pending is None:
            # 宿主回传的 tool_args 是拷贝/被改写导致 JSON 键漂移时，按同会话同工具 tool_call_id 或唯一在途项兜底匹配
            match_key = None
            if cid:
                for _k, _v in list(_PENDING.items()):
                    if (isinstance(_v, dict) and _v.get("tool_call_id") == cid
                            and _v.get("sid") == _sid_now and _v.get("name") == _tname_now):
                        match_key = _k
                        break
            if match_key is None:
                _tname = self._tool_name(tool)
                _sid = _sess_key(event)
                _seen_entries = {}
                for _k, _v in reversed(list(_PENDING.items())):
                    if isinstance(_v, dict) and _v.get("sid") == _sid and _v.get("name") == _tname:
                        _seen_entries.setdefault(id(_v), _k)
                if len(_seen_entries) == 1:
                    match_key = next(iter(_seen_entries.values()))
                elif len(_seen_entries) > 1:
                    warn("guard", where="tool_respond", reason="ambiguous_pending",
                         name=_tname, count=len(_seen_entries))
            if match_key is not None:
                pending = _PENDING.pop(match_key, None)
        if pending is not None:
            for _alias in pending.get("aliases") or []:
                if _PENDING.get(_alias) is pending:
                    _PENDING.pop(_alias, None)
        if not pending or self._tool_failed(tool_result):
            return
        pargs = pending.get("args") or {}
        target_umo = str(pending.get("target_umo") or pargs.get("session") or "").strip()
        _umo, target_skey, is_cross = _resolve_target_umo(event, target_umo)
        texts = list(pending.get("texts") or [])
        if pending.get("name") == "send_message_to_user" and not is_cross:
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
            now = time.time()
            prev = _SENT.get(target_skey)
            if prev and (now - float(prev[1] or 0)) <= _DEDUP_WINDOW_S:
                merged = list(prev[0]) + list(texts)
            else:
                merged = list(texts)
            _put_fifo(_SENT, target_skey, (merged, now))
        # 跨会话 send_message_to_user 不得误标当前轮已发
        if pname.endswith("generate_speech") or (pname == "send_message_to_user" and not is_cross):
            set_ex = getattr(event, "set_extra", None)
            if callable(set_ex):
                try:
                    set_ex("_ab_tool_sent_in_turn", True)
                except Exception as e:  # noqa: BLE001
                    exc("OutputGuard.tool_respond.mark_sent", e)
        _remember_sent_key(target_skey, "\n".join(texts))
        info("gate", rule="output", detail="记下已发：%s %d 段（真实回执后）" % (pname, len(texts)))
        if pname == "send_message_to_user":
            # 归档直写 SQLite 会持线程锁 + sqlite timeout 阻塞事件循环，放线程池执行
            await asyncio.to_thread(self._archive_direct, event, pargs, texts)

    def _archive_direct(self, ev, kw, texts) -> None:
        try:
            from .core_archive import _arch_out_receipt
            umo, _skey, _cross = _resolve_target_umo(ev, str((kw or {}).get("session") or ""))
            receipt = _arch_out_receipt(ev)
            for txt in texts:
                t = str(txt or "").strip()
                if t:
                    _ab_archive_direct(umo, "assistant", t, receipt=receipt, src="ab-direct")
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard._archive_direct", e)

    # === 兜底润色与拦截 ===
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
                info("gate", rule="empty_reply", hits=0, action="empty_rc", chars=0)
                response.completion_text = _next_fallback()
                return
            ms = list(_EMPTY_MARKER_RE.finditer(rc))
            m = ms[-1] if ms else None
            if not m:
                info("gate", rule="empty_reply", hits=0, action="no_marker", chars=len(rc))
                response.completion_text = _next_fallback()
                return
            cand = rc[m.end():].split("\n[想]")[0].strip()
            if cand:
                alpha = sum(1 for c in cand if c.isascii() and c.isalpha())
                if alpha / max(1, len(cand)) > 0.35:
                    info("gate", rule="empty_reply", hits=0, action="reject_en", chars=len(cand))
                    response.completion_text = _next_fallback()
                    return
            if not cand:
                info("gate", rule="empty_reply", hits=0, action="no_fallback", chars=len(rc))
                response.completion_text = _next_fallback()
                return
            response.completion_text = cand
            info("gate", rule="empty_reply", hits=1, action="fallback", chars=len(cand))
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.empty_reply_fallback", e)

    async def polish_response(self, event, response) -> None:
        """priority=0：仅剥泄漏的思考块/XML标签/系统块标记，标点交下游唯一 normalize() 在 _protect 下统一处理。"""
        try:
            chain = getattr(getattr(response, "result_chain", None), "chain", None)
            for comp in chain or ():
                txt = getattr(comp, "text", None)
                if isinstance(txt, str) and txt:
                    new, changed = _strip_leak(event, txt, "dict repr")
                    if changed:
                        comp.text = new
            ct = getattr(response, "completion_text", None)
            if isinstance(ct, str) and ct:
                new_ct, changed = _strip_leak(event, ct, "completion_text")
                if changed:
                    response.completion_text = new_ct
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.polish_response", e)

    async def guard(self, event: AstrMessageEvent) -> None:
        """on_decorating_result：唯一一次 normalize() → 跨回合重复闸 → reply_guard（逐段异常隔离兜底）。"""
        try:
            result = event.get_result()
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.get_result", e)
            return
        if result is None:
            return
        chain = getattr(result, "chain", None)
        if chain is None:
            return
        joined = _join_texts(chain)
        if joined and _is_dup_send(event, joined):
            info("gate", rule="output", detail="同回合去重：respond 跳过（本回合工具已发同样内容）")
            _blank_texts(chain)
            return

        norm_err = False
        for comp in chain:
            txt = getattr(comp, "text", None)
            if not isinstance(txt, str) or not txt:
                continue
            try:
                new, hits = normalize(txt)
            except Exception as e:  # noqa: BLE001
                exc("OutputGuard.guard.normalize", e)
                info("gate", rule="output", detail="规范化异常，本段已拦下不外发")
                comp.text = ""
                norm_err = True
                continue
            if new != txt:
                comp.text = new
            if hits:
                info("gate", rule="output", detail=f"规范化命中 {','.join(hits)}｜长度 {len(txt)}→{len(new)}")

        vis_txt = _join_texts(chain)
        if vis_txt and _dup_of_last_sent(event, vis_txt):
            info("gate", rule="output", detail="dup_send：30 秒内同内容已发过一次，本次拦下｜长度 %d" % len(vis_txt))
            _blank_texts(chain)
            return

        if vis_txt:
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
                    exc("OutputGuard.guard.reply_guard", e)
                    info("gate", rule="output", detail="表达闸异常，本段已拦下不外发")
                    comp.text = ""
                    continue
                if isinstance(nt, str) and nt != t:
                    comp.text = nt
                    info("gate", rule="output", detail="表达闸改写 %d→%d 字" % (len(t), len(nt)))
                if mk:
                    rg_marks.extend(list(mk))
            if rg_marks:
                info("gate", rule="output", detail="表达闸标记：" + ",".join(str(m) for m in rg_marks[:6]))

        vis2 = _join_texts(chain)
        if not vis2 and (vis_txt or norm_err):
            fb = _next_fallback()
            chain.append(Plain(fb))
            vis2 = fb
            info("gate", rule="output", detail="规范化/表达闸把正文删空或异常拦截 ⇒ 补一句短话")
        if vis2:
            _remember_sent(event, vis2)

        try:
            leaked = bool(event.get_extra("astr_think_blob"))
        except Exception as e:  # noqa: BLE001
            exc("OutputGuard.get_extra", e)
            leaked = False
        if leaked and not _join_texts(chain):
            chain.append(Plain("刚才那句我这边没接住，你再说一遍"))
            info("gate", rule="output", detail="泄漏思考块把正文吃空 ⇒ 补一句短话（不静默）")
