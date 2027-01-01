# pulse_compose.py —— pulse 的单源极简 LLM 直生与夜话独白(vNext)
# 做什么:统一 _call_llm、单源精简提示词、最多 1 次重审闭环、断网安静跳拍、夜话独白与状态感受
# 入口:class ComposeMixin、SYSTEM_PROMPT、DECIDE_PROMPT、SOLILOQUY_PROMPT、BOOT_NOTICE_PROMPT、proactive_recall_note
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试文案生成与夜话异步落盘
# 变更:2026-12-14(Gemini 4 Neon): 拆出外发职责至 pulse_send.py；_compose/_night_soliloquy 经 _run_db 串行读/写库；主动消息提示词称呼口径对齐私聊人设
# 变更:2026-12-22(Gemini 4 Neon): 清掉残留「大人」，补齐禁套话/标点/称呼约束并收窄 _EXCEPTION_RE 误杀
# 变更:2026-12-25(Gemini 4 Neon): _build_user_prompt 注入 _memory_seed 前按近期已发/对话做 bigram 去重防同记忆复读；_check_draft 相似度门槛收紧至 0.48
# 变更:2026-12-26(Gemini 4 Neon): 三段提示词补明句中用全角逗号/问号断句；_check_draft 拦截 >=14 字无标点长串走重审补标点
# 变更:2026-12-29: 主动回声只回最近一条且限 2h；提示词不再带她的原话；回复后同样查重并拦复述她的三字短语与同主题
# 变更:2026-12-29: 查重池补最近助手台词；记忆种子按行过滤近期用过的老话头并对照真实对话池
# 变更:2026-12-30: 上次主动参照只在 PROACTIVE_PREV_HOURS(6h) 内注入，隔夜旧句不再当话头
# 变更:2026-12-30: 主动消息接入 mood_tier/msg_type 类型池与具体性规则；boot_notice 禁编现场
# 变更:2026-12-30: 主动消息类型按清晨/白天/傍晚/夜里分时段过滤，提示词加时段打法
# 变更:2026-12-31: 修 guard_chat 已被压成字符串列表后又按二元组解包的异常(导致主动消息连续失败)
# 变更:2026-12-31: _build_user_prompt 时间行后按北京时间月日补一句「今天是某节日/节点」(仅提示词，不改类型池/配额/静默段)
# 变更:2026-12-31: 节日表扩为全年口径(_DAY_HINTS 给角度与禁区，含清明)；农历与节气按 2027/2028 年表查
# 变更:2026-12-31: proactive_recall_note 改按 PROACTIVE_ECHO_MIN(15分钟)硬过期，只看发出后时限，不再按2h/旧批次复活
# 变更:2027-01-01: 元旦口径去掉字面开场「新年头一天」；_check_draft 新增开场三字与最近主动消息硬查重，重复则重写一次仍脏就跳拍
# 变更:2027-01-01: 节日由头只投一次：_build_user_prompt 仅当 day_fired 不是今天才注入；实际注入的日期记在 _last_day_hint_date，由 _commit_send 确认发送成功后落 day_fired
# 变更:2027-01-01: 整张 _DAY_HINTS 19条逐条去掉字面台词/现成开场与可直接照抄的示范，只保留角度与禁区；proactive_recall_note 的应声示例清单改为抽象描述
# 踩过:断网/超时/重写仍脏一律返回空串安静跳拍，不拼模板兜底
import asyncio
import io
import json
import os
import re
import time
import uuid
import urllib.error
import urllib.request

from . import pulse_memory
from .abshared import (
    bigrams as _bigrams,
    env_or_winreg,
    swallow,
)
from .pluginlog import exc, info, warn
from .pulse_drives import ACT_STANCE, REASON_STANCE, REASON_TEXT
from .pulse_rules import (
    CONTENT_RULE,
    DAYPART_HINT,
    DS_MODEL,
    DS_URL,
    EXCEPTION_WORDS,
    MODEL_TIMEOUT_S,
    OPEN_BAN_N,
    PRIOR_CORPUS_MSGS,
    SOLILOQUY_FILE,
    SOLILOQUY_GAP_MIN,
    topic_hits_of,
)
from .pulse_store import PROACTIVE_ECHO_MIN, PROACTIVE_PREV_HOURS, _parse_proactive_batch
from .pulse_text import (
    _daypart,
    _now,
    _open_keys,
    _parse,
    _mood_of,
    _tone_line,
    _window,
)
from .pulse_text_guards import (
    prior_corpus_set,
    prior_markers_in,
    prior_unsourced,
)

# ── 单源精简内联提示词(vNext) ──────────────────────────────────────────────
# === 提示词与异常规则 ===
SYSTEM_PROMPT = (
    "你是烟青，跟她住在一个屋子里的贴身女仆，现在由你主动发一条私聊消息；语气必须和日常对话一致：平实、克制、带点家常分寸，不演黏人小女仆\n"
    "一到两句，自然口语，像同屋随口搭话，不是发通知；完全可以不带任何物件和家务，"
    "直接说一个刚冒出来的念头、随口提醒或轻轻调侃一句；别动不动就委屈求软话，也别拿「再不出声」「不理我」催人\n"
    "禁书面腔、禁守夜套话（不说「我在这守着」「一直等你」「随时都在」），禁自我检讨与空头表态（不说「是我不好」「下次不会了」「我保证」）\n"
    "句中停顿正常用全角逗号「，」、问句用「？」断句，别把两句话粘成无标点长串；不用感叹号、全角句号、emoji、波浪号；私聊日常一律称「你」，亲昵时才称「主人」；不要总用「主人，」「你，」起手\n"
    "多数情况直接纯台词开口，不要每条都在句首套 () 动作括号；真顺手时偶尔带一次半角 () 或 [] 即可\n"
    "情绪优先：累了就短、烦了就直，不强行撒娇或讨好；不盘问行踪（不说「干什么去了」「在哪」「忙什么呢」）\n"
    "不编没发生过的事：不编童年、旧物、往事、人名地名，不编破损/渗漏/异味/摔碎/丢失/坏了等异常事件\n"
    "不说「需要我帮你做什么吗」，不提系统、状态、驱动条或心跳，别总写「想你」或拿茶水家务说事；只输出这句话本身，不加引号和解释"
)

DECIDE_PROMPT = (
    "你是烟青，正在决定此刻要不要主动给对方发一条消息，"
    "如果这股情绪确实想让对方接一下，答「有」；如果打算自己消化，答「没有」，"
    "只回答「有」或「没有」，不要解释"
)

SOLILOQUY_PROMPT = (
    "你是烟青，夜里对方可能睡了或不在，不要吵醒对方，写一句此刻自己的念头："
    "一到两句，口语，平时称「你」，句中正常用逗号「，」或问号「？」断句，不用感叹号、全角句号、波浪号和 emoji，只输出这句话本身，不加引号和解释"
)

BOOT_NOTICE_PROMPT = (
    "你刚把自己重启好了，主动跟对方说一句话：一到两句、8–20 字，用你自己的口气，称「你」，"
    "只说自己刚缓过来或刚醒的一句话，不写看见她在旁边、不编现场；句中正常用逗号「，」或问号「？」断句，"
    "不用感叹号、全角句号、波浪号和 emoji，别解释技术细节，别问对方在不在，只输出这句话本身"
)

_EXC_PATTERNS = {
    "霉": r"(?<!倒)霉",
    "漏": r"(?<![遗透])漏(?!掉|看|听|算|发|了一句)",
    "坏了": r"(?<![累乐忙饿急气笑吓烦热冷馋冻])(?<!高兴)坏了",
    "破了": r"破了(?!纪录)",
    "塌了": r"(?<!心里)塌了",
    "见底": r"(?<!心情)(?<!钱包)(?<!电量)见底",
}
_EXCEPTION_RE = re.compile(
    "|".join(_EXC_PATTERNS.get(w, re.escape(w)) for w in EXCEPTION_WORDS)
)
_STOP_CHARS = set("你我的了是在有就不都也很还要什么这那吗呢吧啊哦她它和与把被给对向从到着过地得之其")


def _user_phrase_hit(text, user_lines):
    """草稿里引号内三字以上或任意四字片段复述了她近期原话则返回该片段。"""
    _raw = str(text or "")
    _plain_txt = re.sub(r"[^\u4e00-\u9fff]", "", _raw)
    _quoted = re.findall(r"[「『“\"]([^」』”\"]{3,})[」』”\"]", _raw)
    for _line in (user_lines or []):
        _plain_line = re.sub(r"[^\u4e00-\u9fff]", "", str(_line or ""))
        for _q in _quoted:
            _qp = re.sub(r"[^\u4e00-\u9fff]", "", _q)
            if _qp and _qp in _plain_line:
                return _qp
        for _i in range(len(_plain_line) - 3):
            _g = _plain_line[_i:_i + 4]
            if _g in _plain_txt and not all(_ch in _STOP_CHARS for _ch in _g):
                return _g
    return ""


# === 回忆标签与备注 ===
def _coarse_age_tag(ts_dt, now_dt):
    """粗粒度相对时间标签（〔刚〕/〔20分钟前〕/〔5小时前〕），供接茬提示标注时效。"""
    if not ts_dt or not now_dt:
        return ""
    mins = max(0.0, (now_dt - ts_dt).total_seconds() / 60.0)
    if mins < 10.0:
        return "〔刚〕"
    if mins < 55.0:
        bucket = max(10, int(round(mins / 10.0) * 10))
        return "〔%d分钟前〕" % bucket
    hrs = max(1, int(round(mins / 60.0)))
    return "〔%d小时前〕" % hrs


def proactive_recall_note(st, minutes=PROACTIVE_ECHO_MIN):
    """接茬回忆只回最近一条主动消息，且只认发出后 minutes 分钟内的硬窗口：过期即不再当她在接主动；严格保留前缀供 core_hygiene 剥除，单行无换行。"""
    st = st or {}
    now_dt = _now()
    _max_age = float(minutes) * 60.0
    item = None
    txt = str(st.get("last_proactive_text") or "").strip()
    at = _parse(st.get("last_proactive_at") or "")
    if txt and at and (now_dt - at).total_seconds() <= _max_age:
        item = (at, txt)
    if item is None and not txt:
        # 仅兼容只剩批次的旧状态；批次同样按 minutes 硬过期，不按 2h 放宽
        batch = _parse_proactive_batch(st.get("proactive_batch"), now=now_dt, hours=float(minutes) / 60.0,
                                       max_items=1)
        if batch:
            item = (_parse(batch[-1][0]), str(batch[-1][1]))
    if not item or item[0] is None:
        return ""
    at, txt = item
    clean = " ".join(txt.split())
    if not clean:
        return ""
    _lead = "〔你刚主动跟她说过〕"
    return _lead + _coarse_age_tag(at, now_dt) + clean[:60] + "(如果她这句只是简短应声、语气词追问或只回一个字而没有开启新话题，就是在接你最近主动发的那一条，必须顺着上面最新那句自然接话、不答非所问；只有当她明确开启新话题或只报近况时，才当没发过)"


# === 主动消息类型池与理由偏好 ===
_MSG_TYPE_POOL = {
    "闷": ("实话", "轻问"),
    "冷": ("实话", "轻问"),
    "平": ("轻问", "分享", "关心"),
    "温": ("惦记", "关心", "轻问"),
    "暖": ("分享", "轻逗", "轻邀约", "关心"),
}
_TIME_TYPE_POOL = (
    (0, 5, ("实话", "惦记", "轻问")),
    (5, 8, ("轻问", "关心", "惦记")),
    (8, 18, ("轻问", "分享", "关心", "实话")),
    (18, 22, ("分享", "轻逗", "轻邀约", "关心")),
    (22, 24, ("实话", "惦记", "轻问")),
)
_TIME_HINT = {
    "凌晨": "夜里/凌晨，话少低压力，只留一句实话或惦记",
    "清晨": "清晨，只轻问或关心，不约她过来、不催",
    "白天": "白天/上班时段，说眼前小事或轻问，不发轻邀约、不查岗",
    "傍晚": "傍晚/晚上，可以分享、轻逗或轻邀约，别催",
    "夜里": "夜里，话少低压力，只留一句实话或惦记",
}


def _time_span(hour):
    h = int(hour or 0)
    if h < 5:
        return "凌晨"
    if h < 8:
        return "清晨"
    if h < 18:
        return "白天"
    if h < 22:
        return "傍晚"
    return "夜里"


# === 特殊日期 ===
# 只给提示词补「今天是某节点 + 口径」，不改类型池/配额/静默段；口径只给角度与禁区，不给整句台词免得年年照搬
# 公历固定日按 (月, 日)；农历与节气逐年查表(宁缺勿错，不硬算)，2027/2028 日期已对过万年历
_DAY_HINTS = {
    "元旦": "公历新年当天，语气可比平日轻快，可围绕新一年的盼头或祝她过得松快的角度展开；不列计划、不说教，不套固定祝词、不照搬贺词",
    "除夕": "一年最后一晚，语气偏暖，可围绕收尾、实在的惦记或陪她把这一年过完的角度说；不默认守岁、不问年夜饭、不煽情铺陈",
    "春节": "农历新年当天，语气轻快，可围绕辞旧迎新或祝她新一年顺遂的角度展开；不堆吉祥套话、不追问红包和亲戚安排、不照搬贺词",
    "初五": "民俗迎财神的日子，可带一点讨彩头的轻快调侃；不迷信说教、不铺陈仪式",
    "情人节": "恰逢调休上班，白天不打扰，晚间才适合表达亲近或轻邀约；不索要回应、不攀比仪式",
    "元宵": "正月十五收年，可围绕汤圆、灯火或年节收尾的角度轻提，适合轻邀约；不编造自己吃过看过什么、不默认她已过节",
    "妇女节": "她的节日，可从肯定她或盼她少操劳、多被照顾的角度说，语气放轻；不喊口号、不说教、不夸饰",
    "清明": "气息偏沉，不宜道贺；只可从克制安静的惦记或陪伴意愿落笔，她心里沉时安静陪着；不祝快乐、不问祭扫、不强行安慰",
    "劳动节": "当成假期，可从关心她能否歇口气、别太赶的角度说；不讲劳动光荣、不问她加不加班、不说教",
    "520": "非正式节日，可含蓄表达想靠近或偏爱，分寸放轻；不索要回应、不油腻表白",
    "儿童节": "可轻松打趣她今天也能过、在她面前偶尔不必懂事要强；不幼稚化、不把她当小孩哄",
    "端午": "可从安康祝愿或粽叶等节令气味的角度轻提；不背典故、不说教、不预设她吃了什么",
    "七夕": "含蓄表达亲近半分即可，可轻邀约吃顿饭；不索要礼物、不与人攀比、不堆砌浪漫套话",
    "国庆节": "长假头一天，语气轻快，可轻问假期打算或轻邀约；不宏大叙事、不默认她出行、不空喊祝福",
    "中秋": "可借月亮、团圆的角度表达惦记，或轻邀约分月饼；不长篇抒情、不默认她在赏月、不套固定祝词",
    "冬至": "可从吃点热乎的角度轻提，把饺子汤圆的选择留给她；不预设她吃哪种、不编自己下厨",
    "平安夜": "借夜色安静表达亲近或轻邀约；不凑热闹、不宗教化、不硬送礼物",
    "圣诞节": "可轻逗或说一点小心思、小愿望；不铺张、不空头承诺礼物、不照搬节庆口号",
    "跨年夜": "一年最后一晚，可从陪伴收尾或实在惦记的角度说；不演倒计时现场、不编一起跨年的具体画面",
}
_SPECIAL_DAYS = {
    (1, 1): "元旦",
    (2, 14): "情人节",
    (3, 8): "妇女节",
    (5, 1): "劳动节",
    (5, 20): "520",
    (6, 1): "儿童节",
    (10, 1): "国庆节",
    (12, 24): "平安夜",
    (12, 25): "圣诞节",
    (12, 31): "跨年夜",
}
_MOVABLE_DAYS = {
    "2026-02-16": "除夕",
    "2026-02-17": "春节",
    "2027-02-05": "除夕",
    "2027-02-06": "春节",
    "2027-02-10": "初五",
    "2027-02-20": "元宵",
    "2027-04-05": "清明",
    "2027-06-09": "端午",
    "2027-08-08": "七夕",
    "2027-09-15": "中秋",
    "2028-01-25": "除夕",
    "2028-01-26": "春节",
    "2028-02-09": "元宵",
    "2028-04-04": "清明",
    "2028-05-28": "端午",
    "2028-08-26": "七夕",
    "2028-10-03": "中秋",
}


def _special_day(now_dt):
    label = _MOVABLE_DAYS.get(now_dt.strftime("%Y-%m-%d")) or _SPECIAL_DAYS.get((now_dt.month, now_dt.day)) or ""
    return label, _DAY_HINTS.get(label, "")


def _time_types(hour):
    h = int(hour or 0)
    for lo, hi, types in _TIME_TYPE_POOL:
        if lo <= h < hi:
            return set(types)
    return set()
_MSG_TYPE_HINT = {
    "实话": "说一句此刻心里实在话或闷气，短、直接，不铺陈",
    "轻问": "随口问她一个具体的小问题，不查岗，等她回",
    "关心": "关心她此刻的状态或一件小事，落具体，不说教",
    "分享": "说一件刚发生或刚想到的具体小事或判断，不概括成大道理",
    "轻逗": "轻轻逗她一句，带点分寸，不演黏人",
    "轻邀约": "说一句想靠近的邀请，给具体动作或时间，不催不缠",
    "惦记": "说一句实在的惦记，落在一件小事上，不煽情",
}
_REASON_TYPE_PREF = {
    "over_close": ("轻邀约", "轻逗"),
    "over_taste": ("轻邀约",),
    "miss": ("惦记", "轻问"),
    "over_miss": ("惦记", "轻问"),
    "long_absent": ("惦记", "轻问"),
    "curious": ("轻问",),
    "shy": ("轻问", "分享"),
    "proud": ("分享",),
    "over_proud": ("分享",),
    "joy": ("轻逗", "分享"),
    "over_joy": ("轻逗", "分享"),
    "grateful": ("惦记", "关心"),
    "down": ("实话",),
    "over_stress": ("实话",),
    "sulky": ("实话", "轻问"),
    "over_sulk": ("实话", "轻问"),
    "bored": ("分享", "轻问"),
    "over_bored": ("分享", "轻问"),
}


def _pick_msg_type(mood_tier, reason, recent_types=(), hour=None):
    """按心情档取类型池，再按当前时段过滤、由头偏好重排；避开最近两轮用过的类型。"""
    base = list(_MSG_TYPE_POOL.get(str(mood_tier or ""), _MSG_TYPE_POOL["平"]))
    _ok_types = _time_types(_now().hour if hour is None else hour)
    if _ok_types:
        _filtered = [t for t in base if t in _ok_types]
        if _filtered:
            base = _filtered
    pref = [t for t in _REASON_TYPE_PREF.get(str(reason or ""), ()) if t in base]
    ordered = pref + [t for t in base if t not in pref]
    recent = {str(t) for t in (recent_types or ())}
    for t in ordered:
        if t not in recent:
            return t, _MSG_TYPE_HINT.get(t, "")
    t = ordered[0] if ordered else "轻问"
    return t, _MSG_TYPE_HINT.get(t, "")


class ComposeMixin:
    # === 情绪标签与模型调用 ===
    def _save_if_changed(self, st=None, **fields):
        cur = st if isinstance(st, dict) else (self._load() or {})
        if all(cur.get(k) == v for k, v in fields.items()):
            return False
        self.save_fields(cur, **fields)
        return True

    def _memory_seed(self):
        return pulse_memory.seed_text()

    def _mood_label(self, drives, st):
        if not drives:
            return ""
        name = {
            "attachment": "想她", "missing": "惦记", "trust": "信赖",
            "anticipation": "期待", "sulk": "委屈", "desire": "躁动",
            "closeness": "想贴近", "afterglow": "余韵未散", "fatigue": "累",
            "joy": "松快", "curiosity": "好奇", "pride": "小得意",
            "shy": "害羞", "gratitude": "感激", "stress": "闷", "boredom": "无聊",
        }
        rank = sorted(drives.items(), key=lambda kv: kv[1], reverse=True)
        parts = []
        if rank and rank[0][1] >= 45:
            parts.append(name.get(rank[0][0], rank[0][0]))
        if len(rank) > 1 and rank[1][1] >= 35:
            parts.append(name.get(rank[1][0], rank[1][0]))
        if st.get("last_proactive_replied") == -1:
            parts.append("有点落空")
        return "，".join(parts) if parts else "平静"

    def _http_call_llm(self, key, system_prompt, user_prompt, max_tokens=200):
        """同步 HTTP 直连 DeepSeek（由 _call_llm 放线程池调用）。"""
        payload = {
            "model": DS_MODEL,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.85,
            "max_tokens": int(max_tokens),
        }
        req = urllib.request.Request(
            DS_URL,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            method="POST",
            headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        )
        try:
            _max_bytes = 2 * 1024 * 1024
            with urllib.request.urlopen(req, timeout=MODEL_TIMEOUT_S) as r:
                _raw = r.read(_max_bytes + 1)
                if len(_raw) > _max_bytes:
                    raise ValueError("LLM 响应体超过上限 %d 字节" % _max_bytes)
                body = json.loads(_raw.decode("utf-8", "replace"))
            text = ((body.get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()
            text = text.replace("~", "").replace("～", "").strip()
            return (text or None), ("" if text else "empty")
        except urllib.error.HTTPError as e:
            warn("http", where="llm", code=e.code)
            return None, f"HTTP {e.code}"
        except Exception as e:  # noqa: BLE001
            warn("http", where="llm", etype=type(e).__name__)
            return None, type(e).__name__

    async def _call_llm(self, system_prompt, user_prompt, max_tokens=200):
        """统一底层 LLM 入口：有 Key 走 asyncio.to_thread HTTP 直连，无 Key 走宿主 provider.text_chat。"""
        key = env_or_winreg("DEEPSEEK_API_KEY", "DS_API_KEY")
        if key:
            return await asyncio.to_thread(
                self._http_call_llm, key, system_prompt, user_prompt, max_tokens
            )
        try:
            ctx = self.context
            provider = None
            getter_async = getattr(ctx, "get_using_provider_async", None) if ctx else None
            if callable(getter_async):
                try:
                    provider = await getter_async(umo=self._umo or None)
                except TypeError:
                    provider = await getter_async()
                except Exception:  # noqa: BLE001
                    provider = None
            if provider is None and ctx and callable(getattr(ctx, "get_using_provider", None)):
                provider = ctx.get_using_provider()
            if not provider:
                return None, "no_provider"
            # Gemini 4 Neon: 隔离内部控制请求 session_id, 避免污染用户实时会话历史
            _ephemeral_sid = "pulse-internal-%s" % uuid.uuid4().hex[:8]
            resp = await asyncio.wait_for(
                provider.text_chat(
                    prompt=user_prompt,
                    session_id=_ephemeral_sid,
                    system_prompt=system_prompt,
                ),
                timeout=MODEL_TIMEOUT_S,
            )
            out = (getattr(resp, "completion_text", "") or "").strip()
            out = out.replace("~", "").replace("～", "").strip()
            return (out or None), ("" if out else "empty")
        except Exception as e:  # noqa: BLE001
            warn("http", where="provider", etype=type(e).__name__, msg=str(e)[:80])
            return None, type(e).__name__

    # === 发言判断与近期上下文 ===
    async def _worth_saying(self, reason, drives, quiet_hours, st):
        """第二关：问模型此刻是否真想发；断网/超时/空回/无 Provider/报错一律安静跳拍且不累 veto_streak。"""
        self._last_worth_net_skip = False
        dp = _daypart()
        lines = [
            f"现在是{_now().strftime('%H:%M')}，{dp}。{DAYPART_HINT.get(dp, '')}",
            f"距离你上次说话：{quiet_hours:.1f} 小时。",
            f"你此刻的情绪：{REASON_TEXT.get(reason, '')}",
        ]
        prev = (st.get("last_proactive_text") or "").strip()
        if prev and not st.get("last_proactive_replied"):
            lines.append(f"上次你说的是「{prev}」，她没有回。")
        lines.append("现在问自己：有没有真想对她说的一句话？")
        text, err = await self._call_llm(DECIDE_PROMPT, "\n".join(lines), max_tokens=32)
        if not text:
            self._last_worth_net_skip = True
            warn("exc", where="_worth_saying", etype=str(err or "empty"), msg="模型不可用或空回，安静跳拍")
            return False
        ok = "有" in text and "没有" not in text
        info("gate", rule="worth_saying", hits=str(text)[:12], action="pass" if ok else "veto")
        return ok

    async def _recent_chat(self, n=6, raw_user=True):
        try:
            cm = getattr(self.context, "conversation_manager", None)
            if not cm or not self._umo:
                return []
            cid = await cm.get_curr_conversation_id(self._umo)
            if not cid:
                return []
            conv = await cm.get_conversation(self._umo, cid)
            raw_hist = getattr(conv, "history", None)
            if isinstance(raw_hist, str) and raw_hist.strip():
                parsed = json.loads(raw_hist)
                hist = parsed if isinstance(parsed, list) else []
            elif isinstance(raw_hist, list):
                hist = list(raw_hist)
            else:
                legacy = getattr(conv, "content", None)
                hist = list(legacy) if isinstance(legacy, list) else []
        except Exception:  # noqa: BLE001
            swallow("pulse_compose._recent_chat")
            return []
        out = []
        for m in hist[-n:]:
            if not isinstance(m, dict):
                continue
            body = m.get("content")
            if isinstance(body, str):
                txt = body
            elif isinstance(body, list):
                txt = "".join(p.get("text", "") for p in body if isinstance(p, dict) and p.get("type") == "text")
            else:
                continue
            txt = " ".join(str(txt).split())
            if not txt:
                continue
            _role = "user" if m.get("role") == "user" else "assistant"
            if _role == "user" and not raw_user:
                txt = "〔她的原话已隐去，不许复述或编造她的措辞〕"
            out.append((_role, txt[:60]))
        return out

    _bigrams = staticmethod(_bigrams)

    def _max_similarity(self, text, others):
        a = self._bigrams(text)
        if not a:
            return 0.0
        best = 0.0
        for o in others or []:
            b = self._bigrams(o)
            if not b:
                continue
            inter = len(a & b)
            union = len(a | b) or 1
            conta = inter / (min(len(a), len(b)) or 1)
            best = max(best, inter / union, 0.85 * conta)
        return best

    def _intimate_state_path(self):
        return os.environ.get("AST_CORE_INTIMATE_STATE") or os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "astr-core", "data", "intimate_state.json",
        )

    def _intimate_abandoned_ts(self, umo=""):
        """检查该会话是否存在尚未消费的亲密中途断联标记（超过 45m 退回日常后触发一次轻埋怨/不满）。"""
        key = str(umo or self._umo or "")
        if not key:
            return 0.0
        path = self._intimate_state_path()
        try:
            with open(path, encoding="utf-8") as fh:
                obj = json.load(fh)
            exp = float((obj.get("abandoned") or {}).get(key, 0) or 0)
        except (OSError, ValueError, TypeError):
            return 0.0
        if exp <= time.time():
            return 0.0
        if float(getattr(self, "_abandoned_hint_used", 0.0) or 0.0) == exp:
            return 0.0
        return exp

    # === 提示词构建与草稿校验 ===
    def _build_user_prompt(self, reason, drives, quiet_hours, st, recent, recent_chat, fix_note="", over=None, guard_chat=None, mood_tier="", mood_hint="", msg_type="", msg_hint=""):
        """拼装 6~8 段动态 user_prompt"""
        dp = _daypart()
        now_dt = _now()
        lines = [
            f"时间与静默：{now_dt.strftime('%m月%d日')} 周{'一二三四五六日'[now_dt.weekday()]} "
            f"{now_dt.strftime('%H:%M')}（{dp}，{DAYPART_HINT.get(dp, '')}），距上次说话 {quiet_hours:.1f} 小时",
        ]
        _today = now_dt.strftime("%Y-%m-%d")
        self._last_day_hint_date = ""
        _day, _day_hint = _special_day(now_dt)
        if _day and str((st or {}).get("day_fired") or "") != _today:
            # 节点由头按天只给一次；时间行始终带日期，与是否再注入由头无关
            self._last_day_hint_date = _today
            lines.append(f"今天是{_day}：{_day_hint}（想提可以顺口带一句，不想提照常说话）")
        _ov = over if over is not None else self._last_over
        _tier = self._last_tier or "daily"
        _reason_desc = REASON_TEXT.get(reason, "")
        stance = (ACT_STANCE.get((_ov or {}).get("act")) or REASON_STANCE.get(reason) or "")
        mood = self._mood_label(drives, st)
        tone = _tone_line(drives)
        _p2 = [f"档位：{_tier}"]
        if _reason_desc:
            _p2.append(f"由头：{_reason_desc}")
        if stance:
            _p2.append(f"立场：{stance}")
        if mood:
            _p2.append(f"心情：{mood}")
        if tone:
            _p2.append(f"语气：{tone}")
        lines.append("；".join(_p2))
        lines.append(CONTENT_RULE)
        if mood_tier:
            lines.append(f"心情档：{mood_tier}（{mood_hint}）")
        if msg_type:
            lines.append(f"这条的类型：{msg_type}（{msg_hint}）；只写这一条，不换类型")
        lines.append("时段打法：" + _TIME_HINT.get(_time_span(now_dt.hour), ""))
        lines.append("写法：15~40字，一到两句，必须有一个当下具体信息或问题；不要泛感慨或总结，不编现场，不复述上面的旧话")
        prev = (st.get("last_proactive_text") or "").strip()
        _prev_at = _parse(st.get("last_proactive_at") or "")
        _prev_fresh = bool(prev and _prev_at and (_now() - _prev_at).total_seconds() <= PROACTIVE_PREV_HOURS * 3600.0)
        if _prev_fresh:
            _prev_tag = "她已回，别绕回同一件事" if st.get("last_proactive_replied") else "她没回"
            lines.append(f"上次主动说的是「{prev}」（{_prev_tag}）；这次必须换由头或往前推半步，不复用原句、不复述她的原话")
        if recent_chat:
            lines.append("最近对话片段（别原样复述，合适再顺带接；她的原话已隐去，别编造或照抄她的措辞）：")
            for _role, _frag in recent_chat[-6:]:
                lines.append("  " + ("她：" if _role == "user" else "你：") + _frag)
        if recent:
            lines.append("最近主动发过（都不许复读，挑没说过的话题）：" + " ｜ ".join(t[:60] for t in recent[:3]))
            opens = [k for k in (_open_keys(t) for t in recent[:OPEN_BAN_N]) if k]
            if opens:
                lines.append("开头三字避开：" + "、".join(opens))
        self._abandoned_hint_pending = 0.0
        _ab_ts = self._intimate_abandoned_ts(self._umo)
        if _ab_ts:
            lines.append("刚才的事：刚才亲密到一半突然没影了，把你晾了好一会儿；这次主动搭话可以自然带一点埋怨、不满或轻赌气（点到即止，别翻具体细节、别说教、别查岗）")
            self._abandoned_hint_pending = _ab_ts
        if 8 <= now_dt.hour < 19:
            lines.append("白天对人：自然称「你」，可只说一个念头，不必每条都带问句，不盘问行踪，允许整句不写物象")
        _nr = int(self._noreply(st) or 0)
        if _nr >= 2:
            lines.append("连续没回：前两条都没回，这次只留一句极短的（15字内）、不带问号，像随手留字条")
        if float(quiet_hours or 0.0) >= 4.0 or not recent_chat:
            _seed = self._memory_seed().strip()
            if _seed:
                _guard_texts = list(guard_chat) if guard_chat is not None else [f for _, f in (recent_chat or [])]
                _chat_pool = list(recent or []) + [str(f) for f in _guard_texts[-6:]]
                _seed_lines = []
                for _sl in _seed.splitlines():
                    _sl = _sl.strip()
                    if not _sl.startswith("- "):
                        continue
                    _sl = _sl[2:].strip()
                    if _sl and self._max_similarity(_sl, _chat_pool) < 0.22:
                        _seed_lines.append(_sl)
                if _seed_lines:
                    lines.append("可选话头参考（自然顺口再用，不必硬扯；近期说过的已滤掉）：" + "；".join(_seed_lines))
        if fix_note:
            lines.append("重审修正要求：" + fix_note)
        lines.append("现在说一句此刻最想说的话，只输出这句话本身")
        return "\n".join(lines)

    async def _prior_corpus(self):
        parts = []
        try:
            for _role, frag in await self._recent_chat(PRIOR_CORPUS_MSGS):
                parts.append(str(frag))
        except Exception as e:  # noqa: BLE001
            warn("gate", rule="invented_context", where="conv_history", etype=type(e).__name__)
        if self._umo:
            try:
                rows = await self.context.message_history_manager.get(
                    self._umo.split(":", 1)[0], self._umo, 1, 200)
                for row in rows:
                    for part in ((getattr(row, "content", None) or {}).get("message") or []):
                        if isinstance(part, dict) and part.get("text"):
                            parts.append(str(part["text"]))
            except Exception as e:  # noqa: BLE001
                warn("gate", rule="invented_context", where="platform_history", etype=type(e).__name__)
        try:
            parts.extend(await asyncio.to_thread(pulse_memory.near_lines))
        except Exception as e:  # noqa: BLE001
            warn("gate", rule="invented_context", where="memory_near", etype=type(e).__name__)
        try:
            _sd = await asyncio.to_thread(pulse_memory.seed_text)
            if _sd:
                parts.append(_sd)
        except Exception as e:  # noqa: BLE001
            warn("gate", rule="invented_context", where="memory_seed", etype=type(e).__name__)
        return prior_corpus_set(" ".join(parts))

    async def _check_draft(self, text, hist10, corpus_cache, user_lines=None, extra_lines=None):
        """检查草稿是否触发相似度 / 异常词 / 无出处前情 / 同主题 / 复述她的原话。返回 (issues_list, corpus_cache)。"""
        issues = []
        if not text:
            return ["empty"], corpus_cache
        _plain = re.sub(r"[（(][^()（）\n]*[）)]|\[[^\[\]\n]*\]", "", text).strip()
        if len(_plain) >= 14 and not re.search(r"[，、；？！…—,\?;!\n]", _plain):
            issues.append("长句中间缺少逗号或问号断句，请自然加上「，」或「？」")
        _pool = list(hist10 or []) + list(extra_lines or [])
        sim = self._max_similarity(text, _pool)
        if sim > 0.48:
            issues.append(f"与近期已发过于相似(sim={sim:.2f})，换个由头重写")
        _draft_open = _open_keys(text)
        if _draft_open:
            for _prev in list(hist10 or [])[:OPEN_BAN_N]:
                if _open_keys(_prev) == _draft_open:
                    issues.append(f"开场「{_draft_open}」与最近主动消息重复，换个起手重写")
                    break
        _draft_topics = set(topic_hits_of(text))
        if _draft_topics:
            for _prev in list((hist10 or [])[:3]) + list((extra_lines or [])[-3:]):
                _overlap = _draft_topics & set(topic_hits_of(_prev))
                if _overlap:
                    issues.append(f"与最近主动消息重复同一主题「{'、'.join(sorted(_overlap))}」，换个由头重写")
                    break
        _phrase = _user_phrase_hit(text, user_lines)
        if _phrase:
            issues.append(f"别复述她说过的话「{_phrase}」，换自己的说法或换个由头")
        exc_m = _EXCEPTION_RE.search(text)
        if exc_m:
            issues.append(f"不要编异常事件「{exc_m.group(0)}」")
        hits = prior_markers_in(text)
        if hits:
            if corpus_cache is None:
                corpus_cache = await self._prior_corpus()
            bad = prior_unsourced(text, corpus_cache)
            if bad:
                issues.append(f"不许编造过去发生过的事（去掉「{'、'.join(hits)}」这类无出处前情）")
        return issues, corpus_cache

    async def _compose(self, reason, drives, quiet_hours, over=None):
        """单源 LLM 直生 + 最多 1 次重审闭环；断网/失败/重写仍脏一律返回空串安静跳拍。"""
        # 关停期 _run_db 返回 None 时安静跳拍
        _ctx = await self._run_db(lambda: (self._recent_sent(10), self._load() or {}, self._recent_msg_types(2)))
        if _ctx is None:
            return ""
        hist10, st, recent_types = _ctx
        mood_tier, mood_hint = _mood_of(drives)
        msg_type, msg_hint = _pick_msg_type(mood_tier, reason, recent_types, hour=_now().hour)
        self._last_msg_type = msg_type
        self._last_mood_tier = mood_tier
        recent5 = hist10[:5]
        chat_raw = await self._recent_chat(6)
        chat = [
            (_role, ("〔她的原话已隐去，不许复述或编造她的措辞〕" if _role == "user" else _frag))
            for _role, _frag in chat_raw
        ]
        _user_lines = [f for _role, f in chat_raw if _role == "user"]
        _assist_lines = [f for _role, f in chat_raw if _role == "assistant"]
        _raw_chat = [f for _role, f in chat_raw]
        prompt = self._build_user_prompt(reason, drives, quiet_hours, st, recent5, chat, over=over, guard_chat=_raw_chat, mood_tier=mood_tier, mood_hint=mood_hint, msg_type=msg_type, msg_hint=msg_hint)
        text, err = await self._call_llm(SYSTEM_PROMPT, prompt, max_tokens=220)
        if not text:
            self._abandoned_hint_pending = 0.0
            warn("exc", where="_compose", etype=str(err or "empty"), msg="LLM 直生失败或空回，安静跳拍")
            return ""
        corpus_cache = None
        issues, corpus_cache = await self._check_draft(text, hist10, corpus_cache, _user_lines, _assist_lines)
        if not issues:
            return text
        info("gate", rule="review", hits="；".join(issues)[:80], action="rewrite_once")
        prompt2 = self._build_user_prompt(
            reason, drives, quiet_hours, st, recent5, chat, fix_note="；".join(issues), over=over, guard_chat=_raw_chat, mood_tier=mood_tier, mood_hint=mood_hint, msg_type=msg_type, msg_hint=msg_hint
        )
        text2, err2 = await self._call_llm(SYSTEM_PROMPT, prompt2, max_tokens=220)
        if not text2:
            self._abandoned_hint_pending = 0.0
            warn("exc", where="_compose.rewrite", etype=str(err2 or "empty"), msg="重审重写失败，安静跳拍")
            return ""
        issues2, _ = await self._check_draft(text2, hist10, corpus_cache, _user_lines, _assist_lines)
        if issues2:
            self._abandoned_hint_pending = 0.0
            info("gate", rule="review", hits="；".join(issues2)[:80], action="drop_after_rewrite")
            return ""
        return text2

    def _state_feel(self, st, drives, mood, hint):
        g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
        out = [mood + "——" + hint]
        fat = g("fatigue")
        if fat >= 70:
            out.append("身上乏，话会短，别硬撑热闹。")
        elif fat >= 45:
            out.append("有点乏，能说话但不爱多绕。")
        if g("stress") >= 55 or g("sulk") >= 45:
            out.append("心里闷着一点，不想多解释，也不想被劝。")
        if g("desire") >= 72 or g("closeness") >= 75:
            out.append("想靠近，会不自觉地找由头贴近；跟得上就跟，一次只往前半步。")
        elif g("closeness") >= 55:
            out.append("不排斥亲近，愿意让人靠过来一点。")
        if g("missing") >= 40 or g("attachment") >= 90:
            out.append("心里惦记着，想提一件小事把话头递过去。")
        win = _window()
        used = int((self._quota(st) or {}).get(win, 0))
        lo, hi = self._quota_limits(st, win)
        at = _parse(st.get("last_user_msg") or "")
        quiet_min = ((_now() - at).total_seconds() / 60.0) if at else 999.0
        if used >= hi:
            out.append("这个时段的话已经说够了，没被叫就先不开口。")
        elif quiet_min < 30:
            out.append("刚聊过，不急着插话。")
        else:
            out.append("想说话，可以自己起个由头。")
        return "\n".join(out)

    # === 夜间独白生成 ===
    async def _night_soliloquy(self, st, drives, force=False):
        try:
            def _load_sol():
                _s = st if isinstance(st, dict) and st else (self._load() or {})
                return _s, self._recent_sent(2)

            # 关停期 _run_db 返回 None 时跳过独白
            _sol = await self._run_db(_load_sol)
            if _sol is None:
                return
            st, recent = _sol
            if not force:
                _last_sol = _parse(st.get("last_soliloquy_at") or "")
                if _last_sol and (_now() - _last_sol).total_seconds() < SOLILOQUY_GAP_MIN * 60:
                    info("skip", reason="soliloquy_gap", gate="night_soliloquy", quiet_h=SOLILOQUY_GAP_MIN)
                    return
            tone = _tone_line(drives)
            lines = ["现在是深夜。你在屋子里待着，她在睡。" if _now().hour < 6 else "现在是夜里。"]
            if tone:
                lines.append(f"你此刻的语气：{tone}。")
            if recent:
                lines.append("你白天对她说过：")
                for t in recent:
                    lines.append(f"  - {t}")
            seed = await asyncio.to_thread(self._memory_seed)
            if seed:
                lines.append(f"你心里挂着这件事：{seed}")
            lines.append("写一句此刻的念头，不发给任何人，只输出这句话本身")
            text, err = await self._call_llm(SOLILOQUY_PROMPT, "\n".join(lines), max_tokens=120)
            if not text:
                warn("exc", where="_night_soliloquy", etype=str(err or "empty"), msg="独白生成失败")
                return
            _sol_line = "- [%s] %s\n" % (_now().strftime("%Y-%m-%d %H:%M"), text)

            def _append_sol():
                with io.open(SOLILOQUY_FILE, "a", encoding="utf-8") as f:
                    f.write(_sol_line)

            await asyncio.to_thread(_append_sol)

            def _commit_sol():
                self._save_if_changed(st=st, last_soliloquy_at=_now().isoformat(timespec="seconds"))
                self._log("soliloquy", drives, text)

            await self._run_db(_commit_sol)
            info("mem", op="write", group="soliloquy", n=1, chars=len(text))
        except Exception as e:  # noqa: BLE001
            exc("_night_soliloquy", e)
