# tools_napcat.py —— NapCat/OneBot 业务通道:拉历史、撤回、透传动作与 S4/S8/S10/S11/S12 闸
# 做什么:NapCat 通道的业务面——撤回、透传动作、S12 截断 future_task，判据与调用分开
# 入口:gate_future_task recall_messages onebot_action _read_guard _refresh_one
# 判据:py -3 astr-tools/spec/test-f-send.py && py -3 -m compileall -q astr-tools
# 变更:2026-10-27/11-27 搬出方法体、读接口绑UMO、撤回三锚重读与原子认领、异步to_thread
# 变更:2026-12-02(Gemini 4 Neon): _guard_payload_text跳过空文本段防OneBot分段误拒；OB_ALLOW切直导tools_gates，删死分支与冗余扫描
# ⚠ 踩过:黑名单永远补不全 ⇒ 坚持 OB_ALLOW 25项白名单默认拒；无会话只读动作不触 _ctx
# 依赖:abshared.py、tools_const.py、tools_gates.py、napcat_api.py、tools_recall.py、pluginlog
# 被谁用:main.py(AstrToolsPlugin 的 gate_future_task/recall_messages/onebot_action 委托到这里)
# 不许做:不定义 star.Star 子类、不碰 req.system_prompt
"""NapCat（OneBot v11 HTTP）业务通道：S4-D1 / S8 / S10 / S11 / S11' / S12 硬闸实现。"""

import asyncio
import json
import re
import time

from astrbot.api.event import AstrMessageEvent

from .abshared import archive_direct, last_napcat_sent_text, napcat_send, now_bj, outgoing_text
from .napcat_api import _call, _ctx, _pull, resolve_bot_id
from .pluginlog import exc, info, warn
from .tools_const import (
    ARTWORKS_ROOT, BATCH, DEL_BUDGET, DEL_TIMEOUT, HIST_COUNT, ID_MAX,
    ONEBOT_CALL_TIMEOUT, RECALL_CAND_MAX, SEND_RETRY_MAX, SEND_RETRY_SLEEP,
    TOOL_OUT_MSG_MAX, WINDOW_SEC,
)
from .tools_gates import (
    OB_ALLOW, _bad_image_path, _group_target, _image_paths_in, _is_private,
    _private_hits, _texts_in, read_scope_param, safe_int, same_session, session_of,
)
from .tools_recall import (
    _cmd_mid, _cmd_text, _parse_recall_ids, _why_no_target,
    classify_recall_scope, collect_recall_candidates, execute_recheck,
    judge_recall, ledger_claim, ledger_record, model_recall_judge,
)

_SEND_ACTS = frozenset({
    "send_private_msg", "send_group_msg", "send_msg",
    "send_private_forward_msg", "send_group_forward_msg", "send_forward_msg",
})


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
        # 2026-12-02(Gemini 4 Neon): 跳过纯空白分段，防止 OneBot {"type":"text","text":""} 触发 outgoing_text 误拒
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
    """读回的原消息是否属于当前会话：类型与对端 id 都要对上，读不出一律 False。"""
    mt = str(m.get("message_type") or "")
    peer = str(m.get("group_id") or m.get("target_id") or "")
    want = "group" if kind == "group" else "private"
    return bool(mt) and bool(peer) and mt == want and peer == str(target)


def _is_mine(m) -> bool:
    """这条是不是本人发的；本人号或对方号读不出都算「不是」，堵死 0 与 0 相等即放行。"""
    bid = resolve_bot_id()
    try:
        uid = int((m.get("sender") or {}).get("user_id") or 0)
    except (TypeError, ValueError):
        return False
    return bid > 0 and uid > 0 and uid == bid


def _refresh_one(mid, win, kind, target):
    """执行前重读一条：重算年龄、重核本人与会话，顺手留住原文。返回 ((age,mid,text), 原因)。"""
    now = int(time.time())
    try:
        got = _call("/get_msg", {"message_id": int(mid)}, timeout=DEL_TIMEOUT)
    except Exception as e:
        exc("onebot_action._refresh_one.get_msg", e)
        return None, "读不到原消息：%s" % str(e)[:40]
    m = got.get("data") or {}
    if not _is_mine(m):
        return None, "已不是本人发的"
    if not _msg_in_session(m, kind, target):
        return None, "不属于本会话"
    try:
        age = now - int(m.get("time") or 0)
    except (TypeError, ValueError):
        return None, "时间戳读不出"
    if age > win:
        return None, "已超窗（龄%ds）" % age
    raw = m.get("raw_message") or m.get("message") or ""
    text = str(raw).replace("\n", " ").replace("\r", " ")[:40]
    return (age, mid, text), ""


async def _read_guard(act, payload, umo, event):
    """读接口/表情的会话绑定：参数级 → 消息级；无会话参数的媒体/转发读接口仅私聊放行，群聊一律拒绝。"""
    a = str(act or "")
    if not read_scope_param(a, payload, umo):
        warn("gate", rule="S4-read", action="reject_param", umo=umo, act=a)
        return "已拒绝（S4 读接口绑会话）：目标不属于当前会话。"
    if a not in ("get_msg", "set_msg_emoji_like", "get_forward_msg", "get_image", "get_record", "get_file"):
        return ""
    try:
        kind, target = _ctx(event)
    except ValueError as e:
        warn("gate", rule="S4-read", action="bad_ctx", umo=umo, act=a, err=str(e)[:80])
        return "已拒绝（S4 读接口绑会话）：无法识别当前会话（%s）。" % e
    if a in ("get_msg", "set_msg_emoji_like"):
        mid = payload.get("message_id")
        try:
            mid_i = int(mid)
        except (TypeError, ValueError):
            return "参数不合法：%s 需要整数 message_id" % a
        try:
            got = await asyncio.to_thread(_call, "/get_msg", {"message_id": mid_i}, timeout=DEL_TIMEOUT)
        except Exception as e:
            exc("onebot_action.read_guard.get_msg", e)
            return "已拒绝（S4 读接口读不到原消息）：%s" % e
        if not _msg_in_session(got.get("data") or {}, kind, target):
            warn("gate", rule="S4-read", action="reject_scope", umo=umo, act=a)
            return "已拒绝（S4 读接口绑会话）：这条消息不属于当前会话。"
        return ""
    # 无会话参数的 4 个读媒体/转发接口：仅私聊放行，群聊一律拒绝（不再拉 120 条历史做全量扫描）
    if kind != "friend":
        warn("gate", rule="S4-read", action="reject_group_media", umo=umo, act=a)
        return "已拒绝（S4 读接口绑会话）：%s 仅限私聊放行，群聊一律拒绝。" % a
    return ""


async def recall_messages(self, event: AstrMessageEvent,
                          group_id: str = "",
                          confirm: bool = False, by_id: str = "",
                          before_id: str = "", after_id: str = "") -> str:
    """撤回我自己刚发出去的消息（S11：本会话 + 窗口内 + 令之前 + 默认 dry-run）。"""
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
            return ("已拒绝（S11 只撤本会话）：当前会话是 %s %s，请求撤的是群 %s。"
                    "要撤哪个会话的消息，就在那个会话里说。" % (cur_kind, cur_target, gid))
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

    try:
        r = await asyncio.to_thread(_pull, kind, target, HIST_COUNT)
    except Exception as e:
        exc("recall_messages.pull", e, kind=kind)
        return "撤回失败：拉不到消息历史（%s）" % e

    msgs = (r.get("data") or {}).get("messages", []) or []
    now = int(time.time())
    cmd_mid = _cmd_mid(event)
    cmd_idx = None
    for k, m in enumerate(msgs):
        if cmd_mid and str(m.get("message_id")) == str(cmd_mid):
            cmd_idx = k
            break
    if cmd_idx is None:
        warn("tool", name="recall.messages", ok=0, err="no_cmd_anchor", umo=umo)
        return ("这条我撤不掉：历史里定位不到这条撤回令（令 id=%s）。"
                "撤回必须有令的位置，不准从末尾猜。" % (cmd_mid or "空"))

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
            if not _is_mine(m):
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
            k = pos.get(str(safe_int(after_id, 0, lo=0, hi=ID_MAX)))
            if k is None:
                return "这条我撤不掉：after_id 锚点不在令之前的历史里。"
            lo = k + 1
        if before_id:
            k = pos.get(str(safe_int(before_id, 0, lo=0, hi=ID_MAX)))
            if k is None:
                return "这条我撤不掉：before_id 锚点不在令之前的历史里。"
            hi = k
        if lo > hi:
            return "这条我撤不掉：两个锚点之间没有消息。"
        for m in prior[lo:hi]:
            if not _is_mine(m):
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
        cands, _skip = collect_recall_candidates(msgs, cmd_mid, now, win, resolve_bot_id(), RECALL_CAND_MAX)
        if not cands:
            return "这条我撤不掉：" + _why_no_target(_skip, win)
        _scope = classify_recall_scope(_cmd_text(event))
        if _scope == "not_recall":
            return "这句不算撤回令（带否定词），我没动。要撤请说「这几条都撤」或给 id。"
        if _scope == "single":
            _newest = cands[-1]
            info("tool", name="recall.judge", scope=_scope, ids=[_newest["id"]],
                 reason="rule:single_newest", conf=1.0)
            _ok, _rej = execute_recheck([_newest["id"]], cands, win)
            if not _ok:
                return ("这条我撤不掉：最新一条 %s 过不了执行前复检（%s）。"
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
            if _age <= win and _is_mine(_m):
                _after_bot += 1
        if _after_bot:
            _extra += "；令后还有 %d 条我方消息在窗口内（硬边界不撤，要撤请点名 id）" % _after_bot
        if todo:
            _idset = set(str(x[1]) for x in todo)
            _pos = [k for k, _m in enumerate(msgs) if str(_m.get("message_id")) in _idset]
            if _pos:
                _span = msgs[min(_pos):max(_pos) + 1]
                _gaps = sum(1 for _m in _span
                            if not _is_mine(_m)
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
                        % (len(missing), HIST_COUNT, "、".join(str(x) for x in missing[:6])))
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

    if self._gate("recall_scope") and not confirm:
        info("gate", rule="S11", hits=len(todo), action="dry_run", umo=umo)
        shown = "、".join("id=%s(龄%ss)" % (x[1], x[0]) for x in todo[:8])
        return ("dry-run（S11）：将撤 %d 条 —— %s%s。确认无误再调一次 confirm=true。"
                % (len(todo), shown, "…" if len(todo) > 8 else "")) + _bad_note + _extra

    _refresh_rej = []
    refreshed = []
    for k in range(0, len(todo), BATCH):
        got = await asyncio.gather(*[asyncio.to_thread(_refresh_one, it[1], win, kind, target)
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
        return "这条令已撤过或正在撤（记账去重，未再发 delete_msg）：跳过 %d 条。" % _dup_n

    def _one(item):
        """撤一条；NTEvent 超时是偶发，重试 2 次（间隔 350ms）。"""
        age, mid = item[0], item[1]
        last = ""
        for attempt in range(SEND_RETRY_MAX):
            try:
                res = _call("/delete_msg", {"message_id": int(mid)}, timeout=DEL_TIMEOUT)
                if str(res.get("status") or "").lower() == "ok" and int(res.get("retcode") or 0) == 0:
                    return (mid, age, True, "", attempt)
                last = str(res.get("message") or res.get("err") or "status!=ok")[:60]
            except Exception as e:
                # 可吞:错误已记进 last，随返回值交给调用方
                last = "%s: %s" % (type(e).__name__, str(e)[:50])
            if attempt < SEND_RETRY_MAX - 1:
                time.sleep(SEND_RETRY_SLEEP)
        return (mid, age, False, last, SEND_RETRY_MAX)

    t0 = time.time()
    results = []
    for k in range(0, len(todo), BATCH):
        got = await asyncio.gather(*[asyncio.to_thread(_one, it)
                                     for it in todo[k:k + BATCH]])
        results.extend(got)
        if time.time() - t0 > DEL_BUDGET and k + BATCH < len(todo):
            break

    _text_by_mid = {str(_x[1]): str(_x[2] or "") for _x in todo}
    # 2026-12-07(Gemini 4 Neon): 统一使用 UTC+8 北京时间
    _at_iso = now_bj().isoformat(timespec="seconds")
    for _mid_r, _age_r, _ok_r, _why_r, _att_r in results:
        await asyncio.to_thread(ledger_record, _cmid_led, _mid_r, _ok_r,
                                text=_text_by_mid.get(str(_mid_r), ""), at_iso=_at_iso, umo=umo)
    unrun = todo[len(results):]
    for _u in unrun:
        await asyncio.to_thread(ledger_record, _cmid_led, _u[1], False,
                                text=_text_by_mid.get(str(_u[1]), ""), at_iso=_at_iso, umo=umo)

    ok_n = sum(1 for x in results if x[2])
    bad = [x for x in results if not x[2]]
    retried = sum(1 for x in results if x[2] and x[4] > 0)
    detail = "；".join("id=%s 龄%ss 重试2次仍失败：%s" % (x[0], x[1], x[3]) for x in bad)[:300]
    info("tool", name="recall_messages", ok=0 if (bad or unrun) else 1,
         ms=int((time.time() - t0) * 1000), err=detail[:120])
    msg = ("撤回完成：成功 %d 条（其中 %d 条靠重试补上），失败 %d 条"
           "／本次执行 %d 条（预算未执行 %d 条），记账跳过 %d 条，超窗跳过 %d 条，非本人 %d 条，耗时 %.1fs"
           % (ok_n, retried, len(bad), len(results), len(unrun), _dup_n, expired, not_mine, time.time() - t0))
    shown = "、".join("id=%s(龄%ss)" % (x[1], x[0]) for x in todo[:8])
    msg += "\n本次目标：" + shown + ("…" if len(todo) > 8 else "")
    if unrun:
        msg += "\n因超预算未执行 %d 条（已释放认领锁，可重试）：%s" % (
            len(unrun), "、".join("id=%s" % x[1] for x in unrun[:8]) + ("…" if len(unrun) > 8 else ""))
    if missing:
        msg += "\n找不到（不在最近 %d 条里）：%s" % (HIST_COUNT, "、".join(str(x) for x in missing[:6]))
    if _bad_note:
        msg += "\n" + _bad_note
    if detail:
        msg += "\n失败明细：" + detail
    if _refresh_rej:
        msg += "\n执行前复检拦下：" + "；".join(_refresh_rej[:6])
    if _extra:
        msg += "\n" + _extra.lstrip("；")
    return msg


async def onebot_action(self, event: AstrMessageEvent,
                        action: str, params: str = "{}") -> str:
    """直接调 NapCat 的 OneBot 动作（OB_ALLOW 白名单 + S4-D1/S4-read/S8/S10/S11' 闸）。"""
    act = ("" if action is None else str(action)).strip().lstrip("/")
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    if not act or not re.match(r"^[A-Za-z0-9_.]{1,64}$", act):
        return "参数不合法：action 只能是动作名（字母数字下划线），如 get_group_list"
    if act not in OB_ALLOW:
        warn("tool", name="onebot_action", ok=0, ms=0, err="not_allowlisted:" + act[:32])
        return ("已拒绝：%s 不在白名单内（默认拒）。可用的只有读类与发消息类动作；"
                "撤消息用 recall_messages，群管动作不允许由模型触发。" % act)
    raw = ("" if params is None else str(params)).strip() or "{}"
    try:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("params 必须是 JSON 对象")
    except Exception as e:
        # 可吞:错误已并入返回给模型的失败明细
        return "参数不合法：params 解析失败（%s）" % e

    _denied = await _read_guard(act, payload, umo, event)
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
            return ("已拒发（S8 私域词表）：这条命中了 %s。群里只说公域内容；"
                    "带称呼、身体/亲密细节、状态数值的话请私聊说。" % why)

    if self._gate("image_dir"):
        bad = [(p, why) for p, why in ((p, _bad_image_path(p))
                                       for p in _image_paths_in(payload)) if why]
        if bad:
            detail = "；".join("%s → %s" % (p[:80], why) for p, why in bad)
            warn("gate", rule="S10", hits=detail[:160], action="reject", umo=umo)
            return ("已拒发（S10 发图限目录）：%s。图只许放在 %s 下，按文件名取。"
                    % (detail, ARTWORKS_ROOT))

    if act == "delete_msg" and self._gate("recall_scope"):
        mid = payload.get("message_id")
        try:
            mid_i = int(mid)
        except (TypeError, ValueError):
            warn("tool", where="delete_msg", etype="bad_message_id")
            return "参数不合法：delete_msg 需要整数 message_id"
        try:
            got = await asyncio.to_thread(_call, "/get_msg", {"message_id": mid_i}, timeout=DEL_TIMEOUT)
        except Exception as e:
            exc("onebot_action.get_msg", e)
            return ("已拒绝（S11' 读不到原消息）：%s。撤之前要能读到这条；"
                    "读不到常见原因是 NapCat 重启后内存缓存丢了。" % e)
        m = got.get("data") or {}
        if not _is_mine(m):
            warn("gate", rule="S11'", hits=mid_i, action="reject_not_mine", umo=umo)
            return "已拒绝（S11' 只撤自己发的）：这条不是你发的。"
        try:
            age = int(time.time()) - int(m.get("time") or 0)
        except (TypeError, ValueError):
            warn("gate", rule="S11'", hits=mid_i, action="bad_time", umo=umo)
            return "已拒绝（S11' 读不出时间戳）：这条缺 time 字段或不是整数，判不了 2 分钟窗口。"
        _win = self._recall_window(umo)
        if age > _win:
            warn("gate", rule="S11'", hits=mid_i, action="reject_expired", umo=umo)
            return "已拒绝（S11' 超窗）：这条已发出 %ds，当前窗口限 %ds 内。" % (age, _win)
        try:
            cur_kind, cur_target = _ctx(event)
        except ValueError as e:
            warn("gate", rule="S11'", hits=mid_i, action="bad_ctx", umo=umo)
            return "已拒绝（S11' 只撤本会话）：无法识别当前会话（%s）。" % e
        # 2026-12-02(Gemini 4 Neon): 复用 _msg_in_session 替代重复会话比对
        if not _msg_in_session(m, cur_kind, cur_target):
            mt = str(m.get("message_type") or "")
            peer = str(m.get("group_id") or m.get("target_id") or "")
            warn("gate", rule="S11'", hits=mid_i, action="reject_scope", umo=umo)
            return "已拒绝（S11' 只撤本会话）：这条属于 %s %s，当前是 %s %s。" % (mt, peer, cur_kind, cur_target)

    if act in _SEND_ACTS:
        if not same_session(umo, act, payload):
            warn("gate", rule="S4-D1", action="reject_cross_session", umo=umo, act=act)
            return ("已拒绝（S4 D1 跨会话）：当前会话 %r，目标 %r 不属于它，未发送。"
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
        try:
            _mid = await asyncio.to_thread(napcat_send, _priv_uid, payload.get("message"), umo=umo)
        except Exception as e:
            warn("tool", name="send_private_msg", ok=0, err=str(e)[:120])
            return "发送失败：%s" % e
        _arch_txt = last_napcat_sent_text(_mid) or _visible_text(payload)
        # 2026-12-07(Gemini 4 Neon): archive_direct 放线程池执行，避免阻塞事件循环
        await asyncio.to_thread(_archive_tool_send, umo, _arch_txt, _mid, "ab-tools-direct")
        info("tool", name="send_private_msg", ok=1, message_id=_mid)
        return "已发送（私聊 user_id=%s，message_id=%s）" % (_priv_uid, _mid)

    t0 = time.perf_counter()
    try:
        res = await asyncio.to_thread(_call, "/" + act, payload, ONEBOT_CALL_TIMEOUT)
    except Exception as e:
        warn("tool", name="onebot_action", ok=0,
             ms=int((time.perf_counter() - t0) * 1000),
             err="%s:%s" % (type(e).__name__, str(e)[:80]))
        return "调用失败：%s（%s: %s）" % (act, type(e).__name__, e)
    _ms = int((time.perf_counter() - t0) * 1000)
    if str(res.get("status") or "").lower() == "ok" and int(res.get("retcode") or 0) == 0:
        info("tool", name="onebot_action", ok=1, ms=_ms, err="")
        if act in _SEND_ACTS:
            _mid = (res.get("data") or {}).get("message_id")
            # 2026-12-07(Gemini 4 Neon): archive_direct 放线程池执行，避免阻塞事件循环
            await asyncio.to_thread(
                _archive_tool_send, umo, _guarded_text or _visible_text(payload), _mid,
                "ab-tools-onebot",
            )
    else:
        warn("tool", name="onebot_action", ok=0, ms=_ms,
             err=str(res.get("retcode") or res.get("message") or "status!=ok")[:80])
    out = json.dumps(res, ensure_ascii=False)
    return out[:TOOL_OUT_MSG_MAX] + ("…（已截断）" if len(out) > TOOL_OUT_MSG_MAX else "")
