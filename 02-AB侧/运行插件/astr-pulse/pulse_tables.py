# pulse_tables.py —— 纯数据表(2026-10-28 第二次全面更新:自 pulse_engine.py 拆出)
# 做什么:执行顺序 STAGES/段归属 STAGE_OF/深档门 DEEP_GATE/超限动作表 ACTION_TABLE
# 入口:STAGES | STAGE_OF | DEEP_GATE | ACTION_TABLE
# 判据:python3 -m compileall -q astr-pulse；静态数据表加载零副作用
# 变更:2026-10-28 自 pulse_engine.py 纯搬移(内容零改动)
# 变更:2026-12-02(Gemini 4 Neon): 移除已退役的 DESC_GATE 常量
# 变更:2026-11-22 16 维:STAGES/STAGE_OF 删七条下线段；irritable 段改名 stress
#         同批 DESC_GATE.calm_moods 改「平」(四档后旧的「平常/踏实」不再出现)
# ⚠ 踩过:本件只放**静态数据**；带状态的东西(_RUN_ID/缓存/引擎方法)不许搬进来
from .pulse_drives import (
    CLOSE_CLEAR, DEEP_NEED_DESIRE, DEEP_NEED_TRUST, DEEP_WEEK_MAX,
    FATIGUE_NO_TOUCH, FATIGUE_SHORT, OVER_NEED, TASTE_ASK_TRUST,
    TASTE_NEED, TASTE_PEAK, TASTE_SWALLOW_FATIGUE, TASTE_SWALLOW_STRESS,
)

# 2026-10-29(task-22 D-04):**未启用维**——显式登记，别再让它们白占维度
# 判定口径:一个维只有「慢源」(per_hour ≤0.6 的常驻/时段项)且没有任何**事件键**(gave/touch/
#   reject 这类由 _beat 当拍传入的触发)时，12 天实测 sd ≤1.4、贴近 base 不动 ⇒ 曲线图上是一根直线，
#   而 full 情绪条里还占一个格子。处置二选一:接事件键(要有语义依据)或在此标「未启用」
# 现状(2026-11-22 起):七条下线维已从 16 维表里删干净，本节只留历史；活着的维度都自带可接的源
# 2026-10-30:定义已挪到 pulse_drives.py(本模块 import 它，反向定义会造成循环 import)，
#   这里只沿用上面 import 进来的同名对象

# 执行顺序:与旧 _tick_drives 逐段同序(见文件头 ⚠)
# 2026-11-22(总纲 v3 附录 C-3):七条下线维的段位一并删除(现 16 维)
#   irritable 段改名为 stress(它是 stress 唯一源的宿主，改的是名字不是语义)
STAGES = ("attachment", "curiosity", "noise", "decay", "missing", "sulk_up", "fatigue",
          "joy_pen", "joy_pride", "glow_pride", "anticipation", "desire_tide",
          "night_desire", "close_desire", "boredom",
          "afterglow", "quiet_drain", "stress",
          "gratitude")

# 每个源属于哪一段(下标与 sources 一一对应；顺序即语义)
STAGE_OF = {
    "attachment": ("attachment",), "missing": ("missing",),
    "sulk": ("sulk_up",),
    "curiosity": ("curiosity",),
    "stress": ("stress",),
    "gratitude": ("gratitude", "gratitude"),
    "fatigue": ("fatigue",) * 4, "joy": ("joy_pen",),
    "boredom": ("boredom", "boredom", "boredom"), "pride": ("joy_pride", "glow_pride"),
    "anticipation": ("anticipation",),
    "desire": ("desire_tide", "night_desire", "close_desire", "quiet_drain"),
    "closeness": ("close_desire", "quiet_drain"),
}


# deep 门五条件(旧 _deep_ready)
DEEP_GATE = {"desire": DEEP_NEED_DESIRE, "trust": DEEP_NEED_TRUST, "week_max": DEEP_WEEK_MAX}

# 2026-10-28(task-99 丙-02):TASTE_ASK_TRUST 的注释写着「与 DEEP_GATE["trust"] 同值」，但改动任一侧
#   都没人报错——顶格索取档会悄悄比 deep 门更松或更紧。这条跨模块关系只能在这里断(const 不能 import engine)
if TASTE_ASK_TRUST != DEEP_GATE["trust"]:
    raise RuntimeError("TASTE_ASK_TRUST(%s) 与 DEEP_GATE[trust](%s) 脱钩：顶格索取门与 deep 门必须同源"
                       % (TASTE_ASK_TRUST, DEEP_GATE["trust"]))

# 2026-11-01(task-32 04-100):另外三个 TASTE 字面量补守卫——此前只有 ASK_TRUST 一条真会 raise
# 为什么只断言关系不抄数字:抄数字等于造第二份真源，脱钩时反而更晚才发现(同 :54 那条)
# ⚠ 用 raise 不用 assert:python -O 会把 assert 整段剥掉(task-55 踩过)
_OVER_NEED_BY_KEY = {_k: _v for _k, _drive, _v in OVER_NEED}

# ① 顶格线必须在索取线之上:否则「顶格」这一档压根不存在(desire 先过 TASTE_NEED 就成 ask)
if TASTE_PEAK <= TASTE_NEED:
    raise RuntimeError("TASTE_PEAK(%s) 没高过 TASTE_NEED(%s)：顶格档与索取档同门，顶格永不成立"
                       % (TASTE_PEAK, TASTE_NEED))

# ② 自抑疲惫线必须低于「累到超限」那条线:否则疲劳先撞超限档，自抑永远轮不到
#   (59.8 那条实测 0 命中就是这病，注释里记着的踩坑)
if TASTE_SWALLOW_FATIGUE >= _OVER_NEED_BY_KEY.get("over_tired", 0.0):
    raise RuntimeError("TASTE_SWALLOW_FATIGUE(%s) 没低过 over_tired(%s)：自抑疲惫档永不先命中"
                       % (TASTE_SWALLOW_FATIGUE, _OVER_NEED_BY_KEY.get("over_tired")))

# ③ 自抑压力线必须高于「压力超限」那条线:原本两者同值，重标后若反超，两档抢同一值域
if TASTE_SWALLOW_STRESS <= _OVER_NEED_BY_KEY.get("over_stress", 0.0):
    raise RuntimeError("TASTE_SWALLOW_STRESS(%s) 没高过 over_stress(%s)：自抑档与压力超限档抢同一值域"
                       % (TASTE_SWALLOW_STRESS, _OVER_NEED_BY_KEY.get("over_stress")))

# 动作表(9 键 / first-match-wins；条件与旧 _resolve_overdrive 分支同序)
# act 为常量字符串；"act_sel" 指向 _ACT_SEL 里的具名选择器(时段/亲近双分支)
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
        ("peak_joy_ge75", {"act": "repeat_brag", "burst": 2, "silence_min": 0}),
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
_ACT_WHEN = {
    "always": lambda c: True,
    "miss_dawn": lambda c: c["window"] == "dawn",
    "peak": lambda c: c["lv"] == "peak",
    # 2026-10-28(P5 ① ②)：动作门槛改成 `字面量 × c["k_act"]`——k_act = k_stage / k_hour，
    #   乘在**比较字面量**上，不乘 c["trust"] 本身；熟档且不接时段时 k_act == 1.0(恒等)
    #   时段不乘 FATIGUE_NO_TOUCH(硬门，跟时段无关)、不乘 CLOSE_CLEAR(亲近档归关系阶段管)
    "peak_trust_hi": lambda c: c["lv"] == "peak" and c["trust"] >= DEEP_NEED_TRUST * c["k_act"],
    "peak_trust_lo": lambda c: c["lv"] == "peak" and c["trust"] < DEEP_NEED_TRUST * c["k_act"],
    "peak_joy_ge75": lambda c: c["lv"] == "peak" and c["joy"] >= 24.0 * c["k_act"],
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
