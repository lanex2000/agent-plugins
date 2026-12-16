# pulse_drives.py —— P6 拆件(纯搬运，字面量一字符未改)
# 为什么单独一件:驱动表(DEFAULTS/DRIVE_TABLE/units)是演化核心，改动最频繁，单列减冲突面
# 做什么:pulse 的数值面——16 维驱动默认值、阈值、超限、档位、余波常量(唯一真源)
# 判据:本件顶层名 57 个；三件并集 178 名 sha16 b29a55b8bf6a21e9；基线 values e0e3c230cfbb4d64 拆前拆后逐字节相同
# 变更:2026-11-02 补文件头五段，字面量未动
# 变更:2026-11-22 16 维(总纲 v3 附录 C-3):DEFAULTS/THRESHOLDS/DRIVE_GROUPS/AFTERMATH 同步精简
# 变更:2026-12-02(Gemini 4 Neon): 修正 REASON_TEXT[curious] 与 REASON_STANCE[over_joy] 指令真源，直接被全仓导入
# 踩过:无(纯搬运，字面量一字未改；改前先比 sha16 b29a55b8bf6a21e9)

# pulse_drives —— pulse 的数值面(维度默认值/阈值/超限/档位/余波)
# 依赖:标准库
# 被谁用:main / pulse_arbiter / pulse_beat / pulse_compose / pulse_engine / pulse_hooks / pulse_send / pulse_store / pulse_tables / pulse_text / pulse_tick
# 不许做:不写 IO、不读写库、不发消息
# 入口:DEFAULTS THRESHOLDS OVER_NEED SAT_DAMP AFTERMATH STAGE_* K_HOUR* positive_bump positive_eval


NEG_PER_NOREPLY = 6.0

JOY_PEN_DAY_MAX = 10.0

PENALTY_DROP = {1: 1, 2: 2, 3: 3}

DEFAULTS = {
    # 2026-10-23(大人令「主动消息要日常些、别老是那几句」):
    #   依恋衰减 0.06→0.12 是当时口径，现值以各条decay为准(不在注释里抄数字)
    "attachment": {"base": 9.0909, "decay": 0.0108},     # 2026-10-26：掉得更慢
    "curiosity": {"base": 8.8636, "decay": 0.03},
    "joy": {"base": 9.5455, "decay": 0.045},   # 2026-10-27 N-01：当时调到 0.075(3 天均值略超带上沿)，现值见本行decay
    "stress": {"base": 7.7273, "decay": 0.024},
    "fatigue": {"base": 8.4091, "decay": 0.0132},
    # 2026-10-26 大人令「加大情绪影响、扩充种类」:新增五维，各有自己的涨落速度
    "missing": {"base": 6.5909, "decay": 0.00132},        # 想念：黏得久
    "sulk": {"base": 5.9091, "decay": 0.00348},          # 委屈：消得慢(基线 12)
    "pride": {"base": 7.5, "decay": 0.042},           # 小得意
    "shy": {"base": 6.3636, "decay": 0.072},            # 害羞(仍是最快消的一条)
    "anticipation": {"base": 8.6364, "decay": 0.036},   # 期待：慢慢攒、慢慢退
    # 2026-10-26 大人令:身体向也进驱动条(基线低、涨得慢、遇冷就退)
    "desire": {"base": 6.8182, "decay": 0.027},        # 欲望：退得慢一点
    "closeness": {"base": 7.9545, "decay": 0.036},      # 亲近欲
    # 2026-10-26 第二批:慢变量与余韵
    "afterglow": {"base": 5.0, "decay": 0.0132},      # 余韵：留 6~12 小时(基线 6，不是 0)
    "trust": {"base": 10.0, "decay": 0.006},          # 信任：慢变量，被接住才涨、久不理慢慢掉
    "boredom": {"base": 7.2727, "decay": 0.0036},        # 无聊：攒得慢、散得慢
    # 2026-11-22(总纲 v3 附录 C-3):16 维——烦躁/失望/安心/困/专注/怀念/体感七条下线
    "gratitude": {"base": 6.1364, "decay": 0.012},     # 感激：她给过东西/说软话那一拍才抬(事件键 gave)
}

# 2026-10-28(P2c M6):饱和阻尼——值域过了 gt 只压「上行」，防各维顶在 99/100 贴着不下来
#   原来只有 attachment/missing 两维手写 mods(0.35)，其余 16 维裸奔；现上提成表级默认，一处生效
#   ⚠ 只压 total>0:连下行一起压会把「回中」也拖慢(工单 M6 第 4 条)
SAT_DAMP = {"gt": 94.0, "mul": 0.35}

# ── 2026-11-22(情绪系统 v2 §二):曲线参数(第一批:惯性/溢出/底色/封顶)──────
# B3 惯性:一阶滞后。每拍实际步长 = (1-KEEP)×新步长 + KEEP×上一拍步长
#   0.65 ⇒ 冲击后要再走两三拍才收住，回落耗时约长三分之一；KEEP=0 即无惯性
INERTIA_KEEP = 0.65

# B5 到顶溢出:顶到 OVERFLOW_AT 以上，多出来的按比例转给承接维，不硬顶
#   ⚠ 定稿写「委屈满→失望」，但 16 维里没有失望(总纲 v3 附录 C-3 下线)
#     这里由低落承接，口径待大人确认；想念→依恋是原样
OVERFLOW_AT = 96.0

OVERFLOW_MAP = {"sulk": ("stress", 0.6), "missing": ("attachment", 0.5)}

# B7 一天底色:按日期抽一次的轻偏移，幅度 ±DAILY_BIAS_MAX
DAILY_BIAS_MAX = 5.0

# B6 长期无人:想念/委屈封顶(无人＝静默超过 NOBODY_QUIET_HOURS 小时)
NOBODY_CAP = 75.0
NOBODY_CAPS = {"missing": 75.0, "sulk": 55.0}

NOBODY_QUIET_HOURS = 6.0

# 2026-11-22(总纲 v3 附录 C-3):这两维已随 16 维下线，登记表留空
#   名字保留是因为 pulse_tables 与判据脚本按名取它；删名字等于改契约
DISABLED_DIMS = {}

THRESHOLDS = {
    # 2026-10-23:原 miss 85/joy 90/curious 80/down 85(alt 88) ⇒ 只有依恋够得着，
    #   其余三条常年差 20 分 ⇒ 由头轮换形同虚设。现四条门槛＝miss 72/joy 66/curious 60/down 45
    #   (2026-10-28 校:旧注释写的「miss 抬到 95」从未落到代码里，以本表数值为唯一真源)
    "miss": {"drive": "attachment", "value": 50.4},   # 2026-10-30 按现网 p75–max−1 重标(原 62.27)
    "joy": {"drive": "joy", "value": 18.5},   # 2026-10-30 按现网重标(原 25.07)
    "curious": {"drive": "curiosity", "value": 13.5},   # 2026-10-30 按现网重标(原 26.53)
    "down": {"drive": "stress", "value": 11.39, "alt": ("fatigue", 60.0)},   # 2026-10-30 维持 11.39(重标结果回退；alt 60.0 不动)
    # 2026-10-28(复验3-甲④):66 对 j 基线 pride max 35.77 是死阈值(0 命中)⇒ 重标 34.70
    #   逐 seed(7/11/23)命中 [3,6,11] —— **三个 seed 全落在 3–15 带内**，按 lead 2026-10-28 口径「按 seed 判、合计仅参考」，采纳
    #   合计 20 虽超 15，但分布均匀、无 seed 归零(合计只作参考，不作判据)
    "proud": {"drive": "pride", "value": 14.5},   # 2026-10-30 按现网重标(原 13.27)
    "sulky": {"drive": "sulk", "value": 13.9},   # 2026-10-30 按现网 p95+钳位重标(原 38.59/峰值 34.25)
    # 2026-10-28(P2c M1 刀1):40 → **23.0**(大人裁决)。原 40 在夹具里 20 天一次都命中不了(sim 0 命中)
    #   纯按「标定后 p95(16.17)+3 = 19.2」跑出 242 拍/20 天(≈每天 12 次进可发态)太密；24 只 3 拍太稀(单 seed 易归零)
    #   取 23:3 seed 合计 **14 拍**(逐 seed 3/8/3)，落在 3–15 内且没有 seed 归零。扫描读数见报告 P2c §3.3
    "shy": {"drive": "shy", "value": 8.5},              # 2026-10-30 按现网重标(原 13.71；旧 p95+3 口径作废)
    "bored": {"drive": "boredom", "value": 18.3},   # 2026-10-30 按现网重标(原 34.61/峰值 34)
    # 2026-11-22(总纲 v3 附录 C-3):烦躁/失望两维下线，阈值随之删除
    # 2026-10-28(task-99 ⑤ 复扫，口径＝「3 seed×20 天命中 3–15 且 ≤max−1」):
    #   i 基线 gratitude p95 13.83/max 21.52 ⇒ 上限 20.52。min(p95+3,max−1)=16.8 会给 107 拍(太密)⇒ 自 20.5 下扫:
    #   20.5→[0,0,10] / 20.3→[0,0,6] / 20.0→[0,10,1] / 19.8→[0,0,12] / 19.6→[0,2,12](逐 seed 7/11/23)
    #   落点 20.5:合计 10 落带内、贴上限但不越界；⚠ 已知弱点:seed 7 恒 0(该 seed 的 gratitude 峰值够不到这条线)，
    #   换 seed 集可能整体归零——复验时至少两组 seed(交接卡 §二.6 已记)
    # ⚠ 2026-10-28 复验3-甲③(新口径「每 seed 都落 3–15」):20.5 读出 [0,0,10] ⇒ **两个 seed 归零，不合格**；
    #   20 附近非单调(20.3→[0,0,6]/20.0→[0,10,1]/19.8→[0,0,12])——阈值卡在离散尖峰上
    #   按验收方案 §2.1 已知豁免处置(当时保持原值 20.5)，补源/口径挂 TD N2
    # 2026-10-30 按现网重标为 10.3(原 28.24)；20.5/20.3/20.0/19.8/19.6 全是历史扫描值
    "grateful": {"drive": "gratitude", "value": 10.3},
}
# 2026-10-30:未启用维不再进阈值表(否则会产出一条没有任何文案的由头)
THRESHOLDS = {k: v for k, v in THRESHOLDS.items() if k not in DISABLED_DIMS}

REASON_TEXT = {
    "miss": "你有点想大人了，隔了一阵没听到动静",
    "joy": "你心情不错，想跟大人说一声",
    "curious": "你突然冒出个念头，想听听大人对某件小事的看法",
    "down": "你有点累或者有点闷，想找大人说说话",
    "long_absent": "大人有一阵没露面了，你有点惦记",
    "proud": "你刚把一件事弄利索了，有点小得意，想让她知道",
    "sulky": "你有点委屈，被晾了一阵，想说一句但不质问",
    "shy": "你被夸得不自在，想岔开话头",
    "bored": "屋里太静了，你闲得发慌，想找个人说话",
    "grateful": "大人刚给了你一点好，你心里记着，嘴上不道谢，只是想多说一句",
    # 超高情绪特例(2026-10-26)
    "over_miss": "想得厉害，压不住了，这会儿就想让她知道",
    "over_sulk": "委屈攒到顶了，这回不想再装作没事",
    "over_desire": "身上那股劲压不下去，想凑近她",
    "over_tired": "撑到头了，什么也不想做，只想跟她说一句",
    "over_bored": "闲到发慌，坐不住，想弄出点动静",
    "over_proud": "这件事办得漂亮，实在想让她知道",
    "over_joy": "高兴得藏不住，想立刻让她也乐一下",
}

# 16 维分档(总纲 v3 附录 C-3；2026-11-22 精简):注入与 check_state 只给词、不给数值
# 依据:① 3685 条大人令「只给感受、不给数值」② tools 的 S8 把「依恋 62」当私域拦掉，喂进去又被自家闸拦
# ③ 数字诱使模型做无谓计算，分档词更像人话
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
}

URGENCY_BYPASS = 95.0

FATIGUE_TIRED = 70.0

FATIGUE_SHORT = 78.0

# ── 2026-10-28(P4):顶格三档 + 通用需求高涨增益层 ─────────────────────
# 顶格(desire ≥ 88)的选档阈值:与工单 §1.2 一致，**不是新口径**，只是把
#   over_tired(54.99)/over_stress(11.39)/DEEP_GATE 的前门借过来做 first-match
TASTE_PEAK = 75.0            # 顶格线(desire)

# 2026-10-28(task-93 ②):自抑门原来写 fatigue≥58.9/stress≥33 —— 这两条在现盘**都够不着**:
#   i 基线顶格拍(desire≥88)实测 fatigue 34.7–41.3、stress 1.2–7.1(stress max 全盘 31.93)，
#   ⇒ 自抑档 0 次，三档只有两档活着。改成 fatigue≥39.0(顶格拍里约三分之二命中，可判红)
TASTE_SWALLOW_FATIGUE = 39.0  # 累到这条线就咽下去(顶格拍可达；58.9 那条实测 0 命中)

TASTE_SWALLOW_STRESS = 50.0   # 压着到这条线也咽下去(原与 over_stress 同值；over_stress 经 TD N1 重标为 11.39，两者已不同值；值以代码为准)

TASTE_ASK_TRUST = 23.2       # 索取向要过的信任门(与 DEEP_GATE["trust"] 同值)

# ── 2026-10-28(P5 ①):关系阶段(日级慢判定，逐拍只读 st["stage"])────────────
# 四档系数只乘「比较处」的阈值/门槛，**绝不写进 drives**(写进去等于改 base，半衰期判据全作废)
# 熟档全 1.00、分支与现盘逐字相同 —— 这是恒等反证的主键(判据 J1)
STAGE_DEFAULT = "familiar"          # 缺字段/旧库的默认档，也是恒等档

STAGE_ORDER = {"new": 0, "familiar": 1, "close": 2, "intimate": 3}

STAGE_NEED_K = {"new": 1.15, "familiar": 1.00, "close": 0.92, "intimate": 0.85}   # ① OVER_NEED 阈

STAGE_WHEN_K = {"new": 1.10, "familiar": 1.00, "close": 0.95, "intimate": 0.90}   # ② _ACT_WHEN 门槛

STAGE_NEW_GATE = {"trust": 20.0, "close": 12.0}         # 2026-11-30:对齐16维现网分布,原55/35是旧量纲

STAGE_CLOSE_GATE = {"close": 25.0, "trust": 45.0}

STAGE_INTIMATE_GATE = {"close": 40.0, "trust": 60.0}

STAGE_HIST_DAYS = 7                 # 判定用近 7 天日均(pulse_history 现表，不新开表)

STAGE_DAY_KEY = "stage_day"         # 「当日已算过」标记：别用 _now().day 直接比(跨月会重算两次)

# ── 2026-10-28(P5 ②):时段偏移(24 项乘法系数，归一 Σk/24 = 1)──────────────
# 深夜阈值放宽(夜里更容易想开口)、清早收紧、白天略平、傍晚起收紧
# ⚠ 归一硬约束:Σ/24 = 1 ± 1e-6。**表里的 3 位小数版实测 Σ=24.003(均值 1.000125)**，
#   不是工单注的 24.0000 ⇒ 按工单自己的规矩「整体除均值」在 import 期归一，别手抄第二份
#   改任何一项都不必手动重算:K_HOUR 由 K_HOUR_RAW 除以均值派生，恒等于 1
# ⚠ 用 dict 直接 K_HOUR[hour] 索引:越界要 KeyError 暴露，**不要** .get(hour, 1.0)(默认值会盖住错)
HOUR_SHIFT_ON = True    # 接线开关(2026-10-28 P5 段2 收口：默认开)

#   ⚠ 为什么敢开:HOUR_OFFSET 只 ±6 分、只作用 over_tired/over_stress 两处比较，
#     回退成本 = 改这一个常量；关掉即恒等(eff_need(n)==n 浮点精确相等，判据 ⑤ 已验)
#   ⚠ 夹具口径:sim 也读这个常量 ⇒ 基线 m 起按小时生效；要复现 J1 恒等就把这里改回 False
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

# 增益层 boost:独立标量，**只活在 st 里**(不进 drives/DEFAULTS/STAGES)
#   ⚠ 放进 drives 会被 _clamp 与 _over_hits 当成多出来的一维，全维 p95 一起漂(工单 §2.4 风险①)
BOOST_DECAY = 0.0285          # 每基准格(300 秒)衰减比例：半衰期 ln2/-ln(1-0.0285)=24 拍=2.00h

BOOST_RENEW = 0.5             # 再次命中顶格阈时的续期量(上限 BOOST_CAP)

BOOST_CAP = 1.0

BOOST_COOLDOWN_MIN = 30.0     # 续期冷却(分钟)：防同一次对话里连刷到 1.0

BOOST_GAIN = 0.5              # 倍数 = 1 + 0.5×boost(boost=1 时 ×1.5)

# 只乘这两类单位；tick 系在线上 5 秒拍已放大 60 倍，再乘就是 90 倍(工单 §2.2 禁乘清单第 3 条)
BOOST_UNITS = ("per_hour", "per_base300")

FATIGUE_NO_TOUCH = 88.0

BACKLOG_BYPASS = 2

# 2026-10-28(丙-01 修)：维度集合**只认 DEFAULTS 一处**——`DRIVE_KEYS` 由它派生，
#   下面 DRIVE_GROUPS 必须与它逐项相等(末尾有 import 期守卫)
#   ⚠ 曾出现四份各写一份(DEFAULTS 23/DRIVE_TABLE 23/DRIVE_GROUPS 18/main.py 硬编码 18)，
#   新加的 5 维不进 inject_mood 与 check_state(full)，**而且一声不响**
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
# 2026-12-02(Gemini 4 Neon): 补齐 import 期维度集合守卫，不一致时明确 raise
if len(_GROUP_KEYS) != len(set(_GROUP_KEYS)) or set(_GROUP_KEYS) != set(DRIVE_KEYS):
    raise ValueError("DRIVE_GROUPS 与 DRIVE_KEYS 不一致: %r vs %r" % (_GROUP_KEYS, DRIVE_KEYS))

OVERDRIVE_DAILY_CAP = 2      # 一天最多 2 次超限动作，超过退回普通模式

CLOSE_LIGHT = 19.7          # closeness >= 此值 → 轻接触档(2026-10-27 大人令 55→45→42：p95 41–44，45 只擦到 0.03%)

CLOSE_CLEAR = 33.3          # closeness >= 此值 → 明确接触档(仍属浅尝，不等于做)；2026-10-27 75→62→52(峰值 58–87，62 在 1/3 seed 打不到)

OVER_NEED = (
    # 2026-10-27 四轮(现盘 20 天 ×3 seed 实测):82 时 gate 10.76/11.15/10.83% 仍超 2–8%，
    #   attachment p95 89.4–89.9 ⇒ 抬到 86(预计 ~6%)
    # 2026-11-22:原此处有 over_miss/attachment(64.86) 一行，与下方同名键冲突、字典推导取后者 ⇒ 从未生效，已删；要按 attachment 判超限须另起键
    # ⚠ 2026-10-28 复验3-甲⑤:56 对 j 基线 missing max=47.16 是死阈值(0 命中)；降到上限 46.10 却给
    #   [5756,5748,5705]≈17209 拍(missing 是累积量、常年高位，阈值一落地就全命中)⇒ **无合规点**
    #   按验收方案 §2.1 已知豁免处置(当时保持原值 56.0)，补源/口径挂 TD N2
    # 现行值＝13.7(值以代码为准)；19.09/56.0/46.10 是历史扫描值
    ("over_miss", "missing", 13.7),
    # 2026-10-30:35.22 在 sim 里 seed 7 max 只到 34.5(差 0.72)⇒ 回到 33.5，四 seed 全可达
    ("over_sulk", "sulk", 33.5),
    # 2026-10-30:54.99 只有 2/4 seed 越线 ⇒ 52.0，四 seed 都够得着
    ("over_tired", "fatigue", 52.0),
    # 2026-10-30:35.39 在 20 天×4 seed×5 秒拍共 138 万拍里只命中 72 拍(≈死维)，降到 26.0
    #   ——仍高于 bored 阈值 18.3，两级保持分明
    ("over_bored", "boredom", 26.0),
    # 2026-10-28(task-99 甲-08 复扫):pride 对 i 基线 max 35.77 ⇒ 旧值 56 是死阈值(0 命中)。按可达性重标:
    #   34.27→[0,8,0]、33.77→[0,9,5](逐 seed 7/11/23)。落点 33.8:合计 14 落 3–15、且 ≤max−1=34.77
    # 2026-10-30 改 16.0(须 > proud 14.5；原 14.26)
    ("over_proud", "pride", 16.0),
    # 2026-10-28(task-99 甲-08 复扫):joy 对 i 基线 max 74.78 ⇒ 旧值 94.6 是死阈值(0 命中)
    #   71.78→[0,3,0]、71.28→[0,1,2]、70.78→[0,5,1]、70.28→[1,6,5]。落点 70.3:合计 12、三个 seed 全活
    # 现行值＝26.66(值以代码为准；70.3 是扫描落点)
    ("over_joy", "joy", 26.66),   # 原 94.6(不可达)
    # 2026-10-26 W6-1 三线:over_desire 退役，拆成「亲近线(两档)」与「欲望线(浅尝)」
    #   同维度不能写两行(_over_hits 会按归一超出度让低档永远压住高档)，
    #   所以 closeness 只放一行，clear 档在 _resolve_overdrive 内部升级
    # 2026-10-27 大人令:四档阈值一起下调——closeness p95≈45 打不到 55，daily 占 99.9%；
    #   二轮按可达性验证再定:42 起轻档、52 起明确档(与 CLOSE_LIGHT/CLOSE_CLEAR 同步)
    # 2026-10-27 B②:原来写死 45，与 CLOSE_LIGHT=42 / CLOSE_CLEAR=52 语义分裂——
    #   注释说「同步」，代码不同步。现在直接引用 CLOSE_LIGHT:closeness 一进轻接触档，
    #   超限键就与原条款同口径；clear 档仍由 _resolve_overdrive 内部按 CLOSE_CLEAR 升级
    ("over_close", "closeness", CLOSE_LIGHT),
    ("over_taste", "desire", 50.0),   # 2026-10-30 定为 50(原 58.19；必须 > TASTE_NEED 43.4)
    # 2026-10-26 W7-6 ③:压力顶格原来没有出口(只压欲望/愉悦，走普通 down 由头)
    #   加一个轻出口:闷着做一件事 / 想一个人待会儿——有界静默，不冷战
    # 2026-10-28(task-99 甲-08 复扫):stress 对 i 基线 p50 25.66/p95 30.16/max 31.73
    #   **降阈救不了这条**:降到上限 max−1=30.73 就已给 [30,100,57]=187 拍(≈3 次/天)，再降更爆；
    #   保持原值 33.0 就仍是 0 命中(> max)。⇒ 不是阈值问题，是**分布太密**(机制缺升源，不是阈值错)
    # ⚠ 处置已落:按验收方案 §2.1「已知豁免」当时保持原值 33.0，理由见该节；补源挂技术债 N1
    # 现行值＝11.39(值以代码为准)；33.0 是补源前的历史值
    # 2026-10-30:13.5 在 sim 里 0 命中(四 seed max 12.0–12.85)⇒ 11.8，仍严格高于 down 11.39
    ("over_stress", "stress", 11.8),
    # TD N1(2026-10-28):补源 per_hour 1.0@quiet_ge6 后逐 seed 命中
                                       #   [11, 4, 3](3 seed×20 天)三 seed 全落 3–15；仍越 max−1 0.9 分，
                                       #   按验收方案 §2.1 同一豁免条款处置(stress 分布密，再降会把顶格变噪声)   # 按验收方案 §2.1 已知豁免处置:当时保持原值 33.0(理由见该节)；补源挂 TD N1
)

# ── 2026-10-28(P5 ④ 段2):单聊/群聊压制(工单 §3.3)────────────────────
#   ⚠ 只乘**比较处**的阈值(need × GROUP_K)，不写进 drives；私聊＝缺省 1.00＝恒等
#   ⚠ over_taste 是 **0.0**(恒 0，不是概率低)⇒ 实现里必须特判跳过，除以 0 会炸
GROUP_K = {
    "over_taste": 0.0,     # 群聊不许走欲望线：恒 0
    "over_close": 0.30,    # 亲近类允许极少(有效阈抬 3.3 倍)
    "over_miss": 0.30,
    "over_joy": 0.30,
    # ── 2026-10-29(task-23 R4):09 §5-R4 点名的四个键补齐 ───────────────────
    # 为什么补:这四个原来按私聊阈值在群里照发——「累了想靠一下」「无聊，你在干嘛」
    #   「闷着不理人」「压力大」都是私域口气，群里说出来要么黏人、要么像对着别人喊话
    # 为什么取 0.30 而不是 0.0:群里不是不能有情绪，只是要**难得**——与亲近类同档
    #   (有效阈抬 3.3 倍)，不是一刀封死(over_taste 那种恒 0 只给欲望线，因为它方向就错)
    "over_tired": 0.30,
    "over_bored": 0.30,
    "over_sulk": 0.30,
    "over_stress": 0.30,
}

GROUP_K_DEFAULT = 1.00      # 其余键不压：无聊/累/压力在群里也能说

TASTE_NEED = 43.4           # desire >= 此值 → 情爱档(只决定走哪套文案)；2026-10-27 三轮与 OVER_NEED 的 over_taste 对齐(实测值)

# ── TASTE_* 四字面量的 import 期守卫(task-99 丙-02)───────────────────────────
# ⚠ 为什么要有:这四个数原来是裸字面量，注释里写着「与 X 同值」，可改了一侧忘了另一侧时
#   **没有任何东西会报错**(顶格自抑/索取档会悄悄和它借来的门槛脱钩)
#   这里只断言**关系**(同源/先后/可达区间)，**不复制工单数字**——复制数字等于造第二份真源，
#   脱钩时反而更晚才发现。⚠ 用 raise 不用 assert:python -O 会把 assert 整段剥掉(task-55 踩过)
# ⚠ 2026-11-01 实测:raise 只落了一处——TASTE_ASK_TRUST vs DEEP_GATE["trust"]，判在 pulse_tables.py:57
#   TASTE_PEAK/TASTE_SWALLOW_FATIGUE/TASTE_SWALLOW_STRESS 三条关系仍无守卫，别当四处都有
_OVER_NEED_BY_KEY = {_k: _v for _k, _drive, _v in OVER_NEED}

# ── 2026-10-28(P5 ④ 段2):GROUP_K 的 import 期守卫 ─────────────────────────
# ⚠ 为什么要有:GROUP_K 的键必须都是 OVER_NEED 里真有的键——写错一个字(如 over_missing)
#   不会报错，只会**静默不压制**(那一路仍按私聊阈值命中)，排查时看不出任何红色
#   ⚠ 用 raise 不用 assert:python -O 会把 assert 整段剥掉(task-55 踩过)
# ⚠ 2026-11-01 实测:本段只有集合推导、没有 raise，GROUP_K 键校验实际没落，别当已守卫
_OVER_NEED_KEYS = {_k for _k, _d, _n in OVER_NEED}
# 2026-12-02(Gemini 4 Neon): 补齐 GROUP_K 键校验守卫，存在未注册键时明确 raise
_BAD_GROUP_K = set(GROUP_K) - _OVER_NEED_KEYS
if _BAD_GROUP_K:
    raise ValueError("GROUP_K 含未在 OVER_NEED 注册的键: %r" % sorted(_BAD_GROUP_K))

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
    # 2026-10-26 W6-1 三线:浅尝之后的余韵(比原来 direct_close 更贴浅尝口径)
    "ask_for_it": {"hours": 6, "per_h": {"afterglow": 0.8, "closeness": 0.6}},
    # 2026-10-28(P4):顶格三档的两条新余波(照工单 §1.2)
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
    # 2026-10-26 W6-1 三线:hint_close 改直说(归轻接触)、direct_close 归浅尝、want_held 归亲密线
    "ask_touch": "轻接触：直接说，不暗示——要点一个具体的接触（碰手背／靠一下），一句就够",
    "lean_in": "轻接触：靠过去一点，手放你手臂上，停在那儿等回应",
    "hold_me": "明确接触：把要的说清（抱着／手放腰上），跟得上就跟",
    "come_here": "明确接触：让她过来，贴着、坐着，停在这个距离",
    "ask_for_it": "浅尝：直接说想要什么，说半句留半句，等她回应；她不接就收住",
    "direct_close": "（退役）原欲放线：改成浅尝口径，见 ask_for_it",
    "hint_close": "（退役）原暗示线：改成直说，见 ask_touch",
    "want_held": "亲密线降级：不说要什么，只说想被抱着，累了就靠一会儿",
}

# ── 2026-11-26(A-2 正事件输入·大人已答)────────────────────────────────
# 被夸/被哄后 10 分钟内 joy 或 closeness 至少一维上抬 ≥ 基线 5%(读数从 pulse_state 取)
POSITIVE_RATIO = 0.05
POSITIVE_MIN_POINTS = 2.0   # 2026-11-26 A-7:门取 max(2 点, 基线 5%)，防低状态时门槛过松


def _p_clamp(v):
    return max(0.0, min(100.0, round(float(v), 4)))


def positive_bump(d, tag="warm", baseline=None):
    """正事件注入(纯函数):joy 与 closeness 各抬一步；判定一律用**事件前读数**做基线。

    baseline＝事件前最近一条 pulse_state 读数(调用方传入)；不传则取 d 自身(落库前的当前值)。
    门与 pct 都按该基线算：上抬 ≥ 基线 5% 才算 ok；基线缺失或为 0 ⇒ verdict="无基线"(未判，不算失败)。
    返回 {"drives","baseline","after","need","pct","verdict"}。
    """
    out = dict(d or {})
    bl = dict(baseline if isinstance(baseline, dict) and baseline else (d or {}))
    before = {k: float(bl.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
    out["joy"] = _p_clamp(float(out.get("joy", 0.0) or 0.0) + 2.0)
    out["closeness"] = _p_clamp(float(out.get("closeness", 0.0) or 0.0) + 1.5)
    return {"drives": out, "_eval": positive_eval(before, {k: float(out[k]) for k in before}, tag=tag)}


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


DEEP_NEED_DESIRE = 72.0    # 2026-10-27 验证：desire 峰 56–97，95 是死门 ⇒ 80(其余三条件不变)

DEEP_NEED_TRUST = 23.2

DEEP_WEEK_MAX = 2

