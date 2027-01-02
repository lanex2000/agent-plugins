# pulse_store.py —— pulse 的存储层:SQLite建表迁移、单线程串行异步执行器、状态读写、日志/快照/配额/挂账
# 做什么:存储——启动一次建齐 6 张表与迁移、单轨 CAS save_fields、线程内连接复用、惰性单线程 DB 执行器 _run_db
# 入口:class StoreMixin、_close_conn、parse_unknown_target、_parse_proactive_batch
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试 _run_db 单线程串行无死锁与优雅关闭
# 变更:2026-12-12(Gemini 4 Neon): 拆出提醒逻辑至 pulse_remind.py；新增 _run_db 单线程异步执行器；收口 _recent_sent 与 _mark_proactive_replied_log
# 变更:2026-12-29: 主动回声时效收窄为 2h，并补 _recent_reasons 供由头冷却
# 变更:2026-12-31: 主动回声改为 PROACTIVE_ECHO_MIN=15分钟硬过期、一次性消费；新主动发出时清空 recall_key(recall_left 旧列保留不再读)
# 变更:2027-01-01: pulse_state 增 day_fired(YYYY-MM-DD)：节日由头当天发送成功后记一次，同节点同天不再注入
# 变更:2026-12-29: pulse_state 增加 recall_key/recall_left，主动回声余量持久化跨重启
# 变更:2026-12-30: 补 _recent_msg_types 供主动消息类型轮换
# 变更:2027-01-02(P1-5): pulse_state 增 away_ask_pending/away_ask_at 支持静默到期单次询问去重
# 踩过:老库可能带 19 个历史废弃列且无 proactive_batch，绝不 DROP/重建表，只幂等 ADD COLUMN 并忽略旧列；严禁在 _run_db 闭包内嵌套调用 _run_db
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import asyncio
import contextlib
import functools
import hashlib
import io
import json
import os
import re
import sqlite3
import tempfile
import threading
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

# === 连接与迁移辅助 ===
PROACTIVE_BATCH_MAX = 3
PROACTIVE_BATCH_HOURS = 8.0
# 主动回声硬过期：自上一条主动发出起算，超时一律不再当「她在接你」；只够一轮首回，不跨话题复活
PROACTIVE_ECHO_MIN = 15.0
PROACTIVE_PREV_HOURS = 6.0

_TLS = threading.local()


def _close_conn():
    """关闭当前线程缓存的 SQLite 连接。"""
    con = getattr(_TLS, "conn", None)
    _TLS.conn = None
    _TLS.path = None
    if con is not None:
        with contextlib.suppress(Exception):
            con.close()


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


def _ensure_cols(c, table, cols, dump_path=None):
    """按 PRAGMA table_info 幂等补齐缺失列，仅在有缺列时执行 ALTER。"""
    existing = {r[1] for r in c.execute("PRAGMA table_info(%s)" % table)}
    missing = [(col, typ) for col, typ in cols if col not in existing]
    if missing and dump_path:
        _dump_schema_before_migrate(dump_path)
    for col, typ in missing:
        try:
            c.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, typ))
        except Exception as e:  # noqa: BLE001
            if _is_dup_column(e):
                swallow("pulse_store._ensure_cols")
            else:
                warn("store.alter_failed", table=table, col=col, err=type(e).__name__)


def _dump_schema_before_migrate(db_path):
    """迁移前导：只读打开旧库，把 schema SQL 与各表行数落一份底稿到 tempfile。"""
    if not os.path.exists(db_path):
        return ""
    try:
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


# === 写入节流与列定义 ===
_WRITE_TS_KEYS = frozenset({"last_tick"})
_WRITE_MIN_GAP_S = 60.0
SENDS_DAY_MAX = 60
LOG_ROWS_MAX = 20000
_LOG_PRUNE_EVERY = 50
_LOG_PRUNE_GAP_S = 300.0
HIST_ROWS_MAX = 5000

_STATE_EXTRA_COLS = (
    ("last_reason", "TEXT"), ("quota", "TEXT"), ("noreply", "INTEGER DEFAULT 0"),
    ("next_allowed", "TEXT"), ("over_key", "TEXT"), ("over_lvl", "TEXT"),
    ("over_until", "TEXT"), ("over_day", "TEXT"), ("over_n", "INTEGER DEFAULT 0"),
    ("awaiting_aq", "INTEGER DEFAULT 0"), ("low_effort", "INTEGER DEFAULT 0"),
    ("after_key", "TEXT"), ("after_until", "TEXT"), ("last_ask_at", "TEXT"),
    ("last_ask_rejected_at", "TEXT"), ("ask_decline_until", "TEXT"), ("ask_hist", "TEXT"),
    ("joy_pen_day", "TEXT"), ("joy_pen_used", "REAL DEFAULT 0"), ("boost", "REAL DEFAULT 0"),
    ("boost_at", "TEXT"), ("stage", "TEXT"), ("stage_day", "TEXT"),
    ("mood_tier", "TEXT"), ("mood_hint", "TEXT"), ("mood_until", "TEXT"),
    ("send_fail_n", "INTEGER DEFAULT 0"), ("send_pause_until", "TEXT"),
    ("boot_attempt_n", "INTEGER DEFAULT 0"), ("boot_attempt_run", "TEXT"),
    ("boot_attempt_at", "TEXT"), ("weekly_key", "TEXT"), ("umo_group", "TEXT"),
    ("slot_stat", "TEXT"), ("mono_hist", "TEXT"), ("decline_n", "INTEGER DEFAULT 0"),
    ("decline_silent_until", "TEXT"), ("last_boot_notice_at", "TEXT"),
    ("boot_run_id", "TEXT"), ("last_msg_id", "TEXT"), ("last_msg_at", "TEXT"),
    ("last_msg_umo", "TEXT"), ("last_try", "TEXT"), ("rev", "INTEGER DEFAULT 0"),
    ("last_proactive_text", "TEXT"), ("last_proactive_at", "TEXT"),
    ("last_proactive_replied", "INTEGER DEFAULT 0"), ("last_soliloquy_at", "TEXT"),
    ("recall_key", "TEXT"), ("recall_left", "INTEGER DEFAULT 0"),
    ("day_fired", "TEXT"),
    ("first_seen", "TEXT"), ("veto_streak", "INTEGER DEFAULT 0"),
    ("last_clock_at", "TEXT"), ("proactive_batch", "TEXT"),
    ("away_until", "TEXT"), ("away_chat_n", "INTEGER DEFAULT 0"),
    ("away_state", "TEXT DEFAULT 'home'"), ("away_since", "TEXT"), ("away_eta", "TEXT"),
    ("away_note", "TEXT"), ("away_kind", "TEXT"), ("return_confirmed_at", "TEXT"),
    ("away_ask_pending", "INTEGER DEFAULT 0"), ("away_ask_at", "TEXT"),
    ("cold_streak", "INTEGER DEFAULT 0"), ("cold_at", "TEXT"),
    ("empathy_until", "TEXT"),
)
_UNKNOWN_EXTRA_COLS = (("quota_day", "TEXT"), ("quota_win", "TEXT"))
_REMINDER_EXTRA_COLS = (
    ("umo", "TEXT"), ("sending", "INTEGER DEFAULT 0"), ("claimed_at", "TEXT"),
    ("uncertain", "INTEGER DEFAULT 0"), ("uncertain_at", "TEXT"),
    ("suppressed", "INTEGER DEFAULT 0"), ("suppressed_at", "TEXT"),
    ("claim_token", "TEXT"),
)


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
    # === 数据库连接与建表 ===
    def _get_db_executor(self, allow_closing=False):
        """惰性创建单线程 SQLite 执行器；关停或卸载后立即阻断返回与新建，防在途协程重开工作线程连接。"""
        if getattr(self, "_terminated", False):
            return None
        if getattr(self, "_closing", False) and not allow_closing:
            return None
        if self._db_executor is not None:
            return self._db_executor
        if allow_closing:
            return None
        ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pulse-db")
        self._db_executor = ex
        return ex

    async def _run_db(self, fn, *args, _allow_closing=False, **kwargs):
        """将单个同步 DB 业务闭包提交至单线程执行器；严禁在闭包内嵌套调用 _run_db。"""
        if getattr(self, "_terminated", False):
            return None
        if getattr(self, "_closing", False) and not _allow_closing:
            return None
        loop = asyncio.get_running_loop()
        ex = self._get_db_executor(allow_closing=_allow_closing)
        if ex is None:
            return None
        try:
            if kwargs:
                return await loop.run_in_executor(ex, functools.partial(fn, *args, **kwargs))
            return await loop.run_in_executor(ex, fn, *args)
        except RuntimeError:
            return None

    @contextlib.contextmanager
    def _conn(self, immediate=False):
        c = getattr(_TLS, "conn", None)
        if c is None or getattr(_TLS, "path", None) != DB_PATH:
            _close_conn()
            c = sqlite3.connect(DB_PATH, timeout=5.0)
            c.row_factory = sqlite3.Row
            try:
                c.execute("PRAGMA synchronous=NORMAL")
            except Exception:  # noqa: BLE001
                swallow("pulse_store._conn")
            _TLS.conn = c
            _TLS.path = DB_PATH
        try:
            if immediate:
                if not c.in_transaction:
                    c.execute("BEGIN IMMEDIATE")
                try:
                    yield c
                    c.commit()
                except BaseException:
                    if c.in_transaction:
                        c.rollback()
                    raise
            else:
                with c:
                    yield c
        except sqlite3.DatabaseError:
            _close_conn()
            raise

    def _init_db(self):
        """建表/补列入口；库损坏或被锁时不把插件带崩。"""
        try:
            self._init_db_raw()
        except Exception as e:  # noqa: BLE001
            exc("_init_db", e, msg="初始化数据库失败；插件继续运行，情绪状态可能停更")
        return

    def _init_db_raw(self):
        _close_conn()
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
            _ensure_cols(c, "pulse_state", _STATE_EXTRA_COLS, dump_path=DB_PATH)
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT, kind TEXT, drives TEXT, text TEXT, meta TEXT
            )""")
            _ensure_cols(c, "pulse_log", (("meta", "TEXT"),))
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_unknown (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT, umo TEXT, reason TEXT, text_hash TEXT, channel TEXT,
                created_at TEXT, resolution TEXT DEFAULT '', resolved_at TEXT,
                quota_day TEXT, quota_win TEXT
            )""")
            _ensure_cols(c, "pulse_unknown", _UNKNOWN_EXTRA_COLS)
            try:
                c.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_pulse_unknown_req "
                          "ON pulse_unknown(request_id) WHERE request_id IS NOT NULL")
            except sqlite3.DatabaseError:
                swallow("pulse_store._init_db_raw.uq_unknown")
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_reminders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                due TEXT, text TEXT, done INTEGER DEFAULT 0,
                umo TEXT, sending INTEGER DEFAULT 0, claimed_at TEXT,
                uncertain INTEGER DEFAULT 0, uncertain_at TEXT,
                suppressed INTEGER DEFAULT 0, suppressed_at TEXT,
                claim_token TEXT
            )""")
            _ensure_cols(c, "pulse_reminders", _REMINDER_EXTRA_COLS)
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_quota_days (
                day TEXT, win TEXT, n INTEGER DEFAULT 0, PRIMARY KEY(day, win)
            )""")
            c.execute("""CREATE TABLE IF NOT EXISTS pulse_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, drives TEXT, mood TEXT
            )""")
            try:
                c.execute("CREATE INDEX IF NOT EXISTS idx_pulse_log_ts ON pulse_log(ts)")
                c.execute("CREATE INDEX IF NOT EXISTS idx_pulse_history_ts ON pulse_history(ts)")
            except sqlite3.DatabaseError:
                swallow("pulse_store._init_db_raw.idx_ts")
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
            # 升级回填：旧行没有 away_state，away_until 未到期时按 away 处理，避免新护栏失效
            c.execute(
                "UPDATE pulse_state SET away_state='away' "
                "WHERE id=1 AND (away_state IS NULL OR away_state='home') "
                "AND away_until IS NOT NULL AND away_until <> '' AND away_until > ?",
                (_now().isoformat(timespec="seconds"),),
            )

    @staticmethod
    # === 状态加载与字段落库 ===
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
    _CUM_COLS = frozenset({"drives", "sent_count", "quota", "over_n"})

    def _drives_json(self, v):
        _d = json.loads(v) if isinstance(v, str) else dict(v or {})
        return json.dumps(self._norm_drives(_d), ensure_ascii=False)

    def _rebase(self, col, base, own, fresh, reset=False):
        if base is None or reset:
            return own
        try:
            if col in ("sent_count", "over_n"):
                return max(0, int(fresh or 0) + (int(own or 0) - int(base or 0)))
            if col == "quota":
                _b = json.loads(base) if isinstance(base, str) else dict(base or {})
                _o = json.loads(own) if isinstance(own, str) else dict(own or {})
                _f = json.loads(fresh) if isinstance(fresh, str) else dict(fresh or {})
                if not isinstance(_f, dict) or not isinstance(_o, dict):
                    return own
                if _f.get("date") != _o.get("date"):
                    return own
                out = dict(_f)
                _b_same = isinstance(_b, dict) and _b.get("date") == _o.get("date")
                for _k, _v in _o.items():
                    if _k == "date":
                        continue
                    if _k == "slots" and isinstance(_v, dict):
                        _bs = _b.get("slots") if _b_same and isinstance(_b.get("slots"), dict) else {}
                        _fs = dict(_f.get("slots") if isinstance(_f.get("slots"), dict) else {})
                        for _sk, _sv in _v.items():
                            _fs[_sk] = max(0, int(_fs.get(_sk, 0) or 0) + (int(_sv or 0) - int(_bs.get(_sk, 0) or 0)))
                        out["slots"] = _fs
                    elif isinstance(_v, (int, float)) and not isinstance(_v, bool):
                        _bv = _b.get(_k, 0) if _b_same else 0
                        out[_k] = max(0, int(_f.get(_k, 0) or 0) + (int(_v or 0) - int(_bv or 0)))
                return json.dumps(out, ensure_ascii=False)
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
        """单轨状态写盘：内存键存实例、脏值节流、CAS 冲突按最新行合并重试。"""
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
        if "sent_count" in kv:
            _n = int(kv.get("sent_count") or 0)
            if _n < 0 or _n > SENDS_DAY_MAX:
                warn("store", where="save_fields", etype="sends_out_of_bounds",
                     sent_day=kv.get("sent_day"), sent_count=_n, cap=SENDS_DAY_MAX)
        _own = dict(kv)
        _rev = st.get("rev")

        def _write_direct(fs):
            cols = ", ".join("%s=?" % k for k in fs)
            with self._conn() as c:
                c.execute("UPDATE pulse_state SET %s WHERE id=1" % cols, tuple(fs.values()))
            st.update(fs)
            self._last_write_at = _ts_now
            return True

        for _ in range(3):
            if _rev is None:
                return _write_direct(kv)
            try:
                cols = ", ".join("%s=?" % k for k in kv)
                with self._conn() as c:
                    cur = c.execute("UPDATE pulse_state SET %s, rev=rev+1 WHERE id=1 AND rev=?" % cols,
                                    tuple(kv.values()) + (int(_rev),))
                if cur.rowcount == 1:
                    st.update(kv)
                    st["rev"] = int(_rev) + 1
                    self._last_write_at = _ts_now
                    return True
            except sqlite3.OperationalError as e:
                if "no such column: rev" in str(e):
                    return _write_direct(kv)
                raise
            _fresh = self._load() or {}
            _rev = _fresh.get("rev")
            if _rev is None:
                return _write_direct(kv)
            for fk, fv in _fresh.items():
                if fk not in kv:
                    st[fk] = fv
            _base_day = str(_base.get("sent_day") or "")
            _kv_day = str(kv.get("sent_day") or "")
            _fresh_day = str(_fresh.get("sent_day") or "")
            _day_changed = "sent_day" in kv and _kv_day != _fresh_day
            _midnight_roll = "sent_day" in kv and _base_day != _kv_day and _kv_day == _fresh_day
            _over_base_day = str(_base.get("over_day") or "")
            _over_kv_day = str(kv.get("over_day") or "")
            _over_fresh_day = str(_fresh.get("over_day") or "")
            _over_day_changed = "over_day" in kv and _over_kv_day != _over_fresh_day
            _over_midnight_roll = "over_day" in kv and _over_base_day != _over_kv_day and _over_kv_day == _over_fresh_day
            for k in kv:
                if k in _upd:
                    kv[k] = _upd[k](_fresh)
                elif k in self._CUM_COLS:
                    if k == "sent_count":
                        _col_base = 0 if _midnight_roll else _base.get(k)
                        _reset = _day_changed
                    elif k == "over_n":
                        _col_base = 0 if _over_midnight_roll else _base.get(k)
                        _reset = _over_day_changed
                    else:
                        _col_base = _base.get(k)
                        _reset = False
                    kv[k] = self._rebase(
                        k, _col_base, _own.get(k), _fresh.get(k),
                        reset=_reset,
                    )
            if "drives" in kv:
                kv["drives"] = self._drives_json(kv["drives"])
            st["rev"] = _rev
        note("store.save_fields", "cas_retry_exhausted", keys=len(kv))
        return False

    def audit_sends(self, cap=SENDS_DAY_MAX, tol=1):
        st = self._load() or {}
        with self._conn() as c:
            rows = c.execute(
                "SELECT substr(ts,1,10) d, COUNT(*) FROM pulse_log WHERE kind LIKE 'sent%' AND kind NOT IN ('sent:reminder', 'sent:boot_notice') GROUP BY d"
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
                        "debt": int(self._over_pending.get(key) or 0),
                    }
            if not risen:
                return
            day = _now().strftime("%Y-%m-%d")
            day_compact = day.replace("-", "")
            spot = os.path.join(DATA_DIR, "peaks-%s.jsonl" % day_compact)
            rec = {"ts": _now().isoformat(timespec="seconds"),
                   "peaks": {k: round(v, 1) for k, v in drives.items()},
                   "overdrive": risen}
            os.makedirs(DATA_DIR, exist_ok=True)
            with io.open(spot, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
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

    # === 未知状态与配额预留 ===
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

    def _list_unknown(self, limit=0, only_pending=False):
        try:
            with self._conn() as c:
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
            with self._conn(immediate=True) as c:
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
                            _win = release_key[1]
                            _dt = _parse(created_at)
                            _sk = str(slot_of(_dt.hour)) if _dt is not None else None

                            def _rollback_q(cur_st, _t=_today, _w=_win, _s=_sk):
                                _q = json.loads(cur_st.get("quota") or "{}")
                                if not isinstance(_q, dict) or _q.get("date") != _t:
                                    return cur_st.get("quota") or "{}"
                                _q[_w] = max(0, int(_q.get(_w) or 0) - 1)
                                _slots = _q.get("slots")
                                if _s is not None and isinstance(_slots, dict) and _s in _slots:
                                    _slots[_s] = max(0, int(_slots.get(_s) or 0) - 1)
                                return json.dumps(_q, ensure_ascii=False)

                            self.save_fields(_st, quota=_rollback_q)
                    except Exception:  # noqa: BLE001
                        swallow("pulse_store._resolve_unknown.state_quota")
            return hit
        except Exception as e:  # noqa: BLE001
            exc("_resolve_unknown", e)
            return False

    def _ack_unknowns(self):
        try:
            with self._conn() as c:
                cur = c.execute("UPDATE pulse_unknown SET resolution='ignored', resolved_at=? "
                                "WHERE resolution IS NULL OR resolution=''",
                                (_now().isoformat(timespec="seconds"),))
                return int(cur.rowcount or 0)
        except Exception as e:  # noqa: BLE001
            exc("_ack_unknowns", e)
            return 0

    def _reserve_quota(self, window, cap):
        """按日期与时段原子预留；cap<=0 直接返回 None。"""
        if int(cap or 0) <= 0:
            return None
        day = _now().strftime("%Y-%m-%d")
        try:
            with self._conn() as c:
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

    def _recent_sent(self, n=5):
        """取最近 n 条已发送主动消息正文（去除前导方括号标记）。"""
        try:
            with self._conn() as c:
                rows = c.execute(
                    "SELECT text FROM pulse_log WHERE kind LIKE 'sent%' "
                    "AND kind NOT IN ('sent:reminder', 'sent:boot_notice') ORDER BY id DESC LIMIT ?",
                    (int(n),),
                ).fetchall()
            return [re.sub(r"^\[[^\]]*\]\s*", "", r[0]) for r in rows if r[0]]
        except Exception:  # noqa: BLE001
            swallow("pulse_store._recent_sent")
            return []

    def _recent_msg_types(self, n=2):
        """取最近 n 条主动消息的 msg_type(新字段；旧记录无此键则跳过)"""
        try:
            with self._conn() as c:
                rows = c.execute(
                    "SELECT meta FROM pulse_log WHERE kind LIKE 'sent%' ORDER BY id DESC LIMIT ?",
                    (int(n),),
                ).fetchall()
        except Exception:  # noqa: BLE001
            swallow("pulse_store._recent_msg_types")
            return []
        out = []
        for (meta,) in rows:
            try:
                t = json.loads(meta or "{}").get("msg_type")
            except (TypeError, ValueError):
                continue
            if t:
                out.append(str(t))
        return out

    def _recent_reasons(self, hours=12.0):
        """近 N 小时已发主动消息用过的由头集合(避免同一主题反复触发)"""
        try:
            cutoff = (_now() - timedelta(hours=float(hours))).isoformat(timespec="seconds")
            with self._conn() as c:
                rows = c.execute(
                    "SELECT meta FROM pulse_log WHERE kind LIKE 'sent%' AND ts >= ?",
                    (cutoff,),
                ).fetchall()
        except Exception:  # noqa: BLE001
            swallow("pulse_store._recent_reasons")
            return set()
        out = set()
        for (meta,) in rows:
            try:
                reason = json.loads(meta or "{}").get("reason")
            except (TypeError, ValueError):
                continue
            if reason:
                out.add(str(reason))
        return out

    def _mark_proactive_replied_log(self, last_proactive_at, reply_min):
        """把最近一条 sent* 日志(排除提醒/开机通知)的 meta 补写 replied=1 与 reply_min"""
        with self._conn(immediate=True) as c:
            row = c.execute(
                "SELECT id, meta FROM pulse_log WHERE kind LIKE 'sent%' "
                "AND kind NOT IN ('sent:reminder', 'sent:boot_notice') "
                "AND ts <= ? ORDER BY id DESC LIMIT 1",
                (last_proactive_at,),
            ).fetchone()
            if row:
                try:
                    meta = json.loads(row[1] or "{}")
                except (TypeError, ValueError):
                    meta = {}
                if not isinstance(meta, dict):
                    meta = {}
                meta.update({"replied": 1, "reply_min": reply_min})
                c.execute(
                    "UPDATE pulse_log SET meta=? WHERE id=?",
                    (json.dumps(meta, ensure_ascii=False), row[0]),
                )
                return True
        return False

    # === 历史日志与记忆写入 ===
    def _prune_expired(self, c):
        """按日低频清理 90 天前已终态记录，防止 SQLite 无限膨胀"""
        now_dt = _now()
        today = now_dt.strftime("%Y-%m-%d")
        if getattr(self, "_last_prune_day", "") == today:
            return
        cut_dt = now_dt - timedelta(days=90)
        cut_iso = cut_dt.isoformat(timespec="seconds")
        cut_day = cut_dt.strftime("%Y-%m-%d")
        c.execute(
            "DELETE FROM pulse_unknown WHERE (resolution IS NOT NULL AND resolution <> '') "
            "AND COALESCE(NULLIF(resolved_at, ''), created_at) < ?",
            (cut_iso,),
        )
        c.execute("DELETE FROM pulse_quota_days WHERE day < ?", (cut_day,))
        c.execute(
            "DELETE FROM pulse_reminders WHERE (done=1 OR suppressed=1) "
            "AND COALESCE(NULLIF(suppressed_at, ''), NULLIF(claimed_at, ''), due) < ?",
            (cut_iso,),
        )
        self._last_prune_day = today

    def _record(self, drives, mood=""):
        try:
            _last = getattr(self, "_last_snap_at", None)
            if _last and (_now() - _last).total_seconds() < SNAPSHOT_SECONDS:
                return
            self._last_snap_at = _now()
            with self._conn() as c:
                c.execute("INSERT INTO pulse_history (ts, drives, mood) VALUES (?,?,?)",
                          (_now().isoformat(timespec="seconds"), json.dumps(drives, ensure_ascii=False), mood))
                cut = (_now() - timedelta(days=60)).isoformat(timespec="seconds")
                c.execute("DELETE FROM pulse_history WHERE ts < ?", (cut,))
                c.execute("DELETE FROM pulse_history WHERE id <= (SELECT MAX(id) - ? FROM pulse_history)",
                          (HIST_ROWS_MAX,))
                self._prune_expired(c)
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
            _dt = _now()
            s, e = slot_bounds(_dt.hour)
            _start = _dt.replace(hour=s, minute=0, second=0, microsecond=0)
            t0 = _start.isoformat(timespec="seconds")
            t1 = (_start + timedelta(hours=max(1, e - s))).isoformat(timespec="seconds")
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
            now_dt = _now()
            with self._conn() as c:
                c.execute("INSERT INTO pulse_log (ts, kind, drives, text, meta) VALUES (?,?,?,?,?)",
                          (now_dt.isoformat(timespec="seconds"), kind,
                           json.dumps(drives, ensure_ascii=False), text[:400],
                           json.dumps(meta or {}, ensure_ascii=False)))
                n = int(getattr(self, "_log_write_n", 0) or 0) + 1
                last_p = float(getattr(self, "_log_last_prune_ts", 0.0) or 0.0)
                now_m = time.monotonic()
                if n >= _LOG_PRUNE_EVERY or (now_m - last_p) >= _LOG_PRUNE_GAP_S:
                    cut = (now_dt - timedelta(days=90)).isoformat(timespec="seconds")
                    c.execute("DELETE FROM pulse_log WHERE ts < ? AND ts <> ''", (cut,))
                    c.execute("DELETE FROM pulse_log WHERE id <= (SELECT MAX(id) - ? FROM pulse_log)",
                              (LOG_ROWS_MAX,))
                    self._log_write_n = 0
                    self._log_last_prune_ts = now_m
                else:
                    self._log_write_n = n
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

    def _remember_sync(self, text, st=None):
        st = st if isinstance(st, dict) else (self._load() or {})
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
            recall_key="",
            awaiting_aq=1 if ("？" in body or "?" in body) else 0,
            proactive_batch=json.dumps(batch, ensure_ascii=False),
        )

    async def _remember(self, text, st=None):
        """记下刚说出去的主动消息，并追加至 3 条 / 8 小时窗口的 proactive_batch。"""
        try:
            await self._run_db(self._remember_sync, text, st)
        except Exception as e:  # noqa: BLE001
            exc("_remember", e)
