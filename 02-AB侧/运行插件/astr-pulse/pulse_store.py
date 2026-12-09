# pulse_store.py —— pulse 的存储层:SQLite建表迁移、状态读写、日志/快照/提醒/记忆写盘
# 做什么:存储——6 张表老库兼容迁移(含 proactive_batch)、CAS 状态读写、提醒时间纯函数解析与配额预留
# 入口:class StoreMixin、parse_reminder_time、parse_unknown_target、_parse_proactive_batch
# 判据:python3 -m compileall -q astr-pulse && python3 astr-pulse/spec/test-pulse-vnext.py
# 变更:2026-12-02(Gemini 4 Neon): _TS_COLS补5时间列、当日got同步sent_count+1、parse_reminder_time修明天晚上12点/明晚X点并支持24点
# 踩过:老库可能带 19 个历史废弃列且无 proactive_batch，绝不 DROP/重建表，只幂等 ADD COLUMN 并忽略旧列
from datetime import datetime, timedelta
import hashlib
import io
import contextlib
import json
import os
import re
import sqlite3
import tempfile
import time
import urllib.parse
import uuid

from . import pulse_memory
from .abshared import swallow
from .pluginlog import exc, info, warn
from .pulse_alert import note
from .pulse_drives import DEFAULTS, JOY_PEN_DAY_MAX
from .pulse_rules import DATA_DIR, DB_PATH, SNAPSHOT_SECONDS, slot_bounds, slot_of
from .pulse_text import _mood_sticky, _now, _parse

PROACTIVE_BATCH_MAX = 3
PROACTIVE_BATCH_HOURS = 8.0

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
# 2026-12-07(Gemini 4 Neon): 提醒前缀标点切分与相对时间正则（「半小时后」「N分钟后」「N小时后」）
_REMIND_PUNCT_RE = re.compile(r"[，。！？；：、,.!?;:\n\r]")
_REL_HR_RE = re.compile(
    r"(\d{1,2}(?:\.5)?|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一两二三四五六七八九])"
    r"\s*(?:个)?(半)?\s*小时(?:(半))?(?:以|之)?后"
)
_REL_HALF_HR_RE = re.compile(r"半(?:个)?小时(?:以|之)?后")
_REL_MIN_RE = re.compile(
    r"(\d{1,3}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一两二三四五六七八九])\s*分钟(?:以|之)?后"
)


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
        if a and a not in _CN_DIGIT:
            return None
        if b and b not in _CN_DIGIT:
            return None
        return tens * 10 + ones
    return None


def parse_reminder_time(text: str, now: datetime):
    """零副作用纯函数：从自然语言提取提醒时刻；不满足意图或无显式时间返回 None。"""
    s = str(text or "")
    if not s or not _REMIND_INTENT_RE.search(s):
        return None
    m_hm = _HM_RE.search(s)
    m_pt = _PT_RE.search(s)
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
    else:
        # 2026-12-07(Gemini 4 Neon): 补支持相对时间（「半小时后」「N分钟后」「N小时后」）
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
    base = now + timedelta(days=_day_off)
    if _is_24:
        hour = 0
        base = base + timedelta(days=1)
    # 2026-12-07(Gemini 4 Neon): prefix 回看窗口扩大到「上一个中英文标点（最多回看 12 字）到 t_pos」
    _win_pre = s[max(0, t_pos - 12):t_pos]
    _p_hits = list(_REMIND_PUNCT_RE.finditer(_win_pre))
    prefix = _win_pre[_p_hits[-1].end():] if _p_hits else _win_pre
    if "凌晨" in prefix:
        # 凌晨独立分支：6..11 点不加 12；12 点仅在 _day_off == 0 时跨天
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
        due = due + timedelta(days=1)
    return due


def _parse_proactive_batch(raw, now=None, hours=PROACTIVE_BATCH_HOURS, max_items=PROACTIVE_BATCH_MAX):
    """解析并按 8h 窗口裁剪 proactive_batch，返回最多 max_items 条 [[ts_iso, text], ...]。"""
    try:
        items = json.loads(raw or "[]") if isinstance(raw, str) else list(raw or [])
    except (TypeError, ValueError):
        items = []
    if not isinstance(items, list):
        return []
    now_dt = now or _now()
    cutoff_s = float(hours) * 3600.0
    out = []
    for it in items:
        if not isinstance(it, (list, tuple)) or len(it) < 2:
            continue
        ts_s, txt = str(it[0] or "").strip(), str(it[1] or "").strip()
        if not ts_s or not txt:
            continue
        dt = _parse(ts_s)
        if dt is None:
            continue
        if (now_dt - dt).total_seconds() <= cutoff_s:
            out.append([dt.isoformat(timespec="seconds"), txt])
    return out[-int(max_items):]


def _is_dup_column(err) -> bool:
    """判定 sqlite 重复列错误是否为幂等补列的正常结果。"""
    return "duplicate column" in str(err).lower()


def _state_columns():
    """pulse_state 的合法列名白名单（本文件建表清单＋补列清单）。"""
    try:
        src = io.open(os.path.abspath(__file__), encoding="utf-8").read()
        cols = set(re.findall(r"^\s*([a-z_][a-z0-9_]*)\s+(?:INTEGER|TEXT|REAL|BLOB)", src, re.M | re.I))
        for name in re.findall(r'\(\s*"([a-z_][a-z0-9_]*)"\s*,\s*"(?:INTEGER|TEXT|REAL|BLOB)', src, re.I):
            cols.add(name)
        return frozenset(cols)
    except Exception as e:  # noqa: BLE001
        note("store.state_columns", "schema_parse_failed", err=str(e)[:80])
        return frozenset()


def _dump_schema_before_migrate(db_path):
    """迁移前导：只读打开旧库，把 schema SQL 与各表行数落一份底稿到 tempfile。"""
    if not os.path.exists(db_path):
        return ""
    try:
        # 2026-12-07(Gemini 4 Neon): 只读 SQLite file: URI 路径转义
        uri = "file:%s?mode=ro" % urllib.parse.quote(str(db_path).replace("\\", "/"), safe="/:")
        con = sqlite3.connect(uri, uri=True, timeout=1.0)
        try:
            schema = [r[0] for r in con.execute(
                "select sql from sqlite_master where sql is not null order by name")]
            counts = {}
            for (name,) in con.execute(
                    "select name from sqlite_master where type='table' order by name"):
                counts[name] = con.execute("select count(*) from %s" % name).fetchone()[0]
        finally:
            con.close()
        out = os.path.join(tempfile.gettempdir(), "pulse-migrate-%s.json" % _now().strftime("%Y%m%d-%H%M%S"))
        with io.open(out, "w", encoding="utf-8") as f:
            json.dump({"db": str(db_path), "schema": schema, "counts": counts}, f, ensure_ascii=False, indent=1)
        return out
    except Exception:  # noqa: BLE001
        swallow("pulse_store._dump_schema_before_migrate")
        return ""


_WRITE_TS_KEYS = frozenset({"last_tick"})
_WRITE_MIN_GAP_S = 60.0
SENDS_DAY_MAX = 60
LOG_ROWS_MAX = 20000
HIST_ROWS_MAX = 5000


def _dirty_fields(cur, fields, now_ts=None, last_write_ts=None, min_gap_s=_WRITE_MIN_GAP_S):
    """脏值判据：返回真该落库的子集；仅 last_tick 变时按 min_gap_s 节流。"""
    if cur is None:
        return dict(fields)
    changed = {k: v for k, v in fields.items() if k not in _WRITE_TS_KEYS and cur.get(k) != v}
    if changed:
        return dict(fields)
    ts_keys = [k for k in fields if k in _WRITE_TS_KEYS]
    if not ts_keys:
        return {}
    if last_write_ts is None or now_ts is None or (now_ts - last_write_ts) >= min_gap_s:
        return {k: fields[k] for k in ts_keys}
    return {}


def _sends_audit(sent_day, sent_count, day_counts, cap=SENDS_DAY_MAX, tol=1):
    """sends 口径对账：当日 sent_count 与 pulse_log 按日 group by 的 sent 行数差 <= tol。"""
    problems = []
    lookup = dict(day_counts)
    if sent_day:
        n = lookup.get(sent_day, 0)
        if abs(int(sent_count or 0) - n) > tol:
            problems.append("对账差超过 %d：sent_day=%s state=%s log=%d" % (tol, sent_day, sent_count, n))
    for day, n in day_counts:
        if n > cap:
            problems.append("日计超上限 %d：%s 共 %d 条" % (cap, day, n))
    return (not problems), problems


def parse_unknown_target(raw):
    """解析 /pulse got|miss 的编号：U<id>＝主动/开机 unknown；纯数字/#数字＝提醒。"""
    token = str(raw or "").strip()
    if not token:
        raise ValueError("empty")
    if token[:1].lower() == "u":
        num = token[1:].lstrip("#").strip()
        return ("unknown", int(num))
    return ("reminder", int(token.lstrip("#").strip()))


class StoreMixin:
    @contextlib.contextmanager
    def _conn(self):
        c = sqlite3.connect(DB_PATH, timeout=1.0)
        c.row_factory = sqlite3.Row
        try:
            try:
                c.execute("PRAGMA synchronous=NORMAL")
            except Exception:  # noqa: BLE001
                swallow("pulse_store._conn")
            with c:
                yield c
        finally:
            c.close()

    def _init_db(self):
        """建表/补列入口；库损坏或被锁时不把插件带崩。"""
        try:
            self._init_db_raw()
        except Exception as e:  # noqa: BLE001
            exc("_init_db", e, msg="初始化数据库失败；插件继续运行，情绪状态可能停更")
        return

    def _init_db_raw(self):
        with self._conn() as c:
            try:
                c.execute("PRAGMA journal_mode=WAL")
            except Exception:  # noqa: BLE001
                swallow("pulse_store._init_db_raw.wal")
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                drives TEXT NOT NULL,
                enabled INTEGER DEFAULT 1,
                last_tick TEXT,
                last_user_msg TEXT,
                last_send TEXT,
                sent_day TEXT,
                sent_count INTEGER DEFAULT 0,
                umo TEXT
            )""")
            # 活跃列幂等补列（老库 19 个废弃列只忽略不删，新库不建也不写）
            _extra_cols = (
                ("last_reason", "TEXT"),
                ("quota", "TEXT"),
                ("noreply", "INTEGER DEFAULT 0"),
                ("next_allowed", "TEXT"),
                ("over_key", "TEXT"),
                ("over_lvl", "TEXT"),
                ("over_until", "TEXT"),
                ("over_day", "TEXT"),
                ("over_n", "INTEGER DEFAULT 0"),
                ("awaiting_aq", "INTEGER DEFAULT 0"),
                ("low_effort", "INTEGER DEFAULT 0"),
                ("after_key", "TEXT"),
                ("after_until", "TEXT"),
                ("last_ask_at", "TEXT"),
                ("last_ask_rejected_at", "TEXT"),
                ("ask_decline_until", "TEXT"),
                ("ask_hist", "TEXT"),
                ("joy_pen_day", "TEXT"),
                ("joy_pen_used", "REAL DEFAULT 0"),
                ("boost", "REAL DEFAULT 0"),
                ("boost_at", "TEXT"),
                ("stage", "TEXT"),
                ("stage_day", "TEXT"),
                ("mood_tier", "TEXT"),
                ("mood_hint", "TEXT"),
                ("mood_until", "TEXT"),
                ("send_fail_n", "INTEGER DEFAULT 0"),
                ("send_pause_until", "TEXT"),
                ("boot_attempt_n", "INTEGER DEFAULT 0"),
                ("boot_attempt_run", "TEXT"),
                ("boot_attempt_at", "TEXT"),
                ("weekly_key", "TEXT"),
                ("umo_group", "TEXT"),
                ("slot_stat", "TEXT"),
                ("mono_hist", "TEXT"),
                ("decline_n", "INTEGER DEFAULT 0"),
                ("decline_silent_until", "TEXT"),
                ("last_boot_notice_at", "TEXT"),
                ("boot_run_id", "TEXT"),
                ("last_msg_id", "TEXT"),
                ("last_msg_at", "TEXT"),
                ("last_msg_umo", "TEXT"),
                ("last_try", "TEXT"),
                ("rev", "INTEGER DEFAULT 0"),
                ("last_proactive_text", "TEXT"),
                ("last_proactive_at", "TEXT"),
                ("last_proactive_replied", "INTEGER DEFAULT 0"),
                ("last_soliloquy_at", "TEXT"),
                ("first_seen", "TEXT"),
                ("veto_streak", "INTEGER DEFAULT 0"),
                ("last_clock_at", "TEXT"),
                ("proactive_batch", "TEXT"),
            )
            _existing = {r[1] for r in c.execute("PRAGMA table_info(pulse_state)")}
            _missing = [(col, typ) for col, typ in _extra_cols if col not in _existing]
            if _missing:
                _dump_schema_before_migrate(DB_PATH)
            for col, typ in _missing:
                try:
                    c.execute("ALTER TABLE pulse_state ADD COLUMN %s %s" % (col, typ))
                except Exception as e:  # noqa: BLE001
                    if _is_dup_column(e):
                        swallow("pulse_store._init_db_raw")
                    else:
                        warn("store.alter_failed", col=col, err=type(e).__name__)
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT, kind TEXT, drives TEXT, text TEXT
            )""")
            try:
                c.execute("ALTER TABLE pulse_log ADD COLUMN meta TEXT")
            except Exception as e:  # noqa: BLE001
                if _is_dup_column(e):
                    swallow("pulse_store._init_db_raw")
                else:
                    warn("store.alter_failed", col="meta", err=type(e).__name__)
            row = c.execute("SELECT id FROM pulse_state WHERE id=1").fetchone()
            if not row:
                c.execute(
                    "INSERT INTO pulse_state (id, drives, enabled, sent_day, sent_count, first_seen) "
                    "VALUES (1, ?, 1, ?, 0, ?)",
                    (json.dumps({k: v["base"] for k, v in DEFAULTS.items()}),
                     _now().strftime("%Y-%m-%d"), _now().isoformat(timespec="seconds")),
                )
            else:
                c.execute("UPDATE pulse_state SET first_seen=? WHERE id=1 AND (first_seen IS NULL OR first_seen='')",
                          (_now().isoformat(timespec="seconds"),))

    @staticmethod
    def _norm_drives(drives):
        """按 DEFAULTS 现键数统一：缺的补基线，多的丢掉，值转 float。"""
        d = dict(drives or {})
        out = {}
        for _k, _cfg in DEFAULTS.items():
            try:
                out[_k] = float(d.get(_k, _cfg["base"]))
            except (TypeError, ValueError):
                out[_k] = float(_cfg["base"])
        return out

    _TS_COLS = (
        "last_tick", "last_user_msg", "last_send", "last_proactive_at",
        "last_boot_notice_at", "last_soliloquy_at", "first_seen", "next_allowed",
        "over_until", "last_ask_at", "last_ask_rejected_at", "ask_decline_until",
        "send_pause_until", "decline_silent_until", "after_until", "mood_until", "last_try",
    )

    def _load(self):
        with self._conn() as c:
            r = c.execute("SELECT * FROM pulse_state WHERE id=1").fetchone()
        if not r:
            return None
        st = dict(r)
        try:
            _d = json.loads(st.get("drives") or "{}")
        except Exception:  # noqa: BLE001
            _d = {}
        st["drives"] = json.dumps(self._norm_drives(_d), ensure_ascii=False)
        for _k in self._TS_COLS:
            _v = st.get(_k)
            if _v:
                _dt = _parse(_v)
                if _dt is not None:
                    st[_k] = _dt.isoformat(timespec="seconds")
        _scratch = getattr(self, "_scratch_mem", None)
        if isinstance(_scratch, dict):
            for _sk, _sv in _scratch.items():
                st[_sk] = _sv
        return st

    _SCRATCH_KEYS = frozenset({"step_pending"})
    _CUM_COLS = frozenset({"drives", "sent_count"})

    def _drives_json(self, v):
        _d = json.loads(v) if isinstance(v, str) else dict(v or {})
        return json.dumps(self._norm_drives(_d), ensure_ascii=False)

    def _rebase(self, col, base, own, fresh, reset=False):
        if base is None or reset:
            return own
        try:
            if col == "sent_count":
                return max(0, int(fresh or 0) + (int(own or 0) - int(base or 0)))
            _b = json.loads(base) if isinstance(base, str) else dict(base or {})
            _o = json.loads(own) if isinstance(own, str) else dict(own or {})
            _f = json.loads(fresh) if isinstance(fresh, str) else dict(fresh or {})
            out = dict(_f)
            for _k, _v in _o.items():
                out[_k] = max(0.0, min(100.0, float(_v) + float(_f.get(_k, _v)) - float(_b.get(_k, _v))))
            return out
        except (TypeError, ValueError):
            return own

    def save_fields(self, st, **kv):
        """按字段写状态：内存键存实例、脏值节流、CAS 冲突按最新行合并重试。"""
        if not kv or not isinstance(st, dict):
            return False
        scratch = getattr(self, "_scratch_mem", None)
        if not isinstance(scratch, dict):
            scratch = {}
            self._scratch_mem = scratch
        for k in list(kv):
            if k in self._SCRATCH_KEYS:
                val = kv.pop(k)
                scratch[k] = val
                st[k] = val
        if not kv:
            return True
        _upd = {k: v for k, v in kv.items() if callable(v)}
        for k in _upd:
            kv[k] = _upd[k](st)
        _base = {k: st.get(k) for k in kv}
        if "drives" in kv:
            kv["drives"] = self._drives_json(kv["drives"])
        _ts_now = time.monotonic()
        kv = _dirty_fields(st, kv, _ts_now, getattr(self, "_last_write_at", None))
        if not kv:
            return True
        _own = dict(kv)
        _rev = st.get("rev")
        for _ in range(3):
            try:
                if _rev is None:
                    self._save(**kv)
                    st.update(kv)
                    return True
                cols = ", ".join("%s=?" % k for k in kv)
                with self._conn() as c:
                    cur = c.execute("update pulse_state set %s, rev=rev+1 where id=1 and rev=?" % cols,
                                    tuple(kv.values()) + (int(_rev),))
                if cur.rowcount == 1:
                    st.update(kv)
                    st["rev"] = int(_rev) + 1
                    self._last_write_at = _ts_now
                    return True
            except sqlite3.OperationalError as e:
                if "no such column: rev" in str(e):
                    self._save(**kv)
                    st.update(kv)
                    return True
                raise
            _fresh = self._load() or {}
            _rev = _fresh.get("rev")
            if _rev is None:
                self._save(**kv)
                st.update(kv)
                return True
            for fk, fv in _fresh.items():
                if fk not in kv:
                    st[fk] = fv
            _day_changed = (
                "sent_day" in kv
                and str(kv.get("sent_day") or "") != str(_fresh.get("sent_day") or "")
            )
            for k in kv:
                if k in _upd:
                    kv[k] = _upd[k](_fresh)
                elif k in self._CUM_COLS:
                    kv[k] = self._rebase(
                        k, _base.get(k), _own.get(k), _fresh.get(k),
                        reset=(k == "sent_count" and _day_changed),
                    )
            if "drives" in kv:
                kv["drives"] = self._drives_json(kv["drives"])
            st["rev"] = _rev
        note("store.save_fields", "cas_retry_exhausted", keys=len(kv))
        return False

    def _save(self, **fields):
        if not fields:
            return
        _scratch = getattr(self, "_scratch_mem", None)
        if not isinstance(_scratch, dict):
            _scratch = {}
            self._scratch_mem = _scratch
        for _k in list(fields):
            if _k in self._SCRATCH_KEYS:
                _scratch[_k] = fields.pop(_k)
        if not fields:
            return
        if "drives" in fields:
            _raw = fields["drives"]
            _d = json.loads(_raw) if isinstance(_raw, str) else (_raw or {})
            fields["drives"] = json.dumps(self._norm_drives(_d), ensure_ascii=False)
        if "sent_count" in fields:
            _n = int(fields.get("sent_count") or 0)
            if _n < 0 or _n > SENDS_DAY_MAX:
                warn("store", where="_save", etype="sends_out_of_bounds",
                     sent_day=fields.get("sent_day"), sent_count=_n, cap=SENDS_DAY_MAX)
            _ok, _probs = self.audit_sends()
            for _p in _probs:
                warn("store", where="_save", etype="sends_audit_mismatch", detail=_p)
        _ts_now = time.monotonic()
        fields = _dirty_fields(self._state_row(fields), fields, _ts_now, getattr(self, "_last_write_at", None))
        if not fields:
            return

        def _write(fs):
            cols = ", ".join(f"{k}=?" for k in fs)
            with self._conn() as c:
                c.execute(f"UPDATE pulse_state SET {cols} WHERE id=1", tuple(fs.values()))

        try:
            _write(fields)
            self._last_write_at = _ts_now
        except sqlite3.OperationalError as e:
            msg = str(e)
            if "no such column" not in msg:
                raise
            miss = msg.rsplit(":", 1)[-1].strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", miss or ""):
                raise
            if miss not in _state_columns():
                warn("store", where="_save", etype="unknown_column", col=miss)
                fields.pop(miss, None)
                if not fields:
                    return
                _write(fields)
                self._last_write_at = _ts_now
                return
            exc("_save", e, msg="库缺列，补列后重试", missing=miss)
            with self._conn() as c2:
                try:
                    c2.execute("ALTER TABLE pulse_state ADD COLUMN %s TEXT" % miss)
                except Exception:  # noqa: BLE001
                    swallow("pulse_store._save")
            _write(fields)
            self._last_write_at = _ts_now

    def _state_row(self, keys):
        cols = [k for k in keys if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k or "")]
        if not cols:
            return None
        try:
            with self._conn() as c:
                r = c.execute("SELECT " + ", ".join(cols) + " FROM pulse_state WHERE id=1").fetchone()
        except sqlite3.OperationalError as e:
            if "no such column" in str(e):
                return None
            raise
        return dict(r) if r else None

    def audit_sends(self, cap=SENDS_DAY_MAX, tol=1):
        st = self._load() or {}
        with self._conn() as c:
            rows = c.execute(
                "SELECT substr(ts,1,10) d, COUNT(*) FROM pulse_log WHERE kind LIKE 'sent%' GROUP BY d"
            ).fetchall()
        return _sends_audit(st.get("sent_day"), st.get("sent_count"), [(r[0], r[1]) for r in rows], cap=cap, tol=tol)

    def _log_peaks(self, drives):
        try:
            risen = {}
            for key, dim, need in self.OVERDRIVE:
                _k = "%s:%s" % (key, dim)
                cur = round(float(drives.get(dim, 0) or 0.0), 1)
                over = cur >= need
                was = self._peak_state.get(_k, False)
                self._peak_state[_k] = over
                if over and not was:
                    risen[_k] = {
                        "key": key, "dim": dim, "need": need, "value": cur,
                        "reached": True,
                        "debt": int((getattr(self, "_over_pending", None) or {}).get(key) or 0),
                    }
            if not risen:
                return
            day = _now().strftime("%Y-%m-%d")
            day_compact = day.replace("-", "")
            spot = os.path.join(DATA_DIR, "peaks-%s.jsonl" % day_compact)
            rec = {"ts": _now().isoformat(timespec="seconds"),
                   "peaks": {k: round(v, 1) for k, v in drives.items()},
                   "overdrive": risen}
            with io.open(spot, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            # 2026-12-07(Gemini 4 Neon): 跨日写 peaks-*.jsonl 时顺手清理 30 天前旧文件
            if getattr(self, "_last_peaks_day", "") != day_compact:
                self._last_peaks_day = day_compact
                _cutoff_day = (_now() - timedelta(days=30)).strftime("%Y%m%d")
                try:
                    for _fn in os.listdir(DATA_DIR):
                        if _fn.startswith("peaks-") and _fn.endswith(".jsonl") and len(_fn) == 20:
                            _d = _fn[6:14]
                            if _d.isdigit() and _d < _cutoff_day:
                                with contextlib.suppress(OSError):
                                    os.remove(os.path.join(DATA_DIR, _fn))
                except OSError:
                    swallow("pulse_store._log_peaks.prune")
        except Exception as e:  # noqa: BLE001
            exc("_log_peaks", e)

    def _unknown_schema(self, c):
        """主动/boot unknown 记录表（11 列 + uq_pulse_unknown_req）。"""
        c.execute("CREATE TABLE IF NOT EXISTS pulse_unknown ("
                  "id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, umo TEXT, reason TEXT,"
                  "text_hash TEXT, channel TEXT, created_at TEXT, resolution TEXT DEFAULT '',"
                  "resolved_at TEXT, quota_day TEXT, quota_win TEXT)")
        for col in ("quota_day", "quota_win"):
            try:
                c.execute("ALTER TABLE pulse_unknown ADD COLUMN %s TEXT" % col)
            except Exception as e:  # noqa: BLE001
                if not _is_dup_column(e):
                    warn("store.alter_failed", table="pulse_unknown", col=col, err=type(e).__name__)
        try:
            c.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_pulse_unknown_req "
                      "ON pulse_unknown(request_id) WHERE request_id IS NOT NULL")
        except sqlite3.DatabaseError:
            swallow("pulse_store._unknown_schema")

    def _add_unknown(self, reason, umo, text, channel, created_at="", reserved=None):
        req_id = uuid.uuid4().hex
        digest = hashlib.sha256(str(text or "").encode("utf-8", "replace")).hexdigest()
        ts = str(created_at or _now().isoformat(timespec="seconds"))
        q_day = q_win = None
        if isinstance(reserved, (tuple, list)) and len(reserved) >= 2:
            q_day, q_win = str(reserved[0] or ""), str(reserved[1] or "")
            if not q_day or not q_win:
                q_day = q_win = None
        try:
            with self._conn() as c:
                self._unknown_schema(c)
                c.execute("INSERT INTO pulse_unknown"
                          "(request_id,umo,reason,text_hash,channel,created_at,resolution,resolved_at,"
                          "quota_day,quota_win)"
                          " VALUES (?,?,?,?,?,?,'','',?,?)",
                          (req_id, str(umo or ""), str(reason or ""), digest,
                           str(channel or ""), ts, q_day, q_win))
            return req_id
        except Exception as e:  # noqa: BLE001
            exc("_add_unknown", e)
            return ""

    # 2026-12-07(Gemini 4 Neon): 新增 only_pending=False 参数，供 /pulse unknown 过滤已结案记录同时保持默认兼容
    def _list_unknown(self, limit=0, only_pending=False):
        try:
            with self._conn() as c:
                self._unknown_schema(c)
                sql = ("SELECT id,request_id,umo,reason,text_hash,channel,created_at,resolution,"
                       "quota_day,quota_win FROM pulse_unknown")
                if only_pending:
                    sql += " WHERE (resolution IS NULL OR resolution='')"
                sql += " ORDER BY id"
                args = ()
                if int(limit or 0) > 0:
                    sql += " LIMIT ?"
                    args = (int(limit),)
                rows = c.execute(sql, args).fetchall()
            return [dict(r) for r in rows]
        except Exception as e:  # noqa: BLE001
            exc("_list_unknown", e)
            return []

    def _resolve_unknown(self, uid, arrived):
        res = "arrived" if arrived else "missed"
        hit = False
        release_key = None
        created_at = ""
        try:
            with self._conn() as c:
                self._unknown_schema(c)
                row = c.execute("SELECT quota_day,quota_win,created_at FROM pulse_unknown "
                                "WHERE id=? AND (resolution IS NULL OR resolution='')",
                                (int(uid),)).fetchone()
                cur = c.execute("UPDATE pulse_unknown SET resolution=?, resolved_at=? "
                                "WHERE id=? AND (resolution IS NULL OR resolution='')",
                                (res, _now().isoformat(timespec="seconds"), int(uid)))
                hit = cur.rowcount == 1
                if hit and row and row[0] and row[1]:
                    release_key = (str(row[0]), str(row[1]))
                    created_at = str(row[2] or "")
            if hit and arrived and release_key:
                _today = _now().strftime("%Y-%m-%d")
                if release_key[0] == _today:
                    try:
                        _st = self._load()
                        if isinstance(_st, dict):
                            _cnt = int(_st.get("sent_count") or 0) if str(_st.get("sent_day") or "")[:10] == _today else 0
                            self.save_fields(_st, sent_day=_today, sent_count=_cnt + 1)
                    except Exception:  # noqa: BLE001
                        swallow("pulse_store._resolve_unknown.sent_count")
            if hit and not arrived and release_key:
                self._release_quota(release_key)
                _today = _now().strftime("%Y-%m-%d")
                if release_key[0] == _today:
                    try:
                        _st = self._load()
                        if isinstance(_st, dict):
                            _q = json.loads(_st.get("quota") or "{}")
                            if isinstance(_q, dict) and _q.get("date") == _today:
                                _win = release_key[1]
                                _q[_win] = max(0, int(_q.get(_win) or 0) - 1)
                                _dt = _parse(created_at)
                                _slots = _q.get("slots")
                                if _dt is not None and isinstance(_slots, dict):
                                    _sk = str(slot_of(_dt.hour))
                                    if _sk in _slots:
                                        _slots[_sk] = max(0, int(_slots.get(_sk) or 0) - 1)
                                self.save_fields(_st, quota=json.dumps(_q, ensure_ascii=False))
                    except Exception:  # noqa: BLE001
                        swallow("pulse_store._resolve_unknown.state_quota")
            return hit
        except Exception as e:  # noqa: BLE001
            exc("_resolve_unknown", e)
            return False

    def _ack_unknowns(self):
        try:
            with self._conn() as c:
                self._unknown_schema(c)
                cur = c.execute("UPDATE pulse_unknown SET resolution='ignored', resolved_at=? "
                                "WHERE resolution IS NULL OR resolution=''",
                                (_now().isoformat(timespec="seconds"),))
                return int(cur.rowcount or 0)
        except Exception as e:  # noqa: BLE001
            exc("_ack_unknowns", e)
            return 0

    def _reminder_schema(self, c):
        """提醒表的幂等结构（12 列含 claim_token）。"""
        c.execute("CREATE TABLE IF NOT EXISTS pulse_reminders ("
                  "id INTEGER PRIMARY KEY AUTOINCREMENT, due TEXT, text TEXT, done INTEGER DEFAULT 0)")
        for col, typ in (
            ("umo", "TEXT"), ("sending", "INTEGER DEFAULT 0"), ("claimed_at", "TEXT"),
            ("uncertain", "INTEGER DEFAULT 0"), ("uncertain_at", "TEXT"),
            ("suppressed", "INTEGER DEFAULT 0"), ("suppressed_at", "TEXT"),
            ("claim_token", "TEXT"),
        ):
            try:
                c.execute("ALTER TABLE pulse_reminders ADD COLUMN %s %s" % (col, typ))
            except Exception as e:  # noqa: BLE001
                if not _is_dup_column(e):
                    warn("store.alter_failed", col=col, err=type(e).__name__)

    def _add_reminder(self, due, text, umo=""):
        try:
            with self._conn() as c:
                self._reminder_schema(c)
                source = str(umo or getattr(self, "_umo_private", "") or "")
                c.execute("INSERT INTO pulse_reminders (due, text, umo) VALUES (?,?,?)",
                          (due.isoformat(timespec="seconds"), str(text)[:200], source))
        except Exception as e:  # noqa: BLE001
            exc("_add_reminder", e)

    def _due_reminders(self):
        try:
            with self._conn() as c:
                self._reminder_schema(c)
                now = _now()
                stale = (now - timedelta(seconds=600)).isoformat(timespec="seconds")
                c.execute("UPDATE pulse_reminders SET sending=0, claimed_at='', claim_token='' "
                          "WHERE done=0 AND sending=1 AND uncertain=0 AND suppressed=0 "
                          "AND (claimed_at IS NULL OR claimed_at='' OR claimed_at<?)",
                          (stale,))
                rows = c.execute("SELECT id, due, text, umo FROM pulse_reminders "
                                 "WHERE done=0 AND sending=0 AND uncertain=0 AND suppressed=0 "
                                 "ORDER BY due").fetchall()
                out = []
                for rid, due, text, umo in rows:
                    dt = _parse(due)
                    if dt and dt <= now + timedelta(seconds=30):
                        token = uuid.uuid4().hex
                        cur = c.execute("UPDATE pulse_reminders SET sending=1, claimed_at=?, claim_token=? "
                                        "WHERE id=? AND done=0 AND sending=0 AND suppressed=0",
                                        (now.isoformat(timespec="seconds"), token, rid))
                        if cur.rowcount:
                            out.append((rid, text, str(umo or ""), token))
                            break
                return out
        except Exception:  # noqa: BLE001
            swallow("pulse_store._due_reminders")
            return []

    def _reserve_quota(self, window, cap):
        """按日期与时段原子预留；cap<=0 直接返回 None。"""
        if int(cap or 0) <= 0:
            return None
        day = _now().strftime("%Y-%m-%d")
        try:
            with self._conn() as c:
                c.execute("CREATE TABLE IF NOT EXISTS pulse_quota_days ("
                          "day TEXT, win TEXT, n INTEGER DEFAULT 0, PRIMARY KEY(day, win))")
                cur = c.execute(
                    "INSERT INTO pulse_quota_days (day, win, n) VALUES (?, ?, 1) "
                    "ON CONFLICT(day, win) DO UPDATE SET n = n + 1 WHERE n < ?",
                    (day, str(window), int(cap)))
                return (day, str(window)) if cur.rowcount == 1 else None
        except Exception as e:  # noqa: BLE001
            exc("_reserve_quota", e)
            return None

    def _release_quota(self, reserved):
        if not reserved:
            return
        day, window = reserved
        try:
            with self._conn() as c:
                c.execute("UPDATE pulse_quota_days SET n = MAX(n - 1, 0) WHERE day = ? AND win = ?",
                          (day, window))
        except Exception as e:  # noqa: BLE001
            exc("_release_quota", e)

    @staticmethod
    def _claim_ok(token) -> bool:
        return isinstance(token, str) and bool(token.strip())

    def _release_reminder(self, rid, token):
        if not self._claim_ok(token):
            warn("store.claim_token", op="release", why="missing")
            return False
        try:
            with self._conn() as c:
                cur = c.execute("UPDATE pulse_reminders SET sending=0, claimed_at='', claim_token='' "
                                "WHERE id=? AND done=0 AND claim_token=?", (rid, token))
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_release_reminder", e)
            return False

    def _done_reminder(self, rid, token):
        if not self._claim_ok(token):
            warn("store.claim_token", op="done", why="missing")
            return False
        try:
            with self._conn() as c:
                cur = c.execute("UPDATE pulse_reminders SET done=1, sending=0, claimed_at='', claim_token='' "
                                "WHERE id=? AND done=0 AND claim_token=?", (int(rid), token))
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_done_reminder", e)
            return False

    def _suppress_reminder(self, rid, token):
        if not self._claim_ok(token):
            warn("store.claim_token", op="suppress", why="missing")
            return False
        try:
            with self._conn() as c:
                cur = c.execute("UPDATE pulse_reminders SET suppressed=1, suppressed_at=?, "
                                "sending=0, claimed_at='', claim_token='' "
                                "WHERE id=? AND done=0 AND suppressed=0 AND claim_token=?",
                                (_now().isoformat(timespec="seconds"), int(rid), token))
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_suppress_reminder", e)
            return False

    def _mark_reminder_unknown(self, rid, token):
        if not self._claim_ok(token):
            warn("store.claim_token", op="unknown", why="missing")
            return False
        try:
            with self._conn() as c:
                cur = c.execute("UPDATE pulse_reminders SET uncertain=1, uncertain_at=?, "
                                "sending=0, claimed_at='', claim_token='' "
                                "WHERE id=? AND done=0 AND uncertain=0 AND claim_token=?",
                                (_now().isoformat(timespec="seconds"), int(rid), token))
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_mark_reminder_unknown", e)
            return False

    def _list_reminder_unknown(self, limit=20):
        try:
            with self._conn() as c:
                self._reminder_schema(c)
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
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_resolve_reminder", e)
            return False

    def _record(self, drives, mood=""):
        try:
            _last = getattr(self, "_last_snap_at", None)
            if _last and (_now() - _last).total_seconds() < SNAPSHOT_SECONDS:
                return
            self._last_snap_at = _now()
            with self._conn() as c:
                c.execute("CREATE TABLE IF NOT EXISTS pulse_history ("
                          "id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, drives TEXT, mood TEXT)")
                c.execute("INSERT INTO pulse_history (ts, drives, mood) VALUES (?,?,?)",
                          (_now().isoformat(timespec="seconds"), json.dumps(drives, ensure_ascii=False), mood))
                cut = (_now() - timedelta(days=60)).isoformat(timespec="seconds")
                c.execute("DELETE FROM pulse_history WHERE ts < ?", (cut,))
                c.execute("DELETE FROM pulse_history WHERE id <= (SELECT MAX(id) - ? FROM pulse_history)",
                          (HIST_ROWS_MAX,))
        except Exception as e:  # noqa: BLE001
            exc("_record", e)

    def _mood_now(self, drives, st=None):
        st = st if st is not None else (self._load() or {})
        tier, hint, until_s, changed = _mood_sticky(drives, st)
        if changed and not self.save_fields(st, mood_tier=tier, mood_hint=hint, mood_until=until_s):
            warn("store", where="_mood_now", why="cas_conflict")
        return tier, hint

    def _snapshot(self, drives=None):
        try:
            st = self._load() or {}
            if drives is None:
                drives = json.loads(st.get("drives") or "{}")
            drives = self._norm_drives(drives)
            _tier, _hint = self._mood_now(drives, st)
            self._record(drives, "%s@%s" % (_tier, str(st.get("mood_until") or "")))
        except Exception as e:  # noqa: BLE001
            exc("_snapshot", e)

    def hist_slot_head(self):
        try:
            s, e = slot_bounds(_now().hour)
            day = _now().strftime("%Y-%m-%d")
            t0 = "%sT%02d:00:00" % (day, s)
            t1 = "%sT%02d:00:00" % (day, e)
            with self._conn() as c:
                row = c.execute(
                    "select drives from pulse_history where ts >= ? and ts < ? order by ts asc limit 1",
                    (t0, t1)).fetchone()
            if not row:
                return None
            d = json.loads(row[0] or "{}")
            out = {k: float(d.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
            return out if any(out.values()) else None
        except Exception as e:  # noqa: BLE001
            exc("hist_slot_head", e)
            return None

    def hist_avgs(self, days=7):
        try:
            cut = (_now() - timedelta(days=int(days))).isoformat(timespec="seconds")
            with self._conn() as c:
                c.execute("CREATE TABLE IF NOT EXISTS pulse_history ("
                          "id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, drives TEXT, mood TEXT)")
                rows = c.execute("SELECT drives FROM pulse_history WHERE ts >= ?", (cut,)).fetchall()
        except Exception as e:  # noqa: BLE001
            exc("hist_avgs", e)
            return None
        cs, ts = [], []
        for (raw,) in rows:
            try:
                d = json.loads(raw or "{}")
            except ValueError as e:
                warn("store", where="hist_avgs", etype=type(e).__name__)
                continue
            cs.append(float(d.get("closeness") or 0.0))
            ts.append(float(d.get("trust") or 0.0))
        if not cs:
            return None
        return {"close": sum(cs) / len(cs), "trust": sum(ts) / len(ts)}

    def _log(self, kind, drives, text, meta=None):
        try:
            with self._conn() as c:
                c.execute("INSERT INTO pulse_log (ts, kind, drives, text, meta) VALUES (?,?,?,?,?)",
                          (_now().isoformat(timespec="seconds"), kind,
                           json.dumps(drives, ensure_ascii=False), text[:400],
                           json.dumps(meta or {}, ensure_ascii=False)))
                cut = (_now() - timedelta(days=90)).isoformat(timespec="seconds")
                c.execute("DELETE FROM pulse_log WHERE ts < ? AND ts <> ''", (cut,))
                c.execute("DELETE FROM pulse_log WHERE id <= (SELECT MAX(id) - ? FROM pulse_log)",
                          (LOG_ROWS_MAX,))
        except Exception as e:  # noqa: BLE001
            exc("_log", e)

    def _log_decision(self, reason, tier, umo, gate, text, drives=None):
        try:
            h = hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()[:16]
            self._log("decision", {}, str(text or "")[:180],
                      meta={"reason": str(reason), "tier": str(tier or ""),
                            "ts": _now().isoformat(timespec="seconds"),
                            "umo": str(umo or ""), "gate": str(gate), "text_hash": h,
                            **self._group_meta(umo, drives)})
        except Exception as e:  # noqa: BLE001
            exc("_log_decision", e)

    @staticmethod
    def _group_meta(umo, drives):
        from .pulse_arbiter import _umo_is_group, over_hits_table

        grp = _umo_is_group(umo)
        suppressed = []
        if grp and drives:
            private = {h[1] for h in over_hits_table(drives, group=False)}
            grouped = {h[1] for h in over_hits_table(drives, group=True)}
            suppressed = sorted(private - grouped)
        return {"group": grp, "group_suppressed": suppressed}

    def _joy_pen(self, st, d, amount, why):
        day = _now().strftime("%Y-%m-%d")
        used = float(st.get("joy_pen_used") or 0.0) if str(st.get("joy_pen_day") or "") == day else 0.0
        want = max(0.0, float(amount))
        take = min(want, max(0.0, JOY_PEN_DAY_MAX - used))
        if take <= 0:
            info("joy_pen", why=why, before=round(float(d["joy"]), 2),
                 after=round(float(d["joy"]), 2), day_total=used, want=want, cap=JOY_PEN_DAY_MAX)
            return 0.0, {}
        before = float(d.get("joy") or 0.0)
        d["joy"] = self._clamp(before - take)
        got = round(before - float(d["joy"]), 2)
        used = round(used + got, 2)
        info("joy_pen", why=why, before=before, after=float(d["joy"]), day_total=used)
        self._log("joy_pen", d, why, {"amount": got, "day_used": used, "cap": JOY_PEN_DAY_MAX})
        return got, {"joy_pen_day": day, "joy_pen_used": used}

    def _write_memory(self, group, text):
        if not pulse_memory.write(group, text):
            info("memory_pack", op="write_skip", group=str(group),
                 missing=0 if pulse_memory.available() else 1)

    async def _scan_reminder(self, text, umo=""):
        """从入站私聊解析提醒，调用纯函数 parse_reminder_time 并落库。"""
        try:
            s = str(text or "")
            due = parse_reminder_time(s, _now())
            if due is None:
                return
            self._add_reminder(due, s[:120], umo=umo)
            info("mem", op="write", group="reminder", n=1, why=s[:20])
        except Exception as e:  # noqa: BLE001
            exc("_scan_reminder", e)

    async def _remember(self, text):
        """记下刚说出去的主动消息，并追加至 3 条 / 8 小时窗口的 proactive_batch。"""
        try:
            st = self._load() or {}
            now_dt = _now()
            now_iso = now_dt.isoformat(timespec="seconds")
            body = str(text or "").strip()[:300]
            batch = _parse_proactive_batch(st.get("proactive_batch"), now=now_dt)
            if body:
                batch.append([now_iso, body])
                batch = batch[-PROACTIVE_BATCH_MAX:]
            self.save_fields(
                st,
                last_proactive_text=body,
                last_proactive_at=now_iso,
                last_proactive_replied=0,
                awaiting_aq=1 if ("？" in body or "?" in body) else 0,
                proactive_batch=json.dumps(batch, ensure_ascii=False),
            )
        except Exception as e:  # noqa: BLE001
            exc("_remember", e)
