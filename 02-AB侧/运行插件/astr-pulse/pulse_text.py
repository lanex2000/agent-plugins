# pulse_text.py —— pulse 文本层:时钟/时段/增益/五档心情粘滞/五轴情境渲染
# 做什么:纯工具函数——boost_*、taste_peak_*、_window/_daypart/_now/_parse、_scene(五轴)、五档心情(_mood_of/_mood_sticky)
# 入口:boost_*、taste_peak_*、_window/_daypart/_now/_parse、_scene/_mood_of/_mood_sticky、_open_keys
# 判据:python3 -m compileall -q astr-pulse && python3 astr-pulse/spec/test-pulse-vnext.py
# 变更:2026-12-02(Gemini 4 Neon): 彻底移除旧语料池装配函数与 _scene 对 LEFTOVER_POOL/desc_pick/DESC_GATE 的依赖，切换导入至 pulse_drives/pulse_rules
# 踩过:往返 pulse_arbiter 转发走 __getattr__ 防循环导入；_parse 必须统一补 TZ 防 naive/aware 相减炸裂
from datetime import datetime, timedelta

from .abshared import swallow
from .pulse_drives import (
    BOOST_CAP,
    BOOST_COOLDOWN_MIN,
    BOOST_DECAY,
    BOOST_GAIN,
    BOOST_RENEW,
    CLOSE_CLEAR,
    DEFAULTS,
    DRIVE_BAND_HIGH,
    DRIVE_BAND_LOW,
    DRIVE_BAND_WORDS,
    FATIGUE_SHORT,
    FATIGUE_TIRED,
    TASTE_ASK_TRUST,
    TASTE_SWALLOW_FATIGUE,
    TASTE_SWALLOW_STRESS,
)
from .pulse_rules import (
    DAY_START_HOUR,
    FLOOR_MIN_GAP_SEC,
    NIGHT_START_HOUR,
    TZ,
)
from .pulse_text_guards import (  # noqa: F401
    _debt_step,
    _is_warm,
    _scene_only_guard,
    _strip_lead_action,
    prior_corpus_set,
    prior_markers_in,
    prior_unsourced,
)

_PUNCT = "，。、！？：；,.!?:;…·—-\"'“”‘’()（）[]【】 \t\n"

_SWALLOW_STRESS = max(TASTE_SWALLOW_STRESS, 50.0)


def taste_peak_act(drives):
    """顶格三档选档（优先序，禁随机）：索取 → 自抑 → 描述。"""
    g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
    if g("closeness") >= CLOSE_CLEAR and g("trust") >= TASTE_ASK_TRUST:
        return "ask_for_it"
    if g("fatigue") >= TASTE_SWALLOW_FATIGUE or g("stress") >= _SWALLOW_STRESS:
        return "swallow_it"
    return "describe_it"


def taste_peak_counts(act):
    """自抑向不计入日上限。"""
    return act != "swallow_it"


def boost_after(boost, renew=False, since_min=999.0, dt_hours=None):
    """增益层一拍演化：先按 BOOST_DECAY 衰减，再按冷却决定是否续期。"""
    units = 1.0 if dt_hours is None else max(0.0, float(dt_hours) * 12.0)
    b = float(boost) * ((1.0 - BOOST_DECAY) ** units)
    if renew and float(since_min) >= BOOST_COOLDOWN_MIN:
        b = min(BOOST_CAP, b + BOOST_RENEW)
    return round(b, 6)


def boost_factor(boost):
    """倍数 = 1 + 0.5×boost；boost <= 0 直接返回 1.0。"""
    b = float(boost or 0.0)
    return 1.0 + BOOST_GAIN * b if b > 0.0 else 1.0


def _window(hour=None):
    """三时段：day 白天 / night 夜晚 / dawn 凌晨。"""
    h = _now().hour if hour is None else hour
    if DAY_START_HOUR <= h < NIGHT_START_HOUR:
        return "day"
    if NIGHT_START_HOUR <= h < 24:
        return "night"
    return "dawn"


def _daypart():
    h = _now().hour
    if 0 <= h < 5:
        return "凌晨"
    if 5 <= h < 8:
        return "清晨"
    if 8 <= h < 11:
        return "上午"
    if 11 <= h < 14:
        return "午后"
    if 14 <= h < 18:
        return "下午"
    if 18 <= h < 22:
        return "傍晚"
    if 22 <= h < 24:
        return "夜里"
    return "深夜"


def _tone_line(drives):
    """把驱动条折成一句语气，不给数字。"""
    d = drives or {}
    if d.get("stress", 0) >= 70:
        return "绷着，话更短更直，不寒暄"
    if d.get("fatigue", 0) >= FATIGUE_SHORT:
        return "蔫，句子短，少说"
    if d.get("attachment", 0) >= 85:
        return "有点想你，语气软一点，但不黏不追问"
    if d.get("joy", 0) >= 75:
        return "轻快，可以带一句闲话"
    return ""


_BAND_LOW_K = 1.6
_BAND_HIGH_K = 3.0


def _drive_band(v, dim=""):
    """全维统一分档（只给词不给数）：按该维基线的倍数分低/中/高。"""
    v = float(v or 0.0)
    _b = float((DEFAULTS.get(dim) or {}).get("base") or 0.0) if dim else 0.0
    if _b > 0:
        if v >= _b * _BAND_HIGH_K:
            return DRIVE_BAND_WORDS[2]
        if v >= _b * _BAND_LOW_K:
            return DRIVE_BAND_WORDS[1]
        return DRIVE_BAND_WORDS[0]
    if v >= DRIVE_BAND_HIGH:
        return DRIVE_BAND_WORDS[2]
    if v >= DRIVE_BAND_LOW:
        return DRIVE_BAND_WORDS[1]
    return DRIVE_BAND_WORDS[0]


def _now():
    return datetime.now(TZ)


MIN_INTERVAL_S = FLOOR_MIN_GAP_SEC


def min_interval_ok(last_send_iso, now=None, need=MIN_INTERVAL_S):
    """距上次发送是否已满 need 秒。返回 (ok, gap_seconds)。"""
    at = _parse(last_send_iso) if last_send_iso else None
    if not at:
        return True, float("inf")
    gap = ((now or _now()) - at).total_seconds()
    return gap >= need, gap


def _parse(ts):
    """把库里的时间串解析成带时区的 datetime。"""
    if isinstance(ts, datetime):
        dt = ts
    elif isinstance(ts, str) and ts:
        try:
            dt = datetime.fromisoformat(ts)
        except ValueError:
            swallow("pulse_text._parse")
            return None
    else:
        return None
    return dt.replace(tzinfo=TZ) if dt.tzinfo is None else dt


def _open_keys(text, n=3):
    """取真正开口的前 n 个字（先剥掉开头的括号动作与标点）。"""
    t = _strip_lead_action(text)
    t = "".join(ch for ch in t if ch not in _PUNCT)
    return t[:n]


def _scene(st, drives, desc_ok=False) -> str:
    """情境状态（五轴）：时段 · 在场 · 手头 · 身体 · 关系。"""
    now = _now()
    h = now.hour
    day = (
        "凌晨" if h < 5 else "清晨" if h < 9 else "上午" if h < 12
        else "午后" if h < 17 else "傍晚" if h < 19 else "夜里" if h < 23 else "深夜"
    )
    try:
        prev = _parse((st or {}).get("last_user_msg") or "")
        quiet = (now - prev).total_seconds() / 3600 if prev else 999
    except Exception:  # noqa: BLE001
        quiet = 999
    together = "有人陪" if quiet <= 0.5 else ("刚说过话" if quiet <= 2 else "独处")
    if h >= 23 or h < 7:
        busy = "歇着"
    else:
        busy = "闲着" if float((drives or {}).get("boredom", 10) or 0) >= 18.0 else "手上有事"
    ft = (drives or {}).get("fatigue", 35)
    if 0 <= h < 6:
        body = "困"
    elif ft >= FATIGUE_TIRED:
        body = "乏"
    elif ft <= 40:
        body = "精神"
    else:
        body = "刚醒" if 6 <= h < 9 else "还行"
    tr = (drives or {}).get("trust", 55)
    if tr >= 68 and quiet <= 4:
        bond = "贴着"
    elif tr <= 42 or quiet >= 12:
        bond = "隔着"
    else:
        bond = "平常"
    _win_name = {"day": "白天", "night": "夜晚", "dawn": "凌晨"}.get(_window(), "")
    if not _win_name:
        _head = day
    elif day.startswith(_win_name) or _win_name.startswith(day):
        _head = day if len(day) >= len(_win_name) else _win_name
    else:
        _head = _win_name + day
    return "%s·%s·%s·%s·%s" % (_head, together, busy, body, bond)


# ── 对外五档心情与十分钟粘滞 ──────────────────────────────────────────────
MOOD_TIERS = ("暖", "温", "平", "冷", "闷")
MOOD_TIER_MINUTES = 10

MOOD_LINES = {
    "暖": (("joy", 18.5), ("closeness", 19.7)),
    "温": (("missing", 60.0), ("attachment", 60.0)),
    "冷": (("stress", 18.0), ("fatigue", 80.0)),
    "闷": (("sulk", 45.0),),
}

_MOOD_HINT = {
    "暖": "可以带一句闲话，节奏轻一点；别刻意热络",
    "温": "想她就直接对她说一句实在话或判断，不必借手头小事起头，也别把想念说成固定台词",
    "平": "照常说话，不必特意调整",
    "冷": "句子短一点，别勉强找话；不敷衍，但也不必撑着热闹",
    "闷": "话可以少，带一点情绪；别翻旧账，也别讨安慰",
}


def _mood_of(drives) -> tuple:
    """按最强的一维判档：返回 (档位, 一句行为提示)。"""
    g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
    best, best_ratio = "平", 1.0
    for tier, lines in MOOD_LINES.items():
        for dim, line in lines:
            ratio = g(dim) / line if line else 0.0
            if ratio > best_ratio:
                best, best_ratio = tier, ratio
    return best, _MOOD_HINT[best]


def _mood_sticky(drives, st):
    """十分钟内不换档：返回 (档位, 提示, 新到期时刻, 是否变了要落盘)。"""
    now = _now()
    tier = str((st or {}).get("mood_tier") or "")
    hint = str((st or {}).get("mood_hint") or "")
    until = _parse((st or {}).get("mood_until") or "")
    if tier in MOOD_TIERS and until and now < until:
        return tier, hint, str((st or {}).get("mood_until") or ""), False
    tier, hint = _mood_of(drives)
    return tier, hint, (now + timedelta(minutes=MOOD_TIER_MINUTES)).isoformat(timespec="seconds"), True


_ARBITER_NAMES = frozenset({"_over_hits", "_resolve_overdrive", "_tier_by_state"})


def __getattr__(name):
    if name in _ARBITER_NAMES:
        from . import pulse_arbiter

        return getattr(pulse_arbiter, name)
    raise AttributeError("module %r has no attribute %r" % (__name__, name))