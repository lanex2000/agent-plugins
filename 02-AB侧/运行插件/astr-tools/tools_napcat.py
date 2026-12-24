# tools_napcat.py —— NapCat/OneBot 业务通道:拉历史、撤回、透传动作、结构化投影缓存与 4 个轻工具
# 做什么:NapCat 通道的业务面——撤回、透传动作、只读投影缓存、高频轻工具、S12 截断 future_task
# 入口:gate_future_task recall_messages onebot_action qq_get_msg qq_get_history qq_list_groups qq_react
#   _read_guard _refresh_one project_group_list project_friend_list project_group_member_list project_message project_msg_history
# 判据:python3 -m compileall -q astr-tools 通过；发送闸、撤回复检、投影缓存与写后失效全量生效
# ⚠ 踩过:黑名单永远补不全 ⇒ 坚持 OB_ALLOW 25项白名单默认拒；无会话只读动作不触 _ctx
# 依赖:abshared.py、tools_const.py、tools_gates.py、tools_cache.py、napcat_api.py、tools_recall.py、pluginlog
# 被谁用:main.py(AstrToolsPlugin 的 gate_future_task/recall_messages/qq_get_history/qq_react 委托到这里)
# 不许做:不定义 star.Star 子类、不碰 req.system_prompt
"""NapCat(OneBot v11 HTTP)业务通道：S4-D1 / S8 / S10 / S11 / S11' / S12 硬闸 + 结构化投影缓存。"""

import asyncio
import json
import re
import time

from astrbot.api.event import AstrMessageEvent

from .abnet import anapcat_send
from .abshared import archive_direct, now_bj, outgoing_text
from .napcat_api import _ctx, acall, apull, aresolve_bot_id
from .pluginlog import exc, info, warn
from .tools_cache import TTLCache
from .tools_const import (
    ARTWORKS_ROOT, BATCH, DEL_BUDGET, DEL_TIMEOUT, HIST_COUNT, ID_MAX,
    ONEBOT_CALL_TIMEOUT, RECALL_CAND_MAX, SEND_RETRY_MAX, SEND_RETRY_SLEEP,
    TOOL_OUT_MSG_MAX,
)
from .tools_gates import (
    GLOBAL_LIST_ACTS, OB_ALLOW, PRIVATE_OR_MASTER_ACTS, _bad_image_path, _group_target, _image_paths_in,
    _is_master, _is_private, _private_hits, _texts_in, read_scope_param, safe_int,
    same_session, session_of,
)
from .tools_recall import (
    _cmd_mid, _cmd_text, _parse_recall_ids, _why_no_target,
    classify_recall_scope, collect_recall_candidates, execute_recheck,
    judge_recall, ledger_claim, ledger_record, model_recall_judge,
)

# === 常量与缓存配置 ===
_SEND_ACTS = frozenset({
    "send_private_msg", "send_group_msg", "send_msg",
    "send_private_forward_msg", "send_group_forward_msg", "send_forward_msg",
})
_WRITE_ACTS = _SEND_ACTS | frozenset({"delete_msg", "set_msg_emoji_like"})

_OB_CACHE = TTLCache(max_items=64, default_ttl=30.0)
_CACHE_TTL = {
    "get_group_list": 60.0,
    "get_friend_list": 60.0,
    "get_group_member_list": 30.0,
    "get_msg": 5.0,
    "get_group_msg_history": 5.0,
    "get_friend_msg_history": 5.0,
}


def _is_onebot_ok(res) -> bool:
    """严格校验 OneBot v11 返回: dict、status==ok、retcode 为非 bool 整数 0"""
    if not isinstance(res, dict):
        return False
    if str(res.get("status") or "").lower() != "ok":
        return False
    rc = res.get("retcode")
    if isinstance(rc, bool) or not isinstance(rc, int):
        return False
    return rc == 0


# === 响应投影与精简 ===
def _extract_msg_text(m: dict) -> str:
    """从 OneBot 消息对象提取单行预览正文（上限 80 字）。"""
    raw = m.get("raw_message")
    if isinstance(raw, str) and raw.strip():
        text = raw
    else:
        msg = m.get("message")
        if isinstance(msg, str):
            text = msg
        elif isinstance(msg, list):
            parts = []
            for seg in msg:
                if not isinstance(seg, dict):
                    continue
                t = str(seg.get("type") or "")
                d = seg.get("data") if isinstance(seg.get("data"), dict) else {}
                if t == "text":
                    parts.append(str(d.get("text") or ""))
                elif t:
                    parts.append("[%s]" % t)
            text = "".join(parts)
        else:
            text = ""
    return re.sub(r"\s+", " ", str(text or "")).strip()[:80]


def project_group_list(data) -> list:
    """群列表投影：id / name / count。"""
    if not isinstance(data, list):
        return []
    return [
        {
            "id": g.get("group_id"),
            "name": str(g.get("group_name") or "").strip(),
            "count": g.get("member_count", 0),
        }
        for g in data if isinstance(g, dict)
    ]


def project_friend_list(data) -> list:
    """好友列表投影：id / name / remark。"""
    if not isinstance(data, list):
        return []
    return [
        {
            "id": f.get("user_id"),
            "name": str(f.get("nickname") or "").strip(),
            "remark": str(f.get("remark") or "").strip(),
        }
        for f in data if isinstance(f, dict)
    ]


def project_group_member_list(data) -> list:
    """群成员列表投影：uid / card / role。"""
    if not isinstance(data, list):
        return []
    return [
        {
            "uid": u.get("user_id"),
            "card": str(u.get("card") or u.get("nickname") or "").strip(),
            "role": str(u.get("role") or "").strip(),
        }
        for u in data if isinstance(u, dict)
    ]


def project_message(m) -> dict:
    """单条消息投影：mid / time / sender / text_80。"""
    if not isinstance(m, dict):
        return {}
    s = m.get("sender") if isinstance(m.get("sender"), dict) else {}
    sender = str(s.get("card") or s.get("nickname") or s.get("user_id") or "").strip()
    return {
        "mid": m.get("message_id"),
        "time": m.get("time", 0),
        "sender": sender,
        "text_80": _extract_msg_text(m),
    }


def project_msg_history(data) -> list:
    """历史消息列表投影：每条为 mid / time / sender / text_80。"""
    msgs = data.get("messages") if isinstance(data, dict) else data
    if not isinstance(msgs, list):
        return []
    return [project_message(m) for m in msgs if isinstance(m, dict)]


def project_onebot_response(act: str, res: dict) -> dict:
    """对高频只读 OneBot 响应做紧凑结构化投影，保留 status/retcode/data 顶层结构。"""
    if not isinstance(res, dict) or act not in _CACHE_TTL:
        return res
    data = res.get("data")
    if act == "get_group_list":
        proj = project_group_list(data)
    elif act == "get_friend_list":
        proj = project_friend_list(data)
    elif act == "get_group_member_list":
        proj = project_group_member_list(data)
    elif act == "get_msg":
        proj = project_message(data)
    elif act in ("get_group_msg_history", "get_friend_msg_history"):
        proj = project_msg_history(data)
    else:
        return res
    return {
        "status": res.get("status"),
        "retcode": res.get("retcode"),
        "data": proj,
    }


# === 缓存与发前硬闸 ===
def _cache_key(act: str, payload: dict, umo: str) -> str:
    """构造带会话前缀的缓存键，确保写后按 umo 前缀精准失效。"""
    if act in GLOBAL_LIST_ACTS:
        return "global:%s" % act
    if not umo:
        return ""
    if act == "get_group_member_list":
        return "sess:%s:%s:%s" % (umo, act, payload.get("group_id", ""))
    if act == "get_msg":
        return "sess:%s:%s:%s" % (umo, act, str(payload.get("message_id", "")).strip())
    if act == "get_group_msg_history":
        return "sess:%s:%s:%s:%s:%s" % (
            umo, act, payload.get("group_id", ""),
            payload.get("count", ""), payload.get("message_seq", ""),
        )
    if act == "get_friend_msg_history":
        return "sess:%s:%s:%s:%s:%s" % (
            umo, act, payload.get("user_id", ""),
            payload.get("count", ""), payload.get("message_seq", ""),
        )
    return ""


def _invalidate_session_cache(umo: str) -> int:
    """写操作后立即失效当前会话（umo）前缀下的全部只读缓存。"""
    if not umo:
        return 0
    return _OB_CACHE.invalidate_prefix("sess:%s:" % umo)


def _text_fields(payload: dict):
    """收集 OneBot 负载里可见正文的 (容器, 键, 原串)；只认 text/content，不碰 id/file。"""
    out = []

    def _walk(node):
        if isinstance(node, list):
            for item in node:
                _walk(item)
            return
        if not isinstance(node, dict):
            return
        for k, v in node.items():
            if k in ("text", "content") and isinstance(v, str):
                out.append((node, k, v))
            elif isinstance(v, (list, dict)):
                _walk(v)

    if isinstance(payload.get("message"), str):
        out.append((payload, "message", payload["message"]))
    else:
        _walk(payload.get("message"))
    _walk(payload.get("messages"))
    return out


def _visible_text(payload: dict) -> str:
    """当前负载里的可见正文（未过闸），用于归档；无正文返回空串。"""
    return "\n".join(v for _c, _k, v in _text_fields(payload) if str(v).strip())


def _guard_payload_text(payload: dict, umo_kind: str, umo: str = "") -> str:
    """其他 OneBot 直发统一走 shared outgoing_text；就地改写正文并返回归档用文本。"""
    parts = []
    for container, key, raw in _text_fields(payload):
        # 跳过纯空白分段，防止 OneBot {"type":"text","text":""} 触发 outgoing_text 误拒
        if not str(raw or "").strip():
            continue
        new = outgoing_text(raw, umo_kind=umo_kind, umo=umo)
        container[key] = new
        parts.append(new)
    return "\n".join(parts)


def _private_send_uid(act: str, payload: dict):
    """私聊直发目标：send_private_msg / 明确带 user_id 的 send_msg；群目标返回 None。"""
    if act == "send_private_msg":
        return payload.get("user_id")
    if act == "send_msg" and not payload.get("group_id") and payload.get("user_id"):
        return payload.get("user_id")
    return None


def _archive_tool_send(umo, text, receipt, src):
    """工具发送成功后的补档：共享 archive_direct；失败只留痕，不反判发送失败。"""
    body = str(text or "").strip()
    if not body:
        return ""
    try:
        return archive_direct(umo, "assistant", body, receipt=str(receipt or ""), src=src)
    except Exception as e:  # noqa: BLE001
        # 可吞:补档属发送后的记账，不能把已成功的外发改判成失败
        exc("_archive_tool_send", e)
        return ""


async def gate_future_task(self, event: AstrMessageEvent, req) -> None:
    """S12：非私聊会话不给 future_task 工具。"""
    if not self._gate("future_task"):
        return
    if _is_private(event):
        return
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    tools = getattr(req, "func_tool", None)
    if tools is None or not hasattr(tools, "get_tool"):
        warn("gate", rule="S12", hits=0, action="no_toolset", umo=umo)
        return
    if tools.get_tool("future_task") is not None:
        tools.remove_tool("future_task")
        info("gate", rule="S12", hits=1, action="removed", umo=umo)


def _msg_in_session(m, kind, target) -> bool:
    """读回的原消息是否属于当前会话：群看group_id；私聊收件在user_id/sender.user_id,发件在target_id。读不出一律 False。"""
    if not isinstance(m, dict):
        return False
    mt = str(m.get("message_type") or "")
    want = "group" if kind == "group" else "private"
    if not mt or mt != want:
        return False
    tgt = str(target or "").strip()
    if not tgt:
        return False
    if want == "group":
        return str(m.get("group_id") or "") == tgt
    # 私聊对端发来的消息 target_id 常为机器人自身或缺失，对端在 user_id/sender.user_id；机器人自己发的在 target_id
    sender = m.get("sender") if isinstance(m.get("sender"), dict) else {}
    candidates = [m.get("target_id"), m.get("user_id"), sender.get("user_id")]
    return any(v is not None and str(v) not in ("", "0") and str(v) == tgt for v in candidates)


def _is_mine(m, bid: int) -> bool:
    """这条是不是本人发的；本人号或对方号读不出都算「不是」，堵死 0 与 0 相等即放行。"""
    raw_uid = (m.get("sender") or {}).get("user_id") if isinstance(m, dict) else None
    if isinstance(raw_uid, bool) or isinstance(bid, bool):
        return False
    try:
        uid = int(raw_uid or 0)
    except (TypeError, ValueError):
        return False
    return bid > 0 and uid > 0 and uid == bid


async def _refresh_one(mid, win, kind, target):
    """执行前重读一条(异步通道)：重算年龄、重核本人与会话，顺手留住原文。返回 ((age,mid,text), 原因)。"""
    now = int(time.time())
    if isinstance(mid, bool):
        return None, "消息 id 不合法"
    try:
        mid_i = int(mid)
    except (TypeError, ValueError):
        return None, "消息 id 不合法"
    bot_id = await aresolve_bot_id()
    try:
        got = await acall("/get_msg", {"message_id": mid_i}, timeout=DEL_TIMEOUT, retry_read=True)
    except Exception as e:
        exc("onebot_action._refresh_one.get_msg", e)
        return None, "读不到原消息：%s" % str(e)[:40]
    if not _is_onebot_ok(got):
        return None, "原消息接口响应异常"
    m = got.get("data") or {}
    if not _is_mine(m, bot_id):
        return None, "已不是本人发的"
    if not _msg_in_session(m, kind, target):
        return None, "不属于本会话"
    raw_time = m.get("time")
    if isinstance(raw_time, bool):
        return None, "时间戳读不出"
    try:
        age = now - int(raw_time or 0)
    except (TypeError, ValueError):
        return None, "时间戳读不出"
    if age > win:
        return None, "已超窗（龄%ds）" % age
    raw = m.get("raw_message") or m.get("message") or ""
    text = str(raw).replace("\n", " ").replace("\r", " ")[:40]
    return (age, mid, text), ""


async def _read_guard(act, payload, umo, event, prefetched=None):
    """读接口/表情的会话绑定：全量列表权限 → 参数级 → 消息级；无会话参数的媒体/转发读接口仅私聊放行。"""
    a = str(act or "")
    # set_online_status/get_stranger_info 虽在白名单，但会改全局在线状态/查陌生人资料，群聊非主人禁止触发
    if a in PRIVATE_OR_MASTER_ACTS and not _is_private(event) and not _is_master(event):
        warn("gate", rule="S4-read", action="reject_private_or_master", umo=umo, act=a)
        return "已拒绝（S4 权限边界）：%s 仅允许私聊或主人调用，群聊非主人禁止" % a
    if a in GLOBAL_LIST_ACTS:
        if not _is_private(event) and not _is_master(event):
            warn("gate", rule="S4-read", action="reject_global_list", umo=umo, act=a)
            return "已拒绝（S4 跨群隔离）：%s 仅允许私聊或主人调用，群聊非主人禁止查询全量群/好友列表" % a
        return ""
    if not read_scope_param(a, payload, umo):
        warn("gate", rule="S4-read", action="reject_param", umo=umo, act=a)
        return "已拒绝（S4 读接口绑会话）：目标不属于当前会话"
    if a not in ("get_msg", "set_msg_emoji_like", "get_forward_msg", "get_image", "get_record", "get_file"):
        return ""
    try:
        kind, target = _ctx(event)
    except ValueError as e:
        warn("gate", rule="S4-read", action="bad_ctx", umo=umo, act=a, err=str(e)[:80])
        return "已拒绝（S4 读接口绑会话）：无法识别当前会话（%s）" % e
    if a in ("get_msg", "set_msg_emoji_like"):
        # 私聊也必须经过 get_msg 归属校验，_msg_in_session 已兼容私聊字段(Gemini 4 Neon)
        mid = payload.get("message_id")
        if isinstance(mid, bool):
            return "参数不合法：%s 需要整数 message_id" % a
        try:
            mid_i = int(mid)
        except (TypeError, ValueError):
            return "参数不合法：%s 需要整数 message_id" % a
        try:
            got = await acall("/get_msg", {"message_id": mid_i}, timeout=DEL_TIMEOUT, retry_read=True)
        except Exception as e:
            exc("onebot_action.read_guard.get_msg", e)
            return "已拒绝（S4 读接口读不到原消息）：%s" % e
        if not _is_onebot_ok(got):
            warn("gate", rule="S4-read", action="reject_get_msg_bad_resp", umo=umo, act=a)
            return "已拒绝（S4 读接口原消息响应异常）"
        if not _msg_in_session(got.get("data") or {}, kind, target):
            warn("gate", rule="S4-read", action="reject_scope", umo=umo, act=a)
            return "已拒绝（S4 读接口绑会话）：这条消息不属于当前会话"
        if a == "get_msg" and isinstance(prefetched, dict):
            prefetched["res"] = got
        return ""
    # 无会话参数的 4 个读媒体/转发接口：仅私聊放行，群聊一律拒绝(不再拉 120 条历史做全量扫描)
    if kind != "friend":
        warn("gate", rule="S4-read", action="reject_group_media", umo=umo, act=a)
        return "已拒绝（S4 读接口绑会话）：%s 仅限私聊放行，群聊一律拒绝" % a
    return ""


# === 消息撤回主流程 ===
async def recall_messages(self, event: AstrMessageEvent,
                          group_id: str = "",
                          confirm: bool = False, by_id: str = "",
                          before_id: str = "", after_id: str = "") -> str:
    """撤回我自己刚发出去的消息（S11：本会话 + 窗口内 + 令之前 + 默认 dry-run）。"""
    bot_id = await aresolve_bot_id()
    gid = ("" if group_id is None else str(group_id)).strip()
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    try:
        cur_kind, cur_target = _ctx(event)
    except Exception as e:
        exc("_ctx", e)
        return "撤回失败：拿不到会话标识（%s）" % e
    if gid:
        if self._gate("recall_scope") and (cur_kind != "group" or gid != cur_target):
            warn("gate", rule="S11", hits=1, action="reject_scope", umo=umo)
            return ("已拒绝（S11 只撤本会话）：当前会话是 %s %s，请求撤的是群 %s；"
                    "要撤哪个会话的消息，就在那个会话里说" % (cur_kind, cur_target, gid))
        kind, target = "group", gid
    else:
        kind, target = cur_kind, cur_target

    win = self._recall_window(umo)

    want, err, _bad = _parse_recall_ids(by_id)
    if err:
        return err
    if _bad:
        warn("tool", name="recall.parse", ok=0, err="bad_ids", detail="、".join(_bad[:6]))
    _bad_note = ("（另有 %d 个非法项不认：%s）" % (len(_bad), "、".join(_bad[:6]))) if _bad else ""

    _pull_cnt = min(HIST_COUNT, 20) if (want and len(want) == 1) else HIST_COUNT
    try:
        r = await apull(kind, target, _pull_cnt)
    except Exception as e:
        exc("recall_messages.pull", e, kind=kind)
        return "撤回失败：拉不到消息历史（%s）" % e

    _rdata = r.get("data") if isinstance(r, dict) else None
    msgs = (_rdata.get("messages") if isinstance(_rdata, dict) else None) or []
    now = int(time.time())
    cmd_mid = _cmd_mid(event)
    cmd_idx = None
    for k, m in enumerate(msgs):
        if cmd_mid and str(m.get("message_id")) == str(cmd_mid):
            cmd_idx = k
            break
    if cmd_idx is None:
        warn("tool", name="recall.messages", ok=0, err="no_cmd_anchor", umo=umo)
        return ("这条我撤不掉：历史里定位不到这条撤回令（令 id=%s）；"
                "撤回必须有令的位置，不准从末尾猜" % (cmd_mid or "空"))

    prior = msgs[:cmd_idx]
    after_cmd = 0
    todo, expired, not_mine, missing = [], 0, 0, []
    want_set = set(want)
    if want_set:
        prior_by_id = {str(m.get("message_id")): m for m in prior}
        after_ids = {str(m.get("message_id")) for m in msgs[cmd_idx:]}
        for mid in want:
            m = prior_by_id.get(str(mid))
            if m is None:
                if str(mid) in after_ids:
                    after_cmd += 1
                else:
                    missing.append(mid)
                continue
            if not _is_mine(m, bot_id):
                not_mine += 1
                continue
            try:
                age = now - int(m.get("time", 0))
            except (TypeError, ValueError):
                missing.append(mid)
                continue
            if age <= win:
                todo.append((age, mid, ""))
            else:
                expired += 1
        todo.sort()
    elif before_id or after_id:
        pos = {str(m.get("message_id")): k for k, m in enumerate(prior)}
        lo, hi = 0, len(prior)
        if after_id:
            k = pos.get(str(safe_int(after_id, 0, lo=0, hi=ID_MAX, strict_digits=True)))
            if k is None:
                return "这条我撤不掉：after_id 锚点不在令之前的历史里"
            lo = k + 1
        if before_id:
            k = pos.get(str(safe_int(before_id, 0, lo=0, hi=ID_MAX, strict_digits=True)))
            if k is None:
                return "这条我撤不掉：before_id 锚点不在令之前的历史里"
            hi = k
        if lo > hi:
            return "这条我撤不掉：两个锚点之间没有消息"
        for m in prior[lo:hi]:
            if not _is_mine(m, bot_id):
                not_mine += 1
                continue
            try:
                age = now - int(m.get("time", 0))
            except (TypeError, ValueError):
                continue
            if age <= win:
                todo.append((age, m.get("message_id"), ""))
            else:
                expired += 1
        todo.sort()
    else:
        _scope = classify_recall_scope(_cmd_text(event))
        if _scope == "not_recall":
            return "这句不算撤回令（带否定词），我没动；要撤请说「这几条都撤」或给 id"
        cands, _skip = collect_recall_candidates(
            msgs, cmd_mid, now, win, bot_id, RECALL_CAND_MAX,
            skip_concl=(_scope == "single"),
        )
        if not cands:
            return "这条我撤不掉：" + _why_no_target(_skip, win)
        if _scope == "single":
            _newest = cands[-1]
            info("tool", name="recall.judge", scope=_scope, ids=[_newest["id"]],
                 reason="rule:single_newest", conf=1.0)
            _ok, _rej = execute_recheck([_newest["id"]], cands, win)
            if not _ok:
                return ("这条我撤不掉：最新一条 %s 过不了执行前复检（%s）"
                        % (_newest["id"],
                           "、".join("%s:%s" % (r["id"], r["why"]) for r in _rej)))
            todo = [(a, mid, "") for a, mid in _ok]
        else:
            _verdict = await judge_recall(_cmd_text(event), cands, scope=_scope,
                                          model_call=lambda u, c: model_recall_judge(self.context, event, u, c))
            info("tool", name="recall.judge", scope=_scope, ids=_verdict["ids"],
                 reason=_verdict["reason"], conf=_verdict["conf"], lvl=_verdict.get("level", ""))
            _ok, _rej = execute_recheck(list(_verdict["ids"]), cands, win)
            if not _ok:
                _why2 = ("；".join("%s:%s" % (r["id"], r["why"]) for r in _rej)[:120]
                         or "判读结果为空（%s；判读级别=%s）"
                         % (_verdict["reason"], _verdict.get("level", "none")))
                return "这条我撤不掉：" + _why2
            todo = [(a, mid, "") for a, mid in _ok]

    _cmid_led = cmd_mid
    _extra = ""
    try:
        _after_bot = 0
        for _m in msgs[cmd_idx + 1:]:
            try:
                _age = now - int(_m.get("time", 0))
            except (TypeError, ValueError):
                # 可吞:单条消息的 time 字段坏了就跳过这条
                continue
            if _age <= win and _is_mine(_m, bot_id):
                _after_bot += 1
        if _after_bot:
            _extra += "；令后还有 %d 条我方消息在窗口内（硬边界不撤，要撤请点名 id）" % _after_bot
        if todo:
            _idset = set(str(x[1]) for x in todo)
            _pos = [k for k, _m in enumerate(msgs) if str(_m.get("message_id")) in _idset]
            if _pos:
                _span = msgs[min(_pos):max(_pos) + 1]
                _gaps = sum(1 for _m in _span
                            if not _is_mine(_m, bot_id)
                            and str(_m.get("message_id")) not in _idset)
                if _gaps >= 1:
                    _extra += "；撤完会在她的话之间留 %d 个空档（她那边只看到「已撤回」）" % _gaps
    except Exception:  # noqa: BLE001
        # 可吞:回执附加信息算不出来，不影响撤回动作本身
        _extra = ""

    if not todo:
        bits = []
        if want_set:
            bits.append("指定的 %d 条里一条也没撤到" % len(want))
        if missing:
            bits.append("%d 条不在最近 %d 条历史里（id=%s）"
                        % (len(missing), _pull_cnt, "、".join(str(x) for x in missing[:6])))
        if expired:
            bits.append("%d 条已超过 %d 秒（QQ 不认）" % (expired, win))
        if _bad:
            bits.append("还有 %d 个不是 message_id（%s），没算进这次撤回" % (len(_bad), "、".join(_bad[:6])))
        if not_mine:
            bits.append("%d 条不是你自己发的" % not_mine)
        if after_cmd:
            bits.append("%d 条在撤回令之后（不撤）" % after_cmd)
        if not bits:
            bits.append("最近 %d 条里没有符合条件的消息" % len(msgs))
        return "没有可撤的：" + "；".join(bits)

    if self._gate("recall_scope") and not confirm and not (kind == "friend" and len(todo) == 1):
        info("gate", rule="S11", hits=len(todo), action="dry_run", umo=umo)
        shown = "、".join("id=%s(龄%ss)" % (x[1], x[0]) for x in todo[:8])
        return ("dry-run（S11）：将撤 %d 条 —— %s%s；确认无误再调一次 confirm=true"
                % (len(todo), shown, "…" if len(todo) > 8 else "")) + _bad_note + _extra

    _refresh_rej = []
    refreshed = []
    for k in range(0, len(todo), BATCH):
        got = await asyncio.gather(*[_refresh_one(it[1], win, kind, target)
                                     for it in todo[k:k + BATCH]])
        for it, (new, why) in zip(todo[k:k + BATCH], got):
            if new is None:
                _refresh_rej.append("id=%s:%s" % (it[1], why))
            else:
                refreshed.append(new)
    if not refreshed:
        return "没有可撤的：执行前复检一条也没过（%s）" % "；".join(_refresh_rej[:6])
    todo = refreshed

    _claimed, _dup_n = await asyncio.to_thread(ledger_claim, _cmid_led, [it[1] for it in todo])
    _claim_set = set(_claimed)
    todo = [it for it in todo if str(it[1]) in _claim_set]
    if not todo:
        return "这条令已撤过或正在撤（记账去重，未再发 delete_msg）：跳过 %d 条" % _dup_n

    async def _one(item):
        """撤一条(异步通道)；NTEvent 超时是偶发，重试 2 次（间隔 350ms）。"""
        age, mid = item[0], item[1]
        last = ""
        for attempt in range(SEND_RETRY_MAX):
            if time.monotonic() - t0 > DEL_BUDGET:
                last = last or "budget_exceeded"
                break
            try:
                res = await acall("/delete_msg", {"message_id": int(mid)}, timeout=DEL_TIMEOUT, retry_read=False)
                if _is_onebot_ok(res):
                    return (mid, age, True, "", attempt)
                last = str(res.get("message") or res.get("err") or "status!=ok")[:60] if isinstance(res, dict) else "non-dict"
            except Exception as e:
                # 可吞:错误已记进 last，随返回值交给调用方
                last = "%s: %s" % (type(e).__name__, str(e)[:50])
            if attempt < SEND_RETRY_MAX - 1:
                if time.monotonic() - t0 + SEND_RETRY_SLEEP > DEL_BUDGET:
                    break
                await asyncio.sleep(SEND_RETRY_SLEEP)
        return (mid, age, False, last, SEND_RETRY_MAX)

    t0 = time.monotonic()
    results = []
    for k in range(0, len(todo), BATCH):
        got = await asyncio.gather(*[_one(it)
                                     for it in todo[k:k + BATCH]])
        results.extend(got)
        if time.monotonic() - t0 > DEL_BUDGET and k + BATCH < len(todo):
            break

    _text_by_mid = {str(_x[1]): str(_x[2] or "") for _x in todo}
    # 统一使用 UTC+8 北京时间
    _at_iso = now_bj().isoformat(timespec="seconds")
    for _mid_r, _age_r, _ok_r, _why_r, _att_r in results:
        await asyncio.to_thread(ledger_record, _cmid_led, _mid_r, _ok_r,
                                text=_text_by_mid.get(str(_mid_r), ""), at_iso=_at_iso, umo=umo)
    unrun = todo[len(results):]
    for _u in unrun:
        await asyncio.to_thread(ledger_record, _cmid_led, _u[1], False,
                                text=_text_by_mid.get(str(_u[1]), ""), at_iso=_at_iso, umo=umo)

    ok_n = sum(1 for x in results if x[2])
    if ok_n > 0:
        _invalidate_session_cache(umo)
    bad = [x for x in results if not x[2]]
    retried = sum(1 for x in results if x[2] and x[4] > 0)
    detail = "；".join("id=%s 龄%ss 重试2次仍失败：%s" % (x[0], x[1], x[3]) for x in bad)[:300]
    info("tool", name="recall_messages", ok=0 if (bad or unrun) else 1,
         ms=int((time.monotonic() - t0) * 1000), err=detail[:120])
    msg = ("撤回完成：成功 %d 条（其中 %d 条靠重试补上），失败 %d 条"
           "／本次执行 %d 条（预算未执行 %d 条），记账跳过 %d 条，超窗跳过 %d 条，非本人 %d 条，耗时 %.1fs"
           % (ok_n, retried, len(bad), len(results), len(unrun), _dup_n, expired, not_mine, time.monotonic() - t0))
    shown = "、".join("id=%s(龄%ss)" % (x[1], x[0]) for x in todo[:8])
    msg += "\n本次目标：" + shown + ("…" if len(todo) > 8 else "")
    if unrun:
        msg += "\n因超预算未执行 %d 条（已释放认领锁，可重试）：%s" % (
            len(unrun), "、".join("id=%s" % x[1] for x in unrun[:8]) + ("…" if len(unrun) > 8 else ""))
    if missing:
        msg += "\n找不到（不在最近 %d 条里）：%s" % (_pull_cnt, "、".join(str(x) for x in missing[:6]))
    if _bad_note:
        msg += "\n" + _bad_note
    if detail:
        msg += "\n失败明细：" + detail
    if _refresh_rej:
        msg += "\n执行前复检拦下：" + "；".join(_refresh_rej[:6])
    if _extra:
        msg += "\n" + _extra.lstrip("；")
    return msg


# === OneBot动作入口 ===
async def onebot_action(self, event: AstrMessageEvent,
                        action: str, params: str = "{}") -> str:
    """直接调 NapCat 的 OneBot 动作（OB_ALLOW 白名单 + S4-D1/S4-read/S8/S10/S11' 闸 + 投影缓存）。"""
    act = ("" if action is None else str(action)).strip().lstrip("/")
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    if not act or not re.match(r"^[A-Za-z0-9_.]{1,64}$", act):
        return "参数不合法：action 只能是动作名（字母数字下划线），如 get_group_list"
    if act not in OB_ALLOW:
        warn("tool", name="onebot_action", ok=0, ms=0, err="not_allowlisted:" + act[:32])
        return ("已拒绝：%s 不在白名单内（默认拒）；可用的只有读类与发消息类动作，"
                "撤消息用 recall_messages，群管动作不允许由模型触发" % act)
    raw = ("" if params is None else str(params)).strip() or "{}"
    try:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("params 必须是 JSON 对象")
    except Exception as e:
        # 可吞:错误已并入返回给模型的失败明细
        return "参数不合法：params 解析失败（%s）" % e

    _ck = _cache_key(act, payload, umo) if act in _CACHE_TTL else ""
    if act == "get_msg" and umo and _ck:
        _hit = _OB_CACHE.get(_ck)
        if _hit is not None:
            info("tool", name="onebot_action", ok=1, ms=0, err="", cache="hit")
            return _hit

    _prefetched = {}
    _denied = await _read_guard(act, payload, umo, event, prefetched=_prefetched)
    if _denied:
        warn("tool", name="onebot_action", ok=0, err="read_scope_reject:" + act)
        return _denied

    gid = _group_target(act, payload)
    if gid and self._gate("group_text"):
        side = []
        for t in _texts_in(payload):
            side.extend(_private_hits(t))
        if side:
            why = "、".join(list(dict.fromkeys(side))[:6])
            warn("gate", rule="S8", hits=why, action="reject", umo=umo)
            return ("已拒发（S8 私域词表）：这条命中了 %s；群里只说公域内容，"
                    "带称呼、身体/亲密细节、状态数值的话请私聊说" % why)

    if self._gate("image_dir"):
        bad = [(p, why) for p, why in ((p, _bad_image_path(p))
                                       for p in _image_paths_in(payload)) if why]
        if bad:
            detail = "；".join("%s → %s" % (p[:80], why) for p, why in bad)
            warn("gate", rule="S10", hits=detail[:160], action="reject", umo=umo)
            return ("已拒发（S10 发图限目录）：%s；图只许放在 %s 下，按文件名取"
                    % (detail, ARTWORKS_ROOT))

    if act == "delete_msg" and self._gate("recall_scope"):
        mid = payload.get("message_id")
        if isinstance(mid, bool):
            warn("tool", where="delete_msg", etype="bad_message_id")
            return "参数不合法：delete_msg 需要整数 message_id"
        try:
            mid_i = int(mid)
        except (TypeError, ValueError):
            warn("tool", where="delete_msg", etype="bad_message_id")
            return "参数不合法：delete_msg 需要整数 message_id"
        try:
            cur_kind, cur_target = _ctx(event)
        except ValueError as e:
            warn("gate", rule="S11'", hits=mid_i, action="bad_ctx", umo=umo)
            return "已拒绝（S11' 只撤本会话）：无法识别当前会话（%s）" % e
        _win = self._recall_window(umo)
        ok_rec, why = await _refresh_one(mid_i, _win, cur_kind, cur_target)
        if ok_rec is None:
            warn("gate", rule="S11'", hits=mid_i, action="reject", umo=umo, err=why[:60])
            return "已拒绝（S11' 撤回复检）：%s" % why

    if act in _SEND_ACTS:
        if not same_session(umo, act, payload):
            warn("gate", rule="S4-D1", action="reject_cross_session", umo=umo, act=act)
            return ("已拒绝（S4 D1 跨会话）：当前会话 %r，目标 %r 不属于它，未发送"
                    % (session_of(umo), payload))

    _priv_uid = _private_send_uid(act, payload)
    _priv_pure_str = (_priv_uid is not None) and isinstance(payload.get("message"), str)
    _guarded_text = ""
    if act in _SEND_ACTS and not _priv_pure_str:
        try:
            _send_kind = "group" if _ctx(event)[0] == "group" else "friend"
        except ValueError as e:
            warn("gate", rule="outgoing_text", action="bad_ctx", umo=umo, act=act, err=str(e)[:80])
            return "已拒发（无法识别当前会话）：%s" % e
        try:
            _guarded_text = _guard_payload_text(payload, _send_kind, umo)
        except Exception as e:
            warn("gate", rule="outgoing_text", action="reject", umo=umo, act=act,
                 err=("%s:%s" % (type(e).__name__, str(e)[:80])))
            return "已拒发（统一出口）：%s" % e

    if _priv_pure_str:
        # 私聊直发改走 abnet.anapcat_send 异步池(写操作固定不重试)；保留 outgoing_text 归一化与回执校验
        _body_txt = ""
        try:
            _body_txt = outgoing_text(payload.get("message"), umo_kind="friend", umo=umo)
            _resp = await anapcat_send("private", _priv_uid, _body_txt, timeout=8.0)
            if not _is_onebot_ok(_resp):
                raise RuntimeError("状态失败：%r" % (_resp,))
            _rdata = _resp.get("data")
            _mid_raw = _rdata.get("message_id") if isinstance(_rdata, dict) else None
            if _mid_raw is None or isinstance(_mid_raw, bool) or not str(_mid_raw).strip():
                raise RuntimeError("没拿到 message_id：%r" % (_resp,))
            _mid = int(_mid_raw)
        except Exception as e:
            warn("tool", name="send_private_msg", ok=0, err=str(e)[:120])
            return "发送失败：%s" % e
        _invalidate_session_cache(umo)
        _arch_txt = _body_txt or _visible_text(payload)
        # archive_direct 放线程池执行，避免阻塞事件循环
        await asyncio.to_thread(_archive_tool_send, umo, _arch_txt, _mid, "ab-tools-direct")
        info("tool", name="send_private_msg", ok=1, message_id=_mid)
        return "已发送（私聊 user_id=%s，message_id=%s）" % (_priv_uid, _mid)

    if _ck:
        _hit = _OB_CACHE.get(_ck)
        if _hit is not None:
            info("tool", name="onebot_action", ok=1, ms=0, err="", cache="hit")
            return _hit

    t0 = time.perf_counter()
    if act == "get_msg" and "res" in _prefetched:
        res = _prefetched["res"]
    else:
        try:
            res = await acall("/" + act, payload, ONEBOT_CALL_TIMEOUT)
        except Exception as e:
            warn("tool", name="onebot_action", ok=0,
                 ms=int((time.perf_counter() - t0) * 1000),
                 err="%s:%s" % (type(e).__name__, str(e)[:80]))
            return "调用失败：%s（%s: %s）" % (act, type(e).__name__, e)
    _ms = int((time.perf_counter() - t0) * 1000)
    _ok = _is_onebot_ok(res)
    if _ok:
        info("tool", name="onebot_action", ok=1, ms=_ms, err="")
        if act in _WRITE_ACTS:
            _invalidate_session_cache(umo)
        if act in _SEND_ACTS:
            _rdata = res.get("data")
            _mid_raw = _rdata.get("message_id") if isinstance(_rdata, dict) else None
            _mid = int(_mid_raw) if (isinstance(_mid_raw, int) and not isinstance(_mid_raw, bool)) else _mid_raw
            # archive_direct 放线程池执行，避免阻塞事件循环
            await asyncio.to_thread(
                _archive_tool_send, umo, _guarded_text or _visible_text(payload), _mid,
                "ab-tools-onebot",
            )
    else:
        _err_s = (
            str(res.get("retcode") or res.get("message") or "status!=ok")
            if isinstance(res, dict) else ("non-dict:" + type(res).__name__)
        )
        warn("tool", name="onebot_action", ok=0, ms=_ms, err=_err_s[:80])
    if _ok and act in _CACHE_TTL:
        out = json.dumps(project_onebot_response(act, res), ensure_ascii=False, separators=(",", ":"))
        out = out[:TOOL_OUT_MSG_MAX] + ("…（已截断）" if len(out) > TOOL_OUT_MSG_MAX else "")
        if _ck:
            _OB_CACHE.set(_ck, out, ttl=_CACHE_TTL[act])
        return out
    out = json.dumps(res, ensure_ascii=False)
    return out[:TOOL_OUT_MSG_MAX] + ("…（已截断）" if len(out) > TOOL_OUT_MSG_MAX else "")


async def qq_get_msg(self, event: AstrMessageEvent, message_id: str) -> str:
    """按 message_id 查当前会话内的单条消息（复用 S4 会话绑定与 5s 投影缓存）"""
    try:
        mid_i = int(str(message_id).strip())
    except (TypeError, ValueError):
        return "参数不合法：message_id 必须是整数"
    return await onebot_action(self, event, "get_msg", json.dumps({"message_id": mid_i}))


async def qq_get_history(self, event: AstrMessageEvent, count: int = 15) -> str:
    """拉取当前会话最近 count 条消息历史（强制绑定当前 UMO，防越权查别群）"""
    n = safe_int(count, 15, lo=1, hi=50, zero_as_default=True)
    try:
        kind, target = _ctx(event)
    except ValueError as e:
        return "已拒绝（S4 读接口绑会话）：无法识别当前会话（%s）" % e
    try:
        tid = int(str(target).strip())
    except (TypeError, ValueError):
        return "已拒绝（S4 读接口绑会话）：会话目标 ID 非法（%s）" % target
    if kind == "group":
        act, payload = "get_group_msg_history", {"group_id": tid, "count": n}
    else:
        act, payload = "get_friend_msg_history", {"user_id": tid, "count": n}
    return await onebot_action(self, event, act, json.dumps(payload))


async def qq_list_groups(self, event: AstrMessageEvent) -> str:
    """列出已加入的 QQ 群摘要（id/name/count，60s 缓存）"""
    return await onebot_action(self, event, "get_group_list", "{}")


_QQ_EMOJI_ALIASES = {
    "赞": "76",
    "爱心": "66",
    "笑哭": "182",
    "捂脸": "264",
    "狗头": "277",
    "抱抱": "49",
    "摸头": "289",
    "加油": "30",
    "庆祝": "144",
    "惊讶": "0",
    "偷笑": "20",
    "害羞": "6",
}


async def qq_react(self, event: AstrMessageEvent, message_id: str, emoji_id: str) -> str:
    """给当前会话内指定消息贴表情回应（支持 12 个常用中文表情别名与数字 ID，复用 S4 校验）"""
    try:
        mid_i = int(str(message_id).strip())
    except (TypeError, ValueError):
        return "参数不合法：message_id 必须是整数"
    eid = ("" if emoji_id is None else str(emoji_id)).strip()
    if not eid:
        return "参数不合法：emoji_id 不能为空"
    eid = _QQ_EMOJI_ALIASES.get(eid, eid)
    return await onebot_action(
        self, event, "set_msg_emoji_like",
        json.dumps({"message_id": mid_i, "emoji_id": eid}),
    )
