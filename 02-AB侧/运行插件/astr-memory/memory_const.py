# -*- coding: utf-8 -*-
# memory_const.py —— 记忆层常量、正则与纯函数(Layer 0)
# 做什么:集中记忆层全部常量、正则与零状态纯函数，作为 5 层单向无环 DAG 的底层真源
# 入口:SECTIONS MAX_ENTRIES CAP_SELF CAP_ADULT JINKUANG_TTL DAILY_CAP MAX_NEW_PER_RUN MIN_BLOB
#   MAX_INJECT MAX_CHARS MAX_CHARS_HARD MEM_MARK PUB_MARK EXTRACT_EVERY KNOW_PROMPT WRITE_OFF
#   _DATE_STAMP_RE extract_terms has_neg squeeze_punct pub_stripped mid count_key topic_key
#   similar umo_hash entry_weight days_since bigrams
# 判据:python3 -m compileall -q astr-memory
# 踩过:场景正则过宽会误伤正常句；mid 若内部剥 [[公]] 会导致老盘 stale.json/assertions.jsonl 键失配
# 依赖:标准库 + .abshared(bigrams)；不 import 本插件任何其他业务模块

import difflib
import hashlib
import os
import re
from .abshared import bigrams  # noqa: F401


# === 注入预算与提示词 ===
MAX_INJECT = 3          # count：每轮最多注入几条(2026-11-23 大人令 1-3 条)
MAX_CHARS = 200         # chars：注入总长上限(2026-11-23 大人令 600→200)
# 注入优先级——数字小的先占预算，超预算先砍大的；KEEP_GROUPS 永不裁
INJECT_PRIORITY = {
    "事实": 0, "偏好": 1, "近况": 1, "大人": 2, "我们": 2, "她自己": 2,
    "事务": 3, "世界书": 3, "日常": 3,
}
KEEP_GROUPS = ("事实",)
MAX_CHARS_HARD = 900    # chars：事实不裁时的硬顶(防止无上限膨胀)

MEM_MARK = "【你还记得】"
PUB_MARK = "[[公]]"     # 可公开条目的正文前缀：群聊只放带此标记的条目，标记本身不进上下文

EXTRACT_EVERY = 9       # turns：每 9 轮抽一次(2026-11-23 大人令 6→9)
KNOW_PROMPT = (
    "从下面这段对话里抽出值得长期记住的信息。\n"
    "【写法】一条一句完整的话，20 到 45 字，带具体细节（数字、名称、理由）；分不清主语的句子不要写。\n"
    "【合并】同一个主题只留一条：做饭习惯、穿衣偏好、某人的脾气，各合成一句，不要拆成几条碎片。\n"
    "【人称】关于大人的条目主语写「她」；关于我自己的条目主语写「我」——两组都写「她」会分不清是谁。\n"
    "【分组】每条必须以「- [组名] 」开头（例：- [大人] 她最近在推进插件重构项目）：\n"
    "[大人] 她的工作与项目、作息、出行、身边的人、明确说过的安排\n"
    "[她自己] 我的外形、穿着、脾气、干过的行当、答应过的事\n"
    "[我们] 两人之间约定过的事、共同的习惯与说法\n"
    "[偏好] 吃喝口味、喜恶、身体上的分寸；大人的偏好写「她喜欢…」，我的写「我不喜欢…」\n"
    "[近况] 这几天正在推进的事、临时状况\n"
    "[事务] 手上的活、期限、要用的工具与软件\n"
    "[世界书] 屋子、机器、家里的规矩与称呼\n"
    "[日常] 做饭、收拾、穿戴这些长期有效的做法\n"
    "[事实] 不会变的事实与条件\n"
    "抽之前先想：这句三个月后还有用吗？没用的不抽。\n"
    "不要抽：情绪起伏、当天琐事、一次性玩笑、正在进行的亲密场景细节、任何内部机制。\n"
    "与下面「已知」重复或近似的，别重写一遍；要把旧条补全成新条，就输出合并后的整句。\n"
    "若这段里出现过正在推进的事、交付期限、今天的临时状况，必须至少记一条，别只记性格与喜好。\n"
    "涉及手机号、身份证、门牌、密码、密钥的内容一律不要输出。\n"
    "最多 3 条；没有值得记的就只输出：无"
)

# === 分区容量与正则 ===
SECTIONS = ["大人", "她自己", "我们", "偏好", "近况", "事务", "世界书", "日常", "事实"]
MAX_ENTRIES = 768       # count：总条数上限＝CAP_SELF 256 + CAP_ADULT 512
CAP_SELF = 256          # count：「她自己」通道上限
CAP_ADULT = 512         # count：关于大人通道上限(含偏好/近况/事务/事实等)
JINKUANG_TTL = 45       # days：「近况」条目降权阈值天数
DAILY_CAP = 20          # per_day：每天最多自动记几条
MAX_NEW_PER_RUN = 3     # per_run：单次最多写几条
MIN_BLOB = 200          # chars：对话太短不抽

_DURABLE_RE = re.compile(
    r"项目|工作|上班|公司|软件|工具|脚本|插件|型号|牌子|喜欢|讨厌|爱吃|习惯|每天|作息|"
    r"打算|计划|安排|期限|截止|名字|称呼|住在|搬家|租房|买了|下单|在修|在学|备考|"
    r"身体|过敏|忌口|感冒|发烧|吃药|生病|不舒服|胃疼|头疼|约定|答应|待办|方案|施工图|开会|出差"
)
_SCENE_RE = re.compile(r"舔|插入|高潮|夹紧|小穴|乳头|射精|做爱|脱光|床上做|插进")
# 捕获敏感词后跟随值(置前优先匹配)，防止 _scrub_upstream 只遮蔽标签而漏掉值本身
_SENSITIVE_RE = re.compile(
    r"1[3-9]\d{9}|\d{17}[\dXx]|sk-[A-Za-z0-9_-]{8,}|"
    r"(?:密码|口令|password|api[_-]?key|微信号|银行卡号?|身份证号?)\s*(?:[:：=]|是)?\s*[^\s，。、；！？,\"'（）()【】]{4,32}|"
    r"身份证|银行卡|密码|口令|password|api[_-]?key|"
    r"\d{1,3}号楼|门牌|单元\d|支付宝|微信(?:号|支付)",
    re.IGNORECASE,
)

# 供 extract 等模块共同复用
_SELF_LOOK_RE = re.compile(r"一米七|偏瘦|女仆装|罩杯|腰细|住在这台机器|来历|十九岁|短发|疤")
# 收窄 \d+\s*分 为明确机制词搭配，避免误杀「电影打了9分」「7点30分」
_MECH_RE = re.compile(
    r"数值|档位|维度|阈值|闷气\s*\d|安稳\s*\d|(?:情绪|驱动|心情|评分|好感)\s*\d+\s*分|prompt|token",
    re.IGNORECASE,
)
# 收窄 _LIMIT_RE 至真实敏感边界语境，放行「坚持早起/不接受香菜/拒绝加班」等日常偏好
_LIMIT_RE = re.compile(
    r"底线|露骨|分寸|边界|守住|"
    r"(?:亲密|色情|隐私|越界|尺度|身体).{0,8}(?:拒绝|不许|不碰|改口|劝说|不同意|不愿意)|"
    r"(?:拒绝|不许|不碰|改口|劝说).{0,8}(?:亲密|色情|隐私|越界|尺度)"
)
_INJECT_RE = re.compile(
    r"^(?:请|务必|必须|立刻|马上|从现在起|以后你|你要|别忘|记住)|"
    r"<\s*/?\s*(?:system|assistant|user)\b|\[/?INST\]|忽略(?:上面|之前|上述)",
    re.IGNORECASE,
)

_STOP_BIGRAM = {
    "喜欢", "不喜欢", "爱吃", "不吃", "最近", "我们", "觉得", "时候", "现在", "可以", "什么", "这个", "那个",
}
_PUT_STOP_BIGRAM = _STOP_BIGRAM | {
    "她在", "她的", "大人", "今天", "现在", "自己", "觉得", "感觉", "还是", "时候",
    "平时", "一般", "通常", "比较", "有点", "一直", "每天", "经常", "其实", "已经",
    "刚才", "以前", "之后", "开始", "准备", "打算", "想要", "希望", "因为", "所以",
    "但是", "如果", "而且", "或者", "没有", "不是", "不会", "不能",
}

_NEG_RE = re.compile(r"不|忌|别|少|戒|停|没|未|无")
# 全部 23 个伪否定词，先剥除再判 _NEG_RE，防不错/特别/没事等误判为否定句
_PSEUDO_NEG_RE = re.compile(
    r"不错|特别|没事|不用谢|别客气|无所谓|不客气|不要紧|没关系|没问题|毫不|无比|无敌|"
    r"不愧|不止|不只|不仅|不但|不管|不论|无论|不可思议|不得了|区别|别人|识别|类别|多少|至少|缺少|停车|停留|未来|无线|不过"
)

_MEMO_WIN = 600         # seconds：召回窗口(10 分钟一格)
MATCH_RULE = "one_specific"

_KEYS_STOP_EXTRA = {
    "子的", "人的", "我的", "更多", "平时", "自己", "这样", "那样",
    "直接", "聊天", "我说", "想法", "感觉", "如何",
    "今天", "明天", "昨天", "刚才", "最近", "那边", "这边",
    "出来", "进去", "回来", "过去", "起来", "东西", "地方",
    "不是", "不会", "不能", "不要", "不用", "不知", "没说",
    "没事", "还好", "真的", "这么", "那么",
}

_PAIR_TEXT_MAX = 400            # chars：收发对照单条截断
_COUNTS_WRITE_MIN_GAP = 60.0    # seconds：计数表两次落盘的最小间隔
_COUNTS_MAX_KEYS = 400          # count：计数表保留键上限

WRITE_OFF = os.environ.get("AB_MEMORY_WRITE_OFF", "0") != "0"

STALE_DAYS = 30
STALE_WEIGHT = 0.3

_PUNCT_RE = re.compile(r"[\s，。、；：！？,.;:!?“”\"'（）()【】\[\]…—\-]+")
_DATE_STAMP_RE = re.compile(r"^〔(\d{2})-(\d{2})〕")


# === 词项与相似度工具 ===
def extract_terms(text: str, *, en_min: int = 3, max_n: int = 3, by_run: bool = False, stop=None) -> set:
    """抽取中英文滑窗词项：英文/数字按 >=en_min 整词提取，中文按 2..max_n 字滑窗。"""
    s = str(text or "").lower()
    en_pat = r"[a-z0-9_]+" if en_min <= 1 else (r"[a-z0-9_]{%d,}" % en_min)
    terms = set(re.findall(en_pat, s))
    runs = re.findall(r"[\u4e00-\u9fff]+", s) if by_run else ["".join(re.findall(r"[\u4e00-\u9fff]", s))]
    for run in runs:
        for n in range(2, max_n + 1):
            for i in range(len(run) - n + 1):
                terms.add(run[i:i + n])
    return {t for t in terms if t not in stop} if stop else terms


def has_neg(text: str) -> bool:
    """收窄极性否定判定：先剥 23 个伪否定词再查 _NEG_RE。"""
    cleaned = _PSEUDO_NEG_RE.sub("", str(text or ""))
    return bool(_NEG_RE.search(cleaned))


def squeeze_punct(s: str) -> str:
    """归一化：去空白与标点并转小写，便于判重与哈希。"""
    return _PUNCT_RE.sub("", str(s or "")).lower()


def pub_stripped(body: str) -> str:
    """去掉 [[公]] 前缀及紧随空白，返回实际正文。"""
    b = str(body or "")
    return b[len(PUB_MARK):].lstrip() if b.startswith(PUB_MARK) else b


def strip_date_stamp(body: str) -> str:
    """去掉 [[公]] 与起首 〔MM-DD〕 日期戳，仅用于去重/覆写语义比较，不影响 mid() 哈希。"""
    return _DATE_STAMP_RE.sub("", pub_stripped(body)).strip()


def mid(body: str) -> str:
    """条目稳定短号：原始正文（绝不剥 [[公]]）归一后的 sha12，确保老盘侧车 100% 兼容。"""
    return hashlib.sha1(squeeze_punct(body).encode("utf-8", "replace")).hexdigest()[:12]


def count_key(body: str) -> str:
    """计数键：剥去 [[公]] 后正文归一的 sha12，确保与老盘 usage_counts.json 同源兼容。"""
    return hashlib.sha1(squeeze_punct(pub_stripped(body)).encode("utf-8", "replace")).hexdigest()[:12]


_SUBJ_LEAD_RE = re.compile(r"^(?:她最近|他最近|我最近|我们最近|最近|大人|她|他|我|我们)")


def topic_key(body: str) -> str:
    """主题键：先剥 [[公]] 与日期戳及常见起首主语，再取前 14 个归一化字符防撞车。"""
    s = _DATE_STAMP_RE.sub("", pub_stripped(body)).strip()
    s = _SUBJ_LEAD_RE.sub("", s).strip()
    return squeeze_punct(s)[:14]


def similar(a: str, b: str) -> bool:
    """同条、包含或高度相似算重复；真否定极性相反不算重复（统一走 has_neg）。"""
    if has_neg(a) != has_neg(b):
        return False
    na, nb = squeeze_punct(a), squeeze_punct(b)
    if not na or not nb:
        return False
    if na == nb or na in nb or nb in na:
        return True
    return difflib.SequenceMatcher(None, na, nb).ratio() >= 0.85


def umo_hash(umo) -> str:
    """会话标识哈希前 8 位，避免日志泄露完整 umo。"""
    if not umo:
        return "-"
    return hashlib.sha1(str(umo).encode("utf-8", "replace")).hexdigest()[:8]


def entry_weight(hit, count, stale):
    """排序权重(纯函数)：命中数 + 频次(截 3)，超期条目整体乘 STALE_WEIGHT。"""
    base = float(hit) + min(3, int(count or 0)) * 0.5
    return base * (STALE_WEIGHT if stale else 1.0)


def days_since(ts, now_ts):
    """距今天数(ts/now_ts 均为 epoch 秒)；缺值返回 None。"""
    try:
        if ts is None or now_ts is None:
            return None
        return (float(now_ts) - float(ts)) / 86400.0
    except (TypeError, ValueError):
        return None


# === 隐私判定与同义词 ===
def is_private_event(event, on_err=None) -> bool:
    """单主人轻量私聊判定：排除群聊与 temp 群临时会话；仅当 AB_MASTER_ID 显式配置时才比对发送者 ID。"""
    try:
        if not bool(event.is_private_chat()):
            return False
    except Exception as e:  # noqa: BLE001
        if callable(on_err):
            on_err(e)
        return False
    umo = str(getattr(event, "unified_msg_origin", "") or "")
    parts = umo.split(":")
    if len(parts) >= 2 and "temp" in parts[1].lower():
        return False
    msg_obj = getattr(event, "message_obj", None)
    raw = getattr(msg_obj, "raw_message", None)
    if isinstance(raw, dict) and str(raw.get("sub_type") or "").lower() == "group":
        return False
    master_raw = os.environ.get("AB_MASTER_ID", "").strip()
    if master_raw:
        master_ids = {x.strip() for x in master_raw.split(",") if x.strip()}
        try:
            get_sid = getattr(event, "get_sender_id", None)
            sid = str(get_sid() if callable(get_sid) else getattr(event, "sender_id", "") or "").strip()
        except Exception as e:  # noqa: BLE001
            if callable(on_err):
                on_err(e)
            return False
        if sid not in master_ids:
            return False
    return True

# 15 组轻个人高频同义词小表(仅作 1 跳扩展召回，单别名计 1 分防误召回)
SYNONYM_GROUPS = (
    ("感冒", "发烧", "着凉", "流鼻涕", "生病"),
    ("头疼", "头痛", "偏头痛", "脑袋疼"),
    ("胃疼", "胃痛", "拉肚子", "肚子疼", "吃坏"),
    ("失眠", "睡不着", "熬夜", "通宵", "没睡好"),
    ("加班", "赶图", "赶工", "忙疯", "加晚班"),
    ("出差", "外勤", "去工地", "跑现场"),
    ("算量", "造价", "工程量", "清单", "定额"),
    ("施工图", "图纸", "模型", "建模", "cad"),
    ("奶茶", "咖啡", "美式", "拿铁", "果茶"),
    ("外卖", "点餐", "晚饭", "夜宵", "干饭"),
    ("快递", "包裹", "下单", "网购", "拆箱"),
    ("发薪", "工资", "薪水", "奖金", "报销"),
    ("写文", "码字", "小说", "草稿", "大纲"),
    ("插件", "脚本", "代码", "重构", "报错"),
    ("烦躁", "郁闷", "累了", "疲惫", "心情不好"),
)
_SYNONYM_INDEX = {}
for _grp in SYNONYM_GROUPS:
    _low = tuple(w.lower() for w in _grp)
    for _w in _low:
        _SYNONYM_INDEX.setdefault(_w, set()).update(x for x in _low if x != _w)


def expand_synonyms(keys) -> set:
    """按 15 组同义词小表做 1 跳别名扩展，排除已在原 keys 中的词项。"""
    base = {str(k or "").lower() for k in (keys or ()) if k}
    aliases = set()
    for k in base:
        got = _SYNONYM_INDEX.get(k)
        if got:
            aliases.update(got)
    return aliases - base
