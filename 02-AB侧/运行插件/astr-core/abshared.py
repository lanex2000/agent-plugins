# abshared.py —— 四件共用纯函数(单一真源＝astr-core，经 scripts/shared-sync.py 同步至各件，勿手改副本)
# 做什么:四件共用纯函数与进程级公共格——sha12/push_system/push_turn/purge_marks/bigrams/swallow/reply_guard/outgoing_text/napcat/archive_direct/MemoryPack
# 入口:env_or_winreg/sha12/bigrams/swallow/SWALLOWED/push_system/push_turn/cut_injected_suffix/purge_injected_turns/purge_marks
#   /bot_id/napcat_base/napcat_cfg_path/napcat_send/last_napcat_sent_text/napcat_delete/napcat_login_ok
#   /archive_db_path/_archive_state/archive_direct/register_outgoing_normalizer/outgoing_text/reply_guard
#   /remember_user_text/last_user_text/last_time_tell_ts/mark_time_tell/register_intimate_phase_checker
#   /register_intimate_checker/intimate_phase/is_intimate/set_memory_pack/get_memory_pack/unload_memory_pack
#   /pack_generation/clear_memory_pack/memory_pack_state
# 判据:四份副本 sha256 相同(shared-sync.py --check exit 0)；各件 compileall 与单元测试通过
# 踩过:purge_marks 必须收紧为 role=system＋前缀；_ROLE_RE 须防「女主人设」被二分支改坏；_TIME_RE 须覆盖「十一点」且不误伤「暖和/走快一点了」
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构——补跨插件 intimate_abandon_consumer 回调、UTC+8 BJ_TZ/now_bj()、按 umo 隔离 time_cool 及出站正则精准收口
# 依赖:hashlib/json/logging/os/re/sys/time/types/urllib/sqlite3/threading/uuid(仅标准库)
# 被谁用:astr-core / astr-memory / astr-pulse / astr-tools(各一份逐字节相同的副本)
# 不许做:不碰 req 以外的外部业务状态、不 import 插件模块、不做业务编排

import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import threading
import time
import types
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone


_ENV_CACHE: dict[str, tuple[str, float]] = {}
BJ_TZ = timezone(timedelta(hours=8))


def now_bj() -> datetime:
    """统一返回东八区（UTC+8）当前时间，避免非 UTC+8 宿主机跨午夜错位。"""
    return datetime.now(BJ_TZ)


def env_or_winreg(*names: str, ttl: float = 60.0) -> str:
    """依次查进程环境变量与 Windows 注册表(HKCU/HKLM)，命中缓存 ttl 秒。"""
    now = time.time()
    for name in names:
        if not name:
            continue
        v = (os.environ.get(name) or "").strip()
        if v:
            return v
        hit = _ENV_CACHE.get(name)
        if hit and now - hit[1] < ttl:
            return hit[0]
    if sys.platform == "win32":
        try:
            import winreg
            hives = (
                (winreg.HKEY_CURRENT_USER, r"Environment"),
                (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
            )
            for hive, sub in hives:
                for name in names:
                    if not name:
                        continue
                    try:
                        with winreg.OpenKey(hive, sub) as h:
                            val, _ = winreg.QueryValueEx(h, name)
                        if isinstance(val, str) and val.strip():
                            s = val.strip()
                            _ENV_CACHE[name] = (s, now)
                            return s
                    except OSError:
                        continue
        except Exception:
            # 可吞:非标准 Windows 环境无 winreg 时退回空串
            return ""
    return ""


def sha12(s):
    """前 12 位 sha1（None 与 "" 同值，0/False 各得独立键）。"""
    return hashlib.sha1(str(s if s is not None else "").encode("utf-8", "replace")).hexdigest()[:12]


def push_system(req, block, cap=0):
    """把 block 追加到 req.system_prompt 末尾；已在则跳过（幂等）；cap>0 截断。返回追加字符数。"""
    if not block:
        return 0
    if cap and len(block) > cap:
        block = block[:cap] + "\n…（超出本轮注入预算，余下截断）"
    cur = getattr(req, "system_prompt", None)
    cur = cur if isinstance(cur, str) else ""
    if block in cur:
        return 0
    req.system_prompt = (cur.rstrip() + "\n\n" + block).strip() if cur.strip() else block
    return len(block)


def push_turn(req, block, cap=0, umo=""):
    """把 block 追加到当轮消息末尾（req.prompt）；已在则跳过（幂等）；cap>0 截断。返回追加字符数。"""
    if not block:
        return 0
    if cap and len(block) > cap:
        block = block[:cap] + "\n…（超出本轮注入预算，余下截断）"
    blk = block.strip()
    if not blk:
        return 0
    cur = getattr(req, "prompt", None)
    cur = cur if isinstance(cur, str) else ""
    if blk in cur:
        return 0
    head = cur.strip() if cur.strip() else ""
    final = (head + "\n\n" + blk) if head else blk
    note_turn_injected(umo, head, blk, final)
    req.prompt = final
    return len(blk)


# ── 四要素注入来源证明（进程级 + 轻量原子落盘）────────────────────────
_TURN_MAX = 256


def _turn_injects_path() -> str:
    """四要素登记表落盘路径；支持 AB_TURN_INJECTS_FILE='' 显式关闭落盘供测试隔离。"""
    if "AB_TURN_INJECTS_FILE" in os.environ:
        return (os.environ.get("AB_TURN_INJECTS_FILE") or "").strip()
    base = (os.environ.get("AB_DATA_DIR") or "").strip()
    if not base:
        base = os.path.join(os.path.expanduser("~"), ".astrbot", "data")
    return os.path.join(base, "ab_turn_injects.json")


def _turn_injects_lock(box):
    with box._init_lock:
        lk = getattr(box, "turn_injects_lock", None)
        if lk is None:
            lk = threading.Lock()
            box.turn_injects_lock = lk
    return lk


def _ensure_turn_injects_loaded(box):
    """懒加载历史四要素登记表（须在 _turn_injects_lock 内调用）。"""
    path = _turn_injects_path()
    reg = getattr(box, "turn_injects", None)
    if not isinstance(reg, list):
        reg = []
        box.turn_injects = reg
    if not path:
        return reg
    if getattr(box, "turn_injects_loaded_path", None) == path:
        return reg
    box.turn_injects_loaded_path = path
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, list):
                existing = {
                    (str(r.get("umo") or ""), str(r.get("final_sha") or ""))
                    for r in reg if isinstance(r, dict)
                }
                loaded = [
                    r for r in raw[-_TURN_MAX:]
                    if isinstance(r, dict)
                    and (str(r.get("umo") or ""), str(r.get("final_sha") or "")) not in existing
                ]
                reg[:] = (loaded + reg)[-_TURN_MAX:]
        except (OSError, ValueError, TypeError):
            swallow("turn_injects.load")
    return reg


def _save_turn_injects_locked(reg) -> None:
    path = _turn_injects_path()
    if not path:
        return
    tmp = ""
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = "%s.%s.tmp" % (path, uuid.uuid4().hex[:8])
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(reg[-48:], f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        swallow("note_turn_injected.save")
        if tmp and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                swallow("note_turn_injected.cleanup")


def _sha256_full(text):
    return hashlib.sha256(str(text).encode("utf-8", "replace")).hexdigest()


def note_turn_injected(umo, prompt, block, final_text):
    """登记一次 push_turn 的完整来源证明（进程级 + 轻量原子落盘，有界淘汰）。"""
    if not isinstance(block, str) or not block.strip():
        return
    box = _pack_box()
    with _turn_injects_lock(box):
        reg = _ensure_turn_injects_loaded(box)
        reg.append({
            "umo": str(umo or ""),
            "prompt": prompt if isinstance(prompt, str) else "",
            "block": block,
            "final_sha": _sha256_full(final_text),
            "ts": int(time.time()),
        })
        while len(reg) > _TURN_MAX:
            reg.pop(0)
        _save_turn_injects_locked(reg)


def _proved_head(text, rec, umo):
    """四要素全对才返回应保留的头部；否则 None（绝不误删用户原话）。"""
    if not isinstance(rec, dict):
        return None
    rec_umo = str(rec.get("umo") or "")
    if not rec_umo or not umo or rec_umo != str(umo):
        return None
    block = rec.get("block")
    prompt = rec.get("prompt")
    if not isinstance(block, str) or not block.strip() or not isinstance(prompt, str):
        return None
    if not prompt.strip():
        return None
    for cand in (text, text.rstrip()):
        if not cand.endswith(block):
            continue
        if _sha256_full(cand) != rec.get("final_sha"):
            continue
        head = cand[:-len(block)]
        if head.endswith("\n\n"):
            head = head[:-2]
        elif head.endswith("\n"):
            head = head[:-1]
        head = head.rstrip()
        if head != prompt:
            continue
        return head if head.strip() else " "
    return None


def cut_injected_suffix(text, umo=""):
    """只剥能被四要素证明的尾部注入块；其余原样返回。"""
    if not isinstance(text, str) or not text or not umo:
        return text
    box = _pack_box()
    with _turn_injects_lock(box):
        turns = list(_ensure_turn_injects_loaded(box) or ())
    if not turns:
        return text
    for rec in reversed(turns):
        head = _proved_head(text, rec, umo)
        if head is not None:
            return head
    return text


def purge_injected_turns(contexts, umo=""):
    """从历史 user 消息里只删四要素证明成立的尾部块；返回处理的块数。"""
    if not isinstance(contexts, list) or not umo:
        return 0
    box = _pack_box()
    with _turn_injects_lock(box):
        turns = list(_ensure_turn_injects_loaded(box) or ())
    if not turns:
        return 0
    removed = 0
    for msg in contexts:
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            cur = content
            while True:
                cut = cut_injected_suffix(cur, umo)
                if cut == cur:
                    break
                cur = cut
                removed += 1
                if cut == " ":
                    break
            if cur != content:
                msg["content"] = cur
        elif isinstance(content, list):
            for blk in content:
                if not isinstance(blk, dict) or blk.get("type") != "text":
                    continue
                t = blk.get("text")
                if not isinstance(t, str):
                    continue
                cur = t
                while True:
                    cut = cut_injected_suffix(cur, umo)
                    if cut == cur:
                        break
                    cur = cut
                    removed += 1
                    if cut == " ":
                        break
                if cur != t:
                    blk["text"] = cur
    return removed


def purge_marks(contexts, marks, never=()):
    """清历史里由本插件注入的 system 副本：role=system 且 lstrip 后以任一 mark 开头；返回删掉的条数。"""
    if not isinstance(contexts, list):
        return 0
    if isinstance(marks, str):
        marks = (marks,)
    if isinstance(never, str):
        never = (never,)
    m = tuple(x for x in (marks or ()) if x not in (never or ()))
    if not m:
        return 0
    drop = []
    for i, msg in enumerate(contexts):
        if not isinstance(msg, dict) or msg.get("role") != "system":
            continue
        c = msg.get("content")
        if isinstance(c, str) and c.lstrip().startswith(m):
            drop.append(i)
    for i in reversed(drop):
        contexts.pop(i)
    return len(drop)


def bigrams(s):
    """二元组集合（相似度用）：汉字二元组 + ASCII 字母数字连续段的二元组。"""
    t = str(s or "")
    zh = [c for c in t if "\u4e00" <= c <= "\u9fff"]
    out = {zh[i] + zh[i + 1] for i in range(len(zh) - 1)}
    for run in re.findall(r"[A-Za-z0-9]+", t):
        for i in range(len(run) - 1):
            out.add(run[i:i + 2].lower())
    return out


SWALLOWED = {}      # where -> 次数(可吞点的统一记账表，进程内有效)


def swallow(where):
    """可吞异常的统一记账点：累加计数 + 记一条 DEBUG。"""
    SWALLOWED[where] = SWALLOWED.get(where, 0) + 1
    logging.getLogger("abshared").debug("swallow %s #%d", where, SWALLOWED[where])


# ── NapCat 直发（仅标准库，不依赖各插件 const）─────────────────────────
_DEFAULT_NAPCAT_BASE = "http://127.0.0.1:3000"
_NAPCAT_CFG = (os.environ.get("AB_NAPCAT_CFG") or "").strip()
_NAPCAT_BASE = (os.environ.get("AB_NAPCAT_BASE") or os.environ.get("NAPCAT_BASE") or _DEFAULT_NAPCAT_BASE).rstrip("/")
_log = logging.getLogger("abshared")
_NAPCAT_SENT_MAX = 16


def bot_id() -> str:
    """统一读取机器人 QQ 号：AB_BOT_ID → BOT_ID → 空串。"""
    return (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()


def napcat_base() -> str:
    """统一读取 NapCat HTTP 基址：兼容模块级测试打桩与环境变量覆盖。"""
    if _NAPCAT_BASE and _NAPCAT_BASE != _DEFAULT_NAPCAT_BASE:
        return _NAPCAT_BASE.rstrip("/")
    env_b = (os.environ.get("AB_NAPCAT_BASE") or os.environ.get("NAPCAT_BASE") or "").strip().rstrip("/")
    return env_b or _DEFAULT_NAPCAT_BASE


def napcat_cfg_path() -> str:
    """统一读取 NapCat onebot11 配置路径：AB_NAPCAT_CFG → 按 bot_id 推导 → 目录首匹配。"""
    if _NAPCAT_CFG:
        return _NAPCAT_CFG
    env_p = (os.environ.get("AB_NAPCAT_CFG") or "").strip()
    if env_p:
        return env_p
    cfg_dir = (os.environ.get("AB_NAPCAT_CFG_DIR") or r"C:\ProgramData\NapCatQQ Desktop\components\NapCatQQ\config").strip()
    bid = bot_id()
    if bid:
        return os.path.join(cfg_dir, "onebot11_%s.json" % bid)
    if os.path.isdir(cfg_dir):
        for fn in sorted(os.listdir(cfg_dir)):
            if fn.startswith("onebot11_") and fn.endswith(".json"):
                return os.path.join(cfg_dir, fn)
    return ""


def _napcat_token():
    """从 NapCat 的 onebot11 配置里取 HTTP token。"""
    cfg_path = napcat_cfg_path()
    if not cfg_path:
        raise FileNotFoundError("未找到 NapCat 配置文件（请设置 AB_NAPCAT_CFG 或 AB_BOT_ID）")
    with open(cfg_path, encoding="utf-8") as f:
        cfg = json.load(f)
    return str(((cfg.get("network") or {}).get("httpServers") or [{}])[0].get("token") or "")


def napcat_send(user_id, text, timeout=8, umo=""):
    """NapCat 直发私聊，返回 message_id（int）；失败一律留痕并 raise。"""
    uid = str(user_id or "").strip()
    if not uid.isdigit():
        raise ValueError("napcat_send: user_id 必须是数字 QQ 号（拿到的是 %r）" % (user_id,))
    if not isinstance(text, str):
        raise TypeError("napcat_send: 仅接受纯文本 str（收到 %s）" % type(text).__name__)
    if not text.strip():
        raise ValueError("napcat_send: 空文本不发")
    body_text = outgoing_text(text, umo_kind="friend", umo=umo)
    req = urllib.request.Request(
        napcat_base() + "/send_private_msg",
        data=json.dumps({"user_id": int(uid), "message": body_text}, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + _napcat_token()},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            payload = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        _log.error("napcat_send 失败 user_id=%s err=%s: %s", uid, type(e).__name__, e)
        raise RuntimeError("napcat_send 失败：%s: %s" % (type(e).__name__, e))
    if str(payload.get("status") or "").lower() != "ok" or int(payload.get("retcode") or 0) != 0:
        _log.error("napcat_send 状态失败 user_id=%s payload=%r", uid, payload)
        raise RuntimeError("napcat_send 状态失败：%r" % (payload,))
    mid = (payload.get("data") or {}).get("message_id")
    if not mid:
        _log.error("napcat_send 没拿到 message_id user_id=%s payload=%r", uid, payload)
        raise RuntimeError("napcat_send 没拿到 message_id：%r" % (payload,))
    mid_i = int(mid)
    box = _pack_box()
    with box._init_lock:
        box.last_napcat_sent = (mid_i, body_text)
        smap = getattr(box, "last_napcat_sent_map", None)
        if not isinstance(smap, dict):
            smap = {}
            box.last_napcat_sent_map = smap
        smap[str(mid_i)] = body_text
        while len(smap) > _NAPCAT_SENT_MAX:
            smap.pop(next(iter(smap)))
    _log.info("napcat_send ok user_id=%s message_id=%s len=%d", uid, mid_i, len(body_text))
    return mid_i


def last_napcat_sent_text(mid=None) -> str:
    """取 napcat_send 经 outgoing_text 归一化后实际发出的正文；传 mid 时按回执号查表防并发覆盖。"""
    box = _pack_box()
    with box._init_lock:
        if mid is not None:
            smap = getattr(box, "last_napcat_sent_map", None)
            if isinstance(smap, dict):
                hit = smap.get(str(mid))
                if hit is not None:
                    return str(hit)
            rec = getattr(box, "last_napcat_sent", None)
            if isinstance(rec, tuple) and len(rec) == 2 and str(rec[0]) == str(mid):
                return str(rec[1] or "")
            return ""
        rec = getattr(box, "last_napcat_sent", None)
        if not isinstance(rec, tuple) or len(rec) != 2:
            return ""
        return str(rec[1] or "")


def napcat_delete(message_id, timeout=8):
    """撤回一条私聊消息：返回 True；失败 raise。"""
    mid = str(message_id or "").strip()
    if not mid.isdigit():
        raise ValueError("napcat_delete: message_id 必须是数字（拿到的是 %r）" % (message_id,))
    req = urllib.request.Request(
        napcat_base() + "/delete_msg",
        data=json.dumps({"message_id": int(mid)}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + _napcat_token()},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            payload = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        _log.error("napcat_delete 失败 mid=%s err=%s: %s", mid, type(e).__name__, e)
        raise RuntimeError("napcat_delete 失败：%s: %s" % (type(e).__name__, e))
    if str(payload.get("status") or "").lower() != "ok" or int(payload.get("retcode") or 0) != 0:
        raise RuntimeError("napcat_delete 被拒：%r" % (payload,))
    _log.info("napcat_delete ok message_id=%s", mid)
    return True


def napcat_login_ok(timeout=2) -> bool:
    """只读探活：调 get_login_info，status=ok 且 retcode=0 且 data.user_id>0 才 True。"""
    try:
        token = _napcat_token()
    except Exception as e:  # noqa: BLE001
        _log.warning("napcat_login_ok 配置不可读 %s", type(e).__name__)
        return False
    req = urllib.request.Request(
        napcat_base() + "/get_login_info",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except Exception as e:  # noqa: BLE001
        _log.warning("napcat_login_ok 请求失败 %s", type(e).__name__)
        return False
    try:
        payload = json.loads(raw.decode("utf-8", "replace"))
    except (ValueError, UnicodeDecodeError) as e:
        _log.warning("napcat_login_ok 响应不可解析 %s", type(e).__name__)
        return False
    if not isinstance(payload, dict):
        _log.warning("napcat_login_ok 响应不是对象")
        return False
    try:
        retcode = int(payload.get("retcode"))
    except (TypeError, ValueError):
        retcode = -1
    if str(payload.get("status") or "").lower() != "ok" or retcode != 0:
        _log.warning("napcat_login_ok 状态失败 status=%s retcode=%s",
                     payload.get("status"), retcode)
        return False
    data = payload.get("data")
    if not isinstance(data, dict):
        _log.warning("napcat_login_ok 响应缺 data")
        return False
    try:
        ok = int(data.get("user_id")) > 0
    except (TypeError, ValueError):
        ok = False
    if not ok:
        _log.warning("napcat_login_ok data.user_id 无效")
    return bool(ok)


# ── 统一归档写入口（11 列 messages 表）────────────────────────────────
_ARCHIVE_COLUMNS = ("id", "umo", "msg_id", "receipt_id", "ts", "role",
                    "sender", "kind", "text", "media", "src")
_ARCHIVE_DDL = """
create table if not exists messages (
  id         integer primary key autoincrement,
  umo        text not null,
  msg_id     text,
  receipt_id text,
  ts         text not null,
  role       text not null,
  sender     text,
  kind       text,
  text       text,
  media      text,
  src        text
);
create unique index if not exists uq_msg on messages(umo, msg_id) where msg_id is not null;
create index if not exists idx_umo_ts on messages(umo, ts);
"""


def archive_db_path():
    """归档库路径：PULSE_ARCHIVE_DB → AB_ARCHIVE_DB → AB_ARCHIVE_DIR/聊天记录.db。"""
    p = (os.environ.get("PULSE_ARCHIVE_DB") or "").strip()
    if p:
        return p
    p = (os.environ.get("AB_ARCHIVE_DB") or "").strip()
    if p:
        return p
    d = (os.environ.get("AB_ARCHIVE_DIR") or "").strip() or os.path.join(
        os.path.expanduser("~"), "Documents", "AB存档")
    return os.path.join(d, "聊天记录.db")


def _archive_state():
    """进程级归档锁与已建库集合（带外层初始化锁）。"""
    box = _pack_box()
    with box._init_lock:
        lock = getattr(box, "archive_lock", None)
        if lock is None:
            lock = threading.Lock()
            box.archive_lock = lock
        ready = getattr(box, "archive_ready", None)
        if not isinstance(ready, set):
            ready = set()
            box.archive_ready = ready
    return lock, ready


def _archive_mid(umo, role, text, receipt, src):
    """整条正文参与的全 SHA-256（64 位十六进制）。"""
    raw = "%s|%s|%s|%s|%s" % (str(umo or ""), str(role or ""), str(text or ""),
                              str(receipt or ""), str(src or ""))
    return hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()


def archive_direct(umo, role, text, receipt="", src="ab-shared") -> str:
    """把一条直发消息写进统一归档库；返回生成的 msg_id，失败抛异常。"""
    body = str(text or "")
    if not body.strip():
        raise ValueError("archive_direct: 空正文不归档")
    mid = _archive_mid(umo, role, body, receipt, src)
    db = archive_db_path()
    parent = os.path.dirname(os.path.abspath(db))
    os.makedirs(parent, exist_ok=True)
    lock, ready = _archive_state()
    key = os.path.abspath(db)
    con = None
    with lock:
        try:
            con = sqlite3.connect(db, timeout=5)
            try:
                con.execute("pragma journal_mode=wal")
            except sqlite3.DatabaseError as e:
                _log.debug("archive_direct wal_unavailable %s", type(e).__name__)
            if key not in ready:
                con.executescript(_ARCHIVE_DDL)
                cols = {row[1] for row in con.execute("pragma table_info(messages)").fetchall()}
                if "receipt_id" not in cols:
                    con.execute("alter table messages add column receipt_id text")
                con.commit()
                ready.add(key)
            row = (str(umo or ""), mid, (str(receipt or "") or None),
                   now_bj().strftime("%Y-%m-%d %H:%M:%S"), str(role or ""), "",
                   "text", body, json.dumps([], ensure_ascii=False), str(src or ""))
            with con:
                con.execute(
                    "insert or ignore into messages(umo,msg_id,receipt_id,ts,role,sender,kind,text,media,src)"
                    " values(?,?,?,?,?,?,?,?,?,?)", row)
        finally:
            if con is not None:
                try:
                    con.close()
                except Exception as e:  # noqa: BLE001
                    _log.debug("archive_direct close_failed %s", type(e).__name__)
    return mid


# ── 出口闸 reply_guard（共享出口纯字符串归一）─────────────────────────
_GUARD_ON = os.environ.get("AB_GUARD_OFF", "") != "1"

# 群内主仆词：排除「女主人设/女主人公/主人房/主人翁/主人公/东道主人/女仆团」
_ROLE_RE = re.compile(r"女主人(?!设|公|房|翁)|(?<!女)(?<!男)(?<!东道)主人(?!公|房|翁)|女仆(?!装|咖啡|店|团)")
_PERSON_KEEP = (
    "她妈", "她们", "她家", "她自己", "她的朋友", "她公司", "她单位", "她那边的人",
    "她姐", "她妹", "她哥", "她弟", "她爸", "她同事", "她老板", "她领导", "她老师",
)
_HE_PRONOUN_RE = re.compile(
    r"(?<!其|吉|排|利|维|无|非)他(?!人|乡|日|处|杀|律|者|方|年|时|妈|山|国|物|用|信|界|姓|意|心|途|故|事|项)"
)
# 2026-12-02(Gemini 4 Neon): 明确男性上下文词，出现时跳过把「他/他们」改「她/她们」
_MALE_CTX_RE = re.compile(
    r"我哥|我爸|我弟|我爷|我叔|我舅|他哥|他爸|他弟|你哥|你爸|你弟|咱爸|"
    r"男的|男生|男人|男孩|男子|男友|男朋友|老公|丈夫|父亲|爸爸|哥哥|弟弟|大叔|"
    r"老板|师傅|先生|小伙|哥们|兄弟|帅哥|男主|男性"
)
# 报时冷却：显式覆盖「十[一二]?点」，「一点」仅匹配明确报时，不误伤「暖和/舒服/小/走快一点了/好快一点了/比刚才快一点了」
_TIME_RE = re.compile(
    r"(?:(?:凌晨|半夜|中午|下午|晚上|夜里|现在|已经|(?<!刚)才|快到|都)快?一点"
    r"|刚一点"
    r"|(?<![\u4e00-\u9fffA-Za-z0-9])快?一点"
    r"|(?:二十[一二三四]?|十[一二]?|[二三四五六七八九两])点"
    r"|(?:[01]?\d|2[0-4])点)(?:多|半|了|钟)"
)
_TIME_COOL_SEC = 120 * 60
_THIRD_NOUN_RE = re.compile(
    r"她们|同事|朋友|老板|领导|老师|同学|室友|闺蜜|姑娘|女人|女生|女主|角色|作者|医生|阿姨|"
    r"姐姐|妹妹|妈妈|母亲|我姐|我妹|我妈|你姐|你妹|你妈|咱妈|那位|别人|人家"
)
_THIRD_ANCHOR_RE = re.compile(r"[我咱你您]|" + _THIRD_NOUN_RE.pattern)
_SELF_LEAD_RE = re.compile(r"^(?:[「『“\"'（(\s]|今天|昨天|刚才|这会儿|现在|最近|其实|感觉|好像)+")
_PUNCT = "，。；！？"
_BAN_WORDS = ("宝宝", "亲爱的", "爱您", "么么哒")
GROUP_ROLE_WORDS = ("服侍", "听命", "伺候", "侍奉")
DIRTY_WORDS = ("他妈的", "操你", "操死", "贱人", "骚货", "滚蛋")
STOCK_PHRASES = (
    "比之前的都重", "比之前的都轻", "问别人还是问自己", "这句话接的漂亮",
    "这话是ta告诉你的", "这话是她告诉你的", "还是你自己想明白的", "你这句话我记着", "这句话我不接",
    "这话我收下了", "说的比谁都响", "这笔账我记着", "什么心思都写着",
    "但比刚才稳", "这句话稳", "这话我留着", "认得实",
    "比之前沉", "比之前重", "比之前稳", "比之前轻",
    "比刚才沉", "比刚才轻", "比刚才重", "比刚才平", "比刚才稳",
)
# 括号颜文字排除省略号、单标点(?/!)与正常 emoji；英文颜文字加字母数字下划线边界防误伤代码与词中子串
_KAOMOJI_RE = re.compile(
    r"[（(](?!\.{2,}[）)]|…+[）)]|[?!？！]+[）)])[^（）()A-Za-z0-9\u4e00-\u9fff\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]{2,12}[）)][╯ﾉノシ]*"
    r"|(?<![A-Za-z0-9_])(?:orz|OTZ|QwQ|qwq|QAQ|TAT|T_T)(?![A-Za-z0-9_])"
    r"|>_<|\^_\^|\^\^|￣▽￣|￣︶￣"
    r"|[｡･ωﾟ‿◕ㅂㅅㅇㅋ]+|[✧★☆♪♡♥ღ]"
)
# 2026-12-02(Gemini 4 Neon): 语气/句末波浪号清理，保留数字/中文范围间波浪线(如 3~5、三～五)
_TILDE_RE = re.compile(
    r"[～~]{2,}"
    r"|(?<![A-Za-z0-9/])[～~]+(?=[，。；！？、\s]*$)"
    r"|(?<![A-Za-z0-9/零一二三四五六七八九十两百千万])[～~]+(?![A-Za-z0-9/零一二三四五六七八九十两百千万])"
)


def _has_third_party_she(utxt: str, is_reply: bool = False) -> bool:
    """原话或回复里的「她」有没有明确第三人锚点；回复侧仅认明确第三人名词，防误放行。"""
    s = str(utxt or "").strip()
    if _THIRD_NOUN_RE.search(s):
        return True
    if is_reply:
        return False
    if "她" not in s:
        return False
    if _THIRD_ANCHOR_RE.search(s):
        return True
    lead = _SELF_LEAD_RE.sub("", s)
    return not lead.startswith("她")


_ASCII_ALNUM_RE = re.compile(r"[A-Za-z0-9]")


def _split_clauses(text):
    """按，。；！？切分句，保留标点；空串返回 []。

    2026-12-04:半角句点两侧都非英数字时也当句读(中文里有人拿它断句);
    3.14、test.py、a.com 这类两侧带英数字的点不切,避免把数字与文件名拆坏
    """
    out, buf = [], ""
    n = len(text)
    for i, ch in enumerate(text):
        buf += ch
        if ch in _PUNCT:
            out.append(buf)
            buf = ""
        elif ch == ".":
            prev = text[i - 1] if i else ""
            nxt = text[i + 1] if i + 1 < n else ""
            if prev != "." and nxt != "." and not (_ASCII_ALNUM_RE.match(prev) and _ASCII_ALNUM_RE.match(nxt)):
                out.append(buf)
                buf = ""
    if buf:
        out.append(buf)
    return out


def _tidy(s):
    """清理删分句/去括号后留下的重复标点与悬空逗号。"""
    for _ in range(3):
        s = s.replace("，，", "，").replace("。。", "。").replace("；；", "；")
    s = re.sub(r"[，；]([。！？；.])", r"\1", s)
    s = re.sub(r"^[，；。]+", "", s)
    s = re.sub(r"^\.(?!\.)", "", s)
    s = re.sub(r"[，；、]+$", "", s)
    return s


_LAST_USER_MAX = 32


def remember_user_text(s, umo="") -> None:
    """按会话记下这一轮用户原话，供下一轮判第三方「她」。"""
    key = str(umo or "")
    box = _pack_box()
    with box._init_lock:
        store = getattr(box, "last_user_text", None)
        if not isinstance(store, dict):
            store = {}
            box.last_user_text = store
        store[key] = str(s or "")
        while len(store) > _LAST_USER_MAX:
            store.pop(next(iter(store)))


def last_user_text(umo="") -> str:
    """取该会话上一轮用户原话；没有就是空串。"""
    box = _pack_box()
    with box._init_lock:
        store = getattr(box, "last_user_text", None)
        if not isinstance(store, dict):
            return ""
        return str(store.get(str(umo or ""), ""))


_RG_FENCE_RE = re.compile(r"```[\s\S]*?```")


def reply_guard(text, ctx=None):
    """共享出口闸：纯字符串规则，返回 (改写后文本, marks)。

    覆盖：群聊「您→你」、私聊人称归一、第三人称「他→她」、群内主仆词、报时冷却、
    禁词/波浪号/颜文字、段外粗话、定型句瘦身黑名单与篇幅记账。
    """
    src = "" if text is None else str(text)
    ctx = ctx or {}
    if not _GUARD_ON or not src.strip():
        return src, []
    _rg_fences = []
    if "```" in src:
        def _rg_hold(m):
            _rg_fences.append(m.group(0))
            return "\x00RGFENCE%d\x00" % (len(_rg_fences) - 1)
        src = _RG_FENCE_RE.sub(_rg_hold, src)
    kind = str(ctx.get("umo_kind") or "friend")
    friend = kind != "group"
    _utxt = str(ctx.get("user_text") or "")
    _prev = str(ctx.get("prev_user_text") or "")
    recent = ctx.get("recent") or []
    if not isinstance(recent, (list, tuple)):
        recent = []
    recent = [str(x) for x in recent if x]
    marks = []

    if kind == "group" and "您" in src:
        marks.append("respect:you")
        src = src.replace("您", "你")

    clauses = _split_clauses(src)

    # 人称归一(仅 friend)：全量替换「她」，豁免 _PERSON_KEEP；当轮/上轮/回复自身聊第三方「她」时跳过
    if friend and not (_has_third_party_she(_utxt) or _has_third_party_she(_prev) or _has_third_party_she(src, is_reply=True)):
        n_chg = n_keep = 0
        _ph_p = str(ctx.get("intimate_phase") or ("intimate" if ctx.get("intimate") else "off"))
        _target_p = "你" if _ph_p in ("intimate", "afterglow") else "您"
        for i, c in enumerate(clauses):
            if "她" not in c:
                continue
            out_c, k, hit_ex = [], 0, False
            while k < len(c):
                if c[k] == "她":
                    if any(c.startswith(_p, k) for _p in _PERSON_KEEP):
                        hit_ex = True
                    else:
                        out_c.append(_target_p)
                        n_chg += 1
                        k += 1
                        continue
                out_c.append(c[k])
                k += 1
            clauses[i] = "".join(out_c)
            if hit_ex:
                n_keep += 1
        if n_chg:
            marks.append("person3:%d" % n_chg)
        if n_keep:
            marks.append("person3_keep")

    # 第三人称：先换「他们」，再换单数「他」；遇明确男性上下文词跳过
    _male_ctx = bool(_MALE_CTX_RE.search(_utxt) or _MALE_CTX_RE.search(_prev) or _MALE_CTX_RE.search(src))
    _he_n = 0
    if not _male_ctx:
        for i, c in enumerate(clauses):
            _he_n += c.count("他们")
            c = c.replace("他们", "她们")
            _he_n += len(_HE_PRONOUN_RE.findall(c))
            clauses[i] = _HE_PRONOUN_RE.sub("她", c)
    if _he_n:
        marks.append("pronoun_he:%d" % _he_n)

    # 群内主仆词：女主人/主人→你，女仆→我；服侍/听命整分句删
    if kind == "group":
        _role_n = 0
        for i, c in enumerate(clauses):
            _c = _ROLE_RE.sub(lambda m: "我" if m.group(0) == "女仆" else "你", c)
            if _c != c:
                _role_n += 1
            clauses[i] = _c
        _kept, _del = [], 0
        for c in clauses:
            if any(w in c for w in GROUP_ROLE_WORDS):
                _del += 1
                continue
            _kept.append(c)
        if _del:
            _role_n += _del
            clauses = _kept or ["我在"]
        if _role_n:
            marks.append("group_role:%d" % _role_n)

    # 报时冷却(仅 friend)：按 umo 隔离；用户主动问时或设提醒时不砍
    _umo = str(ctx.get("umo") or "")
    if friend:
        try:
            _last = float(ctx.get("last_time_tell_ts") or 0)
        except (TypeError, ValueError):
            _last = 0.0
        if not _last:
            _last = float(last_time_tell_ts(_umo) or 0)
        _ask_time = (any(w in _utxt for w in ("几点", "提醒", "闹钟", "叫我", "到点"))
                     or bool(_TIME_RE.search(_utxt)))
        if _last and time.time() - _last <= _TIME_COOL_SEC and not _ask_time:
            kept = [c for c in clauses if not _TIME_RE.search(c)]
            if len(kept) != len(clauses):
                clauses = kept
                marks.append("time_cool")

    # 禁词、语气波浪号与颜文字硬过滤
    _hits, _kept = [], []
    for c in clauses:
        _changed = False
        for _w in _BAN_WORDS:
            if _w in c:
                c = c.replace(_w, "")
                _hits.append(_w)
                _changed = True
        if _TILDE_RE.search(c):
            c = _TILDE_RE.sub("", c)
            _hits.append("tilde")
            _changed = True
        if _KAOMOJI_RE.search(c):
            c = _KAOMOJI_RE.sub("", c)
            _hits.append("kaomoji")
            _changed = True
        if _changed:
            c = re.sub(r"([，。；])\1+", r"\1", c)
            c = re.sub(r"[，；]([。！？；])", r"\1", c)
        if c.strip("，。；！？、. "):
            _kept.append(c)
    if _hits:
        clauses = _kept or ["我在"]
        marks.append("ban:" + ",".join(sorted(set(_hits))))

    out = _tidy("".join(clauses))
    if not out.strip():
        marks.append("empty_fallback")
        return "我在", marks

    # 段外粗话：整分句删
    if not ctx.get("intimate"):
        _kept, _n = [], 0
        for _c in _split_clauses(out):
            if any(_w in _c for _w in DIRTY_WORDS):
                _n += 1
                continue
            _kept.append(_c)
        if _n:
            out = _tidy("".join(_kept))
            marks.append("dirty:%d" % _n)

    # 定型句黑名单：最多删两处，近 3 条重复优先
    _clauses = _split_clauses(out)
    _stock = []
    for _i, _c in enumerate(_clauses):
        _hit = [p for p in STOCK_PHRASES if p in _c]
        if _hit:
            _stock.append((_i, _hit))
    _drop = []
    for _i, _hit in _stock:
        if any(p in _r for p in _hit for _r in recent[-3:]):
            _drop.append(_i)
    for _i, _hit in _stock:
        if len(_drop) >= 2:
            break
        if _i not in _drop:
            _drop.append(_i)
    _drop = _drop[:2]
    if _drop:
        _skip = set(_drop)
        _kept = [c for i, c in enumerate(_clauses) if i not in _skip]
        out = _tidy("".join(_kept))
        marks.append("stock:%d" % len(_drop))
        _hit = "|".join(_clauses[i].replace("\n", " ") for i in _drop).strip()[:20]
        marks.append("stock_hit:%s" % _hit)
        if not out.strip():
            out = "我在"
            marks.append("stock:fallback")

    _lines = len([x for x in out.splitlines() if x.strip()])
    if kind == "group" and _lines > 2:
        marks.append("len:group:%d行" % _lines)
    elif kind != "group" and (_lines > 3 or len(out) > 400):
        marks.append("len:private:%d字%d行" % (len(out), _lines))

    out = _tidy(out)
    if not out.strip():
        marks.append("empty_fallback_final")
        out = "我在"
    if friend and _TIME_RE.search(out):
        mark_time_tell(umo=_umo)
    if _rg_fences:
        for _fi, _fb in enumerate(_rg_fences):
            out = out.replace("\x00RGFENCE%d\x00" % _fi, _fb)
    return out, marks


# ── 统一最终文本出口 ──────────────────────────────────────────────────
def register_outgoing_normalizer(fn) -> bool:
    """注册出口 normalizer（str -> (str, hits)）；传 None 表示注销。"""
    box = _pack_box()
    if fn is None:
        box.outgoing_normalizer = None
        return True
    if not callable(fn):
        return False
    box.outgoing_normalizer = fn
    return True


def outgoing_text(text, umo_kind="friend", recent=(), umo=""):
    """唯一最终文本出口：先 normalizer，再 reply_guard；任何缺失/异常/空结果都 ValueError。"""
    src = "" if text is None else str(text)
    if not src.strip():
        raise ValueError("outgoing_text: 空文本")
    box = _pack_box()
    norm = getattr(box, "outgoing_normalizer", None)
    if not callable(norm):
        raise ValueError("outgoing_text: normalizer 未注册")
    _ph = intimate_phase(umo) if umo else "off"
    _is_int = (_ph == "intimate")
    try:
        try:
            got = norm(src, intimate=_is_int)
        except TypeError:
            got = norm(src)
    except Exception as e:  # noqa: BLE001
        raise ValueError("outgoing_text: normalizer 异常 %s" % type(e).__name__) from e
    if not isinstance(got, (tuple, list)) or not got or not isinstance(got[0], str):
        raise ValueError("outgoing_text: normalizer 返回形态不对")
    normed = got[0]
    if not normed.strip():
        raise ValueError("outgoing_text: normalizer 删空")
    try:
        out, _marks = reply_guard(normed, {
            "umo_kind": str(umo_kind or "friend"),
            "umo": str(umo or ""),
            "recent": list(recent or ()),
            "intimate": _is_int,
            "intimate_phase": _ph,
            "prev_user_text": last_user_text(umo),
        })
    except Exception as e:  # noqa: BLE001
        raise ValueError("outgoing_text: reply_guard 异常 %s" % type(e).__name__) from e
    if not isinstance(out, str) or not out.strip():
        raise ValueError("outgoing_text: 出口闸删空")
    return out


# ── 进程级公共格与 MemoryPack 注册表 ──────────────────────────────────
_PACK_MOD = "abshared_mempack"
_INIT_LOCK = threading.Lock()


def _pack_box():
    """取（或建）进程级公共格（19 键）：pack/gen/turn_injects/normalizer/归档锁/intimate/调用计数。"""
    with _INIT_LOCK:
        mod = sys.modules.get(_PACK_MOD)
        if mod is None:
            mod = types.ModuleType(_PACK_MOD)
            mod._init_lock = threading.Lock()
            sys.modules[_PACK_MOD] = mod
        init_lock = getattr(mod, "_init_lock", None)
        if init_lock is None:
            init_lock = threading.Lock()
            mod._init_lock = init_lock
        with init_lock:
            defaults = {
                "pack": None,
                "time_tell": {},
                "gen": 0,
                "turn_injects": [],
                "outgoing_normalizer": None,
                "intimate_checker": None,
                "intimate_phase_checker": None,
                "intimate_abandon_consumer": None,
                "turn_injects_lock": None,
                "turn_injects_loaded_path": None,
                "archive_lock": None,
                "archive_ready": None,
                "inflight": 0,
                "closing": False,
                "closing_timed_out": False,
                "cond": None,
                "last_user_text": {},
                "last_napcat_sent": None,
                "last_napcat_sent_map": {},
            }
            for k, v in defaults.items():
                if not hasattr(mod, k):
                    setattr(mod, k, v)
    return mod


def register_intimate_checker(fn) -> bool:
    """注册亲密态查询回调；传 None 表示注销。"""
    box = _pack_box()
    if fn is None:
        box.intimate_checker = None
        return True
    if not callable(fn):
        return False
    box.intimate_checker = fn
    return True


def register_intimate_phase_checker(fn) -> bool:
    """注册亲密三态查询回调：返回 'intimate'|'afterglow'|'off'；传 None 注销。"""
    box = _pack_box()
    if fn is None:
        box.intimate_phase_checker = None
        return True
    if not callable(fn):
        return False
    box.intimate_phase_checker = fn
    return True


def intimate_phase(umo="") -> str:
    """统一查询亲密三态：intimate / afterglow / off；未注册或异常一律 fail-closed 返回 'off'。"""
    box = _pack_box()
    pfn = getattr(box, "intimate_phase_checker", None)
    if callable(pfn):
        try:
            v = str(pfn(umo) or "off")
            return v if v in ("intimate", "afterglow", "off") else "off"
        except TypeError:
            try:
                v = str(pfn() or "off")
                return v if v in ("intimate", "afterglow", "off") else "off"
            except Exception:  # noqa: BLE001
                swallow("abshared.intimate_phase")
                return "off"
        except Exception:  # noqa: BLE001
            swallow("abshared.intimate_phase")
            return "off"
    fn = getattr(box, "intimate_checker", None)
    if callable(fn):
        try:
            return "intimate" if bool(fn(umo)) else "off"
        except TypeError:
            try:
                return "intimate" if bool(fn()) else "off"
            except Exception:  # noqa: BLE001
                swallow("abshared.intimate_phase")
                return "off"
        except Exception:  # noqa: BLE001
            swallow("abshared.intimate_phase")
            return "off"
    return "off"


def is_intimate(umo="") -> bool:
    """统一查询当前是否处于亲密态（余韵期不算）；未注册或异常一律 fail-closed 返回 False。"""
    return intimate_phase(umo) == "intimate"


def register_intimate_abandon_consumer(fn) -> bool:
    """注册亲密静音断联消费回调（umo -> bool）；传 None 表示注销。"""
    box = _pack_box()
    if fn is None:
        box.intimate_abandon_consumer = None
        return True
    if not callable(fn):
        return False
    box.intimate_abandon_consumer = fn
    return True


def consume_intimate_abandoned(umo="") -> bool:
    """跨插件一次性消费亲密静音断联标记；未注册或异常一律 fail-closed 返回 False。"""
    box = _pack_box()
    fn = getattr(box, "intimate_abandon_consumer", None)
    if not callable(fn):
        return False
    try:
        return bool(fn(umo))
    except TypeError:
        try:
            return bool(fn())
        except Exception:  # noqa: BLE001
            swallow("abshared.consume_intimate_abandoned")
            return False
    except Exception:  # noqa: BLE001
        swallow("abshared.consume_intimate_abandoned")
        return False


def pack_generation():
    """记忆包代际：set/clear/unload 各 +1，消费者据此丢掉旧 provider。"""
    return int(getattr(_pack_box(), "gen", 0) or 0)


def _pack_cond(box):
    """进程级条件变量（带初始化锁）。"""
    with box._init_lock:
        cond = getattr(box, "cond", None)
        if cond is None:
            cond = threading.Condition()
            box.cond = cond
    return cond


def _memory_pack_state():
    """当前记忆包生命周期读数：gen/inflight/closing/has_pack。"""
    box = _pack_box()
    return {
        "gen": int(getattr(box, "gen", 0) or 0),
        "inflight": int(getattr(box, "inflight", 0) or 0),
        "closing": bool(getattr(box, "closing", False)),
        "has_pack": isinstance(getattr(box, "pack", None), dict),
    }


def _wrap_pack_call(kind, fn, gen):
    """给 seed/near/write 包一层：调用中计数 + 代际复核；卸载/换代期间拒绝新调用。"""
    def _call(*a, **kw):
        box = _pack_box()
        cond = _pack_cond(box)
        with cond:
            if bool(getattr(box, "closing", False)):
                raise RuntimeError("MemoryPack 正在卸载，拒绝新的 %s 调用" % kind)
            if int(getattr(box, "gen", 0) or 0) != gen:
                raise RuntimeError("MemoryPack 已换代，拒绝旧的 %s 调用" % kind)
            box.inflight = int(getattr(box, "inflight", 0) or 0) + 1
        try:
            return fn(*a, **kw)
        finally:
            with cond:
                box.inflight = max(0, int(getattr(box, "inflight", 0) or 0) - 1)
                if (box.inflight == 0
                        and bool(getattr(box, "closing", False))
                        and bool(getattr(box, "closing_timed_out", False))):
                    box.pack = None
                    box.closing = False
                    box.closing_timed_out = False
                    box.gen = int(getattr(box, "gen", 0) or 0) + 1
                cond.notify_all()
    _call.__name__ = "memory_pack_%s" % kind
    return _call


def set_memory_pack(**kw):
    """注册记忆包（进程级）：只收 callable，键固定 seed/near/write；返回 bool。"""
    pack = {k: kw[k] for k in ("seed", "near", "write") if callable(kw.get(k))}
    if not pack:
        return False
    box = _pack_box()
    cond = _pack_cond(box)
    with cond:
        if bool(getattr(box, "closing", False)):
            return False
        gen = int(getattr(box, "gen", 0) or 0) + 1
        box.gen = gen
        box.pack = {k: _wrap_pack_call(k, fn, gen) for k, fn in pack.items()}
        cond.notify_all()
    return True


def get_memory_pack():
    """取记忆包：dict 或 None（未注册或正在卸载）。"""
    box = _pack_box()
    if bool(getattr(box, "closing", False)):
        return None
    pack = box.pack
    return pack if isinstance(pack, dict) else None


def clear_memory_pack():
    """清空记忆包（进程级）：返回 bool（原来有包才 True）；保留兼容 astr-pulse/spec/test-s3.py。"""
    box = _pack_box()
    cond = _pack_cond(box)
    with cond:
        if bool(getattr(box, "closing", False)):
            return False
        had = box.pack is not None
        box.pack = None
        box.gen = int(getattr(box, "gen", 0) or 0) + 1
        cond.notify_all()
    return had


def unload_memory_pack(timeout=5.0):
    """卸载记忆包：先关闸阻止新调用，再等在途调用结束，最后 clear。"""
    box = _pack_box()
    cond = _pack_cond(box)
    deadline = time.monotonic() + max(0.0, float(timeout))
    with cond:
        box.closing = True
        box.closing_timed_out = False
        while int(getattr(box, "inflight", 0) or 0) > 0:
            left = deadline - time.monotonic()
            if left <= 0:
                box.closing_timed_out = True
                return {
                    "cleared": False,
                    "had": box.pack is not None,
                    "inflight": int(getattr(box, "inflight", 0) or 0),
                    "timed_out": True,
                }
            cond.wait(min(left, 0.05))
        had = box.pack is not None
        box.pack = None
        box.closing = False
        box.closing_timed_out = False
        box.gen = int(getattr(box, "gen", 0) or 0) + 1
        cond.notify_all()
        return {"cleared": True, "had": had, "inflight": 0, "timed_out": False}


def memory_pack_state():
    """公开只读读数（保留兼容 astr-pulse/spec/test-s3.py）：见 _memory_pack_state。"""
    return _memory_pack_state()


_TIME_TELL_MAX = 32


def mark_time_tell(ts=None, umo=""):
    """按会话(umo)记下这一轮真报了时间的时刻（上限 32）；兼容历史 float。"""
    try:
        v = float(ts) if ts is not None else time.time()
    except (TypeError, ValueError):
        v = time.time()
    key = str(umo or "")
    box = _pack_box()
    with box._init_lock:
        store = getattr(box, "time_tell", None)
        if not isinstance(store, dict):
            old = float(store) if isinstance(store, (int, float)) else None
            store = {"": old} if old is not None else {}
            box.time_tell = store
        store[key] = v
        while len(store) > _TIME_TELL_MAX:
            store.pop(next(iter(store)))
    return v


def last_time_tell_ts(umo=""):
    """取该会话上一次真报时间点的时刻（float）或 None；兼容历史 float。"""
    key = str(umo or "")
    box = _pack_box()
    with box._init_lock:
        store = getattr(box, "time_tell", None)
        if isinstance(store, dict):
            v = store.get(key)
            if v is None and not key and store:
                v = max(store.values())
            return float(v) if isinstance(v, (int, float)) else None
        if isinstance(store, (int, float)):
            return float(store) if not key else None
        return None
