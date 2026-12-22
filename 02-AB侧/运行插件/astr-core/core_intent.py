# core_intent.py —— 入站私聊语境与意图轻分类器（deepseek-chat JSON）
# 做什么:替代亲密/去留/情绪态度正则词表，单次小请求同时判 phase(intimate|afterglow|off)、move(away|return|none)、role(dom|default)、tone(标签数组)
# 入口:classify_and_apply(event, context)
# 判据:python3 -m compileall -q astr-core 通过；云端 CI(scope=ab) 绿；私聊入站实测切换 phase/move/tone 无正则误杀
# 变更:2026-12-22(Gemini 4 Neon): 扩充单次 JSON 返回 tone 字段并透传 event._ab_intent_tone，接管 astr-pulse 8 条情绪/态度正则
# 踩过:正则永远追不上含蓄推进(如「你来呗」「交给她发挥」「关灯我不动」)、动补误伤(如「话放出去了」)及反讽玩笑(如「不想理你了，哈哈」)
# 依赖:abnet(ahttp_post)、abshared(env_or_winreg)、core_const(is_private_safe)、core_intimate(apply_classified/phase/sess_key)、pluginlog
# 被谁用:astr-core/main.py(on_msg priority=10)；产出 event._ab_intent_move 与 event._ab_intent_tone 供 astr-pulse/main.py(_on_msg) 直接消费
# 不许做:不对群聊/命令/自身回显发请求；失败或超时绝不拦主回复，保持原 phase、move=none、tone=("neutral",)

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
    '{"phase":"intimate|afterglow|off","move":"away|return|none","role":"dom|default",'
    '"tone":["warm|praise|coax|distress|joke|cold_filler|cold_reject|neutral"]}\n'
    "规则：\n"
    "1. phase（结合 cur_phase 与最近对话判断当前整体所处阶段）：\n"
    '   - "intimate"：双方正在或明确要进入亲密、暧昧、身体接触或主导交付场景'
    '（包含含蓄说法，如“你来呗”“交给她发挥”“关灯”“我不动”“先推下去”“凑近”“摩擦”“想不想”等）；'
    '若 cur_phase 已是 intimate 且对方仍在回应、推进、调侃、配合或短暂沉默（如“...”“嗯”），保持 intimate\n'
    '   - "afterglow"：刚从 intimate 收尾，转入温存、缓口气、收拾或余韵\n'
    '   - "off"：普通日常闲聊、吃饭做饭、干活、查报错/改代码/跑脚本/重启后端，或纯睡眠道别（“关灯睡觉/晚安”，无暧昧氛围）；以及冷拒/退场/收口（“行了/不用了/不需要/别管了/你自己待着/留什么灯/关门”），即使 cur_phase=intimate 也必须切 "off"\n'
    '2. role：仅当 phase=intimate 且用户明确要求对方主导/管教/当主人/当m时为 "dom"，其余一律 "default"\n'
    "3. move（只判断“用户自己”此刻的去留动作）：\n"
    '   - "away"：用户自己明确要去忙、出门、开会、洗澡、睡觉、回房间/自己待着/各自睡（希望暂停主动打扰）；'
    '指向对方（如“你接着忙你的”“你先睡吧”）、动补或比喻（如“话放出去了”“消息发出去了”）、问句或聊过去一律为 "none"\n'
    '   - "return"：用户自己明确回来了、到家了、忙完了、洗完了、睡醒了\n'
    '   - "none"：其他一切情况\n'
    '4. tone（判断用户本条消息的语气/态度，返回 1–3 个标签数组，无特殊情绪返回 ["neutral"]）：\n'
    '   - "warm"：亲昵、想念、靠近、求抱抱/亲亲/贴贴或带暧昧温度（排除“暖气/粘贴/抱怨/摸鱼”等字面假阳性）\n'
    '   - "praise"：肯定、夸奖、认可或道谢辛苦\n'
    '   - "coax"：哄人、道歉、安抚、主动缓和气氛（如“别气/我错了/抱抱”）\n'
    '   - "distress"：用户自己疲惫、委屈、难受、生病或烦躁（排除“不累/没委屈”等否定）\n'
    '   - "joke"：玩笑、反讽、调侃、逗弄（如“不想理你了，哈哈”“就这？”）；一旦带玩笑或反讽必须标 "joke"，不要单标 "cold_reject"/"cold_filler"\n'
    '   - "cold_filler"：纯冷淡敷衍应答（如单发“哦/呵呵/随便/无所谓/算了/懒得说”），积极短应答（“好的/哈哈/收到/ok”）算 "neutral"\n'
    '   - "cold_reject"：认真冷拒/赶人（如“别烦我/不想理你/滚/一边去”）；带玩笑或反讽时标 "joke" 而非 "cold_reject"\n'
    '   - "neutral"：普通陈述、提问、工作指令、积极短应答或以上均不命中'
)

_VALID_PHASES = ("intimate", "afterglow", "off")
_VALID_MOVES = ("away", "return", "none")
_VALID_ROLES = ("dom", "default")
_VALID_TONES = (
    "warm",
    "praise",
    "coax",
    "distress",
    "joke",
    "cold_filler",
    "cold_reject",
    "neutral",
)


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


def _norm_tones(raw) -> tuple[str, ...]:
    """宽容规整 tone 字段（支持单串或数组），去重保序，缺省回 ("neutral",)。"""
    if isinstance(raw, (list, tuple, set)):
        items = list(raw)
    elif isinstance(raw, str):
        items = [x for x in raw.replace("|", ",").split(",")]
    else:
        items = []
    out = []
    for x in items:
        t = str(x or "").strip().lower()
        if t in _VALID_TONES and t != "neutral" and t not in out:
            out.append(t)
            if len(out) >= 3:
                break
    return tuple(out) if out else ("neutral",)


def _parse_verdict(raw_text: str):
    """宽容提取 JSON 判定；缺关键 phase 字段或非法值回 None。"""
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
    tones = _norm_tones(obj.get("tone"))
    return ph, mv, rl, tones


# === 主入口 ===
async def classify_and_apply(event, context):
    """入站私聊单次轻分类：更新 core_intimate 状态并挂 event._ab_intent_move / _ab_intent_tone。"""
    setattr(event, "_ab_intent_move", "none")
    setattr(event, "_ab_intent_tone", ("neutral",))
    if not is_private_safe(event):
        return None
    sid = str(getattr(event, "get_sender_id", lambda: "")() or "")
    bid = str(getattr(event, "get_self_id", lambda: "")() or "")
    if sid and bid and sid == bid:
        return None
    text = str(getattr(event, "message_str", "") or "").strip()
    if not text or text.startswith("/"):
        return None
    if text in ("[图片]", "[表情]", "[语音]", "[视频]", "[文件]", "[非文本]"):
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
    user_parts.append("最新用户消息：" + text[-_USER_CLIP:])

    payload = {
        "model": _DS_MODEL,
        "temperature": 0,
        "max_tokens": 112,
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

    new_phase, move, new_role, tones = verdict
    old_phase = apply_classified(key, new_phase, new_role)
    setattr(event, "_ab_intent_move", move)
    setattr(event, "_ab_intent_tone", tones)
    if old_phase != new_phase or move != "none" or tones != ("neutral",):
        info(
            "intent_clf",
            prev=old_phase,
            phase=new_phase,
            move=move,
            role=new_role,
            tone=",".join(tones),
        )
    return {"phase": new_phase, "move": move, "role": new_role, "tone": list(tones)}
