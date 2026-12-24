# tools_search.py —— 网页搜索与抓取(DeepSeek /v1/tools/{search,fetch} 直连 + 投影缓存 + abnet 异步通道)
# 做什么:网页搜索与抓取，直连 DeepSeek /v1/tools/{search,fetch}，返回紧凑结构化投影并做短窗 TTL 缓存
# 入口:_get_key _redact _mask_query _post _time_clause _short_date project_search_results project_fetch_result _format_results web_search web_fetch
# 判据:py -3 -m compileall -q astr-tools ＋ 重启后 web_search/web_fetch 可用
# 踩过:web_fetch 必须先检 URL 长度再异步解析 DNS，收口 ipv4_mapped 与 is_global 防 SSRF
# 依赖:abshared.py(env_or_winreg)、tools_cache.py、tools_const.py、tools_gates.py(safe_int)、pluginlog、abnet(懒导入)
# 被谁用:main.py(AstrToolsPlugin 的 web_search/web_fetch 委托到这里)
# 不许做:不定义 star.Star 子类、不碰 NapCat、不写库
"""DeepSeek 网页搜索/抓取(/v1/tools/search、/v1/tools/fetch)，投影缓存 + 懒导入 abnet。"""

import asyncio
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
from .tools_cache import TTLCache
from .tools_const import (
    CHARS_DEFAULT, CHARS_MAX, CHARS_MIN, ERROR_HINTS, FETCH_URL, HTTP_TIMEOUT,
    NUM_DEFAULT, NUM_MAX, NUM_MIN, OUT_MAX, SEARCH_QUERY_MAX, SEARCH_URL, SEARCH_URL_MAX,
)
from .tools_gates import safe_int

# === 缓存与密钥配置 ===
MAX_BYTES = 2 * 1024 * 1024   # bytes:上游搜索/抓取响应体硬上限，防异常巨型包撑爆内存

_SEARCH_CACHE = TTLCache(max_items=32, default_ttl=180.0)
_FETCH_CACHE = TTLCache(max_items=16, default_ttl=300.0)


def _load_abnet():
    """懒导入同目录共享异步网络模块 abnet；未同步时返回 None 并平滑回落 urllib。"""
    try:
        from . import abnet  # type: ignore[attr-defined]
        return abnet
    except ImportError:
        return None


def _get_key() -> str:
    """取 key（复用 abshared.env_or_winreg：环境变量 → HKCU → HKLM，缓存 60 秒）。"""
    return env_or_winreg("DEEPSEEK_API_KEY", "DS_API_KEY", ttl=60.0)


# === 脱敏与HTTP请求 ===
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


def _format_http_err(status: int, raw_b: bytes) -> str:
    raw = (raw_b or b"")[:MAX_BYTES].decode("utf-8", "replace")
    detail = ""
    try:
        detail = ((json.loads(raw).get("error") or {}).get("message") or "").strip()
    except Exception:
        # 可吞:错误体不是 JSON(网关返回 HTML)就丢弃 detail
        detail = ""
    text = "HTTP %s %s" % (status, ERROR_HINTS.get(status, "请求失败"))
    if detail:
        text += "（%s）" % _redact(detail)[:200]
    return text


def _post_sync(url: str, payload: dict):
    """同步 POST 回落实现，返回 (body, err)；调用方经 asyncio.to_thread 执行。"""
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
            raw_b = e.read(MAX_BYTES + 1)[:MAX_BYTES]
        except Exception:
            # 可吞:错误体读不出来就当空；外层已 exc 记了 HTTP 状态码
            raw_b = b""
        return None, _format_http_err(e.code, raw_b)
    except urllib.error.URLError as e:
        exc("_post_sync.net", e)
        return None, "网络不可达：%s" % _redact(str(getattr(e, "reason", e)))[:200]
    except Exception as e:
        exc("_post_sync.other", e)
        return None, "%s: %s" % (type(e).__name__, _redact(str(e))[:200])


async def _post(url: str, payload: dict):
    """异步 POST：优先走共享 abnet.ahttp_post，未同步时回落 urllib 线程池。"""
    abnet = _load_abnet()
    if abnet is None or not hasattr(abnet, "ahttp_post") or getattr(abnet, "aiohttp", None) is None:
        return await asyncio.to_thread(_post_sync, url, payload)
    key = _get_key()
    if not key:
        return None, "未取到 DeepSeek API Key（环境变量 DEEPSEEK_API_KEY）"
    headers = {
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "astr-websearch/1.0",
    }
    try:
        status, raw_b, _resp_headers = await abnet.ahttp_post(
            url,
            json_body=payload,
            headers=headers,
            timeout=float(HTTP_TIMEOUT),
            retry_read=True,
            max_bytes=MAX_BYTES,
            breaker_key="deepseek_fetch" if urllib.parse.urlparse(str(url)).path.rstrip("/").endswith("/fetch") else "deepseek_search",
        )
    except Exception as e:
        exc("_post.abnet", e)
        return None, "%s: %s" % (type(e).__name__, _redact(str(e))[:200])
    if len(raw_b) > MAX_BYTES:
        return None, "响应体超过 %d 字节上限" % MAX_BYTES
    if 200 <= int(status) < 300:
        try:
            raw = raw_b.decode("utf-8", "replace")
            return json.loads(raw or "{}"), None
        except Exception as e:
            exc("_post.abnet.json", e)
            return None, "%s: %s" % (type(e).__name__, _redact(str(e))[:200])
    return None, _format_http_err(int(status), raw_b)


# === 结果投影与格式 ===
def _time_clause(time_range: str) -> str:
    tr = (time_range or "all").strip().lower()
    days = {"day": 1, "week": 7, "month": 30}.get(tr)
    if not days:
        return ""
    # 改用 abshared.now_bj().date() 对齐 UTC+8
    d = now_bj().date() - datetime.timedelta(days=days)
    return "after:" + d.isoformat()


def _short_date(value):
    if not isinstance(value, str) or not value:
        return ""
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", value)
    return "%s-%s-%s" % m.groups() if m else value[:19]


def project_search_results(results: list) -> list:
    """搜索结果紧凑投影：title / url / site / date / snippet_160。"""
    items = []
    for it in (results or []):
        if not isinstance(it, dict):
            continue
        body = (it.get("summary") or "").strip() or (it.get("snippet") or "").strip()
        snippet = re.sub(r"\s+", " ", body)[:160]
        items.append({
            "title": (it.get("title") or "").strip() or "(无标题)",
            "url": (it.get("url") or "").strip(),
            "site": (it.get("site_name") or it.get("site") or "").strip(),
            "date": _short_date(it.get("date")),
            "snippet_160": snippet,
        })
    return items


def project_fetch_result(url: str, title: str, content: str, max_chars: int) -> dict:
    """网页抓取紧凑投影：title / url / excerpt。"""
    body = str(content or "").strip()
    if len(body) > max_chars:
        body = body[:max_chars] + "\n…（已截断，可加大 max_chars）"
    return {
        "title": str(title or "").strip(),
        "url": str(url or "").strip(),
        "excerpt": body,
    }


def _format_results(query: str, results: list, time_filtered: bool) -> str:
    items = project_search_results(results)
    payload = {
        "query": query,
        "count": len(items),
        "time_filtered": bool(time_filtered),
        "results": items,
    }
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if len(text) <= OUT_MAX:
        return text
    payload["truncated"] = True
    while items:
        items.pop()
        payload["count"] = len(items)
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        if len(text) <= OUT_MAX:
            return text
    return text


# === 搜索与网页抓取 ===
async def web_search(self, event: AstrMessageEvent, query: str,
                     num_results: int = NUM_DEFAULT, time_range: str = "all",
                     site: str = "") -> str:
    """联网搜索（DeepSeek 网页搜索，按次计费；180s LRU 32 缓存）。"""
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
    ck = ("search", final, count)
    cached = _SEARCH_CACHE.get(ck)
    if cached is not None:
        info("tool", name="web_search", ok=1, cache="hit", qid=qid)
        return cached
    body, err = await _post(SEARCH_URL, {"query": final, "count": count,
                                         "need_content": False})
    if err:
        warn("tool", name="web_search", ok=0, err=err[:120], qid=qid)
        return "搜索失败：" + err
    results = (body or {}).get("results") or []
    if not results:
        info("tool", name="web_search", ok=1, n=0, qid=qid)
        return "搜索无结果（query=%s）" % final
    out = _format_results(final, results, bool(clause))
    _SEARCH_CACHE.set(ck, out, ttl=180.0)
    info("tool", name="web_search", ok=1, n=len(results), qid=qid)
    return out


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
    """抓取网页正文并返回紧凑投影（title/url/excerpt；300s LRU 16 缓存）。"""
    u = ("" if url is None else str(url)).strip()
    if not u:
        return "错误：url 不能为空"
    if len(u) > SEARCH_URL_MAX:
        return "错误：url 超过 %d 字符" % SEARCH_URL_MAX
    cap = safe_int(max_chars, CHARS_DEFAULT, lo=CHARS_MIN, hi=CHARS_MAX)
    ck = ("fetch", u)
    cached = _FETCH_CACHE.get(ck)
    if cached is not None:
        _ctitle, _ccontent = cached
        proj = project_fetch_result(u, _ctitle, _ccontent, cap)
        out = json.dumps(proj, ensure_ascii=False, separators=(",", ":"))
        info("tool", name="web_fetch", ok=1, cache="hit", chars=len(out))
        return out
    try:
        _blocked = await asyncio.wait_for(asyncio.to_thread(_host_blocked, u), timeout=3.0)
    except asyncio.TimeoutError:
        warn("tool", name="web_fetch", ok=0, err="dns_check_timeout")
        return "错误：主机解析超时"
    if _blocked:
        warn("tool", name="web_fetch", ok=0, err=_blocked[:120])
        return "错误：" + _blocked
    body, err = await _post(FETCH_URL, {"url": u})
    if err:
        warn("tool", name="web_fetch", ok=0, err=err[:120])
        return "抓取失败：" + err
    title = (body or {}).get("title") or ""
    content = (body or {}).get("content") or ""
    if not content.strip():
        return "页面无可提取正文（title=%s）" % (title.strip() or "空")
    _FETCH_CACHE.set(ck, (title, content), ttl=300.0)
    proj = project_fetch_result(u, title, content, cap)
    out = json.dumps(proj, ensure_ascii=False, separators=(",", ":"))
    info("tool", name="web_fetch", ok=1, chars=len(out))
    return out
