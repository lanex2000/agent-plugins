# pulse_rules.py —— pulse 的时序、闸门、运行期常量与交互正则(vNext 唯一真源)
# 做什么:pulse 的时序/配额/超时常量、5 档心情短语表、6 个交互正则与重审闭环词表(唯一真源)
# 入口:TZ DATA_DIR DB_PATH TICK_* MODEL_TIMEOUT_S BEAT_TIMEOUT_S DAILY_SEND_CAP MOOD_STYLES EXCEPTION_WORDS PRIOR_* DAYPART_HINT
# 判据:python3 -m compileall -q astr-pulse 通过；时序/配额常量与交互正则加载零副作用
# 变更:2026-12-02(Gemini 4 Neon): 迁入原 pulse_const 6 个运行期常量、MOOD_STYLES、6 个交互正则与重审闭环常量，废除 pulse_const/pools
# 踩过:TICK_BASE_SECONDS 必须是 TICK_SECONDS 的整数倍；MOOD_STYLES 迁出时须清掉旧家务/查岗脏词
import os
import re
from datetime import timedelta, timezone

# === 路径与节拍常量 ===
TZ = timezone(timedelta(hours=8))          # 北京时间
DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "pulse.db")

TICK_SECONDS = 15           # 15 秒一拍；300 可整除
TICK_BASE_SECONDS = 300     # 情绪常数的「一拍」基准(5 分钟)
BASE_DT_HOURS = TICK_BASE_SECONDS / 3600.0

if TICK_BASE_SECONDS % TICK_SECONDS:
    raise ValueError("TICK_BASE_SECONDS 必须是 TICK_SECONDS 的整数倍：%r / %r"
                     % (TICK_BASE_SECONDS, TICK_SECONDS))

# 原 pulse_const.py:146-153 独占的 6 个运行期常量
MODEL_TIMEOUT_S = 20       # seconds：模型 HTTP(DS 直连)单次超时
# 放宽单拍超时上限至 70s，避免双模型+外发链路超时取消击穿发送记账
BEAT_TIMEOUT_S = 70        # seconds：_beat 整拍上限(超时 WARN 后抛出)
DAILY_SEND_CAP = 6         # 全天主动消息封顶 6 条
DECIDE_GAP_S = 600         # 两次决策尝试的最小间隔(秒)
SHAPE_SILENT_S = 3600      # 连拒三次静默(秒)

SNAPSHOT_SECONDS = 300     # pulse_history 快照间隔：5 分钟一行
MIN_QUIET_HOURS = 2.0      # 静默 2 小时才允许开口，避免刚聊完 1 小时就催
AWAY_SILENT_HOURS = 4.0    # 她明确说出门/去忙后静默 4 小时，等她回来再说
LONG_ABSENT_HOURS = 12.0   # 久未出现 12 小时
PRESENCE_MINUTES = 30
ASK_QUIET_IN_SCENE = 0.25
ASK_QUIET_IN_WINDOW = 20.0 / 60.0

QUIET_HOURS = (0, 6)       # 深夜(00:00–06:00)零主动
DAY_START_HOUR = QUIET_HOURS[1]
NIGHT_START_HOUR = 18

WINDOW_QUOTA = {"day": (1, 3), "night": (1, 3), "dawn": (0, 0)}
SLOT_HOURS = 4
SLOT_MAX = 1
COOLDOWN_RANGE = {"day": (1.5, 3.0), "night": (1.5, 2.5), "dawn": (2.0, 3.0)}

FLOOR_MIN_GAP_SEC = 3600
FLOOR_TOPIC_GAP_SEC = 1800
SOLILOQUY_GAP_MIN = 90
SOLILOQUY_FILE = os.path.join(DATA_DIR, "soliloquy.md")
IGNORE_HOURS = 6

BOOT_RUN_COOLDOWN_MINUTES = 30
BOOT_NOTICE_RETRY_MAX = 2
BOOT_NOTICE_RETRY_GAP_SECONDS = 15
BOOT_NOTICE_ATTEMPT_GAP_MIN = 10

DS_URL = "https://api.deepseek.com/chat/completions"
DS_MODEL = "deepseek-chat"

CLOCK_GAP_MIN = 120
CLOCK_RE = re.compile(
    r"(凌晨|早上|上午|中午|下午|傍晚|晚上|半夜|夜里|天亮|天黑|"
    r"[0-9０-９一两二三四五六七八九十]{1,2}\s*[:：]\s*[0-9０-９]{2}|"
    r"[0-9０-９一两二三四五六七八九十]{1,2}\s*点)"
)

# === 询问窗口与情绪风格 ===
ASK_WINDOW_DAYS = 7
ASK_MAX_IN_WINDOW = 2
ASK_GAP_HOURS = 72.0
ASK_DECLINE_MIN = 10
ASK_WINDOW_START = 19
ASK_WINDOW_END = 24
ASK_WINDOW_GRACE = 1
ASK_DAILY_MAX = 2
ASK_SULK_ON_REJECT = 10.0

OPEN_BAN_N = 5

# ── 迁自 pools/line.json 的五档心情短语表(已清理旧家务/查岗脏词) ───────────
MOOD_STYLES = {
    "暖": [
        "说一句软的，顺着当下接",
        "高兴藏在语气里，声线平稳",
        "顺着她的话轻快接一步，带半句自己的看法",
        "语气松快一点，顺着她此刻的状态说话",
        "把惦记藏在平实的接话里，多看她那边",
        "语气温热，顺手替她把话接圆",
    ],
    "温": [
        "语气放柔，顺着她刚才的话多接半步",
        "把话说慢一点",
        "嘴硬带一句提醒，落脚还是护着",
        "带一点护着她的家常口吻，自然接话",
        "话不用多，把关心落在她此刻的状态上",
        "轻轻接住她的情绪，多听半拍",
    ],
    "平": [
        "照常说话",
        "照常接话，随性自然",
        "顺着她的话自然答，带半句自己的判断",
        "语气平实，有话直说，不绕弯子",
    ],
    "冷": [
        "声音低一点，简短作答",
        "答完眼前这句就收住",
        "句子放短，语气沉一点",
        "先答清楚眼下这句，不多铺陈",
    ],
    "闷": [
        "话少半拍，只答表面这句",
        "先冷半拍把委屈咽回去，隔半句才露一点真话",
        "语气平一点，收着声线",
        "直接说眼下这点想法，不绕弯子",
    ],
}

# ── 迁自 pulse_pools.py 的 6 个交互正则 ───────────────────────────────────
# === 语义匹配正则 ===
_WARM_RE = re.compile(
    r"坐过来|坐过去|捏脸|蹭(?:蹭|一蹭|着)?|牵手|"
    r"抱抱|亲亲|贴贴|摸摸|亲爱的|想你了|要你|一起睡|上来|吻|舔|搂|"
    r"亲(?:一下|你|我|嘴)|抱(?!怨|歉|负)|摸(?!鱼|底|黑|清|索)|"
    r"靠(?:近|着你|着我|我|过来|一靠|一下)|(?<![粘补津创烧可])贴(?!纸|吧|条|图|片)|"
    r"(?<![回保取供采])暖(?!气|瓶|调)"
)

_PRAISE_RE = re.compile(
    r"厉害|不错|挺好|真牛|牛啊|太牛了|真棒|太棒了|好棒|做得好|夸奖|夸你|夸夸|好看|真行|可以啊|"
    r"(?<![衣克说驯信折佩不])服了(?:你|$|[，。！？!?,])|辛苦了"
)

_FILLER_ONLY_RE = re.compile(
    r"(?:嗯+|哦+|噢+|好+|行+|在+|对+|是+|啊+|呃+|知道了?|收到|明白|ok|okay|在吗|"
    r"[？?…\.。!！~～\s，,、]+)+",
    re.IGNORECASE,
)
_SHORT_ACK_RE = re.compile(
    r"^(?:好+|好呀|好的|好嘞|行+|可以|中|哈哈+|嘻嘻+|嗯嗯+|收到|明白|ok|okay|[!！~～，,。\s])+$",
    re.IGNORECASE,
)
_COLD_FILLER_RE = re.compile(
    r"^(?:哦+|噢+|嗯|呵呵|随便|无所谓|算了|懒得说|[.…。，,\s])+$",
    re.IGNORECASE,
)
_COAX_RE = re.compile(r"别气|不气|别生气|哄你|哄哄|我的错|我错了|对不起|抱歉|抱抱|贴贴|摸摸头|揉揉|陪你|乖")
_USER_DISTRESS_RE = re.compile(
    r"(?<!不)(?<!没)(?:累死了|好累|心累|被.{0,8}气|好委屈|受委屈|好难受|心里堵|烦死了|快崩溃|头好疼|胃疼|不舒服)"
)
_JOKE_MARK_RE = re.compile(r"哈哈|嘻嘻|狗头|🐶|😂|🤣|😜|开玩笑|逗你(?:的|玩)?")
_COLD_REJECT_RE = re.compile(r"^(?:我)?(?:不理你了?|别烦我|不想说话|不想理你|滚|一边去)[!！。，,\s]*$")

_BODY_FEEDBACK_RE = re.compile(
    r"呼吸|气声|闷哼|断句|吸气|抽气|喘|声音|哑|颤|抖|发抖|绷|发紧|发软|"
    r"发烫|发热|发麻|心跳|汗|咽|喉咙|指尖|肩|背|腰|腿|失控|僵"
)

_ACT_SEG_RE = re.compile(r"（[^）]*）|\([^)]*\)|\[[^\]]*\]")

_AWAY_RE = re.compile(
    r"(?<!你)(?<!她)(?<!他)(?<!你先)(?<!她先)(?<!他先)(?<!你快)(?<!你要)"
    r"(?:我|先|现在)?(?:(?<![放说发扔丢传送滚寄交递带搬拿拉推拔掏端倒流漏吐挤])(?:出去了?|出去一[下趟])|出门了?|出门一[下趟]|有事出去|先忙了?|去忙了?|"
    r"继续忙了?|接着忙了?|去开会|去上课|去洗澡|去睡了?|先睡了?|去买菜|去买东西|下楼一[下趟]|开车去了?|在外面忙|先出去)"
    r"(?!\s*(?:你的?|她的?|他的?|吗|没|了没|不|[?？]))"
)
_AWAY_PAST_RE = re.compile(r"昨天|前天|上次|那天|刚才.{0,4}回来|在外面吃")
_RETURN_RE = re.compile(
    r"(?:我)?(?:回来了?|到家了?|忙完了?|洗完了?|开完会了?|下课了?|睡醒了?|醒了)"
)

# ── 重审闭环常量(迁自 pools/daily.json、pools/mood.json、pulse_pools.py) ────
# === 先验与独白规则常量 ===
EXCEPTION_WORDS = (
    "渗", "漏", "霉", "异味", "摔碎", "摔了", "丢了", "坏了",
    "破了", "裂了", "塌了", "起皮", "渗水", "短路", "起毛", "见底",
)

DAYPART_HINT = {
    "上午": "上午多半在忙，一句就够",
    "下午": "下午正事多，说重点",
    "傍晚": "傍晚收工了，能多说半句",
    "凌晨": "这个点多数人已经睡了，声音放轻…别问「怎么还没睡」",
    "午后": "午后容易犯懒，语气可以松半分",
    "夜里": "夜里安静，话可以软一点…但不缠人",
    "深夜": "深夜安静，说一句就收…",
    "清晨": "刚醒的时段，话少…不急着办事",
}

PRIOR_MARKERS = (
    "上回", "上次", "上一回", "那回", "那天你", "那次你", "刚才你说", "刚你说",
    "你说过", "你讲过", "之前提过", "之前说好", "我们说好", "你还记得",
    "你忘了吗", "前阵子你说", "前几天你说", "你嫌", "你说要不要",
)
PRIOR_CORPUS_MSGS = 60
PRIOR_EVIDENCE_BIGRAMS = 2
PRIOR_STOP_BIGRAMS = {
    "让我", "你说", "我说", "大人", "一下", "这个", "那个", "什么", "可以", "就是",
    "今天", "这次", "现在", "还是", "没有", "也是",
}

# ── 独白预算与段闸 ────────────────────────────────────────────────────────
MONO_RATIO_MAX = 0.30
MONO_MIN_SAMPLES = 3
MONO_WINDOW_N = 10
MONO_SELF_WORDS = ("我", "自己", "屋里", "手边", "这会儿", "今天", "刚才")
MONO_STATE_WORDS = ("累", "困", "闷", "无聊", "高兴", "松快", "静", "睡了", "歇会儿", "闲着")
MONO_OBJ_WORDS = ("水", "杯子", "窗", "灯", "锅", "碗", "被子", "抹布", "活儿", "桌", "椅子", "茶")

CONTENT_RULE = (
    "内容：少报生活流（自己刚做了什么、屋里物象、家务细节），多闲聊——"
    "接她的话、聊一个判断或想法、猜猜她那边的状态；允许整句不带物象，不盘问行踪。"
)

CHAT_DENY_REASONS = ("reminder", "boot_notice")


# === 时段与豁免判定 ===
def slot_of(hour):
    """4 小时一段:00-04/04-08/08-12/12-16/16-20/20-24，自然整点切、不滑动。"""
    return int(hour) // SLOT_HOURS


def slot_bounds(hour):
    """该段起止整点 (start, end)，end 用 24 表示零点。"""
    s = slot_of(hour) * SLOT_HOURS
    return s, s + SLOT_HOURS


def exempt_flags(reason) -> tuple:
    """返回 (exempt_slot, exempt_quiet)。reminder 两档都免；boot_notice 只免 slot 档。"""
    r = str(reason or "").strip().lower()
    if r == "reminder":
        return True, True
    if r == "boot_notice":
        return True, False
    return False, False


def is_chat_reason(reason):
    """本次主动发送是否计入独白分母：reminder/boot_notice 不计，其余计。"""
    return str(reason or "").strip().lower() not in CHAT_DENY_REASONS


def is_monologue(text):
    """独白判定：不含你/您、不含问号、主体是自身状态或物象。"""
    t = str(text or "")
    if not t.strip():
        return False
    if ("你" in t) or ("您" in t):
        return False
    if ("?" in t) or ("？" in t):
        return False
    return any(w in t for w in MONO_SELF_WORDS + MONO_STATE_WORDS + MONO_OBJ_WORDS)


def slot_allow(slot_sent, max_n=None):
    """段闸：该 4h 段已发条数是否还放行。"""
    return int(slot_sent or 0) < int(SLOT_MAX if max_n is None else max_n)


def mono_window_blocked(hist, would_mono, window=None):
    """滚动窗独白预算：最近 10 条已发主动消息中独白 <= 30%。"""
    if not would_mono:
        return False
    n0 = MONO_WINDOW_N if window is None else int(window)
    h = [] if n0 <= 1 else list(hist or [])[-(n0 - 1):]
    n = len(h) + 1
    if n < MONO_MIN_SAMPLES:
        return False
    return (sum(1 for x in h if x) + 1) / float(n) > MONO_RATIO_MAX
