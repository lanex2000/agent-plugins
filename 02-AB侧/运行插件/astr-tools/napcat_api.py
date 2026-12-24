# napcat_api.py —— NapCat/OneBot 底层通道:取 token、调接口、取消息对象、拉历史
# 做什么:NapCat/OneBot 底层通道——复用 abshared 基址/配置/token，保留 resolve_bot_id 三层兜底
# 入口:_token _cfg_path resolve_bot_id _call _ctx _pull
# 判据:python3 -m compileall -q astr-tools 通过；_call 统一经 abshared._napcat_post 有界读取
# ⚠ 踩过:abshared.bot_id()仅读环境变量，不可替换resolve_bot_id()的扫描+get_login_info+60s负缓存兜底链
# 依赖:abshared(_napcat_post/_napcat_token/napcat_cfg_path)、pluginlog、os/re/time
# 被谁用:tools_napcat.py、tools_recall.py
"""NapCat(OneBot v11 HTTP)底层：127.0.0.1:3000，基址/token 复用 abshared 真源。"""

import asyncio
import os
import re
import threading
import time

from .abnet import anapcat_post
from .abshared import _napcat_post, _napcat_token, napcat_cfg_path
from .pluginlog import exc
from .tools_gates import session_of

# === 配置与Bot缓存 ===
_CFG_DIR_DEFAULT = r"C:\ProgramData\NapCatQQ Desktop\components\NapCatQQ\config"
_CFG_DIRS_DEFAULT = (
    _CFG_DIR_DEFAULT,
    r"C:\ProgramData\NapCatQQ Desktop\components\SnowLuma\config",
)
_CFG_NAME_RE = re.compile(r"^onebot(?:11)?_(\d+)\.json$", re.IGNORECASE)
_BOT_LOCK = threading.Lock()
_BOT_CACHE = {"id": 0, "miss_at": 0.0}
_BOT_MISS_TTL = 60.0   # seconds:查不到本人号时 60 秒内不再打 NapCat，防每轮狂刷


# === 配置定位与解析 ===
def _cfg_dir() -> str:
    """NapCat 配置目录：环境变量 > napcat_cfg_path 所在目录 > 默认安装位置。"""
    d = (os.environ.get("AB_NAPCAT_CFG_DIR") or "").strip()
    if d:
        return d
    cfg_p = napcat_cfg_path()
    if cfg_p:
        return os.path.dirname(cfg_p)
    return _CFG_DIR_DEFAULT


def _scan_cfgs() -> list:
    """扫配置目录下的 onebot11_号.json / onebot_号.json，返回 [(号, 路径)]；目录不在就回空表。"""
    found = []
    seen = set()
    env_d = (os.environ.get("AB_NAPCAT_CFG_DIR") or "").strip()
    if env_d:
        dirs = (env_d,)
    else:
        cfg_p = napcat_cfg_path()
        dirs = (os.path.dirname(cfg_p),) + _CFG_DIRS_DEFAULT if cfg_p else _CFG_DIRS_DEFAULT
    for d in dirs:
        if not d or d in seen:
            continue
        seen.add(d)
        try:
            with os.scandir(d) as it:
                for ent in it:
                    if not ent.is_file():
                        continue
                    m = _CFG_NAME_RE.match(ent.name)
                    if m:
                        found.append((int(m.group(1)), ent.path))
        except OSError as e:
            # 可吞:NapCat/SnowLuma 没装在默认位置时目录不存在，继续扫候选目录
            exc("napcat_api._scan_cfgs", e)
            continue
    found.sort(key=lambda x: x[0])
    return found


def _cfg_path() -> str:
    """定位 onebot11_*.json / onebot_*.json：优先复用 abshared.napcat_cfg_path()，扫不到明确抛错。"""
    cfg_p = napcat_cfg_path()
    if cfg_p and os.path.isfile(cfg_p):
        return cfg_p
    found = _scan_cfgs()
    if found:
        return found[0][1]
    raise FileNotFoundError(
        "NapCat/SnowLuma 配置未找到：cfg=%r，目录=%r 下无 onebot11_*.json / onebot_*.json" % (cfg_p, _cfg_dir()))


def _token() -> str:
    """复用 abshared._napcat_token() 读取 HTTP token。"""
    return _napcat_token()


def resolve_bot_id() -> int:
    """本人 QQ 号三层兜底：环境变量 → 扫 onebot11_<qq>.json → /get_login_info + 60s 负缓存。"""
    raw = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    now = time.monotonic()
    with _BOT_LOCK:
        if _BOT_CACHE["id"] > 0:
            return _BOT_CACHE["id"]
        if _BOT_CACHE["miss_at"] and now - _BOT_CACHE["miss_at"] < _BOT_MISS_TTL:
            return 0
    for bid, _path in _scan_cfgs():
        if bid > 0:
            with _BOT_LOCK:
                _BOT_CACHE["id"] = bid
            return bid
    try:
        _resp = _call("/get_login_info", {}, timeout=3)
        _raw_data = _resp.get("data") if isinstance(_resp, dict) else None
        data = _raw_data if isinstance(_raw_data, dict) else {}
        _uid_raw = data.get("user_id")
        bid = 0 if isinstance(_uid_raw, bool) else int(_uid_raw or 0)
    except Exception as e:  # noqa: BLE001
        # 可吞:NapCat 未起或无 token 时这里必然失败，记一次负缓存，别每轮重打
        exc("napcat_api.resolve_bot_id", e)
        bid = 0
    with _BOT_LOCK:
        if bid > 0:
            _BOT_CACHE["id"] = bid
        else:
            _BOT_CACHE["miss_at"] = time.monotonic()
    return bid


# === OneBot调用接口 ===
_MAX_HTTP_BYTES = 2 * 1024 * 1024  # 2MB：OneBot 响应有界上限


_READ_ACTION_PREFIXES = ("get_", "fetch_", "can_send_", "_get_")


def _is_read_action(ep: str) -> bool:
    """判定 OneBot action 是否只读（get_*/fetch_* 等允许 retry_read=True，写操作一律 False）。"""
    name = str(ep or "").strip().lstrip("/").lower()
    return name.startswith(_READ_ACTION_PREFIXES)


def _call(ep: str, payload: dict, timeout: int = 8) -> dict:
    return _napcat_post(ep, payload, timeout=timeout, max_bytes=_MAX_HTTP_BYTES, token=_token())


async def acall(
    ep: str,
    payload: dict | None = None,
    timeout: float = 8.0,
    *,
    retry_read: bool | None = None,
) -> dict:
    """异步热路径调用 NapCat：读 action 默认 retry_read=True，写 action 默认 retry_read=False。"""
    rr = _is_read_action(ep) if retry_read is None else bool(retry_read)
    res = await anapcat_post(ep, payload, timeout=float(timeout), retry_read=rr)
    return res if isinstance(res, dict) else {}


async def aresolve_bot_id() -> int:
    """异步版三层兜底取本人 QQ 号：环境变量 → 扫配置 → anapcat_post(/get_login_info) + 60s 负缓存。"""
    raw = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    now = time.monotonic()
    with _BOT_LOCK:
        if _BOT_CACHE["id"] > 0:
            return _BOT_CACHE["id"]
        if _BOT_CACHE["miss_at"] and now - _BOT_CACHE["miss_at"] < _BOT_MISS_TTL:
            return 0
    for bid, _path in await asyncio.to_thread(_scan_cfgs):
        if bid > 0:
            with _BOT_LOCK:
                _BOT_CACHE["id"] = bid
            return bid
    try:
        _resp = await acall("/get_login_info", {}, timeout=3.0, retry_read=True)
        _raw_data = _resp.get("data") if isinstance(_resp, dict) else None
        data = _raw_data if isinstance(_raw_data, dict) else {}
        _uid_raw = data.get("user_id")
        bid = 0 if isinstance(_uid_raw, bool) else int(_uid_raw or 0)
    except Exception as e:  # noqa: BLE001
        exc("napcat_api.aresolve_bot_id", e)
        bid = 0
    with _BOT_LOCK:
        if bid > 0:
            _BOT_CACHE["id"] = bid
        else:
            _BOT_CACHE["miss_at"] = time.monotonic()
    return bid


# === 异步拉取与上下文 ===
def _ctx(event):
    """返回 (kind, target_id)：group 或 friend；统一经 session_of(umo) 识别 group/temp，无法判定一律失败关闭。"""
    gid = ""
    try:
        gid = event.get_group_id() or ""
    except Exception:
        # 可吞:get_group_id 抛错＝不是群消息(含框架桩对象)，继续走 umo/私聊判定
        gid = ""
    if gid:
        return "group", str(gid)
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    sess = session_of(umo)
    if sess is not None:
        if sess[0] == "group":
            return "group", sess[1]
        return "friend", str(event.get_sender_id() or sess[1])
    if "group" in umo.lower() or "temp" in umo.lower():
        raise ValueError("群会话缺少 group_id")
    fn = getattr(event, "is_private_chat", None)
    if callable(fn):
        try:
            ok = bool(fn())
        except Exception as e:  # noqa: BLE001
            # 可吞:宿主桩对象方法可能抛，抛了按失败关闭，不返回猜测值
            raise ValueError("非私聊或群私判定异常") from e
        if not ok:
            raise ValueError("非私聊或群私判定异常")
    return "friend", str(event.get_sender_id())


def _pull(kind: str, target: str, count: int):
    if kind == "group":
        return _call("/get_group_msg_history", {"group_id": int(target), "count": int(count)})
    return _call("/get_friend_msg_history", {"user_id": int(target), "count": int(count)})


async def apull(kind: str, target: str, count: int, timeout: float = 8.0) -> dict:
    """异步拉取群/私聊历史消息（只读，启用 retry_read=True）。"""
    if kind == "group":
        return await acall(
            "/get_group_msg_history",
            {"group_id": int(target), "count": int(count)},
            timeout=timeout,
            retry_read=True,
        )
    return await acall(
        "/get_friend_msg_history",
        {"user_id": int(target), "count": int(count)},
        timeout=timeout,
        retry_read=True,
    )
