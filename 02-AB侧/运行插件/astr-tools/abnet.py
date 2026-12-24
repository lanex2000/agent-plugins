# abnet.py —— 五件共用异步外部通道层(单一真源＝astr-core，经 scripts/shared-sync.py 同步至各件，勿手改副本)
# 做什么:统一异步 HTTP 连接池、并发限流、短窗熔断、有界流读、读重试/写不重试红线、Token mtime 缓存与 NapCat 异步封装
# 入口:read_token_cached/get_http_session/acquire_http_session/release_http_session/close_http_session/ahttp_post/ahttp_get/anapcat_post/anapcat_send/CircuitOpenError
# 判据:五份副本 sha256 相同(shared-sync.py --check exit 0)；compileall 与离线冒烟验证通过
# 踩过:跨插件同进程存在多份模块副本，会话池/限流/熔断/Token 缓存须存进程级公共格(sys.modules["abnet_state"])并自动感知事件循环切换
# 依赖:标准库 asyncio/datetime/email.utils/json/logging/math/os/pathlib/sys/threading/time/types；可选 aiohttp(AstrBot 运行时自带)
# 被谁用:astr-core / astr-memory / astr-pulse / astr-tools / astr-tts
# 不许做:写操作(retry_read=False)绝不重试；不吞 asyncio.CancelledError；不写入业务状态

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import logging
import math
import os
from pathlib import Path
import sys
import threading
import time
import types

try:
    import aiohttp
except ImportError:  # pragma: no cover - 离线最小环境无 aiohttp 时允许导入纯函数与打桩测试
    aiohttp = None  # type: ignore[assignment]

# === 配置与熔断异常 ===
_log = logging.getLogger("abnet")

_STATE_MOD = "abnet_state"
_SHARED_MOD = "abnet_shared"
_INIT_LOCK = threading.Lock()

DEFAULT_MAX_BYTES = 2 * 1024 * 1024   # 2MB：响应体有界上限
DEFAULT_CONCURRENCY = 10              # 默认并发信号量上限(8-12 区间)
TOKEN_CACHE_MAX = 64                  # Token 缓存有界条数

BREAKER_FAIL_THRESHOLD = 3            # 连续网络/5xx 失败触发短窗熔断
BREAKER_COOLDOWN_S = 15.0             # 短窗熔断冷却秒数(到期自动半开)
RETRY_MAX_ATTEMPTS = 3                # retry_read=True 最大总尝试次数(1 + 2 次退避)
RETRY_BASE_S = 0.3                    # 指数退避基数(秒)
RETRY_CAP_S = 2.0                     # Retry-After 与退避上限(秒)


class CircuitOpenError(RuntimeError):
    """短窗熔断开启时直接拒绝外呼，不发出网络请求。"""


# === 令牌缓存与并发控制 ===
def _state():
    """进程级共享状态格：确保四件副本与 astr-tts 共用同一连接池、熔断表与 Token 缓存。"""
    with _INIT_LOCK:
        mod = sys.modules.get(_STATE_MOD)
        if mod is None:
            mod = types.ModuleType(_STATE_MOD)
            mod.lock = threading.Lock()
            mod.token_cache = {}
            mod.session = None
            mod.session_loop = None
            mod.session_refs = 0
            mod.session_closing = False
            mod.sem = None
            mod.sem_loop = None
            mod.breakers = {}
            sys.modules[_STATE_MOD] = mod
        else:
            if not hasattr(mod, "session_refs"):
                mod.session_refs = 0
            if not hasattr(mod, "session_closing"):
                mod.session_closing = False
        return mod


# 注册跨插件定位入口(供 astr-tts 等独立插件复用)
sys.modules.setdefault(_SHARED_MOD, sys.modules[__name__])


def _concurrency_limit() -> int:
    raw = (os.environ.get("AB_HTTP_CONCURRENCY") or "").strip()
    if raw:
        try:
            return max(1, min(64, int(raw)))
        except ValueError:
            pass
    return DEFAULT_CONCURRENCY


def read_token_cached(path: str | Path) -> str:
    """按 (st_mtime_ns, st_mode, st_size) + 可读权限缓存 OneBot/API Token 文件内容。"""
    p_str = os.fspath(path) if path is not None else ""
    if not isinstance(p_str, str) or not p_str.strip():
        raise FileNotFoundError("read_token_cached: token 路径为空")
    p_str = p_str.strip()
    box = _state()
    try:
        st = os.stat(p_str)
    except OSError:
        with box.lock:
            box.token_cache.pop(p_str, None)
        raise
    if not os.access(p_str, os.R_OK) or (os.name != "nt" and (st.st_mode & 0o444) == 0):
        with box.lock:
            box.token_cache.pop(p_str, None)
        raise PermissionError("read_token_cached: 无权读取 token 文件: %s" % p_str)
    stamp = (st.st_mtime_ns, st.st_mode, st.st_size)
    with box.lock:
        hit = box.token_cache.get(p_str)
        if hit is not None and hit[0] == stamp:
            return hit[1]
    try:
        with open(p_str, encoding="utf-8") as f:
            raw = f.read()
    except OSError:
        with box.lock:
            box.token_cache.pop(p_str, None)
        raise
    if p_str.lower().endswith(".json"):
        try:
            cfg = json.loads(raw)
        except ValueError:
            with box.lock:
                box.token_cache.pop(p_str, None)
            raise
        if isinstance(cfg, dict):
            net = cfg.get("network")
            if not isinstance(net, dict):
                net = cfg.get("networks")
            servers = net.get("httpServers") if isinstance(net, dict) else None
            first = {}
            if isinstance(servers, list):
                for srv in servers:
                    if isinstance(srv, dict) and (srv.get("enabled") is True or srv.get("enable") is True):
                        first = srv
                        break
                if not first and servers and isinstance(servers[0], dict):
                    first = servers[0]
            tok = (
                first.get("token")
                or first.get("accessToken")
                or cfg.get("token")
                or cfg.get("accessToken")
                or ""
            )
            val = str(tok)
        else:
            val = ""
    else:
        val = raw.strip()
    with box.lock:
        box.token_cache[p_str] = (stamp, val)
        while len(box.token_cache) > TOKEN_CACHE_MAX:
            box.token_cache.pop(next(iter(box.token_cache)))
    return val


def clear_token_cache() -> None:
    """清空进程级 Token 缓存(测试/重载辅助)。"""
    box = _state()
    with box.lock:
        box.token_cache.clear()


def reset_breakers(key: str = "") -> None:
    """重置指定或全部短窗熔断状态(测试/运维辅助)。"""
    box = _state()
    with box.lock:
        if key:
            box.breakers.pop(key, None)
        else:
            box.breakers.clear()


def _get_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    box = _state()
    with box.lock:
        if box.sem is None or box.sem_loop is not loop:
            box.sem = asyncio.Semaphore(_concurrency_limit())
            box.sem_loop = loop
        return box.sem


# === 会话池管理 ===
async def _safe_close_session(sess) -> None:
    if sess is None or getattr(sess, "closed", True):
        return
    try:
        await sess.close()
    except Exception as e:  # noqa: BLE001
        _log.debug("_safe_close_session ignored %s: %s", type(e).__name__, e)


_RETIRE_TASKS: set = set()


def _retire_on_loop(loop, sess) -> None:
    """在指定loop上起收尾task并保留强引用直到完成,防create_task返回值被GC提前回收。"""
    try:
        task = loop.create_task(_safe_close_session(sess))
    except Exception as e:  # noqa: BLE001
        _log.debug("_retire_on_loop ignored %s: %s", type(e).__name__, e)
        return
    _RETIRE_TASKS.add(task)
    task.add_done_callback(_RETIRE_TASKS.discard)


def _retire_session(old_sess, old_loop, cur_loop) -> None:
    """安全收尾被替换的旧 ClientSession，避免跨 event loop 切换时静默泄漏连接。"""
    if old_sess is None or getattr(old_sess, "closed", True):
        return
    try:
        if old_loop is not None and not old_loop.is_closed():
            if old_loop is cur_loop:
                _retire_on_loop(cur_loop, old_sess)
                return
            if old_loop.is_running():
                old_loop.call_soon_threadsafe(_retire_on_loop, old_loop, old_sess)
                return
        conn = getattr(old_sess, "connector", None)
        if conn is not None and not getattr(conn, "closed", True):
            close_fn = getattr(conn, "close", None)
            if callable(close_fn):
                res = close_fn()
                if asyncio.iscoroutine(res):
                    res.close()
    except Exception as e:  # noqa: BLE001
        _log.debug("_retire_session ignored %s: %s", type(e).__name__, e)


def get_http_session():
    """进程/事件循环级复用 aiohttp.ClientSession 连接池(加锁感知 loop 切换并安全收尾旧 session)。"""
    if aiohttp is None:
        raise RuntimeError("aiohttp 未安装，无法创建异步 HTTP 会话")
    loop = asyncio.get_running_loop()
    box = _state()
    old_sess = None
    old_loop = None
    old_refs = 0
    with box.lock:
        sess = box.session
        if sess is not None and not getattr(sess, "closed", True) and box.session_loop is loop:
            return sess
        old_sess = sess
        old_loop = box.session_loop
        old_refs = int(getattr(box, "session_refs", 0))
        connector = aiohttp.TCPConnector(limit=32, limit_per_host=12, ttl_dns_cache=300)
        timeout = aiohttp.ClientTimeout(total=15.0)
        sess = aiohttp.ClientSession(connector=connector, timeout=timeout)
        box.session = sess
        box.session_loop = loop
        box.session_closing = False
        if old_sess is not None and old_refs > 0:
            # 旧池仍有在途借用：挂入待退休列表，不强关也不归零引用计数
            retired = getattr(box, "retired_sessions", None)
            if not isinstance(retired, list):
                retired = []
                box.retired_sessions = retired
            retired.append((old_sess, old_loop))
        else:
            box.session_refs = 0
    if old_sess is not None and old_refs <= 0:
        _retire_session(old_sess, old_loop, loop)
    return sess


_ORIG_GET_HTTP_SESSION = get_http_session


def acquire_http_session():
    """引用计数式借用进程级共享连接池，配对 release_http_session() 使用。"""
    if get_http_session is not _ORIG_GET_HTTP_SESSION:
        # 兼容离线单测/桩覆写 get_http_session：保持引用计数配平，未覆写时零开销走下方原子锁路径
        # 先成功拿到 session 才登记借用；桩抛错时不得留下无对应归还的 refs
        sess = get_http_session()
        box = _state()
        with box.lock:
            box.session_refs = int(getattr(box, "session_refs", 0)) + 1
        return sess
    if aiohttp is None:
        raise RuntimeError("aiohttp 未安装，无法创建异步 HTTP 会话")
    loop = asyncio.get_running_loop()
    box = _state()
    old_sess = None
    old_loop = None
    old_refs = 0
    with box.lock:
        # 会话选择与 refs++ 合并在同一把锁内，不再 get_http_session 后再单独加计数(消除与 release/close 的 TOCTOU)
        sess = box.session
        alive = sess is not None and not getattr(sess, "closed", True) and box.session_loop is loop
        if alive:
            # 无论是否已标记待关，只要仍有在途借用就计数借用同一池，由最后归还者统一关闭；不能另建新池，否则旧借用归还会错减新池计数
            box.session_refs = int(getattr(box, "session_refs", 0)) + 1
            return sess
        old_sess = sess
        old_loop = box.session_loop
        old_refs = int(getattr(box, "session_refs", 0))
        connector = aiohttp.TCPConnector(limit=32, limit_per_host=12, ttl_dns_cache=300)
        timeout = aiohttp.ClientTimeout(total=15.0)
        sess = aiohttp.ClientSession(connector=connector, timeout=timeout)
        box.session = sess
        box.session_loop = loop
        box.session_closing = False
        if old_sess is not None and old_refs > 0:
            retired = getattr(box, "retired_sessions", None)
            if not isinstance(retired, list):
                retired = []
                box.retired_sessions = retired
            retired.append((old_sess, old_loop))
            box.session_refs = old_refs + 1
        else:
            box.session_refs = 1
    if old_sess is not None and old_refs <= 0:
        _retire_session(old_sess, old_loop, loop)
    return sess


async def release_http_session() -> bool:
    """归还共享连接池引用；常规请求只减计数保持连接池复用，仅当已标记停机关闭且归零时才关闭共享池"""
    box = _state()
    sess_to_close = None
    sess_loop_to_close = None
    retired_to_close = []
    with box.lock:
        # 归零判定与摘取待关会话在同锁内完成并直接关闭该 session，不再二次调 force=True 误关新借用的池
        cur = int(getattr(box, "session_refs", 0))
        nxt = max(0, cur - 1)
        box.session_refs = nxt
        if nxt == 0:
            retired = getattr(box, "retired_sessions", None)
            if isinstance(retired, list) and retired:
                retired_to_close = list(retired)
                retired.clear()
            if bool(getattr(box, "session_closing", False)):
                sess_to_close = box.session
                sess_loop_to_close = box.session_loop
                box.session = None
                box.session_loop = None
                box.session_refs = 0
                box.session_closing = False
    if retired_to_close or sess_to_close is not None:
        try:
            cur_loop = asyncio.get_running_loop()
        except RuntimeError:
            cur_loop = None
        for r_sess, r_loop in retired_to_close:
            _retire_session(r_sess, r_loop, cur_loop)
        if sess_to_close is not None:
            _retire_session(sess_to_close, sess_loop_to_close, cur_loop)
            return True
    return False


async def close_http_session(force: bool = False) -> bool:
    """幂等优雅关闭进程级 aiohttp.ClientSession(在途借用时标记待关由最后归还者收尾，force=True 可强制关闭)"""
    try:
        cur_loop = asyncio.get_running_loop()
    except RuntimeError:
        cur_loop = None
    box = _state()
    retired_to_close = []
    with box.lock:
        if force:
            retired = getattr(box, "retired_sessions", None)
            if isinstance(retired, list) and retired:
                keep = []
                for item in retired:
                    r_sess, r_loop = item
                    if r_loop is None or r_loop is cur_loop or r_loop.is_closed():
                        retired_to_close.append((r_sess, r_loop))
                    else:
                        keep.append(item)
                retired[:] = keep
        sess = box.session
        sess_loop = box.session_loop
        if sess is not None and sess_loop is not None and sess_loop is not cur_loop:
            sess = None
        elif not force and int(getattr(box, "session_refs", 0)) > 0:
            if sess is not None:
                box.session_closing = True
            return False
        elif sess is None:
            box.session_closing = False
        else:
            box.session = None
            box.session_loop = None
            box.session_refs = 0
            box.session_closing = False
    for r_sess, r_loop in retired_to_close:
        _retire_session(r_sess, r_loop, cur_loop)
    if sess is None or getattr(sess, "closed", True):
        return bool(retired_to_close)
    await _safe_close_session(sess)
    return True


# === 熔断与重试机制 ===
def _parse_retry_after(raw, default: float = RETRY_BASE_S, cap: float = RETRY_CAP_S) -> float:
    """解析 Retry-After(支持非负秒数与 HTTP-date)，夹取到 [0, cap]；无效回落 default。"""
    ra = str(raw or "").strip()
    if not ra:
        return min(cap, max(0.0, default))
    try:
        sec = float(ra)
        if math.isfinite(sec) and sec >= 0:
            return min(cap, sec)
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(ra)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        sec = (dt - datetime.now(timezone.utc)).total_seconds()
        if math.isfinite(sec):
            return min(cap, max(0.0, sec))
    except (TypeError, ValueError, OverflowError):
        pass
    return min(cap, max(0.0, default))


async def _read_bounded(content, limit: int, chunk_size: int = 65536) -> bytes:
    """分块有界读取流至 EOF 或 limit+1 字节，防大响应 OOM 与单次短读截断。"""
    cap = max(0, int(limit)) + 1
    step = max(1, int(chunk_size))
    buf = bytearray()
    while len(buf) < cap:
        chunk = await content.read(min(step, cap - len(buf)))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def _breaker_check(breaker_key: str) -> bool:
    """检查熔断状态；返回 True 表示当前请求占用了半开单探测槽位。"""
    if not breaker_key:
        return False
    now = time.monotonic()
    box = _state()
    with box.lock:
        rec = box.breakers.get(breaker_key)
        if not rec:
            return False
        if rec.get("probing"):
            raise CircuitOpenError("abnet breaker half-open probing(拒绝): %s" % breaker_key)
        open_until = float(rec.get("open_until") or 0.0)
        if open_until > 0.0:
            if now < open_until:
                raise CircuitOpenError("abnet breaker open(拒绝): %s" % breaker_key)
            # 冷却到期，转半开单探测占位
            rec["open_until"] = 0.0
            rec["half_open"] = True
            rec["probing"] = True
            return True
        if rec.get("half_open"):
            rec["probing"] = True
            return True
        return False


def _breaker_release_probe(breaker_key: str) -> None:
    """半开探测未决退出（如取消或 429）时释放单探测占位。"""
    if not breaker_key:
        return
    box = _state()
    with box.lock:
        rec = box.breakers.get(breaker_key)
        if rec and rec.get("probing"):
            rec["probing"] = False


def _breaker_note_ok(breaker_key: str) -> None:
    if not breaker_key:
        return
    box = _state()
    with box.lock:
        rec = box.breakers.get(breaker_key)
        if rec:
            rec["fails"] = 0
            rec["open_until"] = 0.0
            rec["half_open"] = False
            rec["probing"] = False


def _breaker_note_fail(breaker_key: str) -> None:
    if not breaker_key:
        return
    now = time.monotonic()
    box = _state()
    with box.lock:
        rec = box.breakers.get(breaker_key)
        if rec is None:
            rec = {"fails": 0, "open_until": 0.0, "half_open": False, "probing": False}
            box.breakers[breaker_key] = rec
        rec["fails"] = int(rec.get("fails") or 0) + 1
        if rec.get("half_open") or rec.get("probing") or rec["fails"] >= BREAKER_FAIL_THRESHOLD:
            rec["fails"] = 0
            rec["half_open"] = False
            rec["probing"] = False
            rec["open_until"] = now + BREAKER_COOLDOWN_S


def _is_network_err(err: BaseException) -> bool:
    if isinstance(err, (asyncio.TimeoutError, TimeoutError, OSError)):
        return True
    if aiohttp is not None and isinstance(err, getattr(aiohttp, "ClientError", ())):
        return True
    return False


def _make_timeout(timeout: float):
    t = max(0.1, float(timeout))
    if aiohttp is not None:
        return aiohttp.ClientTimeout(total=t)
    return t


# === HTTP请求封装 ===
async def _ahttp_request(
    method: str,
    url: str,
    *,
    json_body=None,
    data=None,
    headers=None,
    timeout: float = 15.0,
    retry_read: bool = False,
    max_bytes: int = DEFAULT_MAX_BYTES,
    breaker_key: str = "",
) -> tuple[int, bytes, dict]:
    """统一异步 HTTP 请求内核：信号量限流 + 短窗熔断 + 2MB 有界流读 + 读重试/写不重试。"""
    is_probe = False
    settled = False
    max_attempts = RETRY_MAX_ATTEMPTS if retry_read else 1

    try:
        is_probe = _breaker_check(breaker_key)
        sem = _get_semaphore()
        req_timeout = _make_timeout(timeout)
        for attempt in range(max_attempts):
            try:
                async with sem:
                    # 接入引用计数借用/归还；重载关池会等在途请求全部归零，不再拔掉在途连接
                    session = acquire_http_session()
                    try:
                        req_kw: dict = {"timeout": req_timeout}
                        if headers is not None:
                            req_kw["headers"] = headers
                        if json_body is not None:
                            req_kw["json"] = json_body
                        elif data is not None:
                            req_kw["data"] = data
                        async with session.request(method, url, **req_kw) as resp:
                            status = int(resp.status)
                            resp_headers = {str(k): str(v) for k, v in (resp.headers or {}).items()}
                            raw = await _read_bounded(resp.content, max_bytes)
                            if len(raw) > max_bytes:
                                raise ValueError("HTTP 响应体超过上限 %d 字节" % max_bytes)
                    finally:
                        await release_http_session()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                if _is_network_err(e):
                    if retry_read and attempt + 1 < max_attempts:
                        delay = min(RETRY_CAP_S, RETRY_BASE_S * (2 ** attempt))
                        await asyncio.sleep(delay)
                        continue
                    _breaker_note_fail(breaker_key)
                    settled = True
                raise

            if status == 429 or 500 <= status < 600:
                if retry_read and attempt + 1 < max_attempts:
                    base_delay = min(RETRY_CAP_S, RETRY_BASE_S * (2 ** attempt))
                    if status == 429:
                        lower_headers = {k.lower(): v for k, v in resp_headers.items()}
                        ra = lower_headers.get("retry-after")
                        delay = _parse_retry_after(ra, default=base_delay, cap=RETRY_CAP_S)
                    else:
                        delay = base_delay
                    await asyncio.sleep(delay)
                    continue
                if 500 <= status < 600 or (status == 429 and is_probe):
                    _breaker_note_fail(breaker_key)
                    settled = True
                return status, raw, resp_headers

            _breaker_note_ok(breaker_key)
            settled = True
            return status, raw, resp_headers

        raise RuntimeError("abnet: unreachable retry loop end")
    finally:
        if is_probe and not settled:
            _breaker_release_probe(breaker_key)


async def ahttp_post(
    url: str,
    *,
    json_body=None,
    data=None,
    headers=None,
    timeout: float = 15.0,
    retry_read: bool = False,
    max_bytes: int = DEFAULT_MAX_BYTES,
    breaker_key: str = "",
) -> tuple[int, bytes, dict]:
    """异步 HTTP POST：默认 retry_read=False(写操作绝不重试)。"""
    return await _ahttp_request(
        "POST",
        url,
        json_body=json_body,
        data=data,
        headers=headers,
        timeout=timeout,
        retry_read=retry_read,
        max_bytes=max_bytes,
        breaker_key=breaker_key,
    )


async def ahttp_get(
    url: str,
    *,
    headers=None,
    timeout: float = 15.0,
    retry_read: bool = True,
    max_bytes: int = DEFAULT_MAX_BYTES,
    breaker_key: str = "",
) -> tuple[int, bytes, dict]:
    """异步 HTTP GET：默认 retry_read=True(读操作允许网络/429/5xx 退避重试)。"""
    return await _ahttp_request(
        "GET",
        url,
        headers=headers,
        timeout=timeout,
        retry_read=retry_read,
        max_bytes=max_bytes,
        breaker_key=breaker_key,
    )


# === NapCat通信接口 ===
def _resolve_napcat_base(base_url: str = "") -> str:
    if base_url and str(base_url).strip():
        return str(base_url).strip().rstrip("/")
    try:
        from .abshared import napcat_base
        return napcat_base()
    except ImportError:
        pass
    return (
        os.environ.get("AB_NAPCAT_BASE")
        or os.environ.get("NAPCAT_BASE")
        or "http://127.0.0.1:3000"
    ).strip().rstrip("/")


def _resolve_napcat_token(token: str = "") -> str:
    if token:
        return str(token)
    cfg_path = ""
    try:
        from .abshared import napcat_cfg_path
        cfg_path = napcat_cfg_path()
    except ImportError:
        cfg_path = (os.environ.get("AB_NAPCAT_CFG") or "").strip()
    if not cfg_path:
        raise FileNotFoundError("未找到 NapCat 配置文件（请设置 AB_NAPCAT_CFG 或 AB_BOT_ID）")
    return read_token_cached(cfg_path)


async def anapcat_post(
    action: str,
    payload: dict | None = None,
    *,
    base_url: str = "",
    token: str = "",
    timeout: float = 10.0,
    retry_read: bool = False,
) -> dict | None:
    """异步调用 NapCat OneBot v11 HTTP 接口：复用 ahttp_post + read_token_cached。"""
    act = str(action or "").strip()
    if not act:
        raise ValueError("anapcat_post: action 不能为空")
    ep = act if act.startswith("/") else ("/" + act)
    base = _resolve_napcat_base(base_url)
    tok = _resolve_napcat_token(token)
    headers = {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + tok,
    }
    status, body, _ = await ahttp_post(
        base + ep,
        json_body=payload,
        headers=headers,
        timeout=timeout,
        retry_read=retry_read,
        max_bytes=DEFAULT_MAX_BYTES,
        breaker_key="napcat",
    )
    if status < 200 or status >= 300:
        detail = body[:200].decode("utf-8", "replace")
        raise RuntimeError("NapCat HTTP %d: %s" % (status, detail))
    if not body:
        return None
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
    except ValueError as e:
        detail = body[:120].decode("utf-8", "replace")
        raise RuntimeError("NapCat HTTP %d 非JSON响应: %s (%s)" % (status, detail, e)) from None
    return parsed if isinstance(parsed, dict) else {"data": parsed}


async def anapcat_send(
    target_type: str,
    target_id: str | int,
    message,
    *,
    base_url: str = "",
    token: str = "",
    timeout: float = 10.0,
) -> dict | None:
    """异步发送 NapCat 私聊/群聊消息(写操作固定 retry_read=False，绝不重试)。"""
    kind = str(target_type or "").strip().lower()
    tid = str(target_id or "").strip()
    if not tid.isdigit():
        raise ValueError("anapcat_send: target_id 必须是数字 ID（拿到的是 %r）" % (target_id,))
    if isinstance(message, str) and not message.strip():
        raise ValueError("anapcat_send: 空文本不发")
    if kind in ("private", "friend"):
        ep = "/send_private_msg"
        body = {"user_id": int(tid), "message": message}
    elif kind == "group":
        ep = "/send_group_msg"
        body = {"group_id": int(tid), "message": message}
    else:
        raise ValueError("anapcat_send: 不支持的 target_type=%r（仅支持 private/friend/group）" % (target_type,))
    return await anapcat_post(
        ep,
        body,
        base_url=base_url,
        token=token,
        timeout=timeout,
        retry_read=False,
    )
