# abshared.py —— 五件共用纯函数(单一真源＝astr-core，经 scripts/shared-sync.py 同步至各件，勿手改副本)
# 做什么:五件共用纯函数与进程级公共格——push_turn/cut_injected_suffix/purge_marks/bigrams/swallow/outgoing_text/napcat_send/archive_direct/MemoryPack
# 入口:env_or_winreg/now_bj/bigrams/swallow/SWALLOWED/push_turn/note_turn_injected/cut_injected_suffix/purge_marks
#   /bot_id/napcat_base/napcat_cfg_path/_napcat_token/_napcat_post/napcat_send/last_napcat_sent_text
#   /archive_db_path/_archive_state/archive_direct/register_outgoing_normalizer/register_reply_guard/outgoing_text
#   /remember_user_text/last_user_text/last_time_tell_ts/mark_time_tell/register_intimate_phase_checker
#   /intimate_phase/register_intimate_abandon_consumer/consume_intimate_abandoned
#   /set_memory_pack/get_memory_pack/unload_memory_pack/pack_generation
# 判据:五份副本 sha256 相同(shared-sync.py --check exit 0)；各件 compileall 与单元测试通过
# 踩过:purge_marks 必须收紧为 role=system＋前缀；outgoing_text 在 reply_guard 未注册时安全透传
# 依赖:atexit/datetime/hashlib/json/logging/os/re/sqlite3/sys/threading/time/types/urllib/uuid(仅标准库)
# 被谁用:astr-core / astr-memory / astr-pulse / astr-tools / astr-tts(各一份逐字节相同的副本)
# 不许做:不碰 req 以外的外部业务状态、不 import 插件模块、不做业务编排

import atexit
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
# === 时间与环境工具 ===
BJ_TZ = timezone(timedelta(hours=8))


def now_bj() -> datetime:
    """统一返回东八区（UTC+8）当前时间，避免非 UTC+8 宿主机跨午夜错位。"""
    return datetime.now(BJ_TZ)


def env_or_winreg(*names: str, ttl: float = 60.0) -> str:
    """依次查进程环境变量与 Windows 注册表(HKCU/HKLM)，命中缓存 ttl 秒(含负缓存且不短路后续候选名)"""
    now = time.time()
    need_reg: list[str] = []
    for name in names:
        if not name:
            continue
        v = (os.environ.get(name) or "").strip()
        if v:
            return v
        hit = _ENV_CACHE.get(name)
        if hit and now - hit[1] < ttl:
            if hit[0]:
                return hit[0]
            continue
        need_reg.append(name)
    if need_reg and sys.platform == "win32":
        try:
            import winreg
            hives = (
                (winreg.HKEY_CURRENT_USER, r"Environment"),
                (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
            )
            for name in need_reg:
                found = ""
                for hive, sub in hives:
                    try:
                        with winreg.OpenKey(hive, sub) as h:
                            val, _ = winreg.QueryValueEx(h, name)
                        if isinstance(val, str) and val.strip():
                            found = val.strip()
                            break
                    except OSError:
                        continue
                _ENV_CACHE[name] = (found, now)
                if found:
                    return found
        except Exception:
            # 可吞:非标准 Windows 环境无 winreg 时退回空串
            return ""
    return ""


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


# ── 四要素注入来源证明(进程级 + 轻量原子落盘)────────────────────────
# === 轮次注入记录 ===
_TURN_MAX = 256
_SR_DATETIME_TAIL_RE = re.compile(
    r"\s*<system_reminder>Current datetime:\s*\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s*\([^)]+\),\s*Weekday:\s*[^\s<]+</system_reminder>\s*$"
)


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


def replace_retry(src: str, dst: str, retries: int = 3, delay: float = 0.05) -> None:
    """Windows 下 os.replace 偶发 PermissionError 时短退避重试"""
    n = max(1, int(retries))
    for i in range(n):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if i + 1 >= n:
                raise
            time.sleep(float(delay) * (i + 1))


def _write_turn_injects_atomic(path: str, snap: list) -> bool:
    if not path:
        return False
    tmp = ""
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = "%s.%s.tmp" % (path, uuid.uuid4().hex[:8])
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snap, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        replace_retry(tmp, path)
        return True
    except OSError:
        swallow("note_turn_injected.save")
        if tmp and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                swallow("note_turn_injected.cleanup")
        return False


def _flush_turn_injects_bg() -> None:
    """后台防抖落盘（及退出兜底 flush）：锁内浅拷贝快照，锁外按单调序号防旧快照覆写新快照"""
    box = _pack_box()
    with _turn_injects_lock(box):
        box.turn_injects_timer = None
        if not getattr(box, "turn_injects_dirty", False):
            return
        box.turn_injects_dirty = False
        seq = int(getattr(box, "turn_injects_flush_seq", 0)) + 1
        box.turn_injects_flush_seq = seq
        path = _turn_injects_path()
        snap = list((getattr(box, "turn_injects", None) or ())[-128:])
        wlock = getattr(box, "turn_injects_write_lock", None)
        if wlock is None:
            wlock = threading.Lock()
            box.turn_injects_write_lock = wlock
    ok = True
    with wlock:
        if seq < int(getattr(box, "turn_injects_written_seq", 0)):
            return
        ok = _write_turn_injects_atomic(path, snap)
        if ok:
            box.turn_injects_written_seq = seq
    if not ok:
        with _turn_injects_lock(box):
            box.turn_injects_dirty = True


def _save_turn_injects_locked(reg, box=None) -> None:
    path = _turn_injects_path()
    if not path:
        return
    if "AB_TURN_INJECTS_FILE" in os.environ or box is None:
        if box is not None:
            seq = int(getattr(box, "turn_injects_flush_seq", 0)) + 1
            box.turn_injects_flush_seq = seq
            wlock = getattr(box, "turn_injects_write_lock", None)
            if wlock is None:
                wlock = threading.Lock()
                box.turn_injects_write_lock = wlock
            snap = list(reg[-128:])
            with wlock:
                if seq >= int(getattr(box, "turn_injects_written_seq", 0)):
                    if _write_turn_injects_atomic(path, snap):
                        box.turn_injects_written_seq = seq
                    else:
                        box.turn_injects_dirty = True
            return
        _write_turn_injects_atomic(path, list(reg[-128:]))
        return
    box.turn_injects_dirty = True
    if not getattr(box, "turn_injects_atexit", False):
        box.turn_injects_atexit = True
        atexit.register(_flush_turn_injects_bg)
    t = getattr(box, "turn_injects_timer", None)
    if t is None or not t.is_alive():
        nt = threading.Timer(1.0, _flush_turn_injects_bg)
        nt.daemon = True
        box.turn_injects_timer = nt
        nt.start()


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
        _save_turn_injects_locked(reg, box=box)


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
    _no_sr = _SR_DATETIME_TAIL_RE.sub("", text)
    _cands = []
    for _c in (text, text.rstrip(), _no_sr, _no_sr.rstrip()):
        if _c and _c not in _cands:
            _cands.append(_c)
    for cand in _cands:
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


# === 标记清理与吞错 ===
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
_SWALLOWED_MAX = 256


def swallow(where):
    """可吞异常的统一记账点：累加计数 + 记一条 DEBUG。"""
    if where not in SWALLOWED and len(SWALLOWED) >= _SWALLOWED_MAX:
        _oldest = next(iter(SWALLOWED))
        SWALLOWED.pop(_oldest, None)
    SWALLOWED[where] = SWALLOWED.get(where, 0) + 1
    logging.getLogger("abshared").debug("swallow %s #%d", where, SWALLOWED[where])


def clear_swallowed(prefix=""):
    """清理 SWALLOWED 记账表：空前缀全清，否则按前缀清理"""
    if not prefix:
        SWALLOWED.clear()
        return
    for _k in [k for k in SWALLOWED if str(k).startswith(prefix)]:
        SWALLOWED.pop(_k, None)


# ── NapCat 直发(仅标准库，不依赖各插件 const)─────────────────────────
# === NapCat发送接口 ===
_DEFAULT_NAPCAT_BASE = "http://127.0.0.1:3000"
# 不在导入期冻结环境变量，保留空默认供测试直接打桩(Gemini 4 Neon)
_NAPCAT_CFG = ""
_NAPCAT_BASE = ""
_log = logging.getLogger("abshared")
_NAPCAT_SENT_MAX = 16


def bot_id() -> str:
    """统一读取机器人 QQ 号：AB_BOT_ID → BOT_ID → 空串。"""
    return (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()


def napcat_base() -> str:
    """统一读取 NapCat HTTP 基址：每次优先查环境变量，其次兼容模块级测试打桩(Gemini 4 Neon)"""
    env_b = (os.environ.get("AB_NAPCAT_BASE") or os.environ.get("NAPCAT_BASE") or "").strip().rstrip("/")
    if env_b:
        return env_b
    if _NAPCAT_BASE:
        return _NAPCAT_BASE.rstrip("/")
    return _DEFAULT_NAPCAT_BASE


_DEFAULT_NAPCAT_CFG_DIRS = (
    r"C:\ProgramData\NapCatQQ Desktop\components\NapCatQQ\config",
    r"C:\ProgramData\NapCatQQ Desktop\components\SnowLuma\config",
)
_ONEBOT_CFG_PREFIXES = ("onebot11_", "onebot_")


def napcat_cfg_path() -> str:
    """统一读取 NapCat/SnowLuma OneBot 配置路径：每次优先查 AB_NAPCAT_CFG，其次打桩或按 bot_id 推导(Gemini 4 Neon)"""
    env_p = (os.environ.get("AB_NAPCAT_CFG") or "").strip()
    if env_p:
        return env_p
    if _NAPCAT_CFG:
        return _NAPCAT_CFG
    env_dir = (os.environ.get("AB_NAPCAT_CFG_DIR") or "").strip()
    cfg_dirs = (env_dir,) if env_dir else _DEFAULT_NAPCAT_CFG_DIRS
    bid = bot_id()
    if bid:
        for cfg_dir in cfg_dirs:
            for prefix in _ONEBOT_CFG_PREFIXES:
                cand = os.path.join(cfg_dir, "%s%s.json" % (prefix, bid))
                if os.path.isfile(cand):
                    return cand
        return os.path.join(cfg_dirs[0], "onebot11_%s.json" % bid)
    for cfg_dir in cfg_dirs:
        if not os.path.isdir(cfg_dir):
            continue
        names = sorted(os.listdir(cfg_dir))
        for prefix in _ONEBOT_CFG_PREFIXES:
            for fn in names:
                if fn.startswith(prefix) and fn.endswith(".json"):
                    return os.path.join(cfg_dir, fn)
    return ""


_NAPCAT_MAX_HTTP_BYTES = 2 * 1024 * 1024  # 2MB：OneBot 响应有界上限


def _napcat_token():
    """从 NapCat 的 onebot11 配置里取 HTTP token（优先复用 abnet.read_token_cached 按 mtime 缓存）。"""
    cfg_path = napcat_cfg_path()
    if not cfg_path:
        raise FileNotFoundError("未找到 NapCat 配置文件（请设置 AB_NAPCAT_CFG 或 AB_BOT_ID）")
    try:
        from .abnet import read_token_cached
        return read_token_cached(cfg_path)
    except ImportError:
        try:
            import abnet as _abnet  # type: ignore[import-not-found]
            return _abnet.read_token_cached(cfg_path)
        except ImportError:
            pass
    with open(cfg_path, encoding="utf-8") as f:
        cfg = json.load(f)
    net = cfg.get("network") if isinstance(cfg, dict) else None
    if not isinstance(net, dict) and isinstance(cfg, dict):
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
        or (cfg.get("token") if isinstance(cfg, dict) else None)
        or (cfg.get("accessToken") if isinstance(cfg, dict) else None)
        or ""
    )
    return str(tok)


def _napcat_post(endpoint: str, payload=None, timeout=8, *,
                 max_bytes: int = _NAPCAT_MAX_HTTP_BYTES, token: str = None):
    """NapCat OneBot HTTP 统一调用原语（有界读 + UTF-8 JSON 解码）。"""
    tok = _napcat_token() if token is None else str(token)
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    method = "POST" if payload is None else None
    req = urllib.request.Request(
        napcat_base() + endpoint,
        data=data,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + tok},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise ValueError("NapCat 响应体超过上限 %d 字节" % max_bytes)
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError as e:
        detail = raw[:120].decode("utf-8", "replace")
        raise RuntimeError("NapCat 非JSON响应: %s (%s)" % (detail, e)) from None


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
    tok = _napcat_token()
    try:
        payload = _napcat_post("/send_private_msg", {"user_id": int(uid), "message": body_text},
                               timeout=timeout, token=tok)
    except Exception as e:
        err_s = str(e)[:160]
        _log.error("napcat_send 失败 user_id=%s err=%s: %s", uid, type(e).__name__, err_s)
        raise RuntimeError("napcat_send 失败：%s: %s" % (type(e).__name__, err_s))
    if not isinstance(payload, dict):
        _log.error("napcat_send 响应异常 user_id=%s type=%s", uid, type(payload).__name__)
        raise RuntimeError("napcat_send 响应格式异常：%s" % type(payload).__name__)
    status_s = str(payload.get("status") or "").lower()
    retcode = payload.get("retcode")
    if retcode is None or isinstance(retcode, bool):
        retcode_i = -1
    else:
        try:
            retcode_i = int(retcode)
        except (TypeError, ValueError):
            retcode_i = -1
    if status_s != "ok" or retcode_i != 0:
        _log.error("napcat_send 状态失败 user_id=%s status=%s retcode=%s", uid, status_s[:32], retcode)
        raise RuntimeError("napcat_send 状态失败：status=%s retcode=%s" % (status_s[:32], retcode))
    data = payload.get("data")
    mid = data.get("message_id") if isinstance(data, dict) else None
    if not mid:
        _log.error("napcat_send 没拿到 message_id user_id=%s keys=%s", uid, sorted(payload.keys())[:8])
        raise RuntimeError("napcat_send 没拿到 message_id：status=%s retcode=%s" % (status_s[:32], retcode))
    if isinstance(mid, bool):
        _log.error("napcat_send message_id 类型非法 user_id=%s type=bool", uid)
        raise RuntimeError("napcat_send message_id 类型非法：bool")
    try:
        mid_i = int(mid)
    except (TypeError, ValueError):
        _log.error("napcat_send message_id 解析失败 user_id=%s mid=%r", uid, mid)
        raise RuntimeError("napcat_send message_id 非数字：%r" % (mid,)) from None
    box = _pack_box()
    with box._init_lock:
        box.last_napcat_sent = (mid_i, body_text)
        _put_bounded("last_napcat_sent_map", str(mid_i), body_text, _NAPCAT_SENT_MAX, box=box, locked=True)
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


# ── 统一归档写入口(11 列 messages 表)────────────────────────────────
# === 归档与出站文本 ===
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
            need_init = (key not in ready) or (not os.path.exists(db))
            con = sqlite3.connect(db, timeout=5)
            if need_init:
                try:
                    con.execute("pragma journal_mode=wal")
                except sqlite3.DatabaseError as e:
                    _log.debug("archive_direct wal_unavailable %s", type(e).__name__)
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


# ── 会话上一轮用户原话缓存(供出口闸判第三方「她」)────────────────────
_LAST_USER_MAX = 32


def remember_user_text(s, umo="") -> None:
    """按会话记下这一轮用户原话，供下一轮判第三方「她」。"""
    _put_bounded("last_user_text", str(umo or ""), str(s or ""), _LAST_USER_MAX)


def last_user_text(umo="") -> str:
    """取该会话上一轮用户原话；没有就是空串。"""
    box = _pack_box()
    with box._init_lock:
        store = getattr(box, "last_user_text", None)
        if not isinstance(store, dict):
            return ""
        return str(store.get(str(umo or ""), ""))


# ── 统一最终文本出口 ──────────────────────────────────────────────────
def register_outgoing_normalizer(fn) -> bool:
    """注册出口 normalizer（str -> (str, hits)）；传 None 表示注销。"""
    return _register_slot("outgoing_normalizer", fn)


def register_reply_guard(fn) -> bool:
    """注册出口闸 reply_guard（(text, ctx) -> (str, marks)）；传 None 表示注销。"""
    return _register_slot("reply_guard", fn)


def outgoing_text(text, umo_kind="friend", recent=(), umo=""):
    """唯一最终文本出口：先 normalizer，再 reply_guard 槽位（未注册时安全透传）；异常或空结果一律 ValueError。"""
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
    guard = getattr(box, "reply_guard", None)
    if callable(guard):
        try:
            res = guard(normed, {
                "umo_kind": str(umo_kind or "friend"),
                "umo": str(umo or ""),
                "recent": list(recent or ()),
                "intimate": _is_int,
                "intimate_phase": _ph,
                "prev_user_text": last_user_text(umo),
            })
        except Exception as e:  # noqa: BLE001
            raise ValueError("outgoing_text: reply_guard 异常 %s" % type(e).__name__) from e
        if not isinstance(res, (tuple, list)) or not res or not isinstance(res[0], str):
            raise ValueError("outgoing_text: reply_guard 返回形态不对")
        out = res[0]
    else:
        out = normed
    if not isinstance(out, str) or not out.strip():
        raise ValueError("outgoing_text: 出口闸删空")
    return out


# ── 进程级公共格与 MemoryPack 注册表 ──────────────────────────────────
# === 跨插件状态桥接 ===
_PACK_MOD = "abshared_mempack"
_INIT_LOCK = threading.Lock()


def _pack_box():
    """取（或建）进程级公共格（19 键）：pack/gen/turn_injects/normalizer/reply_guard/归档锁/intimate/调用计数。"""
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
                "reply_guard": None,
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


def _register_slot(attr: str, fn) -> bool:
    """进程级公共格回调槽注册（传 None 注销，非 callable 返回 False）。"""
    box = _pack_box()
    if fn is None:
        setattr(box, attr, None)
        return True
    if not callable(fn):
        return False
    setattr(box, attr, fn)
    return True


def _put_bounded(attr: str, key: str, value, cap: int, *, box=None, locked: bool = False) -> None:
    """写入进程级公共格的有界字典，超 cap 按 FIFO 淘汰最旧键。"""
    box = box or _pack_box()

    def _do():
        store = getattr(box, attr, None)
        if not isinstance(store, dict):
            store = {}
            setattr(box, attr, store)
        store[key] = value
        while len(store) > cap:
            store.pop(next(iter(store)))

    if locked:
        _do()
    else:
        with box._init_lock:
            _do()


def register_intimate_phase_checker(fn) -> bool:
    """注册亲密三态查询回调：返回 'intimate'|'afterglow'|'off'；传 None 注销。"""
    return _register_slot("intimate_phase_checker", fn)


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
    return "off"


def register_intimate_abandon_consumer(fn) -> bool:
    """注册亲密静音断联消费回调（umo -> bool）；传 None 表示注销。"""
    return _register_slot("intimate_abandon_consumer", fn)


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


_TIME_TELL_MAX = 32


def mark_time_tell(ts=None, umo=""):
    """按会话(umo)记下这一轮真报了时间的时刻（上限 32）。"""
    try:
        v = float(ts) if ts is not None else time.time()
    except (TypeError, ValueError):
        v = time.time()
    _put_bounded("time_tell", str(umo or ""), v, _TIME_TELL_MAX)
    return v


def last_time_tell_ts(umo=""):
    """取该会话上一次真报时间点的时刻（float）或 None。"""
    key = str(umo or "")
    box = _pack_box()
    with box._init_lock:
        store = box.time_tell
        if not isinstance(store, dict):
            return None
        v = store.get(key)
        if v is None and not key and store:
            v = max(store.values())
        return float(v) if isinstance(v, (int, float)) else None
