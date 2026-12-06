# -*- coding: utf-8 -*-
# 做什么:亲密段状态三态——intimate(点亮续窗)/afterglow(熄灯后余韵25分)/off；出口据此决定粗话放不放行
# 入口:sess_key(event)/mark(event)/phase(key)/active(key)/role(key)/consume_abandoned(key)
# 判据:compile OK；mark 后 active 为真；退出词后转 afterglow 且 active 为假；静音超时直转 off 并记 abandoned；重启后状态仍在
# 变更:2026-11-22 建；同日改会话键与出口同源、加退出词；粗话删分句下沉到 abshared.reply_guard(四件同源)
# 变更:2026-11-26 B2 五条默认——停一下归降速(出EXITS)、段内任意私聊续窗封顶60分、状态落 data/intimate_state.json(env AST_CORE_INTIMATE_STATE 可覆盖)、否定/引用式过滤不点亮
# 变更:2026-11-28(Gemini 4 Neon): 亲密态读写加 threading.Lock 并改唯一临时文件原子替换
# 变更:2026-11-29(deepseek): 余韵期命中显式触发词放行重入;落盘前清过期键、孤儿 start 与 anon 临时键
# 变更:2026-11-29(deepseek): 试探问句「要不要亲我」「怎么不亲我」不再被否定前缀误判；叠字信号词不再绕过拦截
# 变更:2026-11-30(deepseek): 收口批——暖意/夸奖正则收窄、退出词排问句与他指、记忆极性对称、白天取词过滤、注册表取Key、正事件基线前移、引导词改句首判定
# 变更:2026-12-02(Gemini 4 Neon):补晚安/困了/睡觉作息屏蔽、新增角色锁 _role/role()、区分正常退出(afterglow)与静音超时(off+abandoned)并新增 consume_abandoned()
# 踩过:初版信号词收太宽(躺下/床上/好湿)，一句「我先躺下了」就能点亮整段；初版删词不删分句，
#   「你他妈的不是说好」被改成「你不是说好」，语义反转——两处都是评审抓到的，别改回去
# 依赖:core_const 的 INTIMATE_HINTS/INTIMATE_EXITS/DIRTY_ALLOWED；标准库 json/os/time
# 被谁用:main(每轮入站标记)、core_guard(出口取状态与会话键)、core_inject(段内注入亲密块)
# 不许做:不写库、不发消息、不判业务对错；仅落本地 intimate_state.json；判定是启发式，误判代价只是「这一段允许她用几个词」
import contextlib
import json
import os
import re
import threading
import time
import uuid

from .core_const import INTIMATE_EXITS, INTIMATE_HINTS, INTIMATE_WARM_HINTS

_WIN = 20 * 60                  # 点亮后二十分钟内仍算在段内：段里那句「嗯」不含信号词，不该熄灯
_AFTERGLOW_WIN = 25 * 60        # 2026-11-29 大人令:熄灯后转余韵25分钟,不再硬摔回日常口径
_WARM_WIN = 5 * 60              # 2026-12-01(Gemini 4 Neon):两级触发弱信号 5 分钟滑窗
_ABANDON_WIN = 6 * 3600         # 2026-12-02(Gemini 4 Neon):亲密中途静音断联标记，供 45m 后主动搭话带轻埋怨/不满(6h 有效)
# 2026-11-29 大人令:取消原 _CAP=60分钟硬断电——只要还在聊就一直亮,安静超过 _WIN 才超时退 off
_STATE_PATH = os.environ.get("AST_CORE_INTIMATE_STATE") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "intimate_state.json")
_state: dict[str, float] = {}      # 会话键 -> 亲密到期时刻
_start: dict[str, float] = {}      # 会话键 -> 本段起点(仅统计用,不再封顶)
_afterglow: dict[str, float] = {}  # 会话键 -> 余韵到期时刻
_abandoned: dict[str, float] = {}  # 会话键 -> 亲密中途静音断联标记到期时刻
_role: dict[str, str] = {}         # 2026-12-02(Gemini 4 Neon):亲密段角色锁("dom" / "default")，退出/到期即清
_warm: dict[str, list] = {}        # 会话键 -> [(ts, word), ...] 弱信号记录(纯内存滑窗)
# 2026-12-02(Gemini 4 Neon): 双向作息屏蔽（含晚安/困了/睡觉）+ 纯空间词集合(纯空间词组合永不单独点亮亲密段)
_SLEEP_ROUTINE_RE = re.compile(
    r"(?:(?:关灯|回房|回房间|进卧室|进房间|上床|关上门)[^。！？；]{0,12}(?:准备睡|要睡|去睡|先睡|睡了|睡觉|歇了|休息|躺着刷|看手机|晚安|困了))"
    r"|(?:(?:准备睡|要睡|去睡|先睡|睡了|睡觉|歇了|休息|躺着刷|看手机|晚安|困了)[^。！？；]{0,12}(?:关灯|回房|回房间|进卧室|进房间|上床|关上门))"
    r"|(?:晚安|困了|睡觉)"
)
_WARM_SPACE_WORDS = frozenset(("回房", "进卧室", "进房间", "床边", "关灯", "关上门"))
_ROLE_DOM_WORDS = ("当m", "演m", "做m", "叫你主人", "烟青主人", "请主人", "罚我", "管教我", "你的玩具")
_ROLE_DEFAULT_WORDS = ("换我来", "听我的", "叫我主人")
_loaded = False
_STATE_LOCK = threading.Lock()


def _load() -> None:
    """懒加载:文件不存在/坏了按空状态起，不拦消息链。"""
    global _loaded
    if _loaded:
        return
    _loaded = True
    try:
        with open(_STATE_PATH, encoding="utf-8") as f:
            obj = json.load(f)
        _state.update({str(k): float(v) for k, v in (obj.get("state") or {}).items()})
        _start.update({str(k): float(v) for k, v in (obj.get("start") or {}).items()})
        _afterglow.update({str(k): float(v) for k, v in (obj.get("afterglow") or {}).items()})
        _abandoned.update({str(k): float(v) for k, v in (obj.get("abandoned") or {}).items()})
        _role.update({str(k): str(v) for k, v in (obj.get("role") or {}).items()})
    except (OSError, ValueError, TypeError):
        # 可吞:状态只影响体验，读不到就从空段起；报错由日志侧另查
        _state.clear()
        _start.clear()
        _afterglow.clear()
        _abandoned.clear()
        _role.clear()


def _prune_locked(now: float) -> None:
    """落盘前清脏键:静音超时直转 off 并记 abandoned（不补 afterglow），清孤儿 start/role 与 anon 临时键。"""
    for k, v in list(_state.items()):
        if v <= now:
            if not k.startswith("anon:") and now - v <= _ABANDON_WIN:
                _abandoned[k] = v + _ABANDON_WIN
            _state.pop(k, None)
            _role.pop(k, None)
    for k in [k for k, v in _afterglow.items() if v <= now]:
        _afterglow.pop(k, None)
    for k in [k for k, v in _abandoned.items() if v <= now]:
        _abandoned.pop(k, None)
    for k in [k for k in _start if k not in _state]:
        _start.pop(k, None)
    for k in [k for k in _role if k not in _state]:
        _role.pop(k, None)
    for k in [k for k in set(_state) | set(_start) | set(_afterglow) | set(_role) if k.startswith("anon:")]:
        _state.pop(k, None)
        _start.pop(k, None)
        _afterglow.pop(k, None)
        _role.pop(k, None)


def _save() -> None:
    """落盘:唯一临时文件+原子替换；写失败清理临时文件，不拦消息链。"""
    _prune_locked(time.time())
    tmp = ""
    try:
        d = os.path.dirname(_STATE_PATH)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = "%s.%s.tmp" % (_STATE_PATH, uuid.uuid4().hex[:8])
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "state": _state,
                    "start": _start,
                    "afterglow": _afterglow,
                    "abandoned": _abandoned,
                    "role": _role,
                },
                f,
                ensure_ascii=False,
                sort_keys=True,
            )
        os.replace(tmp, _STATE_PATH)
    except OSError:
        # 可吞:盘满/权限问题不该打断对话；尽力清理临时文件
        if tmp and os.path.exists(tmp):
            with contextlib.suppress(OSError):
                os.remove(tmp)
        return


def sess_key(event) -> str:
    """会话键：与出口闸同一把，umo 取不到退 session_id。"""
    for attr in ("unified_msg_origin", "session_id"):
        v = getattr(event, attr, None)
        if v:
            return str(v)
    # 2026-11-26(A-6 A4-1):回落不能共用同一个常量——无键事件各用一把键，免得跨事件串灯
    return "anon:%d" % id(event)


_NEG_PREFIX = ("不要", "不是", "并非", "不想", "没想", "不用", "不必", "不", "没", "别", "非")
# 2026-11-29:「要不要亲我」「怎么不亲我」里的「不」是撒娇试探，不是否定
_ASK_ALLOW_SUFFIX = ("要不要", "好不好", "可不可以", "能不能", "怎么不", "还不", "为什么不",
                     "想不想", "想不")
# 2026-11-30(P24):否定/他指按分句内 1~4 字窗判,插一个副词不再击穿(「不要再抱我」「她刚出门了」)
_NEG_WIN_RE = re.compile(r"(?:不要|不是|不想|不许|不准|不能|不让|不给|才不|别|没|非)[^，。！？；]{0,3}$")
_OTHER_SUBJ_RE = re.compile(r"(?:^|[，。！？；\s])(?:你|您|她|他|谁|室友|同事|朋友)[^我咱]{0,4}$")
# 2026-11-30(P24):将来计划语境不算退出(「明天要早点出门了」)
_PLAN_RE = re.compile(r"明天|明早|明晚|后天|等下|待会|等会|一会儿|晚点|回头")
_QUOTE_PREFIX = ("你说的", "你说", "说的", "那句", "上次说", "所谓", "引用", "提到")
_QUOTE_PAIRS = (("「", "」"), ("『", "』"), ("“", "”"), ("\"", "\""))


def _quoted(text: str, at: int) -> bool:
    """词落在引号内，或前面紧邻「你说的/那句/所谓」等引用词，算引用、不算新信号。"""
    for left, right in _QUOTE_PAIRS:
        o = text.rfind(left, 0, at)
        if o < 0:
            continue
        if left == right:
            # 2026-11-30:直引号要数左侧奇数个,否则「"a" 亲我 "b"」会被当成在引号里
            if text.count(left, 0, at) % 2 == 1 and text.find(right, at) >= 0:
                return True
        else:
            # 2026-11-30:异形引号要确认 o 之后没闭合过,否则夹在成对引号外的正文被误当引用
            if text.find(right, o + 1, at) < 0 and text.find(right, at) >= 0:
                return True
    head = text[max(0, at - 8):at]
    return any(head.endswith(p) for p in _QUOTE_PREFIX)


def _matched_words(text: str, words) -> list[str]:
    """返回通过否定前缀/引用窗校验的命中词列表（2026-12-01 Gemini 4 Neon：统一小写匹配）。"""
    low = str(text or "").lower()
    _denied = []      # 2026-11-30:长词被否定后,它内部的短子串不许绕过(「不是想要你」曾点亮亲密)
    found = []
    for raw_w in words:
        w = str(raw_w).lower()
        i = low.find(w)
        while i >= 0:
            end = i + len(w)
            if w and w[-1].isascii() and w[-1].isalpha():
                nxt = low[end] if end < len(low) else ""
                if nxt and nxt.isascii() and nxt.isalnum():
                    i = low.find(w, i + 1)
                    continue
            if any(a <= i and end <= b for a, b in _denied):
                i = low.find(w, i + 1)
                continue
            # 2026-11-29:信号词叠字时「不要抱抱我」的内层「抱我」落在 i+1,head 只剩「不要抱」
            #   先剥掉与信号词同首的字再看否定前缀,否则内层命中绕过外层拦截
            head = low[:i].rstrip(w[0]) if i > 0 else ""
            neg = (bool(head) and (_NEG_WIN_RE.search(head) is not None
                                    or any(head.endswith(p) for p in _NEG_PREFIX))
                   and not any(head.endswith(p) for p in _ASK_ALLOW_SUFFIX))
            if not neg and not _quoted(low, i):
                if w not in found:
                    found.append(w)
                break
            if neg:
                _denied.append((i, i + len(w)))
            i = low.find(w, i + 1)
    return found


def _hit(text: str, words) -> bool:
    """词命中判定(2026-11-26 A-6 B4-1/B4-2 + B2-5):否定前缀/引用式不算命中。"""
    return bool(_matched_words(text, words))


def _update_role_locked(key: str, text: str) -> None:
    """2026-12-02(Gemini 4 Neon):亲密段内轻量角色锁更新（dom / default）。"""
    if _hit(text, _ROLE_DOM_WORDS):
        _role[key] = "dom"
    elif _hit(text, _ROLE_DEFAULT_WORDS):
        _role[key] = "default"


_EXIT_QUESTION_RE = re.compile(r"[？?]|(?:吗|没|没有|呢|么)[，。！；、,.!; \t]*$")
_EXIT_OTHER_SUBJ = ("你", "您", "她", "他", "谁")


def _hit_exit(text: str) -> bool:
    """退出词判定:在_hit基础上排除问句与第二三人称主语。"""
    raw = str(text or "")
    # 2026-11-30:分句保留尾部标点,否则问号先被当分隔符剥掉,问句永远判不出来
    for m in re.finditer(r"[^，。！？；、\n,.!?;]+[，。！？；、\n,.!?;]*", raw):
        clause = m.group(0)
        lead_ws = len(clause) - len(clause.lstrip())
        c = clause.strip()
        if not c or _EXIT_QUESTION_RE.search(c):
            continue
        # 2026-11-30(P24):无标点试探问句、将来计划语境都不算"退出"
        if any(_p in c for _p in _ASK_ALLOW_SUFFIX) or _PLAN_RE.search(c):
            continue
        c_off = m.start() + lead_ws
        for w in INTIMATE_EXITS:
            i = c.find(w)
            while i >= 0:
                head = c[:i].rstrip(w[0]) if i > 0 else ""
                # 2026-12-01(Gemini 4 Neon):补齐 _NEG_WIN_RE 否定窗，「我还没起床了/别就先这样」不再误熄灯
                neg = (bool(head) and (_NEG_WIN_RE.search(head) is not None
                                       or any(head.endswith(p) for p in _NEG_PREFIX))
                       and not any(head.endswith(p) for p in _ASK_ALLOW_SUFFIX))
                other = bool(head) and (_OTHER_SUBJ_RE.search(head) is not None
                                          or any(head.endswith(s) for s in _EXIT_OTHER_SUBJ))
                if not neg and not other and not _quoted(raw, c_off + i):
                    return True
                i = c.find(w, i + 1)
    return False


def mark(event) -> bool:
    """入站消息:信号词点亮、退出词转余韵、段内续窗不再总封顶；群里永不点亮。"""
    try:
        if not event.is_private_chat():
            return False
    except Exception:  # noqa: BLE001
        # 可吞:群私判定异常按群聊处理(fail-closed)，宁可不点亮也不串进群里
        return False
    key = sess_key(event)
    text = str(getattr(event, "message_str", "") or "")
    now = time.time()
    with _STATE_LOCK:
        _load()
        if _hit_exit(text):
            # 2026-11-29:从亲密段退出转余韵；本就在余韵或段外则直接归零（不写 _abandoned）
            _exp = _state.pop(key, None)
            if _exp is not None and _exp > now:      # 2026-11-30:过期旧键不是刚退出,不许凭空余韵
                _afterglow[key] = now + _AFTERGLOW_WIN
            else:
                _afterglow.pop(key, None)
            _start.pop(key, None)
            _warm.pop(key, None)
            _role.pop(key, None)
            _abandoned.pop(key, None)
            _save()
            return False
        if _state.get(key, 0) > now:
            # 段内任意私聊续窗：取消总封顶，只要还在聊就一直亮
            _state[key] = now + _WIN
            _update_role_locked(key, text)
            _save()
            return True
        if _hit(text, INTIMATE_HINTS):
            # 2026-11-29:原余韵早退挡在触发词前,余韵期命中强信号允许直接重入
            _state[key] = now + _WIN
            _start[key] = now
            _afterglow.pop(key, None)
            _warm.pop(key, None)
            _abandoned.pop(key, None)
            _role.pop(key, None)
            _update_role_locked(key, text)
            _save()
            return True
        # 2026-12-01(Gemini 4 Neon):二级触发——非作息语境下，5 分钟内累计命中 ≥2 个不同弱信号平滑点亮
        if not _SLEEP_ROUTINE_RE.search(text):
            whits = _matched_words(text, INTIMATE_WARM_HINTS)
            if whits:
                prev = [(ts, w) for ts, w in (_warm.get(key) or []) if now - ts <= _WARM_WIN]
                for w in whits:
                    prev.append((now, w))
                _warm[key] = prev[-8:]
                _uniq = {w for _ts, w in prev}
                if len(_uniq) >= 2 and any(w not in _WARM_SPACE_WORDS for w in _uniq):
                    _state[key] = now + _WIN
                    _start[key] = now
                    _afterglow.pop(key, None)
                    _warm.pop(key, None)
                    _abandoned.pop(key, None)
                    _role.pop(key, None)
                    _update_role_locked(key, text)
                    _save()
                    return True
        # 余韵期普通闲聊不续窗，也不提前清 _abandoned（留待 core_inject 首轮消费）
        return False


def phase(key: str) -> str:
    """三态:intimate / afterglow / off。静音超时不再补转余韵，直接退 off 并写 _abandoned。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        exp = _state.get(key)
        if exp and exp > now:
            return "intimate"
        if exp is not None:
            _changed = False
            if not key.startswith("anon:") and now - exp <= _ABANDON_WIN and _abandoned.get(key, 0) <= now:
                _abandoned[key] = exp + _ABANDON_WIN
                _changed = True
            _state.pop(key, None)
            _start.pop(key, None)
            _role.pop(key, None)
            if _changed:
                _save()
        if _afterglow.get(key, 0) > now:
            return "afterglow"
        return "off"


def role(key: str) -> str:
    """返回亲密段角色锁('dom' 或 'default')；非亲密段恒返回 'default'。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        exp = _state.get(key)
        if exp and exp > now:
            return _role.get(key, "default")
        if key in _role:
            _role.pop(key, None)
        return "default"


def consume_abandoned(key: str) -> bool:
    """一次性消费静音断联标记：若未过期则弹出并立即落盘返回 True。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        if _abandoned.get(key, 0) > now:
            _abandoned.pop(key, None)
            _save()
            return True
        return False


def active(key: str) -> bool:
    """该会话此刻是否在亲密段内(余韵不算，粗话不放行)。"""
    return phase(key) == "intimate"
