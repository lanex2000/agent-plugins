# tools_gates.py —— S8/S10/S11/S12 闸与统一 safe_int 纯函数(零 self、零 IO)
# 做什么:S8/S10/S11/S12 四道输出闸、OB_ALLOW 25项白名单与参数化 safe_int 的纯函数实现
# 入口:OB_ALLOW STATE_NUM_RE STATE_BAR_RE STATE_BARE_RE safe_int _gate_cfg _env_gate _texts_in
#   _image_paths_in _cq_image_paths _group_target _private_hits _bad_image_path _is_private same_session session_of read_scope_param
# 判据:python3 -m compileall -q astr-tools 通过；四道硬闸与 safe_int 纯函数零副作用
# 踩过:same_session 私聊分支曾引用未定义局部变量；图片路径 abspath 挡不住 junction
# 依赖:tools_const.py、re、os、pluginlog(仅留痕)
# 被谁用:main.py、tools_napcat.py、tools_recall.py、tools_search.py、tools_files.py、tools_probe.py
# 不许做:不碰 req/event、不写库、不发网络、不 import main/napcat/search
"""S8/S10/S11/S12 的判据实现与统一参数化整型解析(纯函数：不吃 self、不碰 IO)。"""

import os
import re
from urllib.parse import unquote, urlparse

if __package__:
    from .pluginlog import warn
    from .tools_const import (
        ARTWORKS_ROOT, BODY_INTIMATE, BODY_PRIVATE_ASK, ENV_PREFIX, GATE_DEFAULTS,
        GATE_MAX_CAND, PRIVATE_ADDR, STATE_DIM,
    )
else:
    from pluginlog import warn
    from tools_const import (
        ARTWORKS_ROOT, BODY_INTIMATE, BODY_PRIVATE_ASK, ENV_PREFIX, GATE_DEFAULTS,
        GATE_MAX_CAND, PRIVATE_ADDR, STATE_DIM,
    )

# ── OB_ALLOW: OneBot 动作白名单(25 项，默认拒)───────────────────────────
# === 白名单与状态正则 ===
OB_ALLOW = {
    # 读类
    "get_login_info", "get_status", "get_version_info", "get_msg",
    "get_friend_msg_history", "get_group_msg_history", "get_forward_msg",
    "get_group_list", "get_group_member_list", "get_group_member_info",
    "get_friend_list", "get_stranger_info",
    "get_image", "get_record", "get_file",
    "can_send_image", "can_send_record",
    # 发消息类(正文仍过 S8，图仍过 S10)
    "send_msg", "send_private_msg", "send_group_msg",
    "send_private_forward_msg", "send_group_forward_msg",
    "set_msg_emoji_like",
    "set_online_status",
    # 撤单条(判据在 onebot_action 的 S11'，不在白名单)
    "delete_msg",
}

_DIM_ALT = "|".join(STATE_DIM)
STATE_NUM_RE = re.compile(r"(?:" + _DIM_ALT + r")\s*[:：=]\s*\d{1,3}(?:\.\d+)?(?!\d)")
STATE_BAR_RE = re.compile(r"(?:驱动条|状态条)\s*[:：=]?\s*\d{1,3}(?:\.\d+)?(?!\d)")
STATE_BARE_RE = re.compile(
    r"(?:" + _DIM_ALT + r")\s+\d{1,3}(?:\.\d+)?(?!\d)(?!\s*[分%％级成倍个秒天号])"
)


# === 参数与闸门配置 ===
def safe_int(val, default=None, *, lo=None, hi=None,
             strict_digits=False, zero_as_default=False, allow_sign=False):
    """统一整型解析（避开三处调用方语义冲突）：
    - strict_digits=True（tools_recall）：字符串仅认纯数字，拒 '123.5' 等浮点串；allow_sign=True 时允许前导正负号(OneBot message_id 可为负)；
    - zero_as_default=True（tools_probe）：解析出 0 时回落 default；
    - 默认（tools_gates）：保留 0、兼容浮点串并按 [lo, hi] 夹取。
    """
    n = None
    if isinstance(val, bool) or val is None:
        n = None
    elif isinstance(val, int):
        n = val
    elif isinstance(val, float):
        if val == val and val not in (float("inf"), float("-inf")):
            n = int(val)
    else:
        s = str(val).strip()
        if strict_digits:
            _body = s[1:] if (allow_sign and s[:1] in "+-") else s
            if s.isascii() and _body.isdigit():
                n = int(s)
        else:
            try:
                f = float(s)
                if f == f and f not in (float("inf"), float("-inf")):
                    n = int(f)
            except ValueError:
                # 可吞:入参是模型给的脏字符串，解析失败按「未给」处理
                n = None
    if n is None or (zero_as_default and n == 0):
        n = default
    if n is not None:
        if lo is not None:
            n = max(lo, n)
        if hi is not None:
            n = min(hi, n)
    return n


_NUMERIC_GATE_KEYS = {"recall_window_min"}


def _env_gate(key):
    """环境变量闸开关 AB_GATE_<key>=0/1；数值键（recall_window_min）不走布尔强转；未设返回 None。"""
    raw = os.environ.get(ENV_PREFIX + key)
    if raw is None:
        return None
    s = raw.strip().lower()
    if key not in _NUMERIC_GATE_KEYS:
        if s in ("0", "false", "off", "no"):
            return False
        if s in ("1", "true", "on", "yes"):
            return True
    try:
        f = float(s)
        if f != f or f in (float("inf"), float("-inf")):
            raise ValueError("non-finite")
        return f
    except ValueError:
        warn("gate", rule="config:" + key, hits=0, action="bad_env", umo=s[:16])
        return None


def _gate_cfg(config, key):
    """闸取值顺序：插件配置 → AB_GATE_<key> 环境变量 → GATE_DEFAULTS（默认全开）。"""
    getter = getattr(config, "get", None)
    val = getter(key) if callable(getter) else None
    if val is None:
        val = _env_gate(key)
    return GATE_DEFAULTS[key] if val is None else val


# === 文本与图片抽取 ===
_TEXT_LIKE_RE = re.compile(r"[A-Za-z\u4e00-\u9fff]")
_CJK_ONE_RE = re.compile(r"[\u4e00-\u9fff]")
_MAX_CAND = GATE_MAX_CAND


def _texts_in(payload: dict):
    """OneBot 消息体里的全部正文候选（递归扫所有字符串值，超长串分片全量覆盖）。"""
    out = []
    step = max(1, _MAX_CAND - 16)

    def _emit(chunk: str):
        if len(chunk) >= 2 and _TEXT_LIKE_RE.search(chunk):
            out.append(chunk)
        elif len(chunk) == 1 and _CJK_ONE_RE.match(chunk):
            out.append(chunk)

    def _walk(node):
        if isinstance(node, str):
            s = node.strip()
            if not s or s.startswith("base64://"):
                return
            if len(s) <= _MAX_CAND:
                _emit(s)
            else:
                for i in range(0, len(s), step):
                    _emit(s[i:i + _MAX_CAND])
            return
        if isinstance(node, list):
            for item in node:
                _walk(item)
            return
        if isinstance(node, dict):
            for v in node.values():
                _walk(v)

    _walk(payload)
    return out


_CQ_IMAGE_RE = re.compile(r"\[CQ:image,([^\]]*)\]", re.IGNORECASE)


def _cq_image_paths(text: str):
    """从 CQ 码里取图片路径：转发节点的 content 常是 [CQ:image,file=...] 字符串。"""
    out = []
    for m in _CQ_IMAGE_RE.finditer(text):
        for part in m.group(1).split(","):
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            if k.strip().lower() in ("file", "path", "url") and v.strip():
                out.append(v.strip())
    return out


def _image_paths_in(payload: dict):
    """递归取消息体里所有图片路径：分段、转发节点 data.content、CQ 码都算。"""
    out = []

    def _walk(node):
        if isinstance(node, str):
            out.extend(_cq_image_paths(node))
            return
        if isinstance(node, list):
            for item in node:
                _walk(item)
            return
        if isinstance(node, dict):
            if str(node.get("type") or "").strip().lower() == "image":
                data = node.get("data")
                if isinstance(data, dict):
                    for k in ("file", "path", "url"):
                        v = data.get(k)
                        if isinstance(v, str) and v.strip():
                            out.append(v.strip())
            for v in node.values():
                _walk(v)

    _walk(payload)
    return list(dict.fromkeys(out))


# === 私域与身份校验 ===
def _group_target(act: str, payload: dict) -> str:
    """这次动作是不是往群里递东西；返回群号（拿不到群号也返回非空串）。"""
    if act in ("send_group_msg", "send_group_forward_msg", "upload_group_file"):
        return str(payload.get("group_id") or "group")
    if act in ("send_msg", "send_private_msg", "send_forward_msg"):
        if str(payload.get("message_type") or "") == "group" or payload.get("group_id"):
            return str(payload.get("group_id") or "group")
    return ""


def _private_hits(text: str):
    """私域命中项（称呼／身体亲密词／状态数值）；空列表＝公域可发。"""
    s = str(text or "")
    hits = []
    for w in PRIVATE_ADDR:
        if w == "大人":
            if re.search(r"(?<!成年)大人(?![气物们多小国家流群品生造才格])", s):
                hits.append("称呼「%s」" % w)
        elif w in s:
            hits.append("称呼「%s」" % w)
    for w in BODY_INTIMATE:
        if w in s:
            hits.append("身体/亲密词「%s」" % w)
    for w in BODY_PRIVATE_ASK:
        if w in s:
            hits.append("私域询问「%s」" % w)
    for rx in (STATE_NUM_RE, STATE_BAR_RE, STATE_BARE_RE):
        for m in rx.finditer(s):
            hits.append("状态数值「%s」" % m.group(0).strip())
    return hits


def _bad_image_path(path: str, root: str = ARTWORKS_ROOT) -> str:
    """返回拒绝原因；空串＝放行。只认作品目录下的本地绝对路径。"""
    raw = str(path or "").strip()
    if not raw:
        return "空路径"
    low = raw.lower()
    if low.startswith(("http://", "https://", "base64://")):
        return "只认本地路径（收到 %s://）" % low.split("://", 1)[0]
    if low.startswith("file://"):
        _u = urlparse(raw)
        _net = _u.netloc or ""
        _p = unquote(_u.path or "")
        if len(_net) == 2 and _net[0].isalpha() and _net[1] == ":":
            _p = _net + _p
        elif _net and _net.lower() != "localhost":
            return "只认本地路径（拒绝远程 file:// 主机）"
        if len(_p) >= 3 and _p[0] == "/" and _p[1].isalpha() and _p[2] == ":":
            _p = _p[1:]
        raw = _p.strip()
        if not raw:
            return "空路径"
    if "\x00" in raw:
        return "路径含非法空字符"
    if ".." in raw.replace("/", "\\").split("\\"):
        return "路径里不许有 .."
    try:
        root_abs = os.path.realpath(root)
        p = os.path.realpath(raw)
    except (OSError, ValueError) as e:
        return "路径解析失败：%s" % e
    if os.path.normcase(p) == os.path.normcase(root_abs):
        return "这是目录不是文件"
    try:
        if os.path.commonpath([os.path.normcase(p), os.path.normcase(root_abs)]) != os.path.normcase(root_abs):
            return "不在 %s 下" % root
    except ValueError:
        return "不在 %s 下" % root
    return ""


def _is_private(event) -> bool:
    """当前会话是不是私聊（统一经 session_of(umo) 识别 temp/group，fail-closed）。"""
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    sess = session_of(umo)
    if sess is not None:
        return sess[0] == "private"
    fn = getattr(event, "is_private_chat", None)
    if callable(fn):
        try:
            return bool(fn())
        except Exception:  # noqa: BLE001
            # 可吞:判定抛异常按非私聊处理(fail-closed)，宁可不放行也不猜
            return False
    return False


def _is_master(event) -> bool:
    """当前触发者是不是主人/管理员（fail-closed：异常或未知一律 False）。"""
    fn = getattr(event, "is_admin", None)
    if callable(fn):
        try:
            if bool(fn()):
                return True
        except Exception:  # noqa: BLE001
            return False
    else:
        try:
            role = str(getattr(event, "role", "") or "").strip().lower()
            if role in ("admin", "owner", "master"):
                return True
        except Exception:  # noqa: BLE001
            return False
    raw_ids = (os.environ.get("AB_MASTER_ID") or "").strip()
    if raw_ids:
        masters = {x for x in re.split(r"[\s,;]+", raw_ids) if x}
        if masters:
            try:
                get_sid = getattr(event, "get_sender_id", None)
                sid = str(get_sid() if callable(get_sid) else getattr(event, "sender_id", "") or "").strip()
                if sid and sid in masters:
                    return True
            except Exception:  # noqa: BLE001
                return False
    return False


def session_of(umo):
    """umo → ('private', id) / ('group', id) / None（S4 D1 契约）。"""
    s = "" if umo is None else str(umo).strip()
    if not s:
        return None
    parts = s.split(":")
    if len(parts) < 3:
        return None
    kind = parts[1].strip().lower()
    ident = ":".join(parts[2:]).strip()
    if not ident:
        return None
    if "group" in kind or "temp" in kind:
        return ("group", ident)
    if "friend" in kind or "private" in kind:
        return ("private", ident)
    return None


def same_session(umo, act, payload=None) -> bool:
    """发送目标是否属于当前会话；拿不到归属或目标一律 False（S4 D1 fail-closed）。"""
    sess = session_of(umo)
    if sess is None:
        return False
    kind, ident = sess
    p = payload if isinstance(payload, dict) else {}
    a = "" if act is None else str(act)
    generic = a in ("send_msg", "send_message")
    if kind == "group":
        if not generic and a != "send_group_msg" and "group" not in a:
            return False
        if generic and str(p.get("message_type") or "").lower() != "group":
            return False
        tgt = p.get("group_id")
        return tgt is not None and str(tgt) == ident
    if not generic and a not in ("send_private_msg", "send_private_forward_msg",
                                 "send_forward_msg") and "private" not in a:
        return False
    if (generic or a == "send_forward_msg") and str(p.get("message_type") or "").lower() != "private":
        return False
    tgt = p.get("user_id")
    return tgt is not None and str(tgt) == ident


# === 读取作用域判定 ===
READ_GROUP_ACTS = ("get_group_msg_history", "get_group_member_list", "get_group_member_info")
READ_PRIVATE_ACTS = ("get_friend_msg_history",)
GLOBAL_LIST_ACTS = ("get_group_list", "get_friend_list")
# 白名单里这两项能改全局在线状态/查陌生人资料，只准私聊或主人触发，群聊非主人一律拒
PRIVATE_OR_MASTER_ACTS = ("set_online_status", "get_stranger_info")


def read_scope_param(act, payload, umo) -> bool:
    """读接口的显式目标参数是否落在当前会话；无目标参数的动作不在这里判。"""
    sess = session_of(umo)
    if sess is None:
        return False
    kind, ident = sess
    p = payload if isinstance(payload, dict) else {}
    a = "" if act is None else str(act)
    if a in READ_GROUP_ACTS:
        return kind == "group" and str(p.get("group_id")) == ident
    if a in READ_PRIVATE_ACTS:
        return kind == "private" and str(p.get("user_id")) == ident
    return True
