# core_archive.py —— 出站入站另存一份(SQLite 归档，永不裁剪)，图片按内容哈希落 media/
# 做什么:入站与出站各另存一份到 SQLite(永不裁剪)，图片按内容哈希落动态 media/，供回溯与排障
# 入口:class ChatArchive、_arch_connect/_arch_write/_arch_media_save/_arch_out_msg_id/_arch_out_receipt/note_receipt
# 判据:compileall 与 spec/test-core-vnext.py 通过；11 列 DDL 与 9 列老库降级均正常落库
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构——顶部补显式 import urllib.request 修复隐藏依赖，移除死常量注释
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
import urllib.error
import urllib.parse
import urllib.request
import uuid

from astrbot.api.event import AstrMessageEvent

from .abshared import _archive_state, archive_db_path, now_bj
from .core_const import ARCHIVE_DIR, _ARCH_DDL
from .pluginlog import exc, warn

_ARCH_READY_PATHS: set[str] = set()
_IMG_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp")
_IMG_MAX_BYTES = 10 * 1024 * 1024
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


def _arch_connect():
    """打开统一归档库（对齐 PULSE_ARCHIVE_DB → AB_ARCHIVE_DB → 默认路径，WAL 模式）。"""
    db_path = archive_db_path()
    parent = os.path.dirname(os.path.abspath(db_path)) or ARCHIVE_DIR
    try:
        os.makedirs(parent, exist_ok=True)
    except Exception as e:  # noqa: BLE001
        exc("_arch_connect", e)
    con = sqlite3.connect(db_path, timeout=5)
    key = os.path.abspath(db_path)
    if key not in _ARCH_READY_PATHS:
        try:
            con.executescript(_ARCH_DDL)
        except Exception:
            con.close()
            raise
        ok = _arch_migrate(con)
        try:
            _ARCH_SCHEMA[key] = bool(ok) and ("receipt_id" in _arch_cols(con))
        except Exception as e:  # noqa: BLE001
            exc("_arch_connect", e)
            _ARCH_SCHEMA[key] = False
        if not _ARCH_SCHEMA[key] and not _ARCH_WARNED["degrade"]:
            _ARCH_WARNED["degrade"] = True
            with contextlib.suppress(Exception):
                warn("archive", where="migrate", reason="receipt_id_missing", fallback="9cols")
        try:
            con.execute("pragma journal_mode=wal")
        except Exception as e:  # noqa: BLE001
            exc("_arch_connect", e)
        con.commit()
        _ARCH_READY_PATHS.add(key)
    return con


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
        with opener.open(req, timeout=20) as f:
            while True:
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
                os.replace(tmp, p)
            except OSError:
                if os.path.exists(tmp):
                    with contextlib.suppress(OSError):
                        os.remove(tmp)
                raise
        return name
    except Exception as e:  # noqa: BLE001
        exc("_arch_media_save", e)
        return ""


def _arch_out_msg_id(event, text: str) -> str:
    """给出站消息生成稳定合成 msg_id（a:入站id:正文指纹）。"""
    base = str(getattr(getattr(event, "message_obj", None), "message_id", "") or "").strip()
    if not base:
        return ""
    # 2026-12-02(Gemini 4 Neon): 纯内存 sha1 不会抛异常，删多余内层 try
    fp = hashlib.sha1(str(text or "").encode("utf-8", "replace")).hexdigest()[:8]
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
                media: list | None = None, src: str = "ab-live", receipt_id: str = "") -> None:
    """把一条消息写入统一归档库（支持 11 列及 9 列老库降级）。"""
    media = media or []
    if not str(text or "").strip() and not media:
        return
    kind = "image" if media and not str(text or "").strip() else ("mixed" if media else "text")
    lock, _ready = _archive_state()
    con = None
    with lock:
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
                con.execute(_sql, _row)
            except sqlite3.OperationalError as e:
                _msg = str(e).lower()
                if not _ARCH_SCHEMA.get(db_key) or ("no such column" not in _msg and "has no column named" not in _msg):
                    raise
                _ARCH_SCHEMA[db_key] = False
                con.execute(
                    "insert or ignore into messages(umo,msg_id,ts,role,sender,kind,text,media,src)"
                    " values(?,?,?,?,?,?,?,?,?)",
                    (str(umo or ""), (str(msg_id) or None), _ts, role, sender, kind, text, _media, src),
                )
            con.commit()
        except Exception as e:  # noqa: BLE001
            exc("_arch_write", e)
        finally:
            if con is not None:
                try:
                    con.close()
                except Exception as e:  # noqa: BLE001
                    exc("_arch_write", e)


class ChatArchive:
    def __init__(self, context, config=None) -> None:
        self.context = context
        self._media_tasks: set[asyncio.Task] = set()

    def _spawn_media_save(self, url: str, fname: str) -> None:
        """2026-12-07(Gemini 4 Neon): 后台异步落盘图片，挂载任务集合并在完成回调自动移除，不阻塞收发主链。"""
        if not url.startswith("http"):
            return
        try:
            task = asyncio.create_task(asyncio.to_thread(_arch_media_save, url, fname))
            self._media_tasks.add(task)
            task.add_done_callback(self._media_tasks.discard)
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive._spawn_media_save", e)

    async def archive_in(self, event: AstrMessageEvent) -> None:
        """入站归档：文本 + 图片异步落盘。"""
        try:
            umo = str(getattr(event, "unified_msg_origin", "") or "")
            txt = str(getattr(event, "message_str", "") or "").strip()
            msg_id = str(getattr(event, "message_obj", None) and getattr(event.message_obj, "message_id", "") or "")
            media: list = []
            try:
                comps = getattr(getattr(event, "message_obj", None), "message", None) or []
                for c in comps:
                    if "image" in type(c).__name__.lower():
                        url = str(getattr(c, "url", "") or getattr(c, "file", "") or "")
                        fname = str(getattr(c, "file", "") or "")
                        # 2026-12-07(Gemini 4 Neon): 图片下载改为后台任务，不阻塞聊天收发主链
                        self._spawn_media_save(url, fname)
                        media.append({"type": "image", "url": url, "file": fname, "local": ""})
            except Exception as e:  # noqa: BLE001
                exc("ChatArchive.archive_in", e)
            if txt or media:
                sender = ""
                try:
                    sender = str(getattr(event.message_obj.sender, "nickname", "") or "")
                except Exception as e:  # noqa: BLE001
                    exc("ChatArchive.archive_in", e)
                await asyncio.to_thread(
                    _arch_write, umo, "user", txt,
                    msg_id=msg_id, sender=sender, media=media, receipt_id=msg_id,
                )
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive.archive_in", e)

    async def archive_out(self, event: AstrMessageEvent) -> None:
        """出站归档：取最终 chain 文本 + 图片异步落盘。"""
        try:
            result = event.get_result()
            chain = getattr(result, "chain", None) if result is not None else None
            if not chain:
                return
            txt = "".join([c.text for c in chain if isinstance(getattr(c, "text", None), str)]).strip()
            media: list = []
            for c in chain:
                if "image" in type(c).__name__.lower():
                    url = str(getattr(c, "url", "") or getattr(c, "file", "") or "")
                    fname = str(getattr(c, "file", "") or "")
                    # 2026-12-07(Gemini 4 Neon): 图片下载改为后台任务，不阻塞聊天收发主链
                    self._spawn_media_save(url, fname)
                    media.append({"type": "image", "url": url, "file": fname, "local": ""})
            umo = str(getattr(event, "unified_msg_origin", "") or "")
            if txt or media:
                await asyncio.to_thread(
                    _arch_write, umo, "assistant", txt,
                    msg_id=_arch_out_msg_id(event, txt), media=media,
                    receipt_id=_arch_out_receipt(event),
                )
        except Exception as e:  # noqa: BLE001
            exc("ChatArchive.archive_out", e)
