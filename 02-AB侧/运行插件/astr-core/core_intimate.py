# -*- coding: utf-8 -*-
# 做什么:亲密段状态三态——intimate(点亮续窗)/afterglow(熄灯后余韵25分)/off；出口据此决定粗话放不放行
# 入口:sess_key(event)/mark(event)/phase(key)/active(key)/role(key)/consume_abandoned(key)
# 判据:compile OK；mark 后 active 为真；退出词后转 afterglow 且 active 为假；静音超时直转 off 并记 abandoned；重启后状态仍在
# 踩过:初版信号词收太宽(躺下/床上/好湿)，一句「我先躺下了」就能点亮整段；初版删词不删分句，
#   「你他妈的不是说好」被改成「你不是说好」，语义反转——两处都是评审抓到的，别改回去
# 依赖:core_const 的 INTIMATE_HINTS/INTIMATE_EXITS/INTIMATE_WARM_HINTS/is_private_safe；标准库 contextlib/json/os/re/threading/time/uuid
# 被谁用:main(每轮入站标记)、core_guard(出口取状态与会话键)、core_inject(段内注入亲密块)
# 不许做:不写库、不发消息、不判业务对错；仅落本地 intimate_state.json；判定是启发式，误判代价只是「这一段允许她用几个词」
import atexit
import contextlib
import json
import os
import re
import threading
import time
import uuid

from .core_const import INTIMATE_EXITS, INTIMATE_HINTS, INTIMATE_WARM_HINTS, is_private_safe

# === 窗口常量与正则 ===
_WIN = 20 * 60                  # 点亮后二十分钟内仍算在段内：段里那句「嗯」不含信号词，不该熄灯
_AFTERGLOW_WIN = 25 * 60        # 熄灯后转余韵25分钟，避免硬切回日常口径
_WARM_WIN = 5 * 60              # 两级触发弱信号 5 分钟滑窗
_ABANDON_WIN = 6 * 3600         # 亲密中途静音断联标记，供 45m 后主动搭话带轻埋怨/不满(6h 有效)
_ACTIVE_FIELDS = ("state", "start", "role", "quiet_turns")
_GLOW_FIELDS = ("afterglow", "glow_turns")
_ALL_FIELDS = (*_ACTIVE_FIELDS, *_GLOW_FIELDS, "abandoned")
_STATE_PATH = os.environ.get("AST_CORE_INTIMATE_STATE") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "intimate_state.json")
_PERSIST_FIELDS = (
    ("state", float),
    ("start", float),
    ("afterglow", float),
    ("abandoned", float),
    ("role", str),
    ("quiet_turns", int),
    ("glow_turns", int),
)
# 单状态 dict: 会话键 -> {"state": exp, "start": ts, "afterglow": exp, "abandoned": exp, "role": "dom"|"default", "quiet_turns": int, "glow_turns": int}
_sessions: dict[str, dict] = {}
_warm: dict[str, list] = {}        # 会话键 -> [(ts, word), ...] 弱信号记录(纯内存滑窗)
_warm_prune_ts = 0.0
_HARD_OPS_EXIT_RE = re.compile(
    r"(?:查|看|排查)(?:个|一?下|这个|这段)?(?:报错|日志|数据库)"
    r"|这个报错|改(?:个|一?下)?代码|跑(?:个|一?下)?脚本|重启(?:一?下)?后端"
    r"|traceback|exception|keyerror",
    re.IGNORECASE,
)
_DAILY_SHIFT_RE = re.compile(r"吃什么|买菜|点外卖|去上班|开会了|拿快递|做饭|写方案|开始干活")
_INTIMATE_HINT_RE = re.compile(
    r"(?:自己脱|脱一半|脱下来|脱了吧|露出来|解开[^，。！？；、\n,.!?;]{0,3}(?:扣|带|衣))"
    r"|(?:(?:摸|捏|揉|舔|吻|亲|掐)[^，。！？；、\n,.!?;]{0,4}(?:胸|乳|臀|屁股|耳垂|下面|那里))"
    r"|(?:(?:摸|揉|舔|吻|亲)[^，。！？；、\n,.!?;]{0,3}(?:腰|腿|脖子))"
    r"|(?:(?:胸|胸部)[^，。！？；、\n,.!?;]{0,5}(?:也行|露出来|多大|手感|给你看|让我看))"
)
_WARM_STRIP_CMD_RE = re.compile(r"^\s*脱[啊吧呀嘛呢!！.。]*\s*$")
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
_SAVE_COND = threading.Condition()
_SAVE_DEBOUNCE_S = 0.05
_save_pending: tuple[str, dict] | None = None
_save_seq = 0
_written_seq = 0
_flush_req = False
_writer_thread: threading.Thread | None = None


# === 状态持久化与清理 ===
def _load() -> None:
    """懒加载:文件不存在按空状态起；坏文件/非 dict 不提前置 _loaded，不拦消息链。"""
    global _loaded
    if _loaded:
        return
    try:
        with open(_STATE_PATH, encoding="utf-8") as f:
            obj = json.load(f)
    except FileNotFoundError:
        _loaded = True
        return
    except (OSError, ValueError, TypeError):
        _sessions.clear()
        return
    if not isinstance(obj, dict):
        _sessions.clear()
        return
    parsed: dict[str, dict] = {}
    try:
        for field, cast in _PERSIST_FIELDS:
            raw_map = obj.get(field)
            if raw_map is None:
                continue
            if not isinstance(raw_map, dict):
                raise TypeError("field %s is not dict" % field)
            for k, v in raw_map.items():
                parsed.setdefault(str(k), {})[field] = cast(v)
    except (ValueError, TypeError):
        _sessions.clear()
        return
    _sessions.clear()
    _sessions.update(parsed)
    _loaded = True


def _prune_warm_locked(now: float) -> None:
    """清理过期的弱信号滑窗记录。"""
    for k in list(_warm):
        kept = [(ts, w) for ts, w in (_warm.get(k) or ()) if now - ts <= _WARM_WIN]
        if kept:
            _warm[k] = kept[-8:]
        else:
            _warm.pop(k, None)


def _prune_locked(now: float) -> None:
    """落盘前清脏键:静音超时直转 off 并记 abandoned（不补 afterglow），清孤儿 start/role、anon 与过期 _warm。"""
    for k, rec in list(_sessions.items()):
        if k.startswith("anon:"):
            _sessions.pop(k, None)
            continue
        exp = rec.get("state")
        if exp is not None and exp <= now:
            if now - exp <= _ABANDON_WIN:
                rec["abandoned"] = exp + _ABANDON_WIN
            rec.pop("state", None)
            rec.pop("role", None)
        if rec.get("afterglow", 0) <= now:
            rec.pop("afterglow", None)
        if rec.get("abandoned", 0) <= now:
            rec.pop("abandoned", None)
        if "state" not in rec:
            rec.pop("start", None)
            rec.pop("role", None)
            rec.pop("quiet_turns", None)
        if "afterglow" not in rec:
            rec.pop("glow_turns", None)
        if not rec:
            _sessions.pop(k, None)
    _prune_warm_locked(now)


def _write_payload(path: str, payload: dict) -> None:
    """原子落盘:唯一临时文件+原子替换；写失败清理临时文件，不拦消息链。"""
    tmp = ""
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = "%s.%s.tmp" % (path, uuid.uuid4().hex[:8])
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, sort_keys=True)
        os.replace(tmp, path)
    except OSError:
        if tmp and os.path.exists(tmp):
            with contextlib.suppress(OSError):
                os.remove(tmp)


def _writer_loop() -> None:
    """单后台写盘线程：防抖合并快速连续更新，避免在事件循环中持锁同步写盘。"""
    global _save_pending, _written_seq, _flush_req
    while True:
        with _SAVE_COND:
            while _save_pending is None:
                _SAVE_COND.wait()
            if not _flush_req and _SAVE_DEBOUNCE_S > 0:
                _SAVE_COND.wait(timeout=_SAVE_DEBOUNCE_S)
            item = _save_pending
            seq = _save_seq
            _save_pending = None
            _flush_req = False
        if item is not None:
            _write_payload(item[0], item[1])
        with _SAVE_COND:
            if seq > _written_seq:
                _written_seq = seq
            _SAVE_COND.notify_all()


def _ensure_writer_locked() -> None:
    global _writer_thread
    if _writer_thread is None or not _writer_thread.is_alive():
        _writer_thread = threading.Thread(target=_writer_loop, name="astr-intimate-writer", daemon=True)
        _writer_thread.start()


def _save() -> None:
    """异步落盘:在 _STATE_LOCK 内构建快照并投递后台线程，绝不在事件循环中同步写盘。"""
    global _save_pending, _save_seq
    _prune_locked(time.time())
    payload = {
        field: {k: rec[field] for k, rec in _sessions.items() if field in rec}
        for field, _ in _PERSIST_FIELDS
    }
    path = _STATE_PATH
    with _SAVE_COND:
        _save_pending = (path, payload)
        _save_seq += 1
        _ensure_writer_locked()
        _SAVE_COND.notify_all()


def flush_sync(timeout: float = 5.0) -> None:
    """同步刷盘：供退出/停机钩子或单元测试等待后台快照落盘完成。"""
    global _flush_req
    deadline = time.monotonic() + max(0.1, float(timeout))
    with _SAVE_COND:
        target = _save_seq
        if _written_seq >= target and _save_pending is None:
            return
        _flush_req = True
        _ensure_writer_locked()
        _SAVE_COND.notify_all()
        while _written_seq < target:
            remain = deadline - time.monotonic()
            if remain <= 0:
                break
            _SAVE_COND.wait(timeout=remain)


atexit.register(flush_sync)


def sess_key(event) -> str:
    """会话键：与出口闸同一把，umo 取不到退 session_id。"""
    for attr in ("unified_msg_origin", "session_id"):
        v = getattr(event, attr, None)
        if v:
            return str(v)
    return "anon:%d" % id(event)


_NEG_PREFIX = ("不要", "不是", "并非", "不想", "没想", "不用", "不必", "不", "没", "别", "非")
_ASK_ALLOW_SUFFIX = ("要不要", "好不好", "可不可以", "能不能", "怎么不", "还不", "为什么不",
                     "想不想", "想不")
_NEG_WIN_RE = re.compile(r"(?:不要|不是|不想|不许|不准|不能|不让|不给|才不|别|没|非)[^，。！？；]{0,3}$")
_OTHER_SUBJ_RE = re.compile(r"(?:^|[，。！？；\s])(?:你|您|她|他|谁|室友|同事|朋友)[^我咱]{0,4}$")
_PLAN_RE = re.compile(r"明天|明早|明晚|后天|等下|待会|等会|一会儿|晚点|回头")
_QUOTE_PREFIX = ("你说的", "你说", "说的", "那句", "上次说", "所谓", "引用", "提到")
_QUOTE_PAIRS = (("「", "」"), ("『", "』"), ("“", "”"), ("\"", "\""))
_EXIT_QUESTION_RE = re.compile(r"[？?]|(?:吗|没|没有|呢|么)[，。！；、,.!; \t]*$")
_EXIT_OTHER_SUBJ = ("你", "您", "她", "他", "谁")
_CLAUSE_RE = re.compile(r"[^，。！？；、\n,.!?;]+[，。！？；、\n,.!?;]*")


# === 命中与角色判定 ===
def _is_negated(head: str) -> bool:
    """判定前缀是否落在否定窗内且非撒娇试探问句。"""
    return (
        bool(head)
        and (_NEG_WIN_RE.search(head) is not None or any(head.endswith(p) for p in _NEG_PREFIX))
        and not any(head.endswith(p) for p in _ASK_ALLOW_SUFFIX)
    )


def _quoted(text: str, at: int) -> bool:
    """词落在引号内，或前面紧邻「你说的/那句/所谓」等引用词，算引用、不算新信号。"""
    for left, right in _QUOTE_PAIRS:
        o = text.rfind(left, 0, at)
        if o < 0:
            continue
        if left == right:
            if text.count(left, 0, at) % 2 == 1 and text.find(right, at) >= 0:
                return True
        else:
            if text.find(right, o + 1, at) < 0 and text.find(right, at) >= 0:
                return True
    head = text[max(0, at - 8):at]
    return any(head.endswith(p) for p in _QUOTE_PREFIX)


def _matched_words(text: str, words) -> list[str]:
    """返回通过否定前缀/引用窗校验的命中词列表（统一小写匹配）。"""
    low = str(text or "").lower()
    denied = []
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
            if any(a <= i and end <= b for a, b in denied):
                i = low.find(w, i + 1)
                continue
            head = low[:i].rstrip(w[0]) if i > 0 else ""
            neg = _is_negated(head)
            if not neg and not _quoted(low, i):
                if w not in found:
                    found.append(w)
                break
            if neg:
                denied.append((i, end))
            i = low.find(w, i + 1)
    return found


def _hit(text: str, words) -> bool:
    """词命中判定:否定前缀/引用式不算命中。"""
    return bool(_matched_words(text, words))


def _hit_intimate(text: str) -> bool:
    """亲密信号判定:兼顾字面词表与口语变体正则，均走否定与引用窗校验。"""
    if _hit(text, INTIMATE_HINTS):
        return True
    raw = str(text or "")
    for m in _INTIMATE_HINT_RE.finditer(raw):
        at = m.start()
        head = raw[:at]
        if not _is_negated(head) and not _quoted(raw, at):
            return True
    return False


def _update_role_locked(rec: dict, text: str) -> None:
    """亲密段内轻量角色锁更新（dom / default）。"""
    if _hit(text, _ROLE_DOM_WORDS):
        rec["role"] = "dom"
    elif _hit(text, _ROLE_DEFAULT_WORDS):
        rec["role"] = "default"


def _clear_fields(rec: dict, fields) -> None:
    for fld in fields:
        rec.pop(fld, None)


def _enter(key: str, now: float, text: str) -> None:
    """点亮亲密段：写入到期/起点，清余韵/断联/弱信号/旧角色锁并落盘。"""
    rec = _sessions.setdefault(key, {})
    _clear_fields(rec, ("afterglow", "abandoned", "role", "quiet_turns", "glow_turns"))
    rec["state"] = now + _WIN
    rec["start"] = now
    _warm.pop(key, None)
    _update_role_locked(rec, text)
    _save()


def _hit_exit(text: str) -> bool:
    """退出词判定:在否定与引用过滤基础上排除问句与第二三人称主语。"""
    raw = str(text or "")
    for m in _CLAUSE_RE.finditer(raw):
        clause = m.group(0)
        lead_ws = len(clause) - len(clause.lstrip())
        c = clause.strip()
        if not c or _EXIT_QUESTION_RE.search(c):
            continue
        if any(p in c for p in _ASK_ALLOW_SUFFIX) or _PLAN_RE.search(c):
            continue
        c_off = m.start() + lead_ws
        for w in INTIMATE_EXITS:
            i = c.find(w)
            while i >= 0:
                head = c[:i].rstrip(w[0]) if i > 0 else ""
                other = bool(head) and (
                    _OTHER_SUBJ_RE.search(head) is not None
                    or any(head.endswith(s) for s in _EXIT_OTHER_SUBJ)
                )
                if not _is_negated(head) and not other and not _quoted(raw, c_off + i):
                    return True
                i = c.find(w, i + 1)
    return False


# === 状态标记与查询 ===
def mark(event) -> bool:
    """入站消息:信号词点亮、退出词转余韵、段内续窗不再总封顶；群里永不点亮。"""
    global _warm_prune_ts
    if not is_private_safe(event):
        return False
    key = sess_key(event)
    text = str(getattr(event, "message_str", "") or "")
    now = time.time()
    with _STATE_LOCK:
        _load()
        if _warm and (now - _warm_prune_ts >= _WARM_WIN):
            _warm_prune_ts = now
            _prune_warm_locked(now)
        rec = _sessions.get(key)
        if (
            rec is not None
            and (rec.get("state", 0) > now or rec.get("afterglow", 0) > now)
            and _HARD_OPS_EXIT_RE.search(text) is not None
            and not _hit_intimate(text)
        ):
            _clear_fields(rec, _ALL_FIELDS)
            if not rec:
                _sessions.pop(key, None)
            _warm.pop(key, None)
            _save()
            return False
        if _hit_exit(text):
            changed = False
            if rec is not None:
                exp = rec.pop("state", None)
                if exp is not None and exp > now:
                    rec["afterglow"] = now + _AFTERGLOW_WIN
                    rec["glow_turns"] = 0
                    changed = True
                elif exp is not None or any(f in rec for f in ("afterglow", "start", "role", "abandoned", "quiet_turns", "glow_turns")):
                    _clear_fields(rec, _GLOW_FIELDS)
                    changed = True
                _clear_fields(rec, ("start", "role", "abandoned", "quiet_turns"))
                if not rec:
                    _sessions.pop(key, None)
            _warm.pop(key, None)
            if changed:
                _save()
            return False
        if rec is not None and rec.get("state", 0) > now:
            if _hit_intimate(text) or _hit(text, INTIMATE_WARM_HINTS):
                _qt = 0
            else:
                _qt = int(rec.get("quiet_turns") or 0) + (1 if len(text.strip()) >= 4 else 0)
                if _DAILY_SHIFT_RE.search(text) or _qt >= 3:
                    _clear_fields(rec, _ACTIVE_FIELDS)
                    rec["afterglow"] = now + _AFTERGLOW_WIN
                    rec["glow_turns"] = 0
                    _save()
                    return False
            rec["quiet_turns"] = _qt
            rec["state"] = now + _WIN
            _update_role_locked(rec, text)
            _save()
            return True
        if _hit_intimate(text):
            _enter(key, now, text)
            return True
        if _WARM_STRIP_CMD_RE.match(text):
            prev_w = [(ts, w) for ts, w in (_warm.get(key) or []) if now - ts <= _WARM_WIN]
            if prev_w:
                _enter(key, now, text)
                return True
        if not _SLEEP_ROUTINE_RE.search(text):
            whits = _matched_words(text, INTIMATE_WARM_HINTS)
            if whits:
                prev = [(ts, w) for ts, w in (_warm.get(key) or []) if now - ts <= _WARM_WIN]
                prev.extend((now, w) for w in whits)
                _warm[key] = prev[-8:]
                uniq = {w for _ts, w in prev}
                if len(uniq) >= 2 and any(w not in _WARM_SPACE_WORDS for w in uniq):
                    _enter(key, now, text)
                    return True
        if rec is not None and rec.get("afterglow", 0) > now:
            _gt = int(rec.get("glow_turns") or 0) + 1
            if _gt > 2:
                _clear_fields(rec, _GLOW_FIELDS)
                if not rec:
                    _sessions.pop(key, None)
            else:
                rec["glow_turns"] = _gt
            _save()
        return False


def apply_classified(key: str, new_phase: str, new_role: str = "default") -> str:
    """由语义分类器直接写入三态(intimate/afterglow/off)与角色锁，返回切换前旧态。"""
    now = time.time()
    target = new_phase if new_phase in ("intimate", "afterglow", "off") else "off"
    role_val = "dom" if new_role == "dom" else "default"
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if rec and rec.get("state", 0) > now:
            old_phase = "intimate"
        elif rec and rec.get("afterglow", 0) > now:
            old_phase = "afterglow"
        else:
            old_phase = "off"
        if target == "intimate":
            if rec is None:
                rec = {}
                _sessions[key] = rec
            if "start" not in rec or old_phase != "intimate":
                rec["start"] = now
            rec["state"] = now + _WIN
            rec["quiet_turns"] = 0
            rec["role"] = role_val
            _clear_fields(rec, (*_GLOW_FIELDS, "abandoned"))
            _warm.pop(key, None)
            _save()
        elif target == "afterglow":
            if rec is None:
                rec = {}
                _sessions[key] = rec
            _clear_fields(rec, (*_ACTIVE_FIELDS, "abandoned"))
            rec["afterglow"] = now + _AFTERGLOW_WIN
            rec["glow_turns"] = 0
            _warm.pop(key, None)
            _save()
        else:
            _warm.pop(key, None)
            if rec is not None:
                _clear_fields(rec, _ALL_FIELDS)
                if not rec:
                    _sessions.pop(key, None)
                _save()
        return old_phase


def phase(key: str) -> str:
    """三态:intimate / afterglow / off。静音超时不再补转余韵，直接退 off 并写 abandoned。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if not rec:
            return "off"
        exp = rec.get("state")
        if exp and exp > now:
            return "intimate"
        if exp is not None:
            changed = False
            if not key.startswith("anon:") and now - exp <= _ABANDON_WIN and rec.get("abandoned", 0) <= now:
                rec["abandoned"] = exp + _ABANDON_WIN
                changed = True
            rec.pop("state", None)
            rec.pop("start", None)
            rec.pop("role", None)
            if not rec:
                _sessions.pop(key, None)
            if changed:
                _save()
        if rec and rec.get("afterglow", 0) > now:
            return "afterglow"
        return "off"


def role(key: str) -> str:
    """返回亲密段角色锁('dom' 或 'default')；非亲密段恒返回 'default'。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if not rec:
            return "default"
        exp = rec.get("state")
        if exp and exp > now:
            return rec.get("role", "default")
        rec.pop("role", None)
        return "default"


def consume_abandoned(key: str) -> bool:
    """一次性消费静音断联标记：若未过期则弹出并立即落盘返回 True。"""
    now = time.time()
    with _STATE_LOCK:
        _load()
        rec = _sessions.get(key)
        if rec and rec.get("abandoned", 0) > now:
            rec.pop("abandoned", None)
            if not rec:
                _sessions.pop(key, None)
            _save()
            return True
        return False


def active(key: str) -> bool:
    """该会话此刻是否在亲密段内(余韵不算，粗话不放行)。"""
    return phase(key) == "intimate"
