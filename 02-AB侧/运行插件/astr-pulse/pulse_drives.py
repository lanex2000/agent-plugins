# pulse_drives.py —— pulse 数值面(16 维驱动默认值、阈值、超限、档位与余波常量唯一真源)
# 做什么:DEFAULTS / THRESHOLDS / OVER_NEED / SAT_DAMP / AFTERMATH / STAGE_* / K_HOUR* / positive_*
# 入口:DEFAULTS THRESHOLDS OVER_NEED SAT_DAMP AFTERMATH STAGE_* K_HOUR* positive_eval touch_scale damp_up TOUCH_*
# 变更:2026-12-02(Gemini 4 Neon): 修正 REASON_TEXT[curious] 与 REASON_STANCE[over_joy] 指令真源，补齐维度集合与 GROUP_K 守卫
# 变更:2026-12-29: gratitude 注释改为实际抬升来源(夸奖与余韵)，已无 gave 事件
# 变更:2026-12-29: 触碰包收成一表(TOUCH_*)并删 positive_bump;方案B:增益0.30/满档5分钟/warm只留余韵与欲望减半
# 变更:2026-12-30: positive_eval 阈值跟随方案B单条触碰幅度下调，避免正事件恒判 under
# 变更:2026-12-30: 下行侧提速——INERTIA_KEEP 0.65→0.45，sulk 衰减 0.00348→0.012，配合负向优先心情档
# 变更:2026-12-30: 衰减改按半衰期等比阶梯(基准2h×2)生成，DEFAULTS.decay 不再手写
# 依赖:标准库
# 被谁用:main / pulse_arbiter / pulse_beat / pulse_compose / pulse_engine / pulse_hooks / pulse_send / pulse_store / pulse_tables / pulse_text / pulse_tick
# 不许做:不写 IO、不读写库、不发消息


import math


# === 核心驱动力与默认参数 ===
NEG_PER_NOREPLY = 6.0

JOY_PEN_DAY_MAX = 10.0

PENALTY_DROP = {1: 1, 2: 2, 3: 3}

# 惯性：保留的回归惯性比例；回归步长乘 (1 - INERTIA_KEEP)，0 为无惯性
INERTIA_KEEP = 0.45

# 衰减档：半衰期按基准 2 小时 ×2 等比递增；DEFAULTS.decay 由公式反算，不手写
HALF_LIFE_H = {
    "attachment": 8.0, "curiosity": 4.0, "joy": 2.0, "stress": 4.0,
    "fatigue": 8.0, "missing": 64.0, "sulk": 8.0, "pride": 2.0,
    "shy": 2.0, "anticipation": 4.0, "desire": 4.0, "closeness": 4.0,
    "afterglow": 8.0, "trust": 16.0, "boredom": 32.0, "gratitude": 8.0,
}


def _decay_for_half_life(half_life_h):
    """按半衰期(小时)和惯性折减反算每 300 秒基准格的 decay。"""
    hourly = 0.5 ** (1.0 / float(half_life_h))
    return round((1.0 - hourly ** (1.0 / 12.0)) / (1.0 - INERTIA_KEEP), 6)


def _d(dim):
    return _decay_for_half_life(HALF_LIFE_H[dim])

DEFAULTS = {
    "attachment": {"base": 9.0909, "decay": _d("attachment")},
    "curiosity": {"base": 8.8636, "decay": _d("curiosity")},
    "joy": {"base": 9.5455, "decay": _d("joy")},
    "stress": {"base": 7.7273, "decay": _d("stress")},
    "fatigue": {"base": 8.4091, "decay": _d("fatigue")},
    "missing": {"base": 6.5909, "decay": _d("missing")},        # 想念：黏得久
    "sulk": {"base": 5.9091, "decay": _d("sulk")},            # 委屈：消得慢，但不拖过几天
    "pride": {"base": 7.5, "decay": _d("pride")},              # 小得意
    "shy": {"base": 6.3636, "decay": _d("shy")},             # 害羞：消退最快
    "anticipation": {"base": 8.6364, "decay": _d("anticipation")},    # 期待
    "desire": {"base": 6.8182, "decay": _d("desire")},          # 欲望
    "closeness": {"base": 7.9545, "decay": _d("closeness")},       # 亲近欲
    "afterglow": {"base": 5.0, "decay": _d("afterglow")},         # 余韵：留 6~12 小时
    "trust": {"base": 10.0, "decay": _d("trust")},             # 信任：慢变量
    "boredom": {"base": 7.2727, "decay": _d("boredom")},        # 无聊：攒得慢、散得慢
    "gratitude": {"base": 6.1364, "decay": _d("gratitude")},       # 感激：由夸奖事件与余韵抬升
}
if set(DEFAULTS) != set(HALF_LIFE_H):
    raise ValueError("DEFAULTS 与 HALF_LIFE_H 维度不一致: %r" % sorted(set(DEFAULTS) ^ set(HALF_LIFE_H)))

# 饱和阻尼：超过 gt 后只压上行(total > 0)，避免拖慢下行回中
SAT_DAMP = {"gt": 94.0, "mul": 0.35}

# 曲线参数：到顶溢出、一天底色、长期无人封顶
# 到顶溢出：超过 OVERFLOW_AT 的部分按比例转给承接维
OVERFLOW_AT = 96.0

OVERFLOW_MAP = {"sulk": ("stress", 0.6), "missing": ("attachment", 0.5)}

# 一天底色：按日期抽一次的轻偏移，幅度 ±DAILY_BIAS_MAX
DAILY_BIAS_MAX = 5.0

# 长期无人(静默超过 NOBODY_QUIET_HOURS 小时)封顶
NOBODY_CAP = 75.0
NOBODY_CAPS = {"missing": 75.0, "sulk": 55.0}

NOBODY_QUIET_HOURS = 6.0

# 已下线维度登记表(保留空字典供外部按名读取)
DISABLED_DIMS = {}

THRESHOLDS = {
    "miss": {"drive": "attachment", "value": 50.4},
    "joy": {"drive": "joy", "value": 18.5},
    "curious": {"drive": "curiosity", "value": 13.5},
    "down": {"drive": "stress", "value": 11.39, "alt": ("fatigue", 60.0)},
    "proud": {"drive": "pride", "value": 14.5},
    "sulky": {"drive": "sulk", "value": 13.9},
    "shy": {"drive": "shy", "value": 8.5},
    "bored": {"drive": "boredom", "value": 18.3},
    "grateful": {"drive": "gratitude", "value": 10.3},
}
# 未启用维不进阈值表，避免产出无文案的由头
THRESHOLDS = {k: v for k, v in THRESHOLDS.items() if k not in DISABLED_DIMS}

# === 动因文案与姿态表 ===
REASON_TEXT = {
    "miss": "你有点想她了，隔了一阵没听到动静",
    "joy": "你心情不错，想跟她说一声",
    "curious": "你突然冒出个念头，想听听她对某件小事的看法",
    "down": "你有点累或者有点闷，想找她说说话",
    "long_absent": "她有一阵没露面了，你有点惦记",
    "proud": "你刚把一件事弄利索了，有点小得意，想让她知道",
    "sulky": "你有点委屈，被晾了一阵，想说一句但不质问",
    "shy": "你被夸得不自在，想岔开话头",
    "bored": "屋里太静了，你闲得发慌，想找个人说话",
    "grateful": "她刚给了你一点好，你心里记着，嘴上不道谢，只是想多说一句",
    # 超高情绪特例
    "over_miss": "想得厉害，压不住了，这会儿就想让她知道",
    "over_sulk": "委屈攒到顶了，这回不想再装作没事",
    "over_desire": "身上那股劲压不下去，想凑近她",
    "over_tired": "撑到头了，什么也不想做，只想跟她说一句",
    "over_bored": "闲到发慌，坐不住，想弄出点动静",
    "over_proud": "这件事办得漂亮，实在想让她知道",
    "over_joy": "高兴得藏不住，想立刻让她也乐一下",
    "over_stress": "脑子里绷得有点紧，不想硬扛，想安静跟她透口气",
    "over_close": "这会儿很想靠她近一点，哪怕什么也不多说",
    "over_taste": "身上那股亲近的劲压不太住，想试着开口",
}

# 16 维分档：注入与 check_state 只给分档词、不给原始数值
DRIVE_BAND_LOW = 60.0        # <60 → 低

DRIVE_BAND_HIGH = 85.0       # >=85 → 高；60–85 → 中

DRIVE_BAND_WORDS = ("低", "中", "高")

REASON_STANCE = {
    "miss": "想她，但别把想她说成固定台词；说一句跟她有关的念头或直觉，不用借家务起头；不许问责——一声不吭、不搭理、又不理我这类整句不许出口",
    "joy": "有分享欲，想让她也乐一下；说具体的，不要空夸今天真开心",
    "curious": "想知道她那边的近况，问一个具体的问题，别泛泛地问「在忙吗」",
    "down": "累了或者闷，允许句子短、语气平，甚至可以敷衍一点；不要把累说成撒娇",
    "long_absent": "她有一阵没露面，说一句惦记就够；可以软一句，但不许质问、不许数日子",
    "proud": "说具体做了什么、怎么弄成的；不许自夸形容词，让她从细节里看出来",
    "sulky": "话可以短，带一点情绪，但别翻旧账、别要求安慰",
    "shy": "把被夸这件事打岔开，说点别的，越自然越好",
    "bored": "闲得坐不住，抛一个自己刚琢磨的闲话头或半句吐槽；别直接说「我好无聊」，也别盘问她在干嘛",
    "over_miss": "直说想她，但别煽情；落在一句实在的惦记或体感上，不用硬找物件托着",
    "over_sulk": "把委屈说出来，一句话就够；承认自己不高兴，但不翻旧账、不逼她道歉",
    "over_desire": "允许更直接一点：用距离、体温、动作说话；她要是不接，立刻收住",
    "over_tired": "不装，句子短到底；可以只说一句「我歇会儿」，甚至允许不完整",
    "over_bored": "直说闲得发慌、想找她搭两句话，带一点自己的态度；别堆屋里动静，也别查岗",
    "over_proud": "把怎么弄成的讲清楚，细节居多；不许自夸形容词",
    "over_joy": "直接分享让她乐的那件事，节奏快、句子短，把高兴落在字句里，不用感叹号",
    "grateful": "把心里记着的那点好顺口带一句，不用郑重道谢，自然接话就好",
    "over_stress": "承认脑子有点绷紧，句子短而实，不发牢骚也不求安慰",
}

URGENCY_BYPASS = 95.0

FATIGUE_TIRED = 70.0

FATIGUE_SHORT = 78.0

# 顶格三档选档阈值(对应关系由 pulse_tables.py 在 import 期守卫)
TASTE_PEAK = 75.0            # 顶格线(desire)

TASTE_SWALLOW_FATIGUE = 39.0  # 累到这条线就咽下去

TASTE_SWALLOW_STRESS = 50.0   # 压着到这条线也咽下去

TASTE_ASK_TRUST = 23.2       # 索取向信任门(与 DEEP_GATE["trust"] 同值)

# 关系阶段(日级慢判定，逐拍只读 st["stage"])：系数只乘比较处阈值，绝不写进 drives
# === 关系阶段与时间偏移 ===
STAGE_DEFAULT = "familiar"          # 缺字段/旧库默认档，也是恒等档(系数全 1.0)

STAGE_ORDER = {"new": 0, "familiar": 1, "close": 2, "intimate": 3}

STAGE_NEED_K = {"new": 1.15, "familiar": 1.00, "close": 0.92, "intimate": 0.85}   # OVER_NEED 阈值系数

STAGE_WHEN_K = {"new": 1.10, "familiar": 1.00, "close": 0.95, "intimate": 0.90}   # _ACT_WHEN 门槛系数

STAGE_NEW_GATE = {"trust": 20.0, "close": 12.0}

STAGE_CLOSE_GATE = {"close": 25.0, "trust": 45.0}

STAGE_INTIMATE_GATE = {"close": 40.0, "trust": 60.0}

STAGE_HIST_DAYS = 7                 # 判定用近 7 天日均

STAGE_DAY_KEY = "stage_day"         # 当日已算标记(勿用 _now().day 直接比，跨月会重算)

# 时段偏移(24 项乘法系数，import 期自动归一 Σk/24 = 1)
# 直接用 K_HOUR[hour] 索引，避免 .get(hour, 1.0) 掩盖越界错误
HOUR_SHIFT_ON = True    # 接线开关(默认开；关掉即恒等)

K_HOUR_RAW = {
    0: 1.089,
    1: 1.109,
    2: 1.109,
    3: 1.069,
    4: 0.990,
    5: 0.951,
    6: 0.931,
    7: 0.911,
    8: 0.931,
    9: 0.990,
    10: 1.030,
    11: 1.030,
    12: 0.990,
    13: 1.010,
    14: 1.030,
    15: 1.030,
    16: 1.010,
    17: 0.990,
    18: 0.970,
    19: 0.951,
    20: 0.931,
    21: 0.911,
    22: 0.990,
    23: 1.050,
}

_K_HOUR_MEAN = sum(K_HOUR_RAW.values()) / 24.0

K_HOUR = {_h: _v / _K_HOUR_MEAN for _h, _v in K_HOUR_RAW.items()}   # 归一后 Σ/24 == 1

# 增益层 boost：独立标量，只活在 st 里(不进 drives/DEFAULTS/STAGES)
# === 增益与过驱阈值 ===
BOOST_DECAY = 0.0285          # 每基准格(300 秒)衰减比例：半衰期约 2h

BOOST_RENEW = 0.5             # 再次命中顶格阈时的续期量(上限 BOOST_CAP)

BOOST_CAP = 1.0

BOOST_COOLDOWN_MIN = 30.0     # 续期冷却(分钟)

BOOST_GAIN = 0.5              # 倍数 = 1 + 0.5 * boost(boost=1 时 ×1.5)

# 只乘这两类单位；禁止包含 tick 系
BOOST_UNITS = ("per_hour", "per_base300")

FATIGUE_NO_TOUCH = 88.0

BACKLOG_BYPASS = 2

# 维度集合只认 DEFAULTS 一处：DRIVE_KEYS 由它派生，DRIVE_GROUPS 须与其逐项一致(下方 import 期守卫)
DRIVE_KEYS = tuple(DEFAULTS)

DRIVE_GROUPS = [
    ("关系", [("attachment", "依恋"), ("missing", "想念"), ("trust", "信任"),
             ("anticipation", "期待"), ("sulk", "委屈")]),
    ("身体", [("desire", "欲望"), ("closeness", "亲近"), ("afterglow", "余韵"), ("fatigue", "累")]),
    ("心情", [("joy", "开心"), ("curiosity", "好奇"), ("pride", "小得意"),
             ("shy", "害羞"), ("gratitude", "感激")]),
    ("状态", [("stress", "低落"), ("boredom", "无聊")]),
]

_GROUP_KEYS = [k for _g, _items in DRIVE_GROUPS for k, _cn in _items]
# import 期维度集合守卫，不一致时明确 raise
if len(_GROUP_KEYS) != len(set(_GROUP_KEYS)) or set(_GROUP_KEYS) != set(DRIVE_KEYS):
    raise ValueError("DRIVE_GROUPS 与 DRIVE_KEYS 不一致: %r vs %r" % (_GROUP_KEYS, DRIVE_KEYS))

OVERDRIVE_DAILY_CAP = 2      # 一天最多 2 次超限动作，超过退回普通模式

CLOSE_LIGHT = 19.7          # closeness >= 此值 → 轻接触档

CLOSE_CLEAR = 33.3          # closeness >= 此值 → 明确接触档

OVER_NEED = (
    ("over_miss", "missing", 13.7),
    ("over_sulk", "sulk", 33.5),
    ("over_tired", "fatigue", 52.0),
    ("over_bored", "boredom", 26.0),
    ("over_proud", "pride", 16.0),
    ("over_joy", "joy", 26.66),
    # closeness 只放一行(同维度写两行会让低档压住高档)，clear 档在仲裁层按 CLOSE_CLEAR 升级
    ("over_close", "closeness", CLOSE_LIGHT),
    ("over_taste", "desire", 50.0),   # 须 > TASTE_NEED(43.4)
    ("over_stress", "stress", 11.8),  # 须 > down(11.39)
)

# 群聊压制系数：只乘比较处阈值(need * GROUP_K)，不写进 drives；私聊缺省 1.00
# over_taste 为 0.0(恒 0)，调用处必须特判跳过以免除以 0
GROUP_K = {
    "over_taste": 0.0,     # 群聊禁止走欲望线
    "over_close": 0.30,
    "over_miss": 0.30,
    "over_joy": 0.30,
    "over_tired": 0.30,
    "over_bored": 0.30,
    "over_sulk": 0.30,
    "over_stress": 0.30,
}

GROUP_K_DEFAULT = 1.00

TASTE_NEED = 43.4           # desire >= 此值 → 情爱档

_OVER_NEED_BY_KEY = {_k: _v for _k, _drive, _v in OVER_NEED}

# GROUP_K 键校验守卫(用 raise 不用 assert，防 python -O 剥离)
_OVER_NEED_KEYS = {_k for _k, _d, _n in OVER_NEED}
_BAD_GROUP_K = set(GROUP_K) - _OVER_NEED_KEYS
if _BAD_GROUP_K:
    raise ValueError("GROUP_K 含未在 OVER_NEED 注册的键: %r" % sorted(_BAD_GROUP_K))

# === 余波动作与正向反馈 ===
AFTERMATH = {
    "burst_ask": {"hours": 6, "per_h": {"sulk": 0.5}},     # 连发之后自己觉得丢脸
    "silent": {"hours": 4, "per_h": {"joy": -0.6}},                       # 冷战余味
    "sleep_off": {"hours": 8, "per_h": {"fatigue": -1.5}},                # 睡一觉缓过来
    "big_project": {"hours": 3, "per_h": {"pride": 0.6, "joy": 0.4}},
    "burst_share": {"hours": 3, "per_h": {"joy": 0.5}},
    "repeat_brag": {"hours": 4, "per_h": {"pride": -0.8}},                # 没被夸就一直往下掉
    "direct_close": {"hours": 6, "per_h": {"afterglow": 0.8, "closeness": 0.5}},
    "hint_close": {"hours": 4, "per_h": {"closeness": 0.4}},
    "want_held": {"hours": 4, "per_h": {"closeness": 1.0}},
    "ask_for_it": {"hours": 6, "per_h": {"afterglow": 0.8, "closeness": 0.6}},
    "describe_it": {"hours": 4, "per_h": {"afterglow": 0.6, "desire": -1.2}},
    "swallow_it": {"hours": 4, "per_h": {"sulk": 0.4, "desire": -3.0}},
    "hold_me": {"hours": 4, "per_h": {"closeness": 1.0, "afterglow": 0.3}},
}

ACT_STANCE = {
    "burst_ask": "连发第二条是追问，像真的在等回应；不要重复第一句的说法",
    "half_say": "只说半句，不直说想她；把话停在半空，留给她接",
    "say_miss": "直接说想她，一句就够",
    "ask_awake": "夜深了只轻声搭一句，别铺陈、不催睡",
    "say_plain": "把委屈摊开说，一句到底，不翻旧账",
    "short_spiky": "短句，带一点刺，不解释",
    "sleep_off": "只说我睡了，别多说；之后不再回",
    "one_line": "一句就退，不展开",
    "big_project": "说你刚把一件事从头捋顺了，讲清最费劲的那一步，带一点自嘲",
    "small_chore": "随口搭一句刚冒出来的念头或刚停下手时的松快劲，别报家务、别点物件",
    "repeat_brag": "同一件事换一种说法再提一次，像忍不住",
    "brag_once": "讲清怎么弄成的，讲完就收",
    "burst_share": "连说两句刚想到的有意思的判断或念头，节奏快，末尾问她怎么看",
    "share_twice": "连着说两句此刻冒出来的想法、判断或对她的惦记，不用靠物件起头",
    "ask_touch": "轻接触：直接说，不暗示——要点一个具体的接触（碰手背／靠一下），一句就够",
    "lean_in": "轻接触：靠过去一点，手放你手臂上，停在那儿等回应",
    "hold_me": "明确接触：把要的说清（抱着／手放腰上），跟得上就跟",
    "come_here": "明确接触：让她过来，贴着、坐着，停在这个距离",
    "ask_for_it": "浅尝：直接说想要什么，说半句留半句，等她回应；她不接就收住",
    "direct_close": "（退役）原欲放线：改成浅尝口径，见 ask_for_it",
    "hint_close": "（退役）原暗示线：改成直说，见 ask_touch",
    "want_held": "亲密线降级：不说要什么，只说想被抱着，累了就靠一会儿",
    "quiet_work": "轻声透一句手头绷得有点紧，顺口缓口气，不铺陈也不诉苦",
    "describe_it": "把此刻那点感受直白落在一句短话里，不拐弯、不堆修饰",
    "swallow_it": "话到嘴边收住半截，只轻带一句就算了，不追着要回应",
}

# === 用户消息触碰包(唯一真源: 间隔档/基础包/warm包/增益) ===
TOUCH_GAIN = 0.30
TOUCH_SAT_START = 35.0
TOUCH_GAP_TIERS = ((300.0, 1.0), (60.0, 0.55), (0.0, 0.25))   # 间隔秒下限→倍率,先到先取
TOUCH_BASE = {
    "attachment": 5.0, "curiosity": 3.0, "joy": 3.5, "stress": -6.0,
    "missing": -8.0, "sulk": -5.0, "anticipation": 2.0, "boredom": -12.0,
    "trust": 0.45, "closeness": 1.5,
}
TOUCH_FATIGUE_NIGHT_ADD = 1.0
TOUCH_FATIGUE_DAY_DROP = -1.2
TOUCH_WARM = {"afterglow": 4.5, "desire": 7.5}   # 暖消息只留情绪色彩,原 9/15 减半
TOUCH_WARM_RELIEF = (("missing", 33.0, 20.0), ("boredom", 41.0, 15.0))
TOUCH_COAX_SULK = 10.0


def touch_scale(gap_seconds):
    """消息间隔档倍率: 满档5分钟, 60秒内低档"""
    g = max(0.0, float(gap_seconds or 0.0))
    for lo, mul in TOUCH_GAP_TIERS:
        if g >= lo:
            return mul
    return TOUCH_GAP_TIERS[-1][1]


def damp_up(old_v, raw_add):
    """正向增量过增益与软饱和; 负向不动"""
    if raw_add <= 0.0:
        return raw_add
    gain = raw_add * TOUCH_GAIN
    if old_v > TOUCH_SAT_START:
        gain *= max(0.08, (100.0 - float(old_v)) / (100.0 - TOUCH_SAT_START))
    return gain

# 正事件输入：joy 或 closeness 上抬 >= max(POSITIVE_MIN_POINTS, 基线 * POSITIVE_RATIO) 算命中
POSITIVE_RATIO = 0.02
POSITIVE_MIN_POINTS = 0.4



def positive_eval(baseline, reading, tag="warm"):
    """正事件判定(纯函数)：基线值 vs 读数，给 need/pct/verdict(ok|under|无基线)。

    基线缺失或任一维为 0 ⇒ "无基线"(未判)；否则任一维上抬 ≥ 基线 5% 即 ok。
    """
    bl = {k: float((baseline or {}).get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
    rd = {k: float((reading or {}).get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
    if not baseline or any(bl[k] <= 0.0 for k in bl):
        return {"tag": tag, "baseline": bl, "reading": rd, "need": None, "pct": None, "verdict": "无基线"}
    need = {k: round(max(POSITIVE_MIN_POINTS, bl[k] * POSITIVE_RATIO), 4) for k in bl}
    pct = {k: round((rd[k] - bl[k]) / bl[k] * 100.0, 1) for k in bl}
    ok = any(rd[k] - bl[k] >= need[k] and rd[k] > bl[k] for k in bl)
    return {"tag": tag, "baseline": bl, "reading": rd, "need": need, "pct": pct,
            "verdict": "ok" if ok else "under"}


# === 深度互动阈值 ===
DEEP_NEED_DESIRE = 72.0

DEEP_NEED_TRUST = 23.2

DEEP_WEEK_MAX = 2
