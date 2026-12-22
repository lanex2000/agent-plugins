# core_intent.py —— 入站私聊语境与意图轻分类器（deepseek-chat JSON）
# 做什么:替代亲密/去留正则词表，单次小请求同时判 phase(intimate|afterglow|off)、move(away|return|none)、role(dom|default)
# 入口:classify_and_apply(event, context)
# 判据:python3 -m compileall -q astr-core 通过；云端 CI(scope=ab) 绿；私聊入站实测切换 phase 与 move 无正则误杀
# 踩过:正则永远追不上含蓄推进(如「你来呗」「交给她发挥」「关灯我不动」)和动补误伤(如「话放出去了」「接着忙你的」)
# 依赖:abnet(ahttp_post)、abshared(env_or_winreg)、core_const(is_private_safe)、core_intimate(apply_classified/phase/sess_key)、pluginlog
# 被谁用:astr-core/main.py(on_msg priority=10)；产出 event._ab_intent_move 供 astr-pulse/main.py(_on_msg) 直接消费
# 不许做:不对群聊/命令/自身回显发请求；失败或超时绝不拦主回复，保持原 phase 与 move=none

import json

from .abnet import ahttp_post
from .abshared import env_or_winreg
from .core_const import is_private_safe
from .core_intimate import apply_classified, phase as get_phase, sess_key
from .pluginlog import info, warn

# === 模型与提示词 ===
_DS_URL = "https://api.deepseek.com/chat/completions"
_DS_MODEL = "deepseek-chat"
_TIMEOUT_S = 4.0
_MAX_HIST_MSGS = 6
_MSG_CLIP = 120
_USER_CLIP = 300

_SYS_PROMPT = (
    '你是私聊语境与意图分类器，只输出严格 JSON：'
    '{"phase":"intimate|afterglow|off","move":"away|return|none","role":"dom|default"}。\n'
    "规则：\n"
    "1. phase（结合 cur_phase 与最近对话判断当前整体所处阶段）：\n"
    '   - "intimate"：双方正在或明确要进入亲密、暧昧、身体接触或主导交付场景'
    '（包含含蓄说法，如“你来呗”“交给她发挥”“关灯”“我不动”“先推下去”“凑近”“摩擦”“想不想”等）；'
    '若 cur_phase 已是 intimate 且对方仍在回应、推进、调侃、配合或短暂沉默（如“...”“嗯”），保持 intimate。\n'
    '   - "afterglow"：刚从 intimate 收尾，转入温存、缓口气、收拾或余韵。\n'
    '   - "off"：普通日常闲聊、吃饭做饭、干活、查报错/改代码/跑脚本/重启后端，或纯睡眠道别（“关灯睡觉/晚安”，无暧昧氛围）。\n'
    "2. role：仅当 phase=intimate 且用户明确要求对方主导/管教/当主人/当m时为 \"dom\"，其余一律 \"default\"。\n"
    "3. move（只判断“用户自己”此刻的去留动作）：\n"
    '   - "away"：用户自己明确要去忙、出门、开会、洗澡、睡觉（希望暂停主动打扰）。'
    '指向对方（如“你接着忙你的”“你先睡吧”）、动补或比喻（如“话放出去了”“消息发出去了”）、问句、或聊过去（如“昨天出去了”）一律为 "none"。\n'
    '   - "return"：用户自己明确回来了、到家了、忙完了、洗完了、睡醒了。\n'
    '   - "none"：其他一切情况。'
)

_VALID_PHASES = ("intimate", "afterglow", "off")
_VALID_MOVES = ("away", "return", "none")
_VALID_ROLES = ("dom", "default")


# === 上下文提取与解析 ===
async def _recent_snippet(context, umo: str) -> str:
    """只读最近几条对话（解析 Conversation.history JSON），失败返回空串。"""
    try:
        cm = getattr(context, "conversation_manager", None)
        if not cm or not umo:
            return ""
        cid = await cm.get_curr_conversation_id(umo)
        if not cid:
            return ""
        conv = await cm.get_conversation(umo, cid)
        raw_hist = getattr(conv, "history", None)
        if isinstance(raw_hist, str) and raw_hist.strip():
            hist = json.loads(raw_hist)
        elif isinstance(raw_hist, list):
            hist = raw_hist
        else:
            legacy = getattr(conv, "content", None)
            hist = legacy if isinstance(legacy, list) else []
        if not isinstance(hist, list):
            return ""
    except Exception:  # noqa: BLE001
        return ""
    lines = []
    for m in hist[-_MAX_HIST_MSGS:]:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role not in ("user", "assistant"):
            continue
        body = m.get("content")
        if isinstance(body, str):
            txt = body
        elif isinstance(body, list):
            txt = "".join(
                p.get("text", "") for p in body
                if isinstance(p, dict) and p.get("type") == "text"
            )
        else:
            txt = ""
        txt = " ".join(txt.split())[:_MSG_CLIP]
        if txt:
            lines.append(("用户" if role == "user" else "烟青") + "：" + txt)
    return "\n".join(lines)


def _parse_verdict(raw_text: str):
    """宽容提取 JSON 判定；缺字段或非法值回 None。"""
    txt = str(raw_text or "").strip()
    if not txt:
        return None
    if txt.startswith("```"):
        txt = txt.strip("`").strip()
        if txt.lower().startswith("json"):
            txt = txt[4:].strip()
    try:
        obj = json.loads(txt)
    except ValueError:
        l = txt.find("{")
        r = txt.rfind("}")
        if l < 0 or r <= l:
            return None
        try:
            obj = json.loads(txt[l : r + 1])
        except ValueError:
            return None
    if not isinstance(obj, dict):
        return None
    ph = str(obj.get("phase") or "").strip().lower()
    mv = str(obj.get("move") or "none").strip().lower()
    rl = str(obj.get("role") or "default").strip().lower()
    if ph not in _VALID_PHASES:
        return None
    if mv not in _VALID_MOVES:
        mv = "none"
    if rl not in _VALID_ROLES:
        rl = "default"
    return ph, mv, rl


# === 主入口 ===
async def classify_and_apply(event, context):
    """入站私聊单次轻分类：更新 core_intimate 状态并挂 event._ab_intent_move。"""
    setattr(event, "_ab_intent_move", "none")
    if not is_private_safe(event):
        return None
    sid = str(getattr(event, "get_sender_id", lambda: "")() or "")
    bid = str(getattr(event, "get_self_id", lambda: "")() or "")
    if sid and bid and sid == bid:
        return None
    text = str(getattr(event, "message_str", "") or "").strip()
    if not text or text.startswith("/"):
        return None
    key = sess_key(event)
    if bid and key.rsplit(":", 1)[-1] == bid:
        return None

    api_key = (env_or_winreg("DEEPSEEK_API_KEY") or "").strip()
    if not api_key:
        warn("intent_clf", why="missing DEEPSEEK_API_KEY")
        return None

    cur_phase = get_phase(key)
    recent = await _recent_snippet(context, key)
    user_parts = [f"cur_phase={cur_phase}"]
    if recent:
        user_parts.append("最近对话：\n" + recent)
    user_parts.append("最新用户消息：" + text[:_USER_CLIP])

    payload = {
        "model": _DS_MODEL,
        "temperature": 0,
        "max_tokens": 48,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": _SYS_PROMPT},
            {"role": "user", "content": "\n".join(user_parts)},
        ],
    }
    headers = {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + api_key,
    }
    try:
        status, body, _ = await ahttp_post(
            _DS_URL,
            json_body=payload,
            headers=headers,
            timeout=_TIMEOUT_S,
            retry_read=False,
            breaker_key="intent_clf",
        )
    except Exception as e:  # noqa: BLE001
        warn("intent_clf", where="http", err=type(e).__name__)
        return None
    if status < 200 or status >= 300 or not body:
        warn("intent_clf", where="status", code=status)
        return None
    try:
        data = json.loads(body.decode("utf-8", "replace"))
        content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    except (ValueError, KeyError, IndexError, TypeError) as e:
        warn("intent_clf", where="decode", err=type(e).__name__)
        return None

    verdict = _parse_verdict(content)
    if verdict is None:
        warn("intent_clf", where="parse", raw=str(content)[:60])
        return None

    new_phase, move, new_role = verdict
    old_phase = apply_classified(key, new_phase, new_role)
    setattr(event, "_ab_intent_move", move)
    if old_phase != new_phase or move != "none":
        info("intent_clf", prev=old_phase, phase=new_phase, move=move, role=new_role)
    return {"phase": new_phase, "move": move, "role": new_role}
