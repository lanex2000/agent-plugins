# core_archive.py —— 出站入站另存一份(SQLite 归档，永不裁剪)，图片按内容哈希落 media/
# 做什么:入站与出站各另存一份到 SQLite(永不裁剪)，图片按内容哈希落动态 media/ 并异步回填 media.local，供回溯与排障
# 入口:class ChatArchive(archive_in / archive_out / close)、_arch_connect/_arch_write/_arch_media_save/_arch_out_msg_id/_arch_out_receipt/note_receipt
# 判据:python3 -m compileall -q astr-core 通过；11 列 DDL 与 9 列老库降级均正常落库
# 变更:2026-12-22(Gemini 4 Neon): _ARCH_READY_PATHS 严格门控、异常关闭重抛、支持语音/视频/文件归档、出站 msg_id 含媒体指纹、_arch_release 按原 key 释放
# 踩过:首次 URL 过 SSRF 不代表跳转安全，必须逐跳复校；按库绝对路径分槽记录 schema 防切库污染
# 依赖:core_const(ARCHIVE_DIR/_ARCH_DDL)、abshared(_archive_state/archive_db_path)、pluginlog、标准库
# 被谁用:main / core_guard
# 不许做:不动正本 conversations、不发消息、不改 chain、失败不得挡回复

import asyncio
import contextlib
import hashlib
import ipaddress
import json
import os
import socket
import sqlite3
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from astrbot.api.event import AstrMessageEvent

from .abshared import _archive_state, archive_db_path, now_bj, replace_retry
from .core_const import ARCHIVE_DIR, _ARCH_DDL
from .pluginlog import exc, warn

_ARCH_READY_PATHS: set[str] = set()
_ARCH_READY_MAX = 64
_ARCH_CONNS: dict[str, sqlite3.Connection] = {}
_ARCH_CONN_KEYS: dict[int, str] = {}
# 代际计数器替代布尔 _ARCH_CLOSING，防热重载交叠时旧 close 踩坏新代际状态
_ARCH_GEN: int = 0
_ARCH_CLOSED_GEN: int = 0


# === 数据库与迁移 ===
def _is_arch_closed(gen: int | None = None) -> bool:
    """判断当前归档代际（或指定任务代际）是否已关闭或已过时"""
    if gen is not None and gen != _ARCH_GEN:
        return True
    return _ARCH_GEN > 0 and _ARCH_CLOSED_GEN >= _ARCH_GEN
_MEDIA_DL_SEM = threading.BoundedSemaphore(2)
_IMG_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp")
_IMG_MAX_BYTES = 10 * 1024 * 1024
_IMG_DL_DEADLINE_S = 15.0
_CLOSE_GATHER_TIMEOUT_S = 5.0
_ARCH_SCHEMA: dict[str, bool] = {}
_ARCH_WARNED = {"degrade": False}
_ARCH_COLUMNS = (("receipt_id", "text"),)


def _arch_cols(con) -> set:
    return {row[1] for row in con.execute("pragma table_info(messages)").fetchall()}


def _arch_migrate(con) -> bool:
    """给已存在的 messages 表补列；成功或无需补返回 True，失败返回 False。"""
    try:
        cols = _arch_cols(con)
        for name, typ in _ARCH_COLUMNS:
            if name not in cols:
                con.execute("alter table messages add column %s %s" % (name, typ))
        con.commit()
        return True
    except Exception as e:  # noqa: BLE001
        exc("_arch_migrate", e)
        return False


def _is_temp_db(db_path: str) -> bool:
    try:
        tdir = os.path.normcase(os.path.abspath(tempfile.gettempdir()))
        p = os.path.normcase(os.path.abspath(db_path))
        return p == tdir or p.startswith(tdir + os.sep)
    except OSError:
        return False


def _arch_close_all() -> None:
    """回收全部缓存的归档 SQLite 长连接。"""
    lock, _ = _archive_state()
    with lock:
        for con in list(_ARCH_CONNS.values()):
            with contextlib.suppress(Exception):
                con.close()
        _ARCH_CONNS.clear()
        _ARCH_CONN_KEYS.clear()
        _ARCH_READY_PATHS.clear()
        _ARCH_SCHEMA.clear()


def _arch_connect():
    """打开统一归档库（正式路径复用 WAL 长连接，临时目录用完即关）。"""
    db_path = archive_db_path()
    key = os.path.abspath(db_path)
    is_tmp = _is_temp_db(db_path)
    if not is_tmp:
        cached = _ARCH_CONNS.get(key)
        if cached is not None:
            _ARCH_CONN_KEYS[id(cached)] = key
            return cached
    parent = os.path.dirname(key) or ARCHIVE_DIR
    try:
        os.makedirs(parent, exist_ok=True)
    except Exception as e:  # noqa: BLE001
        exc("_arch_connect", e)
    con = sqlite3.connect(db_path, timeout=5, check_same_thread=False)
    if key not in _ARCH_READY_PATHS:
        try:
            con.executescript(_ARCH_DDL)
            ok = _arch_migrate(con)
            has_receipt = bool(ok) and ("receipt_id" in _arch_cols(con))
            con.execute("pragma journal_mode=wal")
            con.commit()
        except Exception:
            with contextlib.suppress(Exception):
                con.close()
            raise
        if len(_ARCH_SCHEMA) >= _ARCH_READY_MAX and key not in _ARCH_SCHEMA:
            _oldest = next(iter(_ARCH_SCHEMA))
            _ARCH_SCHEMA.pop(_oldest, None)
            _ARCH_READY_PATHS.discard(_oldest)
        _ARCH_SCHEMA[key] = has_receipt
        if has_receipt:
            if len(_ARCH_READY_PATHS) >= _ARCH_READY_MAX and key not in _ARCH_READY_PATHS:
                _ARCH_READY_PATHS.pop()
            _ARCH_READY_PATHS.add(key)
        elif not _ARCH_WARNED["degrade"]:
            _ARCH_WARNED["degrade"] = True
            with contextlib.suppress(Exception):
                warn("archive", where="migrate", reason="receipt_id_missing", fallback="9cols")
    if not is_tmp and not _is_arch_closed():
        if len(_ARCH_CONNS) >= _ARCH_READY_MAX and key not in _ARCH_CONNS:
            _old_key = next(iter(_ARCH_CONNS))
            _old_con = _ARCH_CONNS.pop(_old_key, None)
            if _old_con is not None:
                _ARCH_CONN_KEYS.pop(id(_old_con), None)
                with contextlib.suppress(Exception):
                    _old_con.close()
        _ARCH_CONNS[key] = con
    _ARCH_CONN_KEYS[id(con)] = key
    return con


def _arch_release(con, *, force_close: bool = False) -> None:
    if con is None:
        return
    key = _ARCH_CONN_KEYS.get(id(con)) or os.path.abspath(archive_db_path())
    if force_close or _is_arch_closed() or _is_temp_db(key) or _ARCH_CONNS.get(key) is not con:
        if _ARCH_CONNS.get(key) is con:
            _ARCH_CONNS.pop(key, None)
        _ARCH_CONN_KEYS.pop(id(con), None)
        with contextlib.suppress(Exception):
            con.close()


# === 媒体下载与回填 ===
def _arch_media_dir() -> str:
    """按当前归档库路径动态推导同级 media 目录，避免切库后写回旧目录。"""
    db_path = archive_db_path()
    parent = os.path.dirname(os.path.abspath(db_path)) or ARCHIVE_DIR
    return os.path.join(parent, "media")


def _is_safe_media_url(url: str) -> bool:
    """SSRF 边界校验：只放行公网 http/https，解包 ipv4_mapped 并拦截全部非全局地址。"""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return False
        infos = socket.getaddrinfo(parsed.hostname, None)
        if not infos:
            return False
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                ip = ip.ipv4_mapped
            if (not ip.is_global or ip.is_private or ip.is_loopback or ip.is_link_local
                    or ip.is_multicast or ip.is_reserved or ip.is_unspecified):
                return False
        return True
    except (ValueError, OSError) as e:
        warn("archive", where="media_url_check", etype=type(e).__name__)
        return False


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """逐跳复校 SSRF：最多 3 跳，任一跳不合规即拒绝。"""

    max_redirections = 3

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _is_safe_media_url(newurl):
            warn("archive", where="media_redirect", reason="unsafe_redirect")
            raise urllib.error.URLError("unsafe redirect blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _arch_media_save(url: str, fname: str) -> str:
    """把图片落到 media/，按内容 sha256 命名；白名单后缀 + 逐跳 SSRF + 10MB 有界读 + 原子落盘。"""
    try:
        if not _is_safe_media_url(url):
            warn("archive", where="media_save", reason="unsafe_url")
            return ""
        media_dir = _arch_media_dir()
        os.makedirs(media_dir, exist_ok=True)
        ext = os.path.splitext(fname or "")[1].lower()
        if ext not in _IMG_EXTS:
            ext = ".png"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        opener = urllib.request.build_opener(_SafeRedirectHandler())
        chunks = []
        total = 0
        deadline = time.monotonic() + _IMG_DL_DEADLINE_S
        with _MEDIA_DL_SEM:
            with opener.open(req, timeout=10) as f:
                while True:
                    if time.monotonic() > deadline:
                        warn("archive", where="media_save", reason="dl_timeout", limit=_IMG_DL_DEADLINE_S)
                        return ""
                    buf = f.read(65536)
                    if not buf:
                        break
                    total += len(buf)
                    if total > _IMG_MAX_BYTES:
                        warn("archive", where="media_save", reason="too_large", limit=_IMG_MAX_BYTES)
                        return ""
                    chunks.append(buf)
        data = b"".join(chunks)
        if not data:
            return ""
        name = hashlib.sha256(data).hexdigest()[:16] + ext
        p = os.path.join(media_dir, name)
        if not (os.path.exists(p) and os.path.getsize(p) > 0):
            tmp = "%s.%d.%s.tmp" % (p, os.getpid(), uuid.uuid4().hex[:8])
            try:
                with open(tmp, "wb") as f:
                    f.write(data)
                replace_retry(tmp, p)
            except OSError:
                if os.path.exists(tmp):
                    with contextlib.suppress(OSError):
                        os.remove(tmp)
                raise
        return name
    except Exception as e:  # noqa: BLE001
        exc("_arch_media_save", e)
        return ""


def _arch_backfill_media_local(
    row_id: int | None, umo: str, msg_id: str, idx: int | None, url: str, local: str,
    gen: int | None = None,
) -> None:
    """图片落盘成功后，回填归档行 media JSON 中对应条目的 local 字段"""
    if _is_arch_closed(gen) or not local or (row_id is None and not msg_id):
        return
    lock, _ready = _archive_state()
    con = None
    with lock:
        if _is_arch_closed(gen):
            return
        _bad = False
        try:
            con = _arch_connect()
            if row_id is not None:
                row = con.execute("select id, media from messages where id=?", (row_id,)).fetchone()
            else:
                row = con.execute(
                    "select id, media from messages where umo=? and msg_id=?",
                    (str(umo or ""), str(msg_id)),
                ).fetchone()
            if not row:
                return
            rid, raw = row[0], row[1]
            items = json.loads(raw) if raw else []
            if not isinstance(items, list):
                return
            updated = False
            if idx is not None and 0 <= idx < len(items) and isinstance(items[idx], dict):
                if items[idx].get("url") == url and items[idx].get("local") != local:
                    items[idx]["local"] = local
                    updated = True
            if not updated:
                for it in items:
                    if isinstance(it, dict) and it.get("url") == url and not it.get("local"):
                        it["local"] = local
                        updated = True
                        break
            if updated:
                con.execute(
                    "update messages set media=? where id=?",
                    (json.dumps(items, ensure_ascii=False), rid),
                )
                con.commit()
        except Exception as e:  # noqa: BLE001
            _bad = isinstance(e, sqlite3.Error)
            exc("_arch_backfill_media_local", e)
        finally:
            _arch_release(con, force_close=_bad)


def _arch_media_save_and_backfill(
    url: str, fname: str, row_id: int | None = None, umo: str = "", msg_id: str = "", idx: int | None = None,
    gen: int | None = None,
) -> str:
    if _is_arch_closed(gen):
        return ""
    local = _arch_media_save(url, fname)
    if not _is_arch_closed(gen) and local and (row_id is not None or msg_id):
        _arch_backfill_media_local(row_id, umo, msg_id, idx, url, local, gen=gen)
    return local


# === 出站回执与写入 ===
def _arch_out_msg_id(event, text: str, media: list | None = None) -> str:
    """给出站消息生成稳定合成 msg_id（a:入站id:正文+媒体指纹）"""
    base = str(getattr(getattr(event, "message_obj", None), "message_id", "") or "").strip()
    if not base:
        return ""
    raw = str(text or "")
    if media:
        raw += "\n" + json.dumps(media, ensure_ascii=False, sort_keys=True, default=str)
    fp = hashlib.sha1(raw.encode("utf-8", "replace")).hexdigest()[:8]
    return "a:%s:%s" % (base, fp)


def _arch_out_receipt(event) -> str:
    """出站真回执 id：仅从 event extra 读取，不拿入站 id 冒充。"""
    for key in ("ab_receipt_id", "receipt_id", "send_receipt_id"):
        try:
            v = event.get_extra(key)
        except Exception as e:  # noqa: BLE001
            exc("_arch_out_receipt", e)
            v = None
        if v:
            return str(v).strip()
    return ""


def note_receipt(event, mid) -> bool:
    """把平台真回执写入 event extra 的 ab_receipt_id，绝不抛异常。"""
    try:
        mid = str(mid or "").strip()
        if not mid:
            return False
        event.set_extra("ab_receipt_id", mid)
        return True
    except Exception as e:  # noqa: BLE001
        exc("note_receipt", e)
        return False


def _arch_write(umo: str, role: str, text: str, msg_id: str = "", sender: str = "",
                media: list | None = None, src: str = "ab-live", receipt_id: str = "") -> int | None:
    """把一条消息写入统一归档库（支持 11 列及 9 列老库降级），返回插入行 id。"""
    media = media or []
    if not str(text or "").strip() and not media:
        return None
    if not media:
        kind = "text"
    elif str(text or "").strip():
        kind = "mixed"
    else:
        kinds = {str(m.get("type") or "image") for m in media if isinstance(m, dict)}
        kind = next(iter(kinds)) if len(kinds) == 1 else "mixed"
    lock, _ready = _archive_state()
    con = None
    row_id: int | None = None
    with lock:
        _bad_w = False
        try:
            db_key = os.path.abspath(archive_db_path())
            con = _arch_connect()
            _ts = now_bj().strftime("%Y-%m-%d %H:%M:%S")
            _media = json.dumps(media, ensure_ascii=False)
            if _ARCH_SCHEMA.get(db_key):
                _sql = ("insert or ignore into messages(umo,msg_id,receipt_id,ts,role,sender,kind,text,media,src)"
                        " values(?,?,?,?,?,?,?,?,?,?)")
                _row = (str(umo or ""), (str(msg_id) or None), (str(receipt_id or "") or None),
                        _ts, role, sender, kind, text, _media, src)
            else:
                _sql = ("insert or ignore into messages(umo,msg_id,ts,role,sender,kind,text,media,src)"
                        " values(?,?,?,?,?,?,?,?,?)")
                _row = (str(umo or ""), (str(msg_id) or None), _ts, role, sender, kind, text, _media, src)
            try:
                cur = con.execute(_sql, _row)
            except sqlite3.OperationalError as e:
                _msg = str(e).lower()
                if not _ARCH_SCHEMA.get(db_key) or ("no such column" not in _msg and "has no column named" not in _msg):
                    raise
                _ARCH_SCHEMA[db_key] = False
                cur = con.execute(
                    "insert or ignore into messages(umo,msg_id,ts,role,sender,kind,text,media,src)"
                    " values(?,?,?,?,?,?,?,?,?)",
                    (str(umo or ""), (str(msg_id) or None), _ts, role, sender, kind, text, _media, src),
                )
            if cur.rowcount:
                row_id = cur.lastrowid
            con.commit()
        except Exception as e:  # noqa: BLE001
            _bad_w = isinstance(e, sqlite3.Error)
            exc("_arch_write", e)
        finally:
            _arch_release(con, force_close=_bad_w)
    return row_id


# === 归档组件入口 ===
class ChatArchive:
    def __init__(self, context, config=None) -> None:
        global _ARCH_GEN
        _ARCH_GEN += 1
        self._gen: int = _ARCH_GEN
        self.context = context
        self._media_tasks: set[asyncio.Task] = set()

    def _spawn_media_save(
        self, url: str, fname: str, *, row_id: int | None = None, umo: str = "", msg_id: str = "", idx: int | None = None,
    ) -> None:
        """后台异步落盘图片并回填归档行的 media.local，完成后自动移除任务，不阻塞收发主链"""
        if not url.startswith("http"):
            return
        try:
            task = asyncio.create_task(
                asyncio.to_thread(_arch_media_save_and_backfill, url, fname, row_id, umo, msg_id, idx, self._gen)
            )
            self._media_tasks.add(task)
            task.add_done_callback(self._media_tasks.discard)
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive._spawn_media_save", e)

    @staticmethod
    def _extract_images(comps) -> list:
        """从消息组件序列抽取图片及语音/视频/文件元信息（仅图片在写库后异步落盘与回填）"""
        media: list = []
        for c in comps or ():
            cname = type(c).__name__.lower()
            if "image" in cname:
                url = str(getattr(c, "url", "") or getattr(c, "file", "") or "")
                fname = str(getattr(c, "file", "") or "")
                media.append({"type": "image", "url": url, "file": fname, "local": ""})
            elif any(k in cname for k in ("record", "voice", "audio")):
                fname = str(getattr(c, "file", "") or getattr(c, "url", "") or "")
                media.append({"type": "audio", "url": "", "file": fname, "local": ""})
            elif "video" in cname:
                fname = str(getattr(c, "file", "") or getattr(c, "url", "") or "")
                media.append({"type": "video", "url": "", "file": fname, "local": ""})
            elif "file" in cname:
                fname = str(getattr(c, "name", "") or getattr(c, "file", "") or getattr(c, "url", "") or "")
                media.append({"type": "file", "url": "", "file": fname, "local": ""})
        return media

    def _spawn_media_batch(self, media: list, row_id: int | None, umo: str, msg_id: str) -> None:
        for idx, item in enumerate(media):
            if item.get("type") == "image" and item.get("url"):
                self._spawn_media_save(item["url"], item["file"], row_id=row_id, umo=umo, msg_id=msg_id, idx=idx)

    async def close(self) -> None:
        """按代际置位停止标记并取消回收后台图片落盘任务；仅当前活跃代际才关闭归档长连接"""
        global _ARCH_CLOSED_GEN
        if self._gen > _ARCH_CLOSED_GEN:
            _ARCH_CLOSED_GEN = self._gen
        tasks = list(self._media_tasks)
        self._media_tasks.clear()
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*tasks, return_exceptions=True),
                    timeout=_CLOSE_GATHER_TIMEOUT_S,
                )
            except asyncio.TimeoutError:
                warn("archive", where="close", reason="media_tasks_timeout", count=len(tasks))
        if self._gen == _ARCH_GEN:
            _arch_close_all()

    async def archive_in(self, event: AstrMessageEvent) -> None:
        """入站归档：文本 + 图片异步落盘并回填 media.local。"""
        try:
            umo = str(getattr(event, "unified_msg_origin", "") or "")
            txt = str(getattr(event, "message_str", "") or "").strip()
            msg_id = str(getattr(event, "message_obj", None) and getattr(event.message_obj, "message_id", "") or "")
            media: list = []
            try:
                comps = getattr(getattr(event, "message_obj", None), "message", None) or []
                media = self._extract_images(comps)
            except Exception as e:  # noqa: BLE001
                exc("ChatArchive.archive_in", e)
            if txt or media:
                sender = ""
                try:
                    sender = str(getattr(event.message_obj.sender, "nickname", "") or "")
                except Exception as e:  # noqa: BLE001
                    exc("ChatArchive.archive_in", e)
                row_id = await asyncio.to_thread(
                    _arch_write, umo, "user", txt,
                    msg_id=msg_id, sender=sender, media=media, receipt_id=msg_id,
                )
                if media:
                    self._spawn_media_batch(media, row_id, umo, msg_id)
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive.archive_in", e)

    async def archive_out(self, event: AstrMessageEvent) -> None:
        """出站归档：取最终 chain 文本 + 图片异步落盘并回填 media.local。"""
        try:
            result = event.get_result()
            chain = getattr(result, "chain", None) if result is not None else None
            if not chain:
                return
            txt = "".join(c.text for c in chain if isinstance(getattr(c, "text", None), str)).strip()
            media = self._extract_images(chain)
            umo = str(getattr(event, "unified_msg_origin", "") or "")
            if txt or media:
                out_mid = _arch_out_msg_id(event, txt, media)
                row_id = await asyncio.to_thread(
                    _arch_write, umo, "assistant", txt,
                    msg_id=out_mid, media=media,
                    receipt_id=_arch_out_receipt(event),
                )
                if media:
                    self._spawn_media_batch(media, row_id, umo, out_mid)
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive.archive_out", e)
