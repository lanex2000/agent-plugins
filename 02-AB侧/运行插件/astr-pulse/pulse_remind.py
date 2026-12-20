# pulse_remind.py —— pulse 的提醒解析与状态机(RemindMixin)
# 做什么:自然语言提醒时间纯函数解析(parse_reminder_time)与 pulse_reminders 四态流转(RemindMixin)
# 入口:class RemindMixin、parse_reminder_time、_parse_cn_num、_REMINDER_OPS
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试提醒解析与取消防重发
# 变更:2026-12-12(Gemini 4 Neon): 从 pulse_store.py 拆出提醒解析与 RemindMixin，保持单向无环依赖
# 踩过:claim_token 缺失时不许改状态；取消发送时必须先标 uncertain 防 600s stale 重发
# 依赖:abshared(swallow)、pluginlog、pulse_text(_now/_parse)、标准库 datetime/re/uuid
# 被谁用:main(AstrPulse Mixin)、pulse_store(兼容 re-export parse_reminder_time/_REMINDER_OPS)
from datetime import datetime, timedelta
import re
import uuid

from .abshared import swallow
from .pluginlog import exc, info, warn
from .pulse_text import _now, _parse

# === 提醒正则与常量 ===
_REMIND_INTENT_RE = re.compile(
    r"提醒|叫我|喊我|别忘|不要忘|定个?闹钟|设个?闹钟|帮我记|记一下|记得(?:叫|提醒|喊|告诉|帮|把)"
)
_HM_RE = re.compile(r"(?<!\d)(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)")
_PT_RE = re.compile(
    r"(\d{1,2}|二十[一二三四]?|十[一二三四五六七八九]?|[零一两二三四五六七八九])\s*点"
    r"(?:\s*(半|一刻|三刻)"
    r"|\s*零(\d|[一二三四五六七八九])\s*分?"
    r"|\s*(\d{1,2})\s*分?"
    r"|\s*([一二三四五]十[一二三四五六七八九]?|十[一二三四五六七八九]?)\s*分?"
    r"|\s*([零一二三四五六七八九])\s*分)?"
)
_CN_DIGIT = {
    "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
}
_REMIND_PUNCT_RE = re.compile(r"[，。！？；：、,.!?;:\n\r]")
_REL_HR_RE = re.compile(
    r"(\d{1,2}(?:\.5)?|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一两二三四五六七八九])"
    r"\s*(?:个)?(半)?\s*小时(?:(半))?(?:以|之)?后"
)
_REL_HALF_HR_RE = re.compile(r"半(?:个)?小时(?:以|之)?后")
_REL_MIN_RE = re.compile(
    r"(\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一两二三四五六七八九])\s*分钟(?:以|之)?后"
)

_REMINDER_FAIL_MAX = 3
_REMINDER_BACKOFF_BASE_S = 60
_REMINDER_BACKOFF_MAX_S = 900

_YIDIAN_TIME_PRE_RE = re.compile(
    r"(?:凌晨|早上|上午|中午|下午|午后|傍晚|晚上|半夜|夜里|今天|今晚|明天|明早|明晚|后天|大后天|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|[0-9一二三四五六七八九十]+[号日])\s*$"
)
_YIDIAN_QUANT_PRE_RE = re.compile(
    r"(?:有|差|再|更|最|太|很|挺|稍|略|早|晚|快|慢|多|少|大|小|高|低|长|短|轻|重|远|近|好|买|吃|喝|穿|带|拿|给|放|加|留|用|花|省|剩|欠|缺|安静|小心|注意|便宜|认真|仔细|放松)\s*$"
)
_YIDIAN_QUANT_POST_RE = re.compile(r"^\s*(?:儿|点|的|水果|东西|水|饭|菜|茶|药|钱|事)")

_REMINDER_OPS = {
    "release": ("sending=0, claimed_at='', claim_token=''", "done=0", False),
    "done": ("done=1, sending=0, claimed_at='', claim_token=''", "done=0", False),
    "suppress": ("suppressed=1, suppressed_at=?, sending=0, claimed_at='', claim_token=''", "done=0 AND suppressed=0", True),
    "unknown": ("uncertain=1, uncertain_at=?, sending=0, claimed_at='', claim_token=''", "done=0 AND uncertain=0", True),
}


# === 时间解析辅助函数 ===
def _is_group_umo(umo_s: str) -> bool:
    parts = str(umo_s or "").split(":")
    kind = parts[1] if len(parts) >= 3 else ""
    return "group" in kind.lower() or "temp" in kind.lower()


def _is_quantifier_yidian(s: str, m) -> bool:
    """排除量词/副词语境下的裸「一点」（如「买一点水果」「早一点」「一点儿」）。"""
    if m.group(0).strip() != "一点":
        return False
    post = s[m.end():]
    if re.match(r"^\s*(?:钟|整|左右)", post):
        return False
    if _YIDIAN_QUANT_POST_RE.match(post):
        return True
    pre = s[max(0, m.start() - 8):m.start()]
    if _YIDIAN_TIME_PRE_RE.search(pre):
        return False
    return bool(_YIDIAN_QUANT_PRE_RE.search(pre))


def _parse_cn_num(tok):
    """解析 0..59 的数字或中文数词；无法解析返回 None。"""
    if tok is None or tok == "":
        return None
    s = str(tok).strip()
    if s.isdigit():
        return int(s)
    if s in _CN_DIGIT:
        return _CN_DIGIT[s]
    if "十" in s:
        a, b = s.split("十", 1)
        tens = _CN_DIGIT.get(a, 1) if a else 1
        ones = _CN_DIGIT.get(b, 0) if b else 0
        if (a and a not in _CN_DIGIT) or (b and b not in _CN_DIGIT):
            return None
        return tens * 10 + ones
    return None


def parse_reminder_time(text: str, now: datetime):
    """零副作用纯函数：从自然语言提取提醒时刻；不满足意图或无显式时间返回 None。"""
    s = str(text or "")
    if not s or not _REMIND_INTENT_RE.search(s):
        return None
    m_rh = _REL_HR_RE.search(s)
    if m_rh:
        tok = m_rh.group(1)
        if "." in tok:
            hrs = float(tok)
        else:
            v = _parse_cn_num(tok)
            if v is None:
                return None
            hrs = float(v)
        if m_rh.group(2) or m_rh.group(3):
            hrs += 0.5
        mins = int(round(hrs * 60))
        if 0 < mins <= 7 * 24 * 60:
            return (now + timedelta(minutes=mins)).replace(microsecond=0)
        return None
    if _REL_HALF_HR_RE.search(s):
        return (now + timedelta(minutes=30)).replace(microsecond=0)
    m_rm = _REL_MIN_RE.search(s)
    if m_rm:
        mins = _parse_cn_num(m_rm.group(1))
        if mins is not None and 0 < mins <= 7 * 24 * 60:
            return (now + timedelta(minutes=mins)).replace(microsecond=0)
        return None
    m_hm = _HM_RE.search(s)
    m_pt = next((m for m in _PT_RE.finditer(s) if not _is_quantifier_yidian(s, m)), None)
    m_wk = re.search(r"(下)?(?:周|星期|礼拜)([一二三四五六日天])", s)
    _has_day_kw = bool(m_wk or any(k in s for k in ("大后天", "后天", "明早", "明天", "明晚")))
    if m_hm and (not m_pt or m_hm.start() <= m_pt.start()):
        hour = int(m_hm.group(1))
        minute = int(m_hm.group(2))
        t_pos = m_hm.start()
    elif m_pt:
        hour = _parse_cn_num(m_pt.group(1))
        if hour is None:
            return None
        if m_pt.group(2) == "半":
            minute = 30
        elif m_pt.group(2) == "一刻":
            minute = 15
        elif m_pt.group(2) == "三刻":
            minute = 45
        elif m_pt.group(3) is not None:
            minute = _parse_cn_num(m_pt.group(3))
        elif m_pt.group(4) is not None:
            minute = int(m_pt.group(4))
        elif m_pt.group(5) is not None:
            minute = _parse_cn_num(m_pt.group(5))
        elif m_pt.group(6) is not None:
            minute = _parse_cn_num(m_pt.group(6))
        else:
            minute = 0
        if minute is None:
            return None
        t_pos = m_pt.start()
    elif _has_day_kw:
        hour = 8 if "明早" in s else (20 if "明晚" in s else 9)
        minute = 30 if "明早" in s else 0
        t_pos = 0
    else:
        return None
    _is_24 = (hour == 24 and minute == 0)
    if not (_is_24 or (0 <= hour <= 23 and 0 <= minute <= 59)):
        return None
    _day_off = 0
    if "大后天" in s:
        _day_off = 3
    elif "后天" in s:
        _day_off = 2
    elif "明早" in s or "明天" in s or "明晚" in s:
        _day_off = 1
    elif m_wk:
        _wk_map = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}
        _tgt_wd = _wk_map[m_wk.group(2)]
        _cur_wd = now.weekday()
        _diff = (_tgt_wd - _cur_wd) % 7
        if m_wk.group(1):
            _day_off = _diff if _tgt_wd < _cur_wd else (_diff + 7)
        else:
            _day_off = _diff
    base = now + timedelta(days=_day_off)
    if _is_24:
        hour = 0
        base = base + timedelta(days=1)
    _win_pre = s[max(0, t_pos - 12):t_pos]
    _p_hits = list(_REMIND_PUNCT_RE.finditer(_win_pre))
    prefix = _win_pre[_p_hits[-1].end():] if _p_hits else _win_pre
    if "凌晨" in prefix:
        if hour == 12:
            hour = 0
            if _day_off == 0:
                base = base + timedelta(days=1)
    elif re.search(r"半夜|夜里", prefix):
        if 6 <= hour < 12:
            hour = min(23, hour + 12)
        elif hour == 12:
            hour = 0
            base = base + timedelta(days=1)
    elif re.search(r"今晚|明晚|晚上|傍晚|下午|午后", prefix):
        if 1 <= hour < 12:
            hour = min(23, hour + 12)
        elif hour == 12 and re.search(r"今晚|明晚|晚上", prefix):
            hour = 0
            base = base + timedelta(days=1)
    due = base.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if due <= now:
        due = due + timedelta(days=7 if m_wk else 1)
    return due


class RemindMixin:
    # === 提醒入库与到期查询 ===
    def _add_reminder(self, due, text, umo=""):
        try:
            with self._conn() as c:
                source = str(umo or self._umo_private or "")
                c.execute("INSERT INTO pulse_reminders (due, text, umo) VALUES (?,?,?)",
                          (due.isoformat(timespec="seconds"), str(text)[:200], source))
        except Exception as e:  # noqa: BLE001
            exc("_add_reminder", e)

    def _remind_backoff_map(self):
        m = getattr(self, "_remind_fail_map", None)
        if not isinstance(m, dict):
            m = {}
            self._remind_fail_map = m
        return m

    def _due_reminders(self):
        try:
            with self._conn(immediate=True) as c:
                now = _now()
                now_iso = now.isoformat(timespec="seconds")
                stale = (now - timedelta(seconds=600)).isoformat(timespec="seconds")
                c.execute("UPDATE pulse_reminders SET sending=0, claimed_at='', claim_token='' "
                          "WHERE done=0 AND sending=1 AND uncertain=0 AND suppressed=0 "
                          "AND (claimed_at IS NULL OR claimed_at='' OR claimed_at<?)",
                          (stale,))
                rows = c.execute("SELECT id, due, text, umo FROM pulse_reminders "
                                 "WHERE done=0 AND sending=0 AND uncertain=0 AND suppressed=0 "
                                 "ORDER BY due").fetchall()
                backoff = self._remind_backoff_map()
                out = []
                for rid, due, text, umo in rows:
                    dt = _parse(due)
                    if not (dt and dt <= now + timedelta(seconds=30)):
                        continue
                    eff_umo = str(umo or getattr(self, "_umo", "") or "").strip()
                    if not eff_umo or _is_group_umo(eff_umo):
                        c.execute(
                            "UPDATE pulse_reminders SET suppressed=1, suppressed_at=?, sending=0, "
                            "claimed_at='', claim_token='' WHERE id=? AND done=0 AND suppressed=0",
                            (now_iso, rid),
                        )
                        backoff.pop(int(rid), None)
                        warn("reminder", action="suppress", rid=rid,
                             why="empty_umo" if not eff_umo else "group_blocked")
                        continue
                    rec = backoff.get(int(rid))
                    if rec and rec[1] > now:
                        continue
                    token = uuid.uuid4().hex
                    cur = c.execute("UPDATE pulse_reminders SET sending=1, claimed_at=?, claim_token=? "
                                    "WHERE id=? AND done=0 AND sending=0 AND suppressed=0",
                                    (now_iso, token, rid))
                    if cur.rowcount:
                        out.append((rid, text, str(umo or ""), token))
                        break
                return out
        except Exception:  # noqa: BLE001
            swallow("pulse_remind._due_reminders")
            return []

    @staticmethod
    # === 提醒状态流转 ===
    def _claim_ok(token) -> bool:
        return isinstance(token, str) and bool(token.strip())

    def _set_reminder_state(self, rid, token, op):
        """提醒 4 态统一更新：release / done / suppress / unknown。"""
        spec = _REMINDER_OPS.get(op)
        if not spec:
            return False
        if not self._claim_ok(token):
            warn("store.claim_token", op=op, why="missing")
            return False
        set_sql, where_sql, need_ts = spec
        args = ((_now().isoformat(timespec="seconds"), int(rid), token)
                if need_ts else (int(rid), token))
        try:
            with self._conn() as c:
                cur = c.execute(
                    "UPDATE pulse_reminders SET %s WHERE id=? AND %s AND claim_token=?" % (set_sql, where_sql),
                    args,
                )
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_set_reminder_state.%s" % op, e)
            return False

    def _release_reminder(self, rid, token):
        backoff = self._remind_backoff_map()
        now = _now()
        key = int(rid)
        fails = int((backoff.get(key) or (0, now))[0]) + 1
        if fails >= _REMINDER_FAIL_MAX:
            backoff.pop(key, None)
            warn("reminder", action="suppress", rid=key, fails=fails, why="retry_exhausted")
            return self._set_reminder_state(rid, token, "suppress")
        delay = min(_REMINDER_BACKOFF_MAX_S, _REMINDER_BACKOFF_BASE_S * (2 ** (fails - 1)))
        backoff[key] = (fails, now + timedelta(seconds=delay))
        return self._set_reminder_state(rid, token, "release")

    def _done_reminder(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "done")

    def _suppress_reminder(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "suppress")

    def _mark_reminder_unknown(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "unknown")

    def _list_reminder_unknown(self, limit=20):
        try:
            with self._conn() as c:
                rows = c.execute("SELECT id, due, text, uncertain_at FROM pulse_reminders "
                                 "WHERE done=0 AND uncertain=1 ORDER BY id LIMIT ?",
                                 (int(limit),)).fetchall()
                return [(int(r[0]), str(r[1] or ""), str(r[2] or ""), str(r[3] or "")) for r in rows]
        except Exception as e:  # noqa: BLE001
            exc("_list_reminder_unknown", e)
            return []

    def _resolve_reminder(self, rid, arrived):
        try:
            with self._conn() as c:
                if arrived:
                    cur = c.execute("UPDATE pulse_reminders SET done=1, sending=0, claimed_at='', "
                                    "uncertain=0 WHERE id=? AND done=0 AND uncertain=1", (int(rid),))
                else:
                    cur = c.execute("UPDATE pulse_reminders SET uncertain=0, sending=0, claimed_at='' "
                                    "WHERE id=? AND done=0 AND uncertain=1", (int(rid),))
                if cur.rowcount == 1:
                    self._remind_backoff_map().pop(int(rid), None)
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_resolve_reminder", e)
            return False

    # === 到期提醒扫描 ===
    async def _scan_reminder(self, text, umo=""):
        """从入站私聊解析提醒，调用纯函数 parse_reminder_time 并经单线程 DB 落库。"""
        try:
            s = str(text or "")
            due = parse_reminder_time(s, _now())
            if due is None:
                return
            await self._run_db(self._add_reminder, due, s[:120], umo=umo)
            info("mem", op="write", group="reminder", n=1, why=s[:20])
        except Exception as e:  # noqa: BLE001
            exc("_scan_reminder", e)
