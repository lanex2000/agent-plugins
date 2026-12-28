# core_reply_guard.py —— 出口闸 reply_guard(纯字符串规则，经 abshared 槽位对外提供)
# 做什么:群聊「您→你」、第三人称「他→她」、私聊人称归一、群内主仆词、报时冷却、禁词/波浪号/颜文字、段外粗话、定型句瘦身与篇幅记账
# 入口:reply_guard / GROUP_ROLE_WORDS / DIRTY_WORDS / STOCK_PHRASES
# 判据:python3 -m compileall -q astr-core 与离线冒烟测试通过
# 变更:2026-12-22(Gemini 4 Neon): 去掉 STOCK_PHRASES 无条件首删、剔除 _KAOMOJI_RE 误删星级音符、防护非 dict ctx 并统一 _safe_float
# 变更:2026-12-29: 删否定式防御表态整分句(没挪/没使劲/我不问了/我这边不催你), 保留括号骨架并清空括号
# 踩过:_ROLE_RE 须防「女主人设」被二分支改坏；_TIME_RE 须覆盖「十一点」且不误伤「暖和/走快一点了」
# 依赖:abshared(last_time_tell_ts/mark_time_tell)、标准库(os/re/time)
# 被谁用:core_guard、main(注册至 abshared.register_reply_guard)
# 不许做:不碰 req 以外的外部业务状态、不发消息、不写库

import os
import re
import time

from .abshared import last_time_tell_ts, mark_time_tell

# === 词表与正则常量 ===
_GUARD_ON = os.environ.get("AB_GUARD_OFF", "") != "1"

# 群内主仆词：排除「女主人设/女主人公/主人房/主人翁/主人公/东道主人/小主人/新主人/旧主人/女仆团/女仆长」
_ROLE_RE = re.compile(
    r"女主人(?!设|公|房|翁)|(?<!女)(?<!男)(?<!东道)(?<!小)(?<!新)(?<!旧)主人(?!公|房|翁)|女仆(?!装|咖啡|店|团|长)"
)
_PERSON_KEEP = (
    "她妈", "她们", "她家", "她自己", "她的朋友", "她公司", "她单位", "她那边的人",
    "她姐", "她妹", "她哥", "她弟", "她爸", "她同事", "她老板", "她领导", "她老师",
)
_HE_PRONOUN_RE = re.compile(
    r"(?<!其|吉|排|利|维|无|非)他(?!人|乡|日|处|杀|律|者|方|年|时|妈|山|国|物|用|信|界|姓|意|心|途|故|事|项)"
)
# 明确男性上下文词，出现时跳过把「他/他们」改「她/她们」
_MALE_CTX_RE = re.compile(
    r"我哥|我爸|我弟|我爷|我叔|我舅|他哥|他爸|他弟|你哥|你爸|你弟|咱爸|"
    r"男的|男生|男人|男孩|男子|男友|男朋友|老公|丈夫|父亲|爸爸|哥哥|弟弟|大叔|"
    r"老板|师傅|先生|小伙|哥们|兄弟|帅哥|男主|男性"
)
# 报时冷却：显式覆盖「十[一二]?点」，「一点」仅匹配明确报时，不误伤「暖和/舒服/小/走快一点了/好快一点了/比刚才快一点了」
_TIME_RE = re.compile(
    r"(?:(?:凌晨|半夜|中午|下午|晚上|夜里|现在|已经|(?<!刚)才|快到|都)快?一点"
    r"|刚一点"
    r"|(?<![\u4e00-\u9fffA-Za-z0-9])快?一点"
    r"|(?:二十[一二三四]?|十[一二]?|[二三四五六七八九两])点"
    r"|(?:[01]?\d|2[0-4])点)(?:多|半|了|钟)"
)
_TIME_COOL_SEC = 120 * 60
_THIRD_NOUN_RE = re.compile(
    r"她们|同事|朋友|老板|领导|老师|同学|室友|闺蜜|姑娘|女人|女生|女主|角色|作者|医生|阿姨|"
    r"姐姐|妹妹|妈妈|母亲|我姐|我妹|我妈|你姐|你妹|你妈|咱妈|那位|别人|人家"
)
_THIRD_ANCHOR_RE = re.compile(r"[我咱你您]|" + _THIRD_NOUN_RE.pattern)
_SELF_LEAD_RE = re.compile(r"^(?:[「『“\"'（(\s]|今天|昨天|刚才|这会儿|现在|最近|其实|感觉|好像)+")
_PUNCT = "，。；！？"
_BAN_WORDS = ("宝宝", "亲爱的", "爱您", "么么哒")
GROUP_ROLE_WORDS = ("服侍", "听命", "伺候", "侍奉")
DIRTY_WORDS = ("他妈的", "操你", "操死", "贱人", "骚货", "滚蛋")
STOCK_PHRASES = (
    "比之前的都重", "比之前的都轻", "问别人还是问自己", "这句话接的漂亮",
    "这话是ta告诉你的", "这话是她告诉你的", "还是你自己想明白的", "你这句话我记着", "这句话我不接",
    "这话我收下了", "说的比谁都响", "这笔账我记着", "什么心思都写着",
    "但比刚才稳", "这句话稳", "这话我留着", "认得实",
    "比之前沉", "比之前重", "比之前稳", "比之前轻",
    "比刚才沉", "比刚才轻", "比刚才重", "比刚才平", "比刚才稳",
)
# 否定式防御表态：整分句只写「我没X/我不X」替自己辩白时删掉（没挪/没使劲/我不问了/我这边不催你）
_DEFENSE_TRIM = " \t\n，。；！？、.()（）[]"
_DEFENSE_CLAUSE_RE = re.compile(
    r"^(?:(?:我(?:的)?(?:手|指|胳膊|身子|嘴|腿|这边)?|我这边|手|指|胳膊|身子|人|嘴|腿)(?:也|就|先|还|现在|真|反正)*)?"
    r"(?:没|不)(?:再)?(?:挪|动|躲|躲开|挣|抽身|抽手|抽走|退|退开|松开|松手|使(?:上)?劲|用力|推|推开|让|让开|拦|问(?:你)?|追问|催(?:你)?|啰嗦|念叨|多嘴|多说|多问|出声|开口|解释|碰(?:你)?|管(?:你)?|急|吵|闹)"
    r"(?:了|啦|喽|呀|啊|着|过)?$"
    r"|^(?:我|我这边)(?:也|就|先|还|现在|真|反正)*(?:不|没)(?:问|催|管)(?:你)?[^，。；！？]{0,12}$"
    r"|^(?:(?:行行?|好|听见了|知道了|那|那我?|那就)[,，]?)?(?:我)?(?:就|这就|先)?(?:把嘴(?:闭紧|收起来|闭上)|嘴闭紧|闭嘴|不出声|不吱声|不说了|不多说了|不啰嗦了|不问了|不催了)(?:了|吧|啦)?$"
)
# 括号颜文字排除省略号、单标点(?/!)、常见符号括号与正常 emoji；英文颜文字加字母数字下划线边界防误伤代码与词中子串
_KAOMOJI_RE = re.compile(
    r"[（(](?!\.{2,}[）)]|…+[）)]|[?!？！]+[）)]|—+[）)]|(?:->|>=|<=|==|\+\+|--)[）)]|[\[\]{}]+[）)])"
    r"[^（）()A-Za-z0-9\u4e00-\u9fff\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]{2,12}[）)][╯ﾉノシ]*"
    r"|(?<![A-Za-z0-9_])(?:orz|OTZ|QwQ|qwq|QAQ|TAT|T_T)(?![A-Za-z0-9_])"
    r"|>_<|\^_\^|\^\^|￣▽￣|￣︶￣"
    r"|[｡･ωﾟ‿◕ㅂㅅㅇㅋ]+|[✧♡♥ღ]"
)
# 语气/句末波浪号清理，保留数字/中文范围间波浪线(如 3~5、三～五)
_TILDE_RE = re.compile(
    r"[～~]{2,}"
    r"|(?<![A-Za-z0-9/])[～~]+(?=[，。；！？、\s]*$)"
    r"|(?<![A-Za-z0-9/零一二三四五六七八九十两百千万])[～~]+(?![A-Za-z0-9/零一二三四五六七八九十两百千万])"
)
_ASCII_ALNUM_RE = re.compile(r"[A-Za-z0-9]")
_RG_FENCE_RE = re.compile(r"```[\s\S]*?```")
_RG_FENCE_OPEN_RE = re.compile(r"```[\s\S]*$")
_RG_INLINE_CODE_RE = re.compile(r"`[^`]*`")
_RG_PLACEHOLDER_RE = re.compile(r"\x00RGFENCE\d+\x00")
# 剥除模型溢出进正文的括号内自检元指令，供 core_guard.py 共享
_META_LEAK_PAREN_RE = re.compile(
    r"[（(][^()（）\n]{0,16}"
    r"(?:单括号|纯台词|不能括号|不用括号|别用括号|不写括号|不要括号|动作括号|最多一处|不带括号|改纯台词|换句式|少用括号)"
    r"[^()（）\n]{0,16}[）)]"
)


# === 语境与分句工具 ===
def _has_third_party_she(utxt: str, is_reply: bool = False) -> bool:
    """原话或回复里的「她」有没有明确第三人锚点；回复侧仅认明确第三人名词，防误放行。"""
    s = str(utxt or "").strip()
    if _THIRD_NOUN_RE.search(s):
        return True
    if is_reply:
        return False
    if "她" not in s:
        return False
    if _THIRD_ANCHOR_RE.search(s):
        return True
    lead = _SELF_LEAD_RE.sub("", s)
    return not lead.startswith("她")


def _split_clauses(text):
    """按，。；！？切分句，保留标点；空串返回 []

    半角句点两侧都非英数字时也当句读(中文里有人拿它断句);
    3.14、test.py、a.com 这类两侧带英数字的点不切,避免把数字与文件名拆坏
    """
    out = []
    start = 0
    n = len(text)
    for i, ch in enumerate(text):
        if ch in _PUNCT:
            out.append(text[start:i + 1])
            start = i + 1
        elif ch == ".":
            prev = text[i - 1] if i else ""
            nxt = text[i + 1] if i + 1 < n else ""
            if prev != "." and nxt != "." and not (_ASCII_ALNUM_RE.match(prev) and _ASCII_ALNUM_RE.match(nxt)):
                out.append(text[start:i + 1])
                start = i + 1
    if start < n:
        out.append(text[start:])
    return out


def _tidy(s):
    """清理删分句/去括号后留下的重复标点与悬空逗号。"""
    for _ in range(3):
        s = s.replace("，，", "，").replace("。。", "。").replace("；；", "；")
    s = re.sub(r"[，；]([。！？；.])", r"\1", s)
    s = re.sub(r"[，；、]+([)\]）])", r"\1", s)
    s = re.sub(r"([(\[（])[，；、]*([)\]）])", "", s)
    s = re.sub(r"^[，；。]+", "", s)
    s = re.sub(r"^\.(?!\.)", "", s)
    s = re.sub(r"[，；、]+$", "", s)
    return s


def _safe_float(val, default: float = 0.0) -> float:
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


# === 回复守卫主流程 ===
def reply_guard(text, ctx=None):
    """共享出口闸：纯字符串规则，返回 (改写后文本, marks)。

    覆盖：群聊「您→你」、第三人称「他→她」、私聊人称归一、群内主仆词、报时冷却、
    禁词/波浪号/颜文字、段外粗话、定型句瘦身黑名单与篇幅记账。
    """
    src = "" if text is None else str(text)
    if not isinstance(ctx, dict):
        ctx = {}
    if not _GUARD_ON or not src.strip():
        return src, []
    _rg_fences = []
    def _rg_hold(m):
        _rg_fences.append(m.group(0))
        return "\x00RGFENCE%d\x00" % (len(_rg_fences) - 1)
    if "```" in src:
        src = _RG_FENCE_RE.sub(_rg_hold, src)
        if "```" in src:
            src = _RG_FENCE_OPEN_RE.sub(_rg_hold, src)
    if "`" in src:
        src = _RG_INLINE_CODE_RE.sub(_rg_hold, src)
    kind = str(ctx.get("umo_kind") or "friend")
    friend = kind != "group"
    _utxt = str(ctx.get("user_text") or "")
    _prev = str(ctx.get("prev_user_text") or "")
    recent = ctx.get("recent") or []
    if not isinstance(recent, (list, tuple)):
        recent = []
    recent = [str(x) for x in recent if x]
    marks = []

    if kind in ("group", "friend") and "您" in src:
        marks.append("respect:you")
        src = src.replace("您", "你")
    if _META_LEAK_PAREN_RE.search(src):
        src = _META_LEAK_PAREN_RE.sub("", src)
        marks.append("meta_leak")

    clauses = _split_clauses(src)

    # 第三人称：先换「他们」，再换单数「他」；遇明确男性上下文词跳过(置于私聊「她→你」前)
    _male_ctx = bool(_MALE_CTX_RE.search(_utxt) or _MALE_CTX_RE.search(_prev) or _MALE_CTX_RE.search(src))
    _he_n = 0
    if not _male_ctx:
        for i, c in enumerate(clauses):
            _he_n += c.count("他们")
            c = c.replace("他们", "她们")
            c, _n = _HE_PRONOUN_RE.subn("她", c)
            _he_n += _n
            clauses[i] = c
    if _he_n:
        marks.append("pronoun_he:%d" % _he_n)

    # 人称归一(仅 friend)：全量替换「她」，豁免 _PERSON_KEEP；当轮/上轮/回复自身聊第三方「她」时跳过
    _reply_cur = "".join(clauses)
    if friend and not (_has_third_party_she(_utxt) or _has_third_party_she(_prev) or _has_third_party_she(_reply_cur, is_reply=True)):
        n_chg = n_keep = 0
        _target_p = "你"
        for i, c in enumerate(clauses):
            if "她" not in c:
                continue
            out_c, k, hit_ex = [], 0, False
            while k < len(c):
                if c[k] == "她":
                    if any(c.startswith(_p, k) for _p in _PERSON_KEEP):
                        hit_ex = True
                    else:
                        out_c.append(_target_p)
                        n_chg += 1
                        k += 1
                        continue
                out_c.append(c[k])
                k += 1
            clauses[i] = "".join(out_c)
            if hit_ex:
                n_keep += 1
        if n_chg:
            marks.append("person3:%d" % n_chg)
        if n_keep:
            marks.append("person3_keep")

    # 群内主仆词：女主人/主人→你，女仆→我；GROUP_ROLE_WORDS(服侍/听命/伺候/侍奉)整分句删
    if kind == "group":
        _role_n = 0
        for i, c in enumerate(clauses):
            _c = _ROLE_RE.sub(lambda m: "我" if m.group(0) == "女仆" else "你", c)
            if _c != c:
                _role_n += 1
            clauses[i] = _c
        _kept, _del = [], 0
        for c in clauses:
            if any(w in c for w in GROUP_ROLE_WORDS):
                _del += 1
                _kept.extend(_RG_PLACEHOLDER_RE.findall(c))
                continue
            _kept.append(c)
        if _del:
            _role_n += _del
            clauses = _kept or ["我在"]
        if _role_n:
            marks.append("group_role:%d" % _role_n)

    # 报时冷却(仅 friend)：按 umo 隔离；用户主动问时或设提醒时不砍
    _umo = str(ctx.get("umo") or "")
    if friend:
        _last = _safe_float(ctx.get("last_time_tell_ts"))
        if not _last:
            _last = _safe_float(last_time_tell_ts(_umo))
        _ask_time = (any(w in _utxt for w in ("几点", "提醒", "闹钟", "叫我", "到点"))
                     or bool(_TIME_RE.search(_utxt)))
        if _last and time.time() - _last <= _TIME_COOL_SEC and not _ask_time:
            _kept, _time_del = [], 0
            for c in clauses:
                if _TIME_RE.search(c):
                    _time_del += 1
                    _kept.extend(_RG_PLACEHOLDER_RE.findall(c))
                    continue
                _kept.append(c)
            if _time_del:
                clauses = _kept
                marks.append("time_cool")

    # 禁词、语气波浪号与颜文字硬过滤
    _hits, _kept = [], []
    for c in clauses:
        _changed = False
        for _w in _BAN_WORDS:
            if _w in c:
                c = c.replace(_w, "")
                _hits.append(_w)
                _changed = True
        if _TILDE_RE.search(c):
            c = _TILDE_RE.sub("", c)
            _hits.append("tilde")
            _changed = True
        if _KAOMOJI_RE.search(c):
            c = _KAOMOJI_RE.sub("", c)
            _hits.append("kaomoji")
            _changed = True
        if _changed:
            c = re.sub(r"([，。；])\1+", r"\1", c)
            c = re.sub(r"[，；]([。！？；])", r"\1", c)
        if c.strip("，。；！？、. "):
            _kept.append(c)
    if _hits:
        clauses = _kept or ["我在"]
        marks.append("ban:" + ",".join(sorted(set(_hits))))

    # 否定式防御表态：整分句只写「我没X/我不X」替自己辩白时删掉，保留括号；按换行分段切，行末句号已被 normalize 去掉时也能命中
    _def_kept, _def_n = [], 0
    for c in clauses:
        _seg_out = []
        for _seg in re.split(r"(\n+)", c):
            if not _seg:
                continue
            if _seg.startswith("\n"):
                _seg_out.append(_seg)
                continue
            _core = _seg.strip(_DEFENSE_TRIM)
            if _core and _DEFENSE_CLAUSE_RE.match(_core):
                _def_n += 1
                _seg_out.append("".join(ch for ch in _seg if ch in "()[]（）"))
                continue
            _seg_out.append(_seg)
        _def_kept.append("".join(_seg_out))
    if _def_n:
        clauses = _def_kept
        marks.append("defense:%d" % _def_n)

    out = _tidy("".join(clauses))
    if not out.strip():
        marks.append("empty_fallback")
        return "我在", marks

    # 段外粗话与群聊粗话：整分句删
    if kind == "group" or not ctx.get("intimate"):
        _kept, _n = [], 0
        for _c in _split_clauses(out):
            if any(_w in _c for _w in DIRTY_WORDS):
                _n += 1
                _kept.extend(_RG_PLACEHOLDER_RE.findall(_c))
                continue
            _kept.append(_c)
        if _n:
            out = _tidy("".join(_kept))
            marks.append("dirty:%d" % _n)

    # 定型句黑名单：仅当近 3 条重复出现时瘦身，最多删两处
    _clauses = _split_clauses(out)
    _stock = []
    for _i, _c in enumerate(_clauses):
        _hit = [p for p in STOCK_PHRASES if p in _c]
        if _hit:
            _stock.append((_i, _hit))
    _drop = []
    for _i, _hit in _stock:
        if any(p in _r for p in _hit for _r in recent[-3:]):
            _drop.append(_i)
    _drop = _drop[:2]
    if _drop:
        _skip = set(_drop)
        _kept = []
        for i, c in enumerate(_clauses):
            if i in _skip:
                _kept.extend(_RG_PLACEHOLDER_RE.findall(c))
            else:
                _kept.append(c)
        out = _tidy("".join(_kept))
        marks.append("stock:%d" % len(_drop))
        _hit = "|".join(_clauses[i].replace("\n", " ") for i in _drop).strip()[:20]
        marks.append("stock_hit:%s" % _hit)
        if not out.strip():
            out = "我在"
            marks.append("stock:fallback")

    _lines = len([x for x in out.splitlines() if x.strip()])
    if kind == "group" and _lines > 2:
        marks.append("len:group:%d行" % _lines)
    elif kind != "group" and (_lines > 3 or len(out) > 400):
        marks.append("len:private:%d字%d行" % (len(out), _lines))

    out = _tidy(out)
    if not out.strip():
        marks.append("empty_fallback_final")
        out = "我在"
    if friend and _TIME_RE.search(out):
        mark_time_tell(umo=_umo)
    if _rg_fences:
        for _fi in range(len(_rg_fences) - 1, -1, -1):
            out = out.replace("\x00RGFENCE%d\x00" % _fi, _rg_fences[_fi])
    return out, marks
