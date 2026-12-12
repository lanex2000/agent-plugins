# pulse_hooks.py —— 三个框架钩子的实现体(T12:自main.py下沉)
# 做什么:check_state/inject_mood/scene_shape_on_reply 的函数体；main只留同名薄壳与装饰器
# 入口:check_state(pulse, event, mode)/inject_mood(pulse, event, req)/scene_shape_on_reply(pulse, event, response)
# 判据:python3 -m compileall -q astr-pulse；钩子顺序与三态分流行为一致
# 变更:2026-11-02~12-02 下沉三钩子、亲密三态分流、proactive_batch 首轮消费、act_pos+起手字去重
# 变更:2026-12-12[Neon小姐]: 合并亲密/日常重复避让逻辑至 _rhythm_nudges；check_state/inject_mood 经 _run_db 串行读/写库
# 踩过:首版把三行@filter装饰器一起带过来导致重复注册钩子；装饰器只留main
# 依赖:与main同源的包内导入；不import main避免环
# 被谁用:main.AstrPulse 的三个方法转调
# 不许做:不注册装饰器(注册在main)


import hashlib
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
)
from .pulse_text import (
    _drive_band,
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


_SELF_DRIVE_TABLE = (
    ("fatigue", FATIGUE_SHORT, "只回一句"),            # 疲劳档：最短
    ("sulk", 58.0, "句子短，一到两句，这轮不提问"),      # 委屈档：短且不追问
    ("joy", 80.0, "多说两句，节奏轻一点"),              # 高情绪档：可以多说
)
_SELF_SHAPE_DEFAULT = "句子短，一到两句"


_LEAD_BRACKET_RE = re.compile(r"^(?:\s*(?:[（(][^（）()\n]{1,60}[）)]|\[[^\[\]\n]{1,60}\]))+")
_LEAD_PUNCT_RE = re.compile(r"^[\s，。！？、；：…—～·\"'‘’“”《》〈〉【】〔〕「」『』()（）\[\].,!?;:\-~]+")
_ACT_POS_CN = {"lead": "句首", "mid": "句中", "tail": "句末"}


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
    s = _LEAD_BRACKET_RE.sub("", text or "")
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


def _rhythm_nudges(recent_hist, *, intimate=False):
    """合并亲密/日常的连轮括号位置、连问与起手字避让逻辑。"""
    if len(recent_hist) < 2:
        return []
    a, b = recent_hist[-2], recent_hist[-1]
    pa = a.get("act_pos") or ("lead" if a.get("act_lead") else "none")
    pb = b.get("act_pos") or ("lead" if b.get("act_lead") else "none")
    nudge = []
    if intimate and int(a.get("parens", 0)) >= 2 and int(b.get("parens", 0)) >= 2:
        nudge.append("连两轮双动作括号，这轮直接纯台词说，不写括号")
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
    if not intimate:
        l1_a, l1_b = str(a.get("lead1") or ""), str(b.get("lead1") or "")
        if l1_a and l1_a == l1_b:
            nudge.append("换个起手词，别再用「%s」开头" % l1_b)
    return nudge


async def check_state(self, event: AstrMessageEvent, mode: str = "feel"):
    """查自己此刻的状态。参数 mode：feel（默认）只答感受，full 给完整状态条；返回一段文本。"""
    try:
        if not is_master_private(event):
            return "状态查询只在私聊里用。"

        def _read_state():
            _s = self._load() or {}
            _d = json.loads(_s.get("drives") or "{}") or {k: v["base"] for k, v in DEFAULTS.items()}
            _m, _h = self._mood_now(_d, _s)
            return _s, _d, _m, _h

        st, drives, mood, hint = await self._run_db(_read_state)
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
    _phase = intimate_phase(_umo_cur)
    _recent_hist = self._reply_shapes.get(_umo_cur) or []
    if _phase in ("intimate", "afterglow"):
        _int_nudge = _rhythm_nudges(_recent_hist, intimate=True)
        if _int_nudge:
            try:
                push_turn(req, "【本轮节奏避让】" + "；".join(_int_nudge), umo=_umo_cur)
            except Exception as e:  # noqa: BLE001
                exc("inject_mood.push", e)
        return

    g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
    lines = []
    for group, items in DRIVE_GROUPS:
        seg = " ".join("%s%s" % (name, _drive_band(g(k), k)) for k, name in items)
        lines.append("%s：%s" % (group, seg))
    try:
        mood, hints = await self._run_db(self._mood_now, drives, st)
        publish_mood(mood, hints, str(st.get("mood_until") or ""), drives)
    except Exception as e:  # noqa: BLE001
        exc("inject_mood.mood", e)
        return
    _is_task = "【条件口径】" in _sys_p
    _now_dt = _now()
    _late_night = (0 <= _now_dt.hour < 5)

    if _is_task:
        style = "先给清晰结论或必要确认，语气自然克制"
        shape = "按【条件口径】完整答清，不被疲劳或委屈档截短"
    else:
        shape = _shape_of(drives, late_night=_late_night)
        _safe_styles = [
            str(x).replace("\n", "，").strip()
            for x in (MOOD_STYLES.get(mood) or ["照常说话"])
            if str(x).strip()
        ] or ["顺着她的话自然接，带半句自己的看法或判断"]
        _slot_key = "%s|%d|%s" % (_now_dt.strftime("%Y-%m-%d"), _now_dt.hour // 3, mood)
        _jitter = int(hashlib.sha1(_slot_key.encode("utf-8")).hexdigest()[:8], 16)
        style = _safe_styles[_jitter % len(_safe_styles)]
        _nudge = _rhythm_nudges(_recent_hist, intimate=False)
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
        _clock_rule = "时间：刚提过（约 %.0f 分钟前），这轮**不许再提任何时间点**——不说几点、不说天亮天黑、不说该睡该起。" % (max(30, int(_gap_min // 30) * 30))
    else:
        _clock_rule = ""

    _talk_rule = "接话：只引本轮上下文里有的原话；字面短或含糊时先顺情绪接，不脑补剧情"
    try:
        _off_hint = _refresh_offline_hint()
    except Exception as e:  # noqa: BLE001
        note("main.offline_hint", "hint_failed", err=str(e)[:80])
        _off_hint = ""
    _parts = [
        "【此刻】" + _scene(st, drives, desc_ok=(bool(self._umo_private) and not _is_task)),
        "\n".join(lines),
        "心情：%s。%s" % (mood, hints),
        "这一句：%s；%s。" % (style, shape),
    ]
    if _clock_rule:
        _parts.append(_clock_rule)
    _parts.append(_talk_rule)
    if _off_hint:
        _parts.append(_off_hint)
    _mood_block = "\n".join(_parts)

    if not _is_task:
        _pro_at = str(st.get("last_proactive_at") or "")
        _replied = int(st.get("last_proactive_replied") or 0)
        _cmap = self._recall_consumed_map
        if not (_replied == 1 and _pro_at and _cmap.get(_umo_cur) == _pro_at):
            _rcl = _proactive_recall_note(st)
            if _rcl:
                _mood_block = _mood_block + "\n" + _rcl
                if _replied == 1 and _pro_at:
                    _cmap.pop(_umo_cur, None)
                    _cmap[_umo_cur] = _pro_at
                    if len(_cmap) > 64:
                        _cmap.pop(next(iter(_cmap)), None)
    try:
        push_turn(req, _mood_block, umo=_umo_cur)
    except Exception as e:  # noqa: BLE001
        exc("inject_mood.push", e)


async def scene_shape_on_reply(self, event: AstrMessageEvent, response) -> None:
    """回话状态统计；出口归一收口到 abshared/core_guard 唯一出口。"""
    text = getattr(response, "completion_text", None)
    if not isinstance(text, str) or len(text.strip()) < 4:
        return
    if not is_master_private(event):
        return
    _umo_r = str(getattr(event, "unified_msg_origin", "") or "")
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
        "parens": _act_n,
        "act_lead": _act_lead,
        "act_pos": _act_pos,
        "ask_end": _ts.endswith(("？", "?")),
        "lead1": _lead_char(_ts),
    }
    _hist = list(_shapes.get(_umo_r) or [])
    _hist.append(_rec)
    _shapes.pop(_umo_r, None)
    _shapes[_umo_r] = _hist[-4:]
    if len(_shapes) > 64:
        _shapes.pop(next(iter(_shapes)), None)
