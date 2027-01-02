# pulse_rules.py —— pulse 的时序、闸门、运行期常量与交互正则(vNext 唯一真源)
# 做什么:pulse 的时序/配额/超时常量、5 档心情短语表、6 个交互正则与重审闭环词表(唯一真源)
# 入口:TZ DATA_DIR DB_PATH TICK_* MODEL_TIMEOUT_S BEAT_TIMEOUT_S DAILY_SEND_CAP MOOD_STYLES EXCEPTION_WORDS PRIOR_* DAYPART_HINT
# 判据:python3 -m compileall -q astr-pulse 通过；时序/配额常量与交互正则加载零副作用
# 变更:2026-12-02(Gemini 4 Neon): 迁入原 pulse_const 6 个运行期常量、MOOD_STYLES、6 个交互正则与重审闭环常量，废除 pulse_const/pools
# 变更:2026-12-29: 新增 TOPIC_GUARD 主题词表与 topic_hits_of，作为 compose 与 hooks 共用的语义重复护栏真源
# 变更:2026-12-29: 主题词表扩到工作插件/休息犯困/出门走动/名分关系
# 变更:2026-12-30: 静默时段 QUIET_HOURS 由 0-6 改为 0-8，白昼窗口同步从 8 点起
# 变更:2027-01-02(P1-5): 新增 AWAY_AUTO_HOME_CHAT_N/AWAY_ASK_TEXT/away_home_fields 作为自动回 home 清字段唯一真源
# 判据:away_home_fields 必清 away_until/away_since/away_eta/away_note/away_kind/away_chat_n/return_confirmed_at/away_ask_at 并置 away_state=home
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
AWAY_INVITE_KEYS = frozenset({"over_close", "over_taste"})
AWAY_INVITE_ACTS = frozenset({"ask_touch", "lean_in", "hold_me", "come_here", "want_held", "ask_for_it"})
AWAY_INVITE_RE = re.compile(
    r"(?:你|快点?|赶紧|马上)过来(?:吧|呀|啊|嘛)?"
    r"|过来(?:吧|呀|啊|嘛|坐|一下|陪我|一起|睡|待)"
    r"|来我这儿|来我这|来找我|到我这儿|来坐|来陪|靠过来"
    r"|靠近(?:我|一点|些|点)"
    r"|挨着(?:我|坐|睡|待|一起)"
    r"|一起坐|一起睡|一起待|见面|到楼下|开门|留门|抱抱|抱一下|要抱|来抱|贴贴|亲亲|陪陪我|陪我(?:吧|嘛)?"
    r"|在干嘛|在干什么|在忙什么|忙什么呢|在吗|在不在|怎么不回|快回来|等你"
)
AWAY_AUTO_HOME_CHAT_N = 3      # 外出中连聊满 3 条自动回 home
AWAY_ASK_TEXT = "回来了吗？"    # away_until 到期/超时自动回 home 后的一次确认问句


def away_home_fields(*, ask_pending=0):
    """自动回 home 的清字段表；显式回家确认由调用方另写 return_confirmed_at。"""
    return {
        "away_state": "home",
        "away_until": "",
        "away_since": "",
        "away_eta": "",
        "away_note": "",
        "away_kind": "",
        "away_chat_n": 0,
        "return_confirmed_at": "",
        "away_ask_pending": int(ask_pending or 0),
        "away_ask_at": "",
    }

# 上下文复核闸(Phase B): off 不调不写; shadow 只记 review 日志不拦; enforce 仅 pass 才发
CTX_REVIEW_MODE = "off"
CTX_REVIEW_TIMEOUT_S = 8
CTX_REVIEW_MAX_TOKENS = 96
CTX_REVIEW_CTX_N = 20
CTX_REVIEW_CTX_CHARS = 200
CTX_REVIEW_REASONS = ("over_close", "over_taste")
LONG_ABSENT_HOURS = 12.0   # 久未出现 12 小时
PRESENCE_MINUTES = 30
ASK_QUIET_IN_SCENE = 0.25
ASK_QUIET_IN_WINDOW = 20.0 / 60.0

QUIET_HOURS = (0, 8)       # 深夜(00:00–08:00)零主动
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

# 变更:2026-12-22(Gemini 4 Neon): 收窄 CLOCK_RE 排除这一点/那一点/差一点/两点之间等非时间表达
CLOCK_GAP_MIN = 120
CLOCK_RE = re.compile(
    r"(凌晨|早上|上午|中午|下午|傍晚|晚上|半夜|夜里|天亮|天黑|"
    r"[0-9０-９一两二三四五六七八九十]{1,2}\s*[:：]\s*[0-9０-９]{2}|"
    r"(?<![这那差有])[0-9０-９一两二三四五六七八九十]{1,2}\s*点(?!之间|儿|点|也|都|头|赞|击|亮|燃|心))"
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

# 2026-12-22(Gemini 4 Neon): 情绪/态度/去留等 14 条语义正则已统一迁出并由 astr-core/core_intent.py 单次 JSON 分类接管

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

# ── 语义重复护栏：近几轮同主题检测(compose 与 hooks 共用唯一真源) ─────────
TOPIC_GUARD = (
    ("亲近邀约", re.compile(r"抱着你|抱一会儿?|搂着|贴着|挨着|靠着|靠过来|凑近|凑过来|手搁|搁在.{0,2}腰|腰上|坐会儿|坐一会儿")),
    ("等回来", re.compile(r"等你回来|等你|回来了|回来啦")),
    ("吃食", re.compile(r"煮面|下碗面|盛饭|吃没吃|吃了没|吃饭|喝点|热.{0,2}汤|早饭|晚饭|午饭")),
    ("工作插件", re.compile(r"插件|脚本|代码|调试|报错|配置|日志|机器|电脑")),
    ("休息犯困", re.compile(r"睡觉|睡吧|困了|犯困|歇会儿|歇着|早点睡|熬夜|累了|休息")),
    ("出门走动", re.compile(r"出门|散步|逛街|商场|走一走|遛弯|回家路上")),
    ("名分关系", re.compile(r"女朋友|名分|处对象|自愿的|抬成")),
    ("穿戴", re.compile(r"女仆装|围裙|衣裳|衣服|袖口|开衫|裙摆|穿着")),
)


def topic_hits_of(text):
    """返回文本命中的主题标签列表(去重)。"""
    t = str(text or "")
    out = []
    for tag, rx in TOPIC_GUARD:
        if rx.search(t):
            out.append(tag)
    return out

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
