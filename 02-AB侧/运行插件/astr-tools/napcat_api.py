# napcat_api.py —— NapCat/OneBot 底层通道:取 token、调接口、取消息对象、拉历史
# 做什么:NapCat/OneBot 底层通道——复用 abshared 基址/配置/token，保留 resolve_bot_id 三层兜底
# 入口:_token _cfg_path resolve_bot_id _call _ctx _pull
# 判据:py_compile 过；行为判据见 astr-tools/spec/test-f-send.py
# 变更:2026-10-28 拆出；2026-11-29(deepseek) 目录扫描兜底与 resolve_bot_id
# 变更:2026-12-02(Gemini 4 Neon): 复用abshared的napcat_base/_napcat_token/napcat_cfg_path，完整保留resolve_bot_id三层兜底链
# ⚠ 踩过:abshared.bot_id()仅读环境变量，不可替换resolve_bot_id()的扫描+get_login_info+60s负缓存兜底链
# 依赖:abshared.py、json、os、re、time、urllib.request、pluginlog
# 被谁用:tools_napcat.py、tools_recall.py
"""NapCat（OneBot v11 HTTP）底层：127.0.0.1:3000，基址/token 复用 abshared 真源。"""

import json
import os
import re
import time
import urllib.request

from .abshared import _napcat_token, napcat_base, napcat_cfg_path
from .pluginlog import exc

_CFG_DIR_DEFAULT = r"C:\ProgramData\NapCatQQ Desktop\components\NapCatQQ\config"
_CFG_NAME_RE = re.compile(r"^onebot11_(\d+)\.json$", re.IGNORECASE)
_BOT_CACHE = {"id": 0, "miss_at": 0.0}
_BOT_MISS_TTL = 60.0   # seconds:查不到本人号时 60 秒内不再打 NapCat，防每轮狂刷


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
    """扫配置目录下的 onebot11_号.json，返回 [(号, 路径)]；目录不在就回空表。"""
    found = []
    try:
        with os.scandir(_cfg_dir()) as it:
            for ent in it:
                if not ent.is_file():
                    continue
                m = _CFG_NAME_RE.match(ent.name)
                if m:
                    found.append((int(m.group(1)), ent.path))
    except OSError as e:
        # 可吞:NapCat 没装在默认位置时目录不存在，由调用方按缺配置报错
        exc("napcat_api._scan_cfgs", e)
        return []
    found.sort(key=lambda x: x[0])
    return found


def _cfg_path() -> str:
    """定位 onebot11_*.json：优先复用 abshared.napcat_cfg_path()，扫不到明确抛错。"""
    cfg_p = napcat_cfg_path()
    if cfg_p and os.path.isfile(cfg_p):
        return cfg_p
    found = _scan_cfgs()
    if found:
        return found[0][1]
    raise FileNotFoundError(
        "NapCat 配置未找到：cfg=%r，目录=%r 下无 onebot11_*.json" % (cfg_p, _cfg_dir()))


def _token() -> str:
    """复用 abshared._napcat_token() 读取 HTTP token。"""
    return _napcat_token()


def resolve_bot_id() -> int:
    """本人 QQ 号三层兜底：环境变量 → 扫 onebot11_<qq>.json → /get_login_info + 60s 负缓存。"""
    raw = (os.environ.get("AB_BOT_ID") or os.environ.get("BOT_ID") or "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    if _BOT_CACHE["id"] > 0:
        return _BOT_CACHE["id"]
    now = time.time()
    if _BOT_CACHE["miss_at"] and now - _BOT_CACHE["miss_at"] < _BOT_MISS_TTL:
        return 0
    for bid, _path in _scan_cfgs():
        if bid > 0:
            _BOT_CACHE["id"] = bid
            return bid
    try:
        data = _call("/get_login_info", {}, timeout=3).get("data") or {}
        bid = int(data.get("user_id") or 0)
    except Exception as e:  # noqa: BLE001
        # 可吞:NapCat 未起或无 token 时这里必然失败，记一次负缓存，别每轮重打
        exc("napcat_api.resolve_bot_id", e)
        bid = 0
    if bid > 0:
        _BOT_CACHE["id"] = bid
    else:
        _BOT_CACHE["miss_at"] = now
    return bid


_MAX_HTTP_BYTES = 2 * 1024 * 1024  # 2MB：OneBot 响应有界上限


def _call(ep: str, payload: dict, timeout: int = 8) -> dict:
    req = urllib.request.Request(
        napcat_base() + ep,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + _token()},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        # 2026-12-07(Gemini 4 Neon): 有界读取上限 2MB，防异常大包撑爆内存
        raw = r.read(_MAX_HTTP_BYTES + 1)
        if len(raw) > _MAX_HTTP_BYTES:
            raise ValueError("NapCat 响应体超过上限 %d 字节" % _MAX_HTTP_BYTES)
        return json.loads(raw.decode("utf-8", "replace"))


def _ctx(event):
    """返回 (kind, target_id)：group 或 friend；无法判定一律失败关闭。"""
    gid = ""
    try:
        gid = event.get_group_id() or ""
    except Exception:
        # 可吞:get_group_id 抛错＝不是群消息(含框架桩对象)，按私聊处理，无需留痕
        gid = ""
    if gid:
        return "group", str(gid)
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    if "groupmessage" in umo.lower():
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
