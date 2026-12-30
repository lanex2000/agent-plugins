# pulse_hooks.py —— 三个框架钩子的实现体(T12:自main.py下沉)
# 做什么:check_state/inject_mood/scene_shape_on_reply 的函数体；main只留同名薄壳与装饰器
# 入口:check_state(pulse, event, mode)/inject_mood(pulse, event, req)/scene_shape_on_reply(pulse, event, response)
# 判据:python3 -m compileall -q astr-pulse；钩子顺序与两态分流行为一致
# 变更:2026-12-12(Gemini 4 Neon): 合并亲密/日常避让逻辑至 _rhythm_nudges；check_state/inject_mood 经 _run_db 串行读/写库
# 变更:2026-12-22(Gemini 4 Neon): 收窄 has_bie 排除非祈使词；复用 pulse_text_guards._strip_lead_action 去掉重复正则
# 变更:2026-12-26(Gemini 4 Neon): 抽单一 _consume_recall_note 统一主动回声消费(进入 intimate 清零旧回声)；亲密双括号改为单轮超标即刻避让；实施方案 A 移除 afterglow 特判分支
# 变更:2026-12-28: 记录用户叫停信号与场景道具命中，纳入 _rhythm_nudges 动态避让
# 变更:2026-12-29: 叫停避让提示改为只应一句或停住，不复述自己会怎么做
# 变更:2026-12-29: 主动回声改为按条记账，近 3 轮补同主题避让，reply 记录 topic_hits
# 变更:2026-12-29: 主动回声余量改落 pulse_state(recall_key/recall_left)，重启不复活旧账
# 变更:2026-12-30: 普通对话加动态勿重演台账(最近两轮助手原文)与内容推进规则，不再靠扩物象词表
# 踩过:首版把三行@filter装饰器一起带过来导致重复注册钩子；装饰器只留main
# 依赖:与main同源的包内导入；不import main避免环
# 被谁用:main.AstrPulse 的三个方法转调
# 不许做:不注册装饰器(注册在main)


import json
import os
import re

from astrbot.api.event import AstrMessageEvent

from .pulse_drives import (
    DEFAULTS,
    DRIVE_GROUPS,
    FATIGUE_SHORT,
)
from .pulse_rules import (
    CLOCK_GAP_MIN,
    MOOD_STYLES,
    topic_hits_of,
)
from .pulse_text import (
    _drive_band,
    _mood_of,
    _now,
    _parse,
    _scene,
    _window,
)
from .abshared import intimate_phase, last_time_tell_ts, push_turn
from .pulse_exports import publish_mood
from .pluginlog import exc
from .pulse_alert import note
from .pulse_watch import refresh_and_hint as _refresh_offline_hint
from .pulse_arbiter import _umo_is_group
from .pulse_compose import proactive_recall_note as _proactive_recall_note
from .pulse_text_guards import _strip_lead_action


# === 常量与正则规则 ===
_SELF_DRIVE_TABLE = (
    ("fatigue", FATIGUE_SHORT, "有点犯懒，拣重点说短点"),
    ("sulk", 58.0, "话少点，这轮不追问"),
    ("joy", 26.0, "可以多说两句，顺着话题展开，节奏轻快"),
)
_SELF_SHAPE_DEFAULT = "随她话长自然答，日常两三句，短问短答"
_LIGHT_WORK_RE = re.compile(
    r"报错|异常|Traceback|Error|Exception|KeyError|ValueError|帮我算|算一下|算下|怎么配|改一下代码|看下这段|翻译一下",
    re.I,
)


_LEAD_PUNCT_RE = re.compile(r"^[\s，。！？、；：…—～·\"'‘’“”《》〈〉【】〔〕「」『』()（）\[\].,!?;:\-~]+")
_BIE_IMPERATIVE_RE = re.compile(
    r"(?<![特分区告离个识送道判差类性级话])别(?![致人样处墅扭针名称院家离]|具一格|开生面|有洞天|出心裁|来无恙)[\u4e00-\u9fff]{1,4}"
)
_INTIMATE_PET_RE = re.compile(r"湿软|热软|指腹|往里送|那处|碾")
_USER_STOP_RE = re.compile(r"行了吧|算了|随便你|随便吧|别管了|安静一点|安静点|别吵|别念叨|别问了|别追问|别催|别做了|别弄了|不要(?:再)?(?:做|弄|动)了?|不合理|停手|停下|先停|够了|别说(?:了|什么)|别再说|不用再说|不用再提|不要再提|不要一直")
_PROP_RE = re.compile(r"松饼|薯条|汉堡|甜筒|咖啡|围巾|烤红薯|灶台|碗|面条|那碗面|这碗面|一碗面|吃面|煮面|面下|捞面|面吃完")
_ACT_POS_CN = {"lead": "句首", "mid": "句中", "tail": "句末"}


# === 身份与节奏辅助 ===
def is_master_sender(event) -> bool:
    """仅显式配置 AB_MASTER_ID 时校验发送者；未配置保持单主人零配置畅通。"""
    master = (os.environ.get("AB_MASTER_ID") or "").strip()
    if not master:
        return True
    sid = str(getattr(event, "get_sender_id", lambda: "")() or "").strip()
    return sid == master


def is_master_private(event) -> bool:
    """统一私聊判定：is_private_chat() 且排除 temp/group 会话，按需校验 AB_MASTER_ID。"""
    try:
        if not event.is_private_chat():
            return False
    except Exception as e:  # noqa: BLE001
        exc("is_private_chat", e)
        return False
    umo = getattr(event, "unified_msg_origin", None) or getattr(event, "session", None)
    if _umo_is_group(umo):
        return False
    return is_master_sender(event)


def _lead_char(text: str) -> str:
    """剥掉句首动作括号与标点后的首个字；剥空则返回空串。"""
    s = _strip_lead_action(text or "")
    s = _LEAD_PUNCT_RE.sub("", s)
    return s[0] if s else ""


def _shape_of(drives, *, late_night=False):
    """按表取长度/句式档：表序＝优先级，命中第一条即用，全不命中走默认；深夜跳过 joy 加速。"""
    for _k, _thr, _shape in _SELF_DRIVE_TABLE:
        if late_night and _k == "joy":
            continue
        if float(drives.get(_k, 0) or 0) >= _thr:
            return _shape
    return _SELF_SHAPE_DEFAULT


def _rhythm_nudges(recent_hist, *, intimate=False, user_text=""):
    """合并亲密/日常的连轮括号位置、连问与起手字避让逻辑。"""
    if not recent_hist:
        if _USER_STOP_RE.search(user_text or ""):
            return ["她刚叫停或已经不耐烦，这轮只顺着她的话应一句或停住，不复述自己会怎么做，也别再提上一轮的物件或提议"]
        return []
    b = recent_hist[-1]
    nudge = []
    if _USER_STOP_RE.search(user_text or "") or any(h.get("user_stop") for h in recent_hist[-3:]):
        nudge.append("她刚叫停或已经不耐烦，这轮只顺着她的话应一句或停住，不复述自己会怎么做，也别再提上一轮的物件或提议")
    if len(recent_hist) < 2:
        if intimate and int(b.get("parens", 0)) >= 2:
            nudge.append("上一轮写了多处动作括号，这轮直接纯台词说，不写括号")
        return nudge[:2]
    a = recent_hist[-2]
    pa = a.get("act_pos") or ("lead" if a.get("act_lead") else "none")
    pb = b.get("act_pos") or ("lead" if b.get("act_lead") else "none")
    if intimate and int(b.get("parens", 0)) >= 2:
        nudge.append("上一轮写了多处动作括号，这轮直接纯台词说，不写括号")
    elif pa != "none" and pa == pb:
        pos_cn = _ACT_POS_CN.get(pb, pb)
        nudge.append(
            ("连两轮动作括号都在%s，这轮直接纯台词说或换个位置" if intimate
             else "上两轮动作括号都在%s，这轮直接开口说话，或把动作换个位置") % pos_cn
        )
    elif len(recent_hist) >= 3 and all(int(x.get("parens", 0)) >= 1 for x in recent_hist[-3:]):
        nudge.append("连着三轮都有动作括号，这轮直接纯台词说，不写括号" if intimate
                     else "连着三轮都带动作括号，这轮直接纯台词说")
    if a.get("ask_end") and b.get("ask_end"):
        nudge.append("连两轮末尾发问，这轮直接把话说完收住" if intimate
                     else "上两轮都在末尾发问，这轮直接把话说完收住")
    if intimate:
        _int_cnt = {}
        for _h in recent_hist[-3:]:
            for _iw in (_h.get("int_pet_hits") or ()):
                _int_cnt[_iw] = _int_cnt.get(_iw, 0) + 1
        for _iw, _cn in _int_cnt.items():
            if _cn >= 2:
                nudge.append("近两轮重复用了「%s」，这轮换别的手法、手位或声息推进" % _iw)
                break
    if not intimate:
        l1_a, l1_b = str(a.get("lead1") or ""), str(b.get("lead1") or "")
        if l1_a and l1_a == l1_b:
            nudge.append("换个起手词，避免再用「%s」开头" % l1_b)
        if a.get("has_bie") and b.get("has_bie"):
            nudge.append("前两轮都带叮嘱口吻，这轮换陈述或轻打趣，不用祈使句")
        if a.get("has_jiu") and b.get("has_jiu"):
            nudge.append("这轮换个句式起头，不用复读动词加「就」的结构")
        if a.get("sit_tired") and b.get("sit_tired"):
            nudge.append("前两轮已提过坐着或犯乏，这轮换别的神态或反应，不再提坐着与乏")
        _pet_cnt = {}
        for _h in recent_hist[-4:]:
            for _pw in (_h.get("pet_hits") or ()):
                _pet_cnt[_pw] = _pet_cnt.get(_pw, 0) + 1
        for _pw, _cn in _pet_cnt.items():
            if _cn >= 2:
                nudge.append("近几轮重复用了「%s」，这轮换个说法" % _pw)
                break
    _prop_cnt = {}
    for _h in recent_hist[-3:]:
        for _pw in (_h.get("prop_hits") or ()):
            _prop_cnt[_pw] = _prop_cnt.get(_pw, 0) + 1
    for _pw, _cn in _prop_cnt.items():
        if _cn >= 2:
            nudge.append("近几轮重复用了「%s」，这轮换个动作或话题" % _pw)
            break
    _topic_cnt = {}
    for _h in recent_hist[-3:]:
        for _tw in (_h.get("topic_hits") or ()):
            _topic_cnt[_tw] = _topic_cnt.get(_tw, 0) + 1
    for _tw, _cn in _topic_cnt.items():
        if _cn >= 2:
            nudge.append("近几轮总绕着「%s」这个话题，这轮换个新由头或念头，别接着复述" % _tw)
            break
    return nudge[:3]


def _no_repeat_ledger(recent_hist):
    """把最近两轮助手回复原文做成勿重演台账，动作或物象复读靠模型自己认，不靠词表"""
    _texts = []
    for _h in (recent_hist or [])[-2:]:
        _t = " ".join(str(_h.get("text") or "").split())
        if _t:
            _texts.append(_t[:50])
    if not _texts:
        return ""
    return "【勿重演】最近两轮已写过（动作做完就收住，别原样或换词复述）：" + " / ".join(_texts)


# === 状态查询工具钩子 ===
async def check_state(self, event: AstrMessageEvent, mode: str = "feel"):
    """查自己此刻的状态。参数 mode：feel（默认）只答感受，full 给完整状态条；返回一段文本。"""
    try:
        if not is_master_private(event):
            return "状态查询只在私聊里用."

        def _read_state():
            _s = self._load() or {}
            _d = json.loads(_s.get("drives") or "{}") or {k: v["base"] for k, v in DEFAULTS.items()}
            _m, _h = self._mood_now(_d, _s)
            return _s, _d, _m, _h

        # 关停期 _run_db 返回 None 时优雅返回
        _res = await self._run_db(_read_state)
        if _res is None:
            return "状态库正在关闭，稍后再查."
        st, drives, mood, hint = _res
        publish_mood(mood, hint, str(st.get("mood_until") or ""), drives)
        _mode = str(mode or "feel").strip().lower()
        if _mode not in ("feel", "full"):
            _mode = "feel"
        if _mode == "feel":
            return self._state_feel(st, drives, mood, hint)
        groups = tuple((grp, tuple(k for k, _cn in items)) for grp, items in DRIVE_GROUPS)
        label = {k: cn for _grp, items in DRIVE_GROUPS for k, cn in items}
        bars = []
        for name, keys in groups:
            seg = "、".join(
                "%s%s" % (label.get(k, k), _drive_band(float(drives.get(k, 0) or 0), k))
                for k in keys if k in drives)
            if seg:
                bars.append("【%s】%s" % (name, seg))
        win = _window()
        used = int((self._quota(st) or {}).get(win, 0))
        lo, hi = self._quota_limits(st, win)
        quiet_h = 0.0
        at = _parse(st.get("last_user_msg") or "")
        if at:
            quiet_h = max(0.0, (_now() - at).total_seconds() / 3600.0)

        last_send = _parse(st.get("last_proactive_at") or "")
        _sent_gap = max(0.0, (_now() - last_send).total_seconds()) if last_send else None
        if _sent_gap is None:
            sent_ago = "还没主动发过"
        elif _sent_gap < 3600:
            sent_ago = "不久前"
        elif _sent_gap < 6 * 3600:
            sent_ago = "有一阵了"
        else:
            sent_ago = "很久了"
        if used >= hi:
            quota_word = "这个时段的话已经说够了"
        elif hi - used <= 1:
            quota_word = "还能再说一句"
        else:
            quota_word = "还有余量"
        if used < lo:
            quota_word += "，但还没说满"
        if quiet_h < 0.5:
            quiet_word = "刚聊过"
        elif quiet_h < 2:
            quiet_word = "聊过一会儿"
        elif quiet_h < 6:
            quiet_word = "安静了一阵"
        else:
            quiet_word = "很久没说话"
        lines = [
            "【此刻状态】" + "  ".join(bars),
            "【心情】%s——%s" % (mood, hint),
            "【档位】%s" % (self._last_tier or "daily"),
            "【配额】%s：%s｜%s" % (win, quota_word, quiet_word),
            "【上次主动】" + sent_ago + ("｜已被接住" if st.get("last_proactive_replied") else "｜还没被接"),
        ]
        return "\n".join(lines)
    except Exception as e:  # noqa: BLE001
        exc("check_state", e)
        return "状态条这会儿读不出来（内部错：%s）" % type(e).__name__


async def _mark_recall_exhausted(self, st, umo_cur: str) -> None:
    """进入亲密段时清空当前主动消息回声余量，防止收尾后翻出几小时前的旧主动闲聊"""
    _pro_at = str((st or {}).get("last_proactive_at") or "")
    if _pro_at:
        await self._run_db(self.save_fields, st, recall_key=_pro_at, recall_left=0)
    _act_map = getattr(self, "_recall_active_turn", None)
    if isinstance(_act_map, dict):
        _act_map.pop(umo_cur, None)


async def _consume_recall_note(self, st, umo_cur: str, *, is_task: bool = False) -> str:
    """统一日常的主动回声消费管道：按单条消息时刻记账并落 DB，最多提醒 2 轮且随回复扣减，新消息不复活旧账。"""
    if is_task:
        return ""
    _pro_at = str((st or {}).get("last_proactive_at") or "")
    if not _pro_at:
        return ""
    _replied = int((st or {}).get("last_proactive_replied") or 0)
    _saved_key = str((st or {}).get("recall_key") or "")
    if _saved_key != _pro_at:
        _left = 2
        await self._run_db(self.save_fields, st, recall_key=_pro_at, recall_left=_left)
    else:
        _left = int((st or {}).get("recall_left") or 0)
    if _left < 0 or (_replied == 1 and _left <= 0):
        return ""
    _rcl = _proactive_recall_note(st)
    if _rcl:
        _act_map = getattr(self, "_recall_active_turn", None)
        if not isinstance(_act_map, dict):
            _act_map = {}
            self._recall_active_turn = _act_map
        _act_map.pop(umo_cur, None)
        _act_map[umo_cur] = _pro_at
        if len(_act_map) > 64:
            _act_map.pop(next(iter(_act_map)), None)
    return _rcl


# === 情绪注入钩子 ===
async def inject_mood(self, event: AstrMessageEvent, req) -> None:
    """【此刻】＋四组状态＋心情与做法；不只决定说不说，也决定怎么说。"""
    _sys_p = str(getattr(req, "system_prompt", "") or "")
    _usr_p = str(getattr(req, "prompt", "") or "")
    if "【此刻】" in _sys_p or "【此刻】" in _usr_p or "【本轮节奏避让】" in _usr_p:
        return
    if not is_master_private(event):
        return
    try:
        st = await self._run_db(self._load)
    except Exception as e:  # noqa: BLE001
        exc("inject_mood.load", e)
        return
    if not st or not st.get("enabled"):
        return
    drives = json.loads(st.get("drives") or "{}")
    if not drives:
        return
    _umo_cur = str(getattr(event, "unified_msg_origin", "") or "")
    _usr_raw = str(getattr(event, "message_str", "") or "")
    _phase = intimate_phase(_umo_cur)
    _recent_hist = self._reply_shapes.get(_umo_cur) or []
    _led_hist = _recent_hist
    if not _led_hist:
        try:
            _chat_tail = await self._recent_chat(6)
            _led_hist = [{"text": _t} for _r, _t in (_chat_tail or []) if _r == "assistant" and _t]
        except Exception as e:  # noqa: BLE001
            exc("inject_mood.ledger", e)
            _led_hist = []
    if _phase == "intimate":
        _int_parts = []
        _int_nudge = _rhythm_nudges(_recent_hist, intimate=True, user_text=_usr_raw)
        if _int_nudge:
            _int_parts.append("【本轮节奏避让】" + "；".join(_int_nudge))
        _int_led = _no_repeat_ledger(_led_hist)
        if _int_led:
            _int_parts.append(_int_led)
        await _mark_recall_exhausted(self, st, _umo_cur)
        if _int_parts:
            try:
                push_turn(req, "\n".join(_int_parts), umo=_umo_cur)
            except Exception as e:  # noqa: BLE001
                exc("inject_mood.push", e)
        return

    g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
    _hi_items, _mid_items = [], []
    for _grp, items in DRIVE_GROUPS:
        for k, name in items:
            _bd = _drive_band(g(k), k)
            if _bd == "高":
                _hi_items.append("明显" + name)
            elif _bd == "中":
                _mid_items.append("略带" + name)
    _feel_line = ("体感：" + "，".join((_hi_items + _mid_items)[:5])) if (_hi_items or _mid_items) else ""
    _is_task = ("【条件口径】" in _sys_p) or ("【条件口径】" in _usr_p) or bool(_LIGHT_WORK_RE.search(_usr_raw))
    try:
        if _is_task:
            mood, hints = _mood_of(drives)
        else:
            # 关停期 _run_db 返回 None 时跳过心情注入
            _mood_res = await self._run_db(self._mood_now, drives, st)
            if _mood_res is None:
                return
            mood, hints = _mood_res
            publish_mood(mood, hints, str(st.get("mood_until") or ""), drives)
    except Exception as e:  # noqa: BLE001
        exc("inject_mood.mood", e)
        return
    _now_dt = _now()
    _late_night = (0 <= _now_dt.hour < 5)

    if _is_task:
        style = "先给清晰结论或必要确认，语气自然克制"
        shape = "按【条件口径】完整答清，不被疲劳或委屈档截短"
    else:
        _emp_until = _parse(st.get("empathy_until") or "")
        if _emp_until and _now_dt < _emp_until:
            style = "先共情接住她的情绪，语气放软放沉"
            shape = "二到三句，顺着她的难处宽慰，不提自己累或闷"
        else:
            shape = _shape_of(drives, late_night=_late_night)
            _safe_styles = [
                str(x).replace("\n", "，").strip()
                for x in (MOOD_STYLES.get(mood) or ["照常说话"])
                if str(x).strip()
            ] or ["顺着她的话自然接，带半句自己的看法或判断"]
            _idx_map = getattr(self, "_style_turn_idx", None)
            if not isinstance(_idx_map, dict):
                _idx_map = {}
                self._style_turn_idx = _idx_map
            _sidx = int(_idx_map.get(_umo_cur, -1)) + 1
            _idx_map.pop(_umo_cur, None)
            _idx_map[_umo_cur] = _sidx
            if len(_idx_map) > 64:
                _idx_map.pop(next(iter(_idx_map)), None)
            style = _safe_styles[_sidx % len(_safe_styles)]
            _nudge = _rhythm_nudges(_recent_hist, intimate=False, user_text=_usr_raw)
            if _nudge:
                shape = shape + "；" + "；".join(_nudge)
            if _late_night:
                shape = shape + "；深夜安静，声线放轻放慢，不端白天精神头"

    _lc = _parse(st.get("last_clock_at") or "")
    _lc_ts = _lc.timestamp() if _lc else 0.0
    _sh_ts = float(last_time_tell_ts(_umo_cur) or 0.0)
    _last_clock_ts = max(_lc_ts, _sh_ts)
    _gap_min = max(0.0, (_now_dt.timestamp() - _last_clock_ts) / 60.0) if _last_clock_ts > 0 else 9999.0
    if _gap_min < CLOCK_GAP_MIN:
        _clock_rule = "时间：刚提过(约 %.0f 分钟前)，这轮不提任何时间点、不说几点或天亮天黑" % (max(30, int(_gap_min // 30) * 30))
    else:
        _clock_rule = ""

    _rcl = await _consume_recall_note(self, st, _umo_cur, is_task=_is_task)

    _talk_rule = "接话：接住她的意思或情绪往前顺半步，不复读她刚用过的动词当起手，字面短时先顺感觉搭话不硬编剧情"
    if not _is_task:
        _talk_rule += "；动作做完就收住，不复述已写过的动作或物象，这轮至少带一个新信息（答话/决定/感受/反问），不复述她刚用过的词"
    if _rcl:
        _talk_rule += "(下方〔你…主动跟她说过〕即你亲口发出的上文，她若追问或应声直接顺着接)"
    try:
        _off_hint = _refresh_offline_hint()
    except Exception as e:  # noqa: BLE001
        note("main.offline_hint", "hint_failed", err=str(e)[:80])
        _off_hint = ""
    _parts = [
        "【此刻】" + _scene(st, drives, desc_ok=(bool(self._umo_private) and not _is_task)),
    ]
    if _feel_line:
        _parts.append(_feel_line)
    _parts.extend([
        "底色：%s，%s" % (mood, str(hints).rstrip("。")),
        "这一句：%s；%s" % (style, shape),
    ])
    if _clock_rule:
        _parts.append(_clock_rule)
    _parts.append(_talk_rule)
    if not _is_task:
        _led = _no_repeat_ledger(_led_hist)
        if _led:
            _parts.append(_led)
    if _off_hint:
        _parts.append(_off_hint)
    if _rcl:
        _parts.append(_rcl)
    _mood_block = "\n".join(_parts)
    try:
        push_turn(req, _mood_block, umo=_umo_cur)
    except Exception as e:  # noqa: BLE001
        exc("inject_mood.push", e)


# === 回复场景塑形钩子 ===
async def scene_shape_on_reply(self, event: AstrMessageEvent, response) -> None:
    """回话状态统计；出口归一收口到 abshared/core_guard 唯一出口。"""
    text = getattr(response, "completion_text", None)
    if not isinstance(text, str) or len(text.strip()) < 4:
        return
    if not is_master_private(event):
        return
    _umo_r = str(getattr(event, "unified_msg_origin", "") or "")
    _act_map = getattr(self, "_recall_active_turn", None)
    if isinstance(_act_map, dict) and _umo_r in _act_map:
        _act_at = _act_map.pop(_umo_r, "")
        if _act_at:
            async def _dec_recall():
                _st_r = self._load() or {}
                if str(_st_r.get("recall_key") or "") == _act_at:
                    self.save_fields(_st_r, recall_left=max(0, int(_st_r.get("recall_left") or 0) - 1))
            await self._run_db(_dec_recall)
    _ph_r = intimate_phase(_umo_r)
    self._last_reply_asked = ("？" in text or "?" in text)
    _shapes = self._reply_shapes
    _ts = text.strip()
    _act_matches = [
        m for m in re.finditer(r"(?:[（(]([^（）()\n]{1,60})[）)]|\[([^\[\]\n]{1,60})\])", _ts)
        if re.search(r"[\u4e00-\u9fff]", m.group(1) or m.group(2) or "")
    ]
    _act_n = len(_act_matches)
    _act_lead = bool(_act_matches and _act_matches[0].start() == 0)
    if not _act_matches:
        _act_pos = "none"
    elif _act_lead:
        _act_pos = "lead"
    elif _act_matches[-1].end() == len(_ts):
        _act_pos = "tail"
    else:
        _act_pos = "mid"
    _rec = {
        "phase": _ph_r,
        "text": _ts[:160],
        "parens": _act_n,
        "act_lead": _act_lead,
        "act_pos": _act_pos,
        "ask_end": _ts.endswith(("？", "?")),
        "lead1": _lead_char(_ts),
        "has_bie": bool(_BIE_IMPERATIVE_RE.search(_ts)),
        "has_jiu": bool(re.search(r"([\u4e00-\u9fff]{1,2})[^\n，。！？]{0,2}就\1", _ts)),
        "sit_tired": bool(re.search(r"坐着|坐下来|乏|没劲|提不起劲", _ts)),
        "pet_hits": list(dict.fromkeys(
            "你倒是" if w in ("您倒是", "你倒是") else w
            for w in re.findall(r"受用|我不客气|您倒是|你倒是|说归说|看归看", _ts)
        )),
        "int_pet_hits": list(dict.fromkeys(_INTIMATE_PET_RE.findall(_ts))) if _ph_r == "intimate" else [],
        "user_stop": bool(_USER_STOP_RE.search(str(getattr(event, "message_str", "") or ""))),
        "prop_hits": list(dict.fromkeys(_PROP_RE.findall(_ts))),
        "topic_hits": topic_hits_of(_ts),
    }
    _hist = list(_shapes.get(_umo_r) or [])
    _hist.append(_rec)
    _shapes.pop(_umo_r, None)
    _shapes[_umo_r] = _hist[-4:]
    if len(_shapes) > 64:
        _shapes.pop(next(iter(_shapes)), None)
