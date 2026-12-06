# pulse_hooks.py —— 三个框架钩子的实现体(T12:自main.py下沉)
# 做什么:check_state/inject_mood/scene_shape_on_reply 的函数体；main只留同名薄壳与装饰器
# 入口:check_state(pulse, event, mode)/inject_mood(pulse, event, req)/scene_shape_on_reply(pulse, event, response)
# 判据:main行数下降；spec/run.py与harness 200拍sha不变；hook-order输出不变
# 变更:2026-11-02~11-29 下沉三钩子、群聊fail-closed、段内覆盖疲劳/委屈、记录发问状态
# 变更:2026-12-01(Gemini 4 Neon): 撤掉二次改写收口至唯一出口、亲密三态分流、清理冗余getattr与死导入
# 变更:2026-12-02(Gemini 4 Neon): 切换导入至 pulse_drives/pulse_rules，对接 3 条/8 小时 proactive_batch 首轮消费
# 变更:2026-12-02(Gemini 4 Neon): 动作括号观测兼容半角()/[]与破模板轻推；报时冷却对齐abshared.last_time_tell_ts、MOOD_STYLES按3h时段轮换、办事态desc_ok=False
# 变更:2026-12-02(Gemini 4 Neon): 亲密/余韵停注【此刻】仅留动态节奏避让、深夜降温去报时诱导、act_pos+起手字去重与接话规则对齐
# 踩过:首版把三行@filter装饰器一起带过来导致重复注册钩子；装饰器只留main
# 依赖:与main同源的包内导入；不import main避免环
# 被谁用:main.AstrPulse 的三个方法转调
# 不许做:不注册装饰器(注册在main)


import hashlib
import json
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

from .pulse_watch import note_offline as _note_offline, offline_hint as _offline_hint


from .pulse_compose import proactive_recall_note as _proactive_recall_note


# 长度/句式决策表(T12 随 _shape_of 一并下沉；main 不再持有)
_SELF_DRIVE_TABLE = (
    ("fatigue", FATIGUE_SHORT, "只回一句"),            # 疲劳档：最短
    ("sulk", 58.0, "句子短，一到两句，这轮不提问"),      # 委屈档：短且不追问
    ("joy", 80.0, "多说两句，节奏轻一点"),              # 高情绪档：可以多说
)
_SELF_SHAPE_DEFAULT = "句子短，一到两句"


_LEAD_BRACKET_RE = re.compile(r"^(?:\s*(?:[（(][^（）()\n]{1,60}[）)]|\[[^\[\]\n]{1,60}\]))+")
_LEAD_PUNCT_RE = re.compile(r"^[\s，。！？、；：…—～·\"'‘’“”《》〈〉【】〔〕「」『』()（）\[\].,!?;:\-~]+")
_ACT_POS_CN = {"lead": "句首", "mid": "句中", "tail": "句末"}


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


async def check_state(self, event: AstrMessageEvent, mode: str = "feel"):
    """查自己此刻的状态。参数 mode：feel（默认）只答感受，full 给完整状态条；返回一段文本。

    feel：现在什么感觉、想不想说话、累不累。
    full：全维分档词与配额状态（同样是词，没有数值）。
    同轮只调一次；说人话，别念字段名。
    """
    try:
        try:
            _priv = bool(event.is_private_chat())
        except Exception:  # noqa: BLE001
            # 边界 fail-closed：判不出群私一律按群聊拦截
            _priv = False
        if not _priv:
            return "状态查询只在私聊里用。"
        st = self._load() or {}
        drives = json.loads(st.get("drives") or "{}") or {k: v["base"] for k, v in DEFAULTS.items()}   # 2026-10-28：旧 dict(DEFAULTS) 是嵌套结构，float() 会炸
        # 2026-11-22(总纲 v3 第 29、37 行):五档、十分钟内不换档、数值不报
        #   取档与落盘只走 store._mood_now 一处；这里只负责把事件发出去
        mood, hint = self._mood_now(drives, st)
        publish_mood(mood, hint, str(st.get("mood_until") or ""), drives)
        _mode = str(mode or "feel").strip().lower()
        if _mode not in ("feel", "full"):
            _mode = "feel"
        if _mode == "feel":
            return self._state_feel(st, drives, mood, hint)
        # 2026-10-28(丙-01 修)：不再在这硬编码维度清单——分组只认 `DRIVE_GROUPS` 一处；
        #   原来新加的维度(2026-11-22 后只剩 gratitude 一条还活着)
        #   在这里被静默漏掉，full 模式看不到它们也不报错
        groups = tuple((grp, tuple(k for k, _cn in items)) for grp, items in DRIVE_GROUPS)
        label = {k: cn for _grp, items in DRIVE_GROUPS for k, cn in items}
        bars = []
        for name, keys in groups:
            # P0 裁决第 6 条:只给分档词，不给数值(也顺手不再念内部字段名)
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
        if not last_send:
            sent_ago = "还没主动发过"
        elif (_now() - last_send).total_seconds() < 3600:
            sent_ago = "不久前"
        elif (_now() - last_send).total_seconds() < 6 * 3600:
            sent_ago = "有一阵了"
        else:
            sent_ago = "很久了"
        # P0 裁决第 6 条:配额与静默也改词(不再给「已发 N 条/静默 X 分钟」)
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
    try:
        # 2026-10-26 P1:同一个 req 被派发两次(工具轮/重试)不许叠两份【此刻】
        # 2026-10-28(缓存 A):块改挂 req.prompt 之后，这道闸必须**两处都看**——只查 system_prompt
        #   会在工具轮把第二份【此刻】叠进 prompt(实测同轮出现过两份)
        _sys_p = getattr(req, "system_prompt", "") or ""
        _usr_p = getattr(req, "prompt", "") or ""
        if "【此刻】" in _sys_p or "【此刻】" in _usr_p or "【本轮节奏避让】" in _usr_p:
            return
        # 2026-10-27 串台 P0-2(女仆·串台梳理):群里也注入【此刻】与场景约束，
        #   会把欲望/亲近数值和「用距离和动作说话」这类私域口径带到群聊。只给私聊
        try:
            if not event.is_private_chat():
                return
        except Exception:  # noqa: BLE001
            # 可吞:is_private_chat 判不出来就不注入——群里误注入私域口径的代价比少注入大
            return
        st = self._load()
        if not st or not st.get("enabled"):
            return
        drives = json.loads(st.get("drives") or "{}")
        if not drives:
            return
        # 2026-12-02(Gemini 4 Neon):亲密/余韵态彻底停注日常【此刻】与驱动/心情/离线提示，零噪声交权；
        #   仅命中动态节奏纠偏时注入 1 行极短【本轮节奏避让】
        _umo_cur = str(getattr(event, "unified_msg_origin", "") or "")
        _phase = intimate_phase(_umo_cur)
        _in_intimate = (_phase == "intimate")
        _in_afterglow = (_phase == "afterglow")
        _recent_hist = self._reply_shapes.get(_umo_cur) or []
        if _in_intimate or _in_afterglow:
            _int_nudge = []
            if len(_recent_hist) >= 2:
                _a, _b = _recent_hist[-2], _recent_hist[-1]
                _pa = _a.get("act_pos") or ("lead" if _a.get("act_lead") else "none")
                _pb = _b.get("act_pos") or ("lead" if _b.get("act_lead") else "none")
                if int(_a.get("parens", 0)) >= 2 and int(_b.get("parens", 0)) >= 2:
                    _int_nudge.append("连两轮双动作括号，这轮直接纯台词说，不写括号")
                elif _pa != "none" and _pa == _pb:
                    _int_nudge.append("连两轮动作括号都在%s，这轮直接纯台词说或换个位置" % _ACT_POS_CN.get(_pb, _pb))
                elif (len(_recent_hist) >= 3
                      and all(int(x.get("parens", 0)) >= 1 for x in _recent_hist[-3:])):
                    _int_nudge.append("连着三轮都有动作括号，这轮直接纯台词说，不写括号")
                if _a.get("ask_end") and _b.get("ask_end"):
                    _int_nudge.append("连两轮末尾发问，这轮直接把话说完收住")
            if _int_nudge:
                push_turn(req, "【本轮节奏避让】" + "；".join(_int_nudge), umo=_umo_cur)
            return

        g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
        lines = []
        for group, items in DRIVE_GROUPS:
            seg = " ".join("%s%s" % (name, _drive_band(g(k), k)) for k, name in items)
            lines.append("%s：%s" % (group, seg))
        mood, hints = self._mood_now(drives, st)
        publish_mood(mood, hints, str(st.get("mood_until") or ""), drives)
        _is_task = "【条件口径】" in str(_sys_p)
        _now_dt = _now()
        _late_night = (0 <= _now_dt.hour < 5)

        if _is_task:
            style = "先给清晰结论或必要确认，语气自然克制"
            shape = "按【条件口径】完整答清，不被疲劳或委屈档截短"
        else:
            # 2026-12-02(Gemini 4 Neon):深夜(0-5点)跳过 joy>=80 加速并挂轻声降温尾句
            shape = _shape_of(drives, late_night=_late_night)
            _safe_styles = [
                str(x).replace("\n", "，").strip()
                for x in (MOOD_STYLES.get(mood) or ["照常说话"])
                if str(x).strip()
            ] or ["顺着她的话自然接，带半句自己的看法或判断"]
            _slot_key = "%s|%d|%s" % (_now_dt.strftime("%Y-%m-%d"), _now_dt.hour // 3, mood)
            _jitter = int(hashlib.sha1(_slot_key.encode("utf-8")).hexdigest()[:8], 16)
            style = _safe_styles[_jitter % len(_safe_styles)]
            # 2026-12-02(Gemini 4 Neon):激活 act_pos 全位(lead/mid/tail)连两轮避让 + 起手字去重 + 连问避让
            if len(_recent_hist) >= 2:
                _a, _b = _recent_hist[-2], _recent_hist[-1]
                _nudge = []
                _pa = _a.get("act_pos") or ("lead" if _a.get("act_lead") else "none")
                _pb = _b.get("act_pos") or ("lead" if _b.get("act_lead") else "none")
                if _pa != "none" and _pa == _pb:
                    _nudge.append("上两轮动作括号都在%s，这轮直接开口说话，或把动作换个位置" % _ACT_POS_CN.get(_pb, _pb))
                elif (len(_recent_hist) >= 3
                      and all(int(x.get("parens", 0)) >= 1 for x in _recent_hist[-3:])):
                    _nudge.append("连着三轮都带动作括号，这轮直接纯台词说")
                if _a.get("ask_end") and _b.get("ask_end"):
                    _nudge.append("上两轮都在末尾发问，这轮直接把话说完收住")
                _l1_a = str(_a.get("lead1") or "")
                _l1_b = str(_b.get("lead1") or "")
                if _l1_a and _l1_a == _l1_b:
                    _nudge.append("换个起手词，别再用「%s」开头" % _l1_b)
                if _nudge:
                    shape = shape + "；" + "；".join(_nudge)
            if _late_night:
                shape = shape + "；深夜安静，声线放轻放慢，不端白天精神头"

        _lc = _parse(st.get("last_clock_at") or "")
        _lc_ts = _lc.timestamp() if _lc else 0.0
        _sh_ts = float(last_time_tell_ts(_umo_cur) or 0.0)
        _last_clock_ts = max(_lc_ts, _sh_ts)
        _gap_min = max(0.0, (_now_dt.timestamp() - _last_clock_ts) / 60.0) if _last_clock_ts > 0 else 9999.0
        # 2026-12-02(Gemini 4 Neon):非冷却期不再塞「这轮最多提一次时间点」，消除报时诱导
        if _gap_min < CLOCK_GAP_MIN:
            _clock_rule = "时间：刚提过（约 %.0f 分钟前），这轮**不许再提任何时间点**——不说几点、不说天亮天黑、不说该睡该起。" % (max(30, int(_gap_min // 30) * 30))
        else:
            _clock_rule = ""

        # 2026-12-02(Gemini 4 Neon):消除与情绪接话的规则冲突，保留原话引用约束
        _talk_rule = "接话：只引本轮上下文里有的原话；字面短或含糊时先顺情绪接，不脑补剧情"
        try:
            _note_offline()
            _off_hint = _offline_hint()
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

        # 2026-12-01(Gemini 4 Neon):主动消息回显——亲密/余韵/办事静默；用户回复后仅第 1 轮消费即退场
        if not _is_task:
            _pro_at = str(st.get("last_proactive_at") or "")
            _replied = int(st.get("last_proactive_replied") or 0)
            _cmap = self._recall_consumed_map
            # 2026-12-01(Gemini 4 Neon): 仅_replied==1算已回复(排除-1未接/撤回落空),消费表限容64防增长
            if not (_replied == 1 and _pro_at and _cmap.get(_umo_cur) == _pro_at):
                _rcl = _proactive_recall_note(st)
                if _rcl:
                    _mood_block = _mood_block + "\n" + _rcl
                    if _replied == 1 and _pro_at:
                        _cmap.pop(_umo_cur, None)
                        _cmap[_umo_cur] = _pro_at
                        if len(_cmap) > 64:
                            _cmap.pop(next(iter(_cmap)), None)
        # 2026-10-28 缓存 A(大人令):原来追加到 system_prompt 末尾 ⇒ 前缀每格一变，
        #   后面整段历史都不算命中。改追加到**当轮消息**末尾:前缀 = system＋历史(稳定)，
        #   只有尾巴是新的。语义不变——仍属本轮注入、不进历史
        # 2026-11-27(E组):带当前事件 UMO，历史清洗才能用四要素证明剥掉这条注入
        push_turn(req, _mood_block, umo=str(getattr(event, "unified_msg_origin", "") or ""))
    except Exception as e:  # noqa: BLE001
        exc("inject_mood", e)

async def scene_shape_on_reply(self, event: AstrMessageEvent, response) -> None:
    """回话状态统计；2026-12-01(Gemini 4 Neon)起撤掉第二套文本改写，出口归一收口到 abshared/core_guard 唯一出口。"""
    try:
        text = getattr(response, "completion_text", None)
        if not isinstance(text, str) or len(text.strip()) < 4:
            return
        try:
            _priv = bool(event.is_private_chat())
        except Exception:  # noqa: BLE001
            # 边界 fail-closed：判不出群私按群聊保守处理
            _priv = False
        # 2026-11-29 / 2026-12-01(Gemini 4 Neon):仅记录私聊被动回复骨形与发问状态，不再修改 response.completion_text
        if _priv:
            _umo_r = str(getattr(event, "unified_msg_origin", "") or "")
            _ph_r = intimate_phase(_umo_r)
            self._last_reply_asked = ("？" in text or "?" in text)
            _shapes = self._reply_shapes
            _ts = text.strip()
            # 2026-12-02(Gemini 4 Neon):统一识别 ()/（）/[] 含中文动作括号及位置(lead/mid/tail/none)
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
    except Exception as e:  # noqa: BLE001
        exc("scene_shape_on_reply", e)
