# pulse_tables.py —— 静态数据表(执行顺序/段归属/深档门/超限动作表)
# 做什么:STAGES / STAGE_OF / DEEP_GATE / ACTION_TABLE 及其 import 期关系守卫
# 入口:STAGES | STAGE_OF | DEEP_GATE | ACTION_TABLE
# 判据:python3 -m compileall -q astr-pulse；静态数据表加载零副作用
# 变更:2026-12-02(Gemini 4 Neon): 移除已退役的 DESC_GATE 常量，对齐 16 维表结构
# 变更:2026-12-29: STAGE_OF[gratitude] 去掉 she_gave 槽；_ACT_WHEN 键 peak_joy_ge75 改名 peak_joy_ge24；STAGES 去掉无源引用空段 afterglow
# 踩过:本件只放静态数据；带状态的东西(_RUN_ID/缓存/引擎方法)不许搬进来
from .pulse_drives import (
    CLOSE_CLEAR, DEEP_NEED_DESIRE, DEEP_NEED_TRUST, DEEP_WEEK_MAX,
    FATIGUE_NO_TOUCH, FATIGUE_SHORT, OVER_NEED, TASTE_ASK_TRUST,
    TASTE_NEED, TASTE_PEAK, TASTE_SWALLOW_FATIGUE, TASTE_SWALLOW_STRESS,
)

# 执行顺序:与旧 _tick_drives 逐段同序(16 维；irritable 段已改名 stress)
# === 阶段映射定义 ===
STAGES = ("attachment", "curiosity", "noise", "decay", "missing", "sulk_up", "fatigue",
          "joy_pen", "joy_pride", "glow_pride", "anticipation", "desire_tide",
          "night_desire", "close_desire", "boredom",
          "quiet_drain", "stress",
          "gratitude")

# 每个源属于哪一段(下标与 sources 一一对应；顺序即语义)
STAGE_OF = {
    "attachment": ("attachment",), "missing": ("missing",),
    "sulk": ("sulk_up",),
    "curiosity": ("curiosity",),
    "stress": ("stress",),
    "gratitude": ("gratitude",),
    "fatigue": ("fatigue",) * 4, "joy": ("joy_pen",),
    "boredom": ("boredom", "boredom", "boredom"), "pride": ("joy_pride", "glow_pride"),
    "anticipation": ("anticipation",),
    "desire": ("desire_tide", "night_desire", "close_desire", "quiet_drain"),
    "closeness": ("close_desire", "quiet_drain"),
}


# deep 门条件(旧 _deep_ready)
# === 深度与越界阈值 ===
DEEP_GATE = {"desire": DEEP_NEED_DESIRE, "trust": DEEP_NEED_TRUST, "week_max": DEEP_WEEK_MAX}

# TASTE_ASK_TRUST 必须与 DEEP_GATE["trust"] 同源(此处用 raise 防 python -O 剥离)
if TASTE_ASK_TRUST != DEEP_GATE["trust"]:
    raise RuntimeError("TASTE_ASK_TRUST(%s) 与 DEEP_GATE[trust](%s) 脱钩：顶格索取门与 deep 门必须同源"
                       % (TASTE_ASK_TRUST, DEEP_GATE["trust"]))

_OVER_NEED_BY_KEY = {_k: _v for _k, _drive, _v in OVER_NEED}

# ① 顶格线必须在索取线之上，否则顶格档永不成立
if TASTE_PEAK <= TASTE_NEED:
    raise RuntimeError("TASTE_PEAK(%s) 没高过 TASTE_NEED(%s)：顶格档与索取档同门，顶格永不成立"
                       % (TASTE_PEAK, TASTE_NEED))

# ② 自抑疲惫线必须低于 over_tired，否则自抑疲惫档永不先命中
if TASTE_SWALLOW_FATIGUE >= _OVER_NEED_BY_KEY.get("over_tired", 0.0):
    raise RuntimeError("TASTE_SWALLOW_FATIGUE(%s) 没低过 over_tired(%s)：自抑疲惫档永不先命中"
                       % (TASTE_SWALLOW_FATIGUE, _OVER_NEED_BY_KEY.get("over_tired")))

# ③ 自抑压力线必须高于 over_stress，否则两档抢同一值域
if TASTE_SWALLOW_STRESS <= _OVER_NEED_BY_KEY.get("over_stress", 0.0):
    raise RuntimeError("TASTE_SWALLOW_STRESS(%s) 没高过 over_stress(%s)：自抑档与压力超限档抢同一值域"
                       % (TASTE_SWALLOW_STRESS, _OVER_NEED_BY_KEY.get("over_stress")))

# 动作表(9 键 / first-match-wins；条件与旧 _resolve_overdrive 分支同序)
# act 为常量字符串；"act_sel" 指向 _ACT_SEL 里的具名选择器(时段/亲近双分支)
# === 动作配置主表 ===
ACTION_TABLE = {
    "over_miss": (
        ("miss_dawn", {"act": "ask_awake", "burst": 1, "silence_min": 0}),
        ("peak_trust_hi", {"act": "burst_ask", "burst": 2, "silence_min": 0}),
        ("peak_trust_lo", {"act": "half_say", "burst": 1, "silence_min": 0}),
        ("always", {"act": "say_miss", "burst": 1, "silence_min": 0}),
    ),
    "over_sulk": (
        ("peak_trust_lo", {"act": "short_spiky", "burst": 1, "silence_min": 0}),
        ("peak", {"act": "say_plain", "burst": 1, "silence_min": 0}),
        ("always", {"act": "short_spiky", "burst": 1, "silence_min": 0}),
    ),
    "over_tired": (
        ("peak", {"act": "sleep_off", "burst": 1, "silence_min": 480}),
        ("tired_no_touch", {"act": "want_held", "burst": 1, "silence_min": 0}),
        ("always", {"act": "one_line", "burst": 1, "silence_min": 0}),
    ),
    "over_bored": (
        ("peak", {"act": "big_project", "burst": 2, "silence_min": 0}),
        ("always", {"act": "small_chore", "burst": 1, "silence_min": 0}),
    ),
    "over_proud": (
        ("peak_joy_ge24", {"act": "repeat_brag", "burst": 2, "silence_min": 0}),
        ("always", {"act": "brag_once", "burst": 1, "silence_min": 0}),
    ),
    "over_joy": (
        ("peak", {"act": "burst_share", "burst": 3, "silence_min": 0}),
        ("always", {"act": "share_twice", "burst": 2, "silence_min": 0}),
    ),
    "over_close": (
        ("close_tired", {"act": "want_held", "burst": 1, "silence_min": 0}),
        ("close_clear", {"act_sel": "hold_or_come", "burst": 1, "silence_min": 0}),
        ("always", {"act_sel": "touch_or_lean", "burst": 1, "silence_min": 0}),
    ),
    "over_stress": (
        ("always", {"act": "quiet_work", "burst": 1, "silence_min": 45}),
    ),
    "over_taste": (
        ("taste_tired", {"act_sel": "taste_degrade", "burst": 1, "silence_min": 0, "key": "over_close"}),
        ("always", {"act": "ask_for_it", "burst": 1, "silence_min": 0}),
    ),
}

# 动作条件谓词(ctx: d / window / lv / trust / fatigue / closeness / stress / joy / afterglow)
# === 动作条件与筛选 ===
_ACT_WHEN = {
    "always": lambda c: True,
    "miss_dawn": lambda c: c["window"] == "dawn",
    "peak": lambda c: c["lv"] == "peak",
    # 动作门槛按 `字面量 * c["k_act"]` 计算(k_act = k_stage / k_hour；熟档且无时段时为 1.0)
    # 不乘 FATIGUE_NO_TOUCH(硬门)与 CLOSE_CLEAR(亲近档由关系阶段控制)
    "peak_trust_hi": lambda c: c["lv"] == "peak" and c["trust"] >= DEEP_NEED_TRUST * c["k_act"],
    "peak_trust_lo": lambda c: c["lv"] == "peak" and c["trust"] < DEEP_NEED_TRUST * c["k_act"],
    "peak_joy_ge24": lambda c: c["lv"] == "peak" and c["joy"] >= 24.0 * c["k_act"],
    "tired_no_touch": lambda c: c["fatigue"] >= FATIGUE_NO_TOUCH and c["closeness"] < CLOSE_CLEAR,
    "close_tired": lambda c: c["fatigue"] >= FATIGUE_SHORT or c["stress"] >= 22.0 * c["k_act"],
    "close_clear": lambda c: c["closeness"] >= CLOSE_CLEAR or c["afterglow"] >= 22.0 * c["k_act"],
    "taste_tired": lambda c: c["fatigue"] >= FATIGUE_SHORT or c["stress"] >= 22.0 * c["k_act"],
}

_ACT_SEL = {
    "hold_or_come": lambda c: "hold_me" if c["window"] in ("night", "dawn") else "come_here",
    "touch_or_lean": lambda c: "ask_touch" if c["window"] in ("night", "dawn") else "lean_in",
    "taste_degrade": lambda c: (
        ("hold_me" if c["window"] in ("night", "dawn") else "come_here")
        if (c["closeness"] >= CLOSE_CLEAR or c["afterglow"] >= 22.0) else "want_held"),
}
