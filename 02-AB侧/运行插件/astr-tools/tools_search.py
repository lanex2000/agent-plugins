# tools_search.py —— 网页搜索与抓取(DeepSeek /v1/tools/{search,fetch} 直连)
# 做什么:网页搜索与抓取，直连 DeepSeek /v1/tools/{search,fetch}，不经 MCP
# 入口:_get_key _redact _mask_query _post _time_clause _short_date _format_results web_search web_fetch
# 判据:py -3 -m compileall -q astr-tools ＋ 重启后 web_search/web_fetch 可用
# 变更:2026-10-27/11-28/29 搬出方法体、对齐默认条数20、web_fetch目标主机校验
# 变更:2026-12-02(Gemini 4 Neon): 复用abshared.env_or_winreg移除重复winreg实现，接入safe_int；_time_clause 改用 now_bj().date()
# 踩过:web_fetch 必须先检 URL 长度再异步解析 DNS，收口 ipv4_mapped 与 is_global 防 SSRF
# 依赖:abshared.py(env_or_winreg)、tools_const.py、tools_gates.py(safe_int)、pluginlog
# 被谁用:main.py(AstrToolsPlugin 的 web_search/web_fetch 委托到这里)
# 不许做:不定义 star.Star 子类、不碰 NapCat、不写库
"""DeepSeek 网页搜索/抓取（/v1/tools/search、/v1/tools/fetch），Key 复用 abshared.env_or_winreg。"""

import asyncio
import contextlib
import datetime
import hashlib
import ipaddress
import json
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

from astrbot.api.event import AstrMessageEvent

from .abshared import env_or_winreg, now_bj
from .pluginlog import exc, info, warn
from .tools_const import (
    CHARS_DEFAULT, CHARS_MAX, CHARS_MIN, ERROR_HINTS, FETCH_URL, HTTP_TIMEOUT,
    NUM_DEFAULT, NUM_MAX, NUM_MIN, OUT_MAX, SEARCH_QUERY_MAX, SEARCH_URL, SEARCH_URL_MAX,
)
from .tools_gates import safe_int

MAX_BYTES = 2 * 1024 * 1024   # bytes:上游搜索/抓取响应体硬上限，防异常巨型包撑爆内存


def _get_key() -> str:
    """取 key（复用 abshared.env_or_winreg：环境变量 → HKCU → HKLM，缓存 60 秒）。"""
    return env_or_winreg("DEEPSEEK_API_KEY", "DS_API_KEY", ttl=60.0)


def _redact(text: str) -> str:
    """把 key 遮成 ***（同时覆盖 _get_key 与环境变量来源）。"""
    keys = []
    try:
        k = _get_key()
        if k:
            keys.append(k)
    except Exception as e:
        exc("_redact.get_key", e)
    for name in ("DEEPSEEK_API_KEY", "DS_API_KEY"):
        v = (os.environ.get(name) or "").strip()
        if v:
            keys.append(v)
    for v in keys:
        if v and v in text:
            text = text.replace(v, "***")
    return text


def _mask_query(q: str) -> str:
    try:
        h = hashlib.sha256(q.encode("utf-8", "replace")).hexdigest()[:8]
    except Exception:
        # 可吞:哈希失败只让日志编号退化成「?」，不影响检索本身
        h = "?"
    return "query#%s(len=%d)" % (h, len(q))


def _post_sync(url: str, payload: dict):
    """同步 POST，返回 (body, err)；调用方经 asyncio.to_thread 执行。"""
    key = _get_key()
    if not key:
        return None, "未取到 DeepSeek API Key（环境变量 DEEPSEEK_API_KEY）"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "astr-websearch/1.0",
    })
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            raw_b = r.read(MAX_BYTES + 1)
        if len(raw_b) > MAX_BYTES:
            return None, "响应体超过 %d 字节上限" % MAX_BYTES
        raw = raw_b.decode("utf-8", "replace")
        return json.loads(raw or "{}"), None
    except urllib.error.HTTPError as e:
        exc("_post_sync.http", e, status=e.code)
        try:
            raw = e.read(MAX_BYTES + 1)[:MAX_BYTES].decode("utf-8", "replace")
        except Exception:
            # 可吞:错误体读不出来就当空；外层已 exc 记了 HTTP 状态码
            raw = ""
        detail = ""
        try:
            detail = ((json.loads(raw).get("error") or {}).get("message") or "").strip()
        except Exception:
            # 可吞:错误体不是 JSON(网关返回 HTML)就丢弃 detail
            detail = ""
        text = "HTTP %s %s" % (e.code, ERROR_HINTS.get(e.code, "请求失败"))
        if detail:
            text += "（%s）" % _redact(detail)[:200]
        return None, text
    except urllib.error.URLError as e:
        exc("_post_sync.net", e)
        return None, "网络不可达：%s" % _redact(str(getattr(e, "reason", e)))[:200]
    except Exception as e:
        exc("_post_sync.other", e)
        return None, "%s: %s" % (type(e).__name__, _redact(str(e))[:200])


async def _post(url: str, payload: dict):
    return await asyncio.to_thread(_post_sync, url, payload)


def _time_clause(time_range: str) -> str:
    tr = (time_range or "all").strip().lower()
    days = {"day": 1, "week": 7, "month": 30}.get(tr)
    if not days:
        return ""
    # 2026-12-02(Gemini 4 Neon): 改用 abshared.now_bj().date() 对齐 UTC+8
    d = now_bj().date() - datetime.timedelta(days=days)
    return "after:" + d.isoformat()


def _short_date(value):
    if not isinstance(value, str) or not value:
        return ""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", value)
    return "%s-%s-%s" % m.groups() if m else value[:19]


def _format_results(query: str, results: list, time_filtered: bool) -> str:
    out = ["搜索：%s（%d 条，来源：DeepSeek 网页搜索）" % (query, len(results))]
    if time_filtered:
        out[-1] += " · 已附加日期限定"
    for i, it in enumerate(results, 1):
        title = (it.get("title") or "").strip() or "(无标题)"
        url = (it.get("url") or "").strip()
        site = (it.get("site_name") or "").strip()
        date = _short_date(it.get("date"))
        meta = []
        if site:
            meta.append(site)
        if date:
            meta.append(date)
        with contextlib.suppress(ValueError, TypeError):
            meta.append("分数%.2f" % float(it.get("rerank_score")))
        with contextlib.suppress(ValueError, TypeError):
            if int(it.get("authority")) >= 0:
                meta.append("权威%s" % int(it.get("authority")))
        body = (it.get("summary") or "").strip() or (it.get("snippet") or "").strip()
        body = re.sub(r"\s+", " ", body)
        out.append("%d、%s" % (i, title))
        if url:
            out.append("   %s" % url)
        if meta:
            out.append("   %s" % " · ".join(meta))
        if body:
            out.append("   %s" % body)
    text = "\n".join(out)
    if len(text) > OUT_MAX:
        text = text[:OUT_MAX] + "\n…（输出已截断）"
    return text


async def web_search(self, event: AstrMessageEvent, query: str,
                     num_results: int = NUM_DEFAULT, time_range: str = "all",
                     site: str = "") -> str:
    """联网搜索（DeepSeek 网页搜索，按次计费）。"""
    q = ("" if query is None else str(query)).strip()
    s = ("" if site is None else str(site)).strip()
    if not q and not s:
        return "错误：query 不能为空"
    count = safe_int(num_results, NUM_DEFAULT, lo=NUM_MIN, hi=NUM_MAX)
    parts = []
    if q:
        parts.append(q)
    if s and not re.search(r"\bsite\s*:", q, re.I):
        parts.append("site:" + s)
    clause = _time_clause(time_range)
    if clause:
        parts.append(clause)
    final = " ".join(parts).strip()
    if len(final) > SEARCH_QUERY_MAX:
        return "错误：查询词超过 %d 字符（含站点与时间限定后为 %d）" % (SEARCH_QUERY_MAX, len(final))
    qid = _mask_query(final)
    body, err = await _post(SEARCH_URL, {"query": final, "count": count,
                                         "need_content": False})
    if err:
        warn("tool", name="web_search", ok=0, err=err[:120], qid=qid)
        return "搜索失败：" + err
    results = (body or {}).get("results") or []
    if not results:
        info("tool", name="web_search", ok=1, n=0, qid=qid)
        return "搜索无结果（query=%s）" % final
    info("tool", name="web_search", ok=1, n=len(results), qid=qid)
    return _format_results(final, results, bool(clause))


def _host_blocked(u: str) -> str:
    """web_fetch 目标主机校验:回环、内网、链路本地、保留地址与带口令的 url 一律拒。"""
    try:
        parsed = urllib.parse.urlparse(u)
    except ValueError:
        return "url 解析失败"
    if parsed.scheme not in ("http", "https"):
        return "仅支持 http/https 链接"
    if parsed.username or parsed.password:
        return "url 不许带用户名或口令"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return "url 缺少主机名"
    if host == "localhost" or "." not in host:
        return "localhost 或内网主机名不许抓"
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError as e:
        return "主机解析失败:%s" % e
    for addr_info in infos:
        ip = ipaddress.ip_address(str(addr_info[4][0]).split("%", 1)[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if not ip.is_global:
            return "目标解析到内网或保留地址"
    return ""


async def web_fetch(self, event: AstrMessageEvent, url: str,
                    max_chars: int = CHARS_DEFAULT) -> str:
    """抓取网页正文并以 Markdown 返回（DeepSeek 网页抓取，按次计费）。"""
    u = ("" if url is None else str(url)).strip()
    if not u:
        return "错误：url 不能为空"
    if len(u) > SEARCH_URL_MAX:
        return "错误：url 超过 %d 字符" % SEARCH_URL_MAX
    _blocked = await asyncio.to_thread(_host_blocked, u)
    if _blocked:
        warn("tool", name="web_fetch", ok=0, err=_blocked[:120])
        return "错误：" + _blocked
    cap = safe_int(max_chars, CHARS_DEFAULT, lo=CHARS_MIN, hi=CHARS_MAX)
    body, err = await _post(FETCH_URL, {"url": u})
    if err:
        warn("tool", name="web_fetch", ok=0, err=err[:120])
        return "抓取失败：" + err
    title = (body or {}).get("title") or ""
    content = (body or {}).get("content") or ""
    if not content.strip():
        return "页面无可提取正文（title=%s）" % (title.strip() or "空")
    text = ("# %s\n\n%s" % (title.strip(), content)) if title.strip() else content
    if len(text) > cap:
        text = text[:cap] + "\n…（已截断，可加大 max_chars）"
    info("tool", name="web_fetch", ok=1, chars=len(text))
    return text
