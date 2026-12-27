#!/usr/bin/env python3
# scripts/ab-cli.py —— AB 侧统一运维与离线行为自测 CLI
# 做什么:统一封装 sync/prune/snapshot/persona 运维子命令转发，并提供零网络、零 AstrBot 宿主依赖的常驻行为自测套件 selftest
# 入口:python3 02-AB侧/运行插件/scripts/ab-cli.py <sync|prune|snapshot|persona|selftest> [args...]
# 判据:compileall 通过；selftest 覆盖 7 组核心行为用例且临时目录自动清理，绝不在 astr-pulse/data/ 留下脏文件
# 变更:2026-12-12 新建(AB 大优化 6b)；2026-12-16 回归补 core_guard 行内占位符嵌套还原(A-NEW-1)
# 依赖:仅 Python 标准库
import argparse
import asyncio
from datetime import datetime, timedelta
import importlib
import json
import logging
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import types

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
PLUGINS_ROOT = os.path.dirname(SCRIPTS_DIR)

_FORWARD_SCRIPTS = {
    "sync": "shared-sync.py",
    "prune": "prune-logs.py",
    "snapshot": "ab-snapshot-db.py",
    "persona": "sync-persona-db.py",
}


def _forward(cmd: str, extra_args: list[str]) -> int:
    script = os.path.join(SCRIPTS_DIR, _FORWARD_SCRIPTS[cmd])
    if not os.path.isfile(script):
        sys.stderr.write("MISSING script: %s\n" % script)
        return 2
    proc = subprocess.run([sys.executable, "-X", "utf8", script, *extra_args], check=False)
    return int(proc.returncode)


# ── 离线自测隔离装载（零网络、零 AstrBot 宿主依赖）────────────────────────
def _install_astrbot_stub() -> None:
    if "astrbot" in sys.modules:
        return

    astrbot = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    star = types.ModuleType("astrbot.api.star")
    event = types.ModuleType("astrbot.api.event")
    mc = types.ModuleType("astrbot.api.message_components")

    class Context:
        pass

    class Star:
        def __init__(self, context=None, config=None):
            self.context = context
            self.config = config

    class AstrMessageEvent:
        pass

    class MessageChain(list):
        pass

    class Plain:
        def __init__(self, text=""):
            self.text = text

    class _EventMessageType:
        ALL = "all"

    class _Filter(types.ModuleType):
        EventMessageType = _EventMessageType

        @staticmethod
        def _noop(*_a, **_kw):
            def _dec(fn):
                return fn
            return _dec

        def __getattr__(self, _name):
            return self._noop

    flt = _Filter("astrbot.api.event.filter")
    star.Context = Context
    star.Star = Star
    event.AstrMessageEvent = AstrMessageEvent
    event.MessageChain = MessageChain
    event.filter = flt
    mc.Plain = Plain
    api.star = star
    api.event = event
    api.message_components = mc
    api.logger = logging.getLogger("astrbot.stub")
    astrbot.api = api

    sys.modules["astrbot"] = astrbot
    sys.modules["astrbot.api"] = api
    sys.modules["astrbot.api.star"] = star
    sys.modules["astrbot.api.event"] = event
    sys.modules["astrbot.api.event.filter"] = flt
    sys.modules["astrbot.api.message_components"] = mc


def _register_pkg(pkg_name: str, folder_name: str) -> str:
    pkg_dir = os.path.join(PLUGINS_ROOT, folder_name)
    mod = types.ModuleType(pkg_name)
    mod.__path__ = [pkg_dir]
    mod.__package__ = pkg_name
    sys.modules[pkg_name] = mod
    return pkg_dir


def _purge_pkg(prefix: str) -> None:
    for k in list(sys.modules):
        if k == prefix or k.startswith(prefix + "."):
            sys.modules.pop(k, None)


class _DummyContext:
    def __init__(self):
        self.sent = []

    async def send_message(self, umo, chain):
        self.sent.append((umo, chain))


# ── 用例 1：出口闸槽位 core_reply_guard ──────────────────────────────────
def _case1_reply_guard() -> None:
    pkg = "_ab_st_core"
    _purge_pkg(pkg)
    _register_pkg(pkg, "astr-core")
    abshared = importlib.import_module(pkg + ".abshared")
    crg = importlib.import_module(pkg + ".core_reply_guard")

    try:
        assert abshared.register_outgoing_normalizer(lambda s, intimate=False: (s, [])) is True
        assert abshared.register_reply_guard(crg.reply_guard) is True

        # 1a: 群聊「您→你」+ 主仆词替换/整句删
        out_group = abshared.outgoing_text("您好，主人，我来服侍您。", umo_kind="group")
        assert "您" not in out_group, "群聊应将您改为你: %r" % (out_group,)
        assert "主人" not in out_group, "群聊应替换主仆词: %r" % (out_group,)
        assert "服侍" not in out_group, "群聊应删除服侍分句: %r" % (out_group,)
        assert "你" in out_group, "群聊改写结果应保留人称你: %r" % (out_group,)

        # 1b: 禁词/波浪号/颜文字过滤
        out_friend = abshared.outgoing_text("早安宝宝，今天好开心呀～～QwQ", umo_kind="friend")
        assert "宝宝" not in out_friend, "禁词未过滤: %r" % (out_friend,)
        assert "QwQ" not in out_friend, "颜文字未过滤: %r" % (out_friend,)
        assert "～" not in out_friend, "波浪号未过滤: %r" % (out_friend,)
        assert "早安" in out_friend, "正常正文被误删: %r" % (out_friend,)

        # 1c: 注销 reply_guard(None) 后安全透传不崩溃
        assert abshared.register_reply_guard(None) is True
        raw = "您好，宝宝～～QwQ"
        out_pass = abshared.outgoing_text(raw, umo_kind="group")
        assert out_pass == raw, "注销后应安全透传原文: got=%r want=%r" % (out_pass, raw)
    finally:
        abshared.register_reply_guard(None)
        abshared.register_outgoing_normalizer(None)
        _purge_pkg(pkg)


# ── 用例 2：外发门禁 + 熔断 + CancelledError 防重发 ─────────────────────
def _load_isolated_pulse(pkg: str, tmp_dir: str):
    _purge_pkg(pkg)
    _register_pkg(pkg, "astr-pulse")
    rules = importlib.import_module(pkg + ".pulse_rules")
    data_dir = os.path.join(tmp_dir, "pulse_data")
    db_path = os.path.join(data_dir, "pulse.db")
    rules.DATA_DIR = data_dir
    rules.DB_PATH = db_path
    rules.SOLILOQUY_FILE = os.path.join(data_dir, "soliloquy.md")

    store = importlib.import_module(pkg + ".pulse_store")
    store.DATA_DIR = data_dir
    store.DB_PATH = db_path

    breaker = importlib.import_module(pkg + ".pulse_breaker")
    send = importlib.import_module(pkg + ".pulse_send")
    drives_mod = importlib.import_module(pkg + ".pulse_drives")
    main_mod = importlib.import_module(pkg + ".main")
    main_mod.DATA_DIR = data_dir
    return rules, store, breaker, send, drives_mod, main_mod, db_path


async def _case2_send_gates_breaker_cancel(tmp_dir: str) -> None:
    pkg = "_ab_st_pulse2"
    rules, store, breaker, send, drives_mod, main_mod, db_path = _load_isolated_pulse(pkg, tmp_dir)
    pulse = None
    try:
        now_day = datetime(2026, 12, 12, 14, 0, 0, tzinfo=rules.TZ)
        now_quiet = datetime(2026, 12, 12, 3, 0, 0, tzinfo=rules.TZ)
        friend_umo = "aiocqhttp:FriendMessage:10001"
        group_umo = "aiocqhttp:GroupMessage:20002"

        # 2a: check_send_gates 拦截与放行
        blk, _, _, _ = send.check_send_gates({}, now=now_day, umo=group_umo, umo_kind="group", reason="miss")
        assert blk == "group_blocked", "群聊应被拦截: %r" % (blk,)

        blk, _, _, _ = send.check_send_gates({}, now=now_quiet, umo=friend_umo, umo_kind="friend", reason="miss")
        assert blk == "quiet_hours", "深夜静默应被拦截: %r" % (blk,)

        st_cap = {"sent_day": "2026-12-12", "sent_count": rules.DAILY_SEND_CAP}
        blk, _, _, _ = send.check_send_gates(st_cap, now=now_day, umo=friend_umo, umo_kind="friend", reason="miss")
        assert blk == "daily_cap", "超日上限应被拦截: %r" % (blk,)

        st_ok = {
            "sent_day": "2026-12-12",
            "sent_count": 0,
            "last_send": "2026-12-12T10:00:00+08:00",
            "last_user_msg": "2026-12-12T12:00:00+08:00",
        }
        blk, _, _, _ = send.check_send_gates(
            st_ok, now=now_day, umo=friend_umo, umo_kind="friend", reason="miss",
            quota={"date": "2026-12-12", "slots": {}},
        )
        assert blk == "", "满足条件应放行: %r" % (blk,)

        # 2b: 熔断状态切换
        st_brk = {}
        assert breaker.beat_gate(st_brk, now_day, probe=True) == ("go", "")
        for _ in range(breaker.FAIL_LIMIT - 1):
            assert breaker.note_fail(st_brk, now_day) is False
            assert breaker.breaker_active(st_brk, now_day) is False
        assert breaker.note_fail(st_brk, now_day) is True
        assert breaker.breaker_active(st_brk, now_day) is True
        assert breaker.beat_gate(st_brk, now_day, probe=True) == ("skip", "transport_down")

        now_after = now_day + timedelta(hours=breaker.PAUSE_HOURS, minutes=1)
        assert breaker.breaker_active(st_brk, now_after) is False
        assert breaker.beat_gate(st_brk, now_after, probe=True) == ("go", "breaker_recovered")
        assert st_brk.get("send_pause_until") == ""

        # 2c: CancelledError 在 _in_flight 时写 uncertain 并占位 quota 再重新 raise
        main_mod._now = lambda: now_day
        pulse = main_mod.AstrPulse(_DummyContext())
        pulse._umo_private = friend_umo

        in_flight_evt = asyncio.Event()

        async def _hang_napcat(_text, _umo=""):
            in_flight_evt.set()
            await asyncio.Future()

        pulse._send_via_napcat = _hang_napcat
        base_drives = {k: v["base"] for k, v in drives_mod.DEFAULTS.items()}
        task = asyncio.create_task(
            pulse._send("测试在途取消防重发", "miss", base_drives, respect_quota=True, umo=friend_umo)
        )
        await asyncio.wait_for(in_flight_evt.wait(), timeout=3.0)
        task.cancel()

        cancelled_raised = False
        try:
            await task
        except asyncio.CancelledError:
            cancelled_raised = True
        assert cancelled_raised, "CancelledError 必须重新 raise"

        unknowns = await pulse._run_db(pulse._list_unknown, True)
        assert len(unknowns) == 1, "应写入 1 条待对账 uncertain 记录: %r" % (unknowns,)
        assert unknowns[0]["channel"] == "napcat"
        assert unknowns[0]["reason"] == "miss"

        st_after = await pulse._run_db(pulse._load)
        q_state = json.loads(st_after.get("quota") or "{}")
        assert q_state.get("date") == "2026-12-12" and int(q_state.get("day") or 0) >= 1, (
            "pulse_state.quota 应占位: %r" % (q_state,)
        )

        def _check_quota_table():
            with sqlite3.connect(db_path) as con:
                row = con.execute(
                    "SELECT n FROM pulse_quota_days WHERE day=? AND win=?",
                    ("2026-12-12", "day"),
                ).fetchone()
                log_row = con.execute(
                    "SELECT kind FROM pulse_log WHERE kind LIKE 'unknown%' ORDER BY id DESC LIMIT 1"
                ).fetchone()
            return (row[0] if row else 0), (log_row[0] if log_row else "")

        q_n, log_kind = await pulse._run_db(_check_quota_table)
        assert q_n == 1, "pulse_quota_days 必须保留占位 n=1，实际=%r" % (q_n,)
        assert log_kind.startswith("unknown"), "pulse_log 应记入 unknown 日志，实际=%r" % (log_kind,)
    finally:
        if pulse is not None:
            await asyncio.wait_for(pulse.terminate(), timeout=5.0)
        store._close_conn()
        _purge_pkg(pkg)


# ── 用例 3：_run_db 单线程执行器启停生命周期 ─────────────────────────────
async def _case3_run_db_lifecycle(tmp_dir: str) -> None:
    pkg = "_ab_st_pulse3"
    _rules, store, _breaker, _send, _drives, main_mod, db_path = _load_isolated_pulse(pkg, tmp_dir)
    pulse = None
    try:
        pulse = main_mod.AstrPulse(_DummyContext())
        assert os.path.isfile(db_path), "应在临时路径初始化 pulse.db"
        assert pulse._db_executor is None, "执行器应为惰性创建"

        main_tid = threading.get_ident()
        worker_tids = set()

        def _bump(idx):
            worker_tids.add(threading.get_ident())
            st = pulse._load() or {}
            pulse.save_fields(st, umo="aiocqhttp:FriendMessage:%d" % (30000 + idx), enabled=1)
            return idx

        results = await asyncio.gather(*(pulse._run_db(_bump, i) for i in range(6)))
        assert results == [0, 1, 2, 3, 4, 5]
        assert len(worker_tids) == 1, "并发 _run_db 必须收敛在单一工作线程: %r" % (worker_tids,)
        assert next(iter(worker_tids)) != main_tid, "_run_db 应在独立单线程执行器中运行"
        assert pulse._db_executor is not None

        st_end = await pulse._run_db(pulse._load)
        assert st_end and st_end.get("umo") == "aiocqhttp:FriendMessage:30005"

        await asyncio.wait_for(pulse.terminate(), timeout=5.0)
        assert pulse._terminated is True
        assert pulse._db_executor is None

        # terminate 后调用 _run_db 不得重建执行器、不得回退主线程重开 SQLite 且无死锁
        st_post = await asyncio.wait_for(pulse._run_db(pulse._load), timeout=3.0)
        assert st_post is None
        assert pulse._db_executor is None
    finally:
        if pulse is not None and not pulse._terminated:
            await asyncio.wait_for(pulse.terminate(), timeout=5.0)
        store._close_conn()
        _purge_pkg(pkg)


# ── 用例 4：abnet 与 tools_cache 行为 ────────────────────────────────────
async def _case4_abnet_and_tools_cache(tmp_dir: str) -> None:
    abnet_path = os.path.join(PLUGINS_ROOT, "astr-core", "abnet.py")
    cache_path = os.path.join(PLUGINS_ROOT, "astr-tools", "tools_cache.py")
    missing = []
    if not os.path.isfile(abnet_path):
        missing.append("astr-core/abnet.py")
    if not os.path.isfile(cache_path):
        missing.append("astr-tools/tools_cache.py")
    if missing:
        raise FileNotFoundError("待并发包落盘: 缺少 %s" % ", ".join(missing))

    # 4a: astr-core/abnet.py —— read_token_cached mtime 刷新 + retry_read=False 不重试
    pkg_core = "_ab_st_core4"
    _purge_pkg(pkg_core)
    _register_pkg(pkg_core, "astr-core")
    abnet = importlib.import_module(pkg_core + ".abnet")
    orig_get_sess = abnet.get_http_session
    try:
        abnet.clear_token_cache()
        abnet.reset_breakers()

        cfg_p = os.path.join(tmp_dir, "onebot11_99999.json")
        with open(cfg_p, "w", encoding="utf-8") as fh:
            json.dump({"network": {"httpServers": [{"token": "tok_v1"}]}}, fh)
        assert abnet.read_token_cached(cfg_p) == "tok_v1"
        assert abnet.read_token_cached(cfg_p) == "tok_v1"

        st0 = os.stat(cfg_p)
        with open(cfg_p, "w", encoding="utf-8") as fh:
            json.dump({"network": {"httpServers": [{"token": "tok_v2"}]}}, fh)
        os.utime(cfg_p, (st0.st_atime + 2.0, st0.st_mtime + 2.0))
        assert abnet.read_token_cached(cfg_p) == "tok_v2", "mtime 变化后应刷新 token"

        # retry_read=False 遇到网络超时与 503 均严格只调用 1 次（绝不重试）
        calls = {"n": 0}

        class _FakeContent:
            def __init__(self, body: bytes):
                self._body = body
                self._pos = 0

            async def read(self, n: int = -1) -> bytes:
                if self._pos >= len(self._body):
                    return b""
                chunk = self._body[self._pos:] if n < 0 else self._body[self._pos:self._pos + n]
                self._pos += len(chunk)
                return chunk

        class _FakeRespCtx:
            def __init__(self, status: int, body: bytes):
                self.status = status
                self.headers = {}
                self.content = _FakeContent(body)

            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc_val, exc_tb):
                return False

        class _FakeSession:
            def __init__(self, mode: str):
                self._mode = mode

            def request(self, _method, _url, **_kw):
                calls["n"] += 1
                if self._mode == "timeout":
                    raise TimeoutError("offline_sim")
                return _FakeRespCtx(503, b"service unavailable")

        abnet.get_http_session = lambda: _FakeSession("timeout")
        raised = False
        try:
            await abnet.ahttp_post("http://127.0.0.1:9/selftest", retry_read=False, breaker_key="")
        except TimeoutError:
            raised = True
        assert raised, "ahttp_post(retry_read=False) 网络超时应抛出异常"
        assert calls["n"] == 1, "ahttp_post(retry_read=False) 超时不得重试，实际调用 %d 次" % calls["n"]

        calls["n"] = 0
        abnet.get_http_session = lambda: _FakeSession("503")
        status, raw, _hdr = await abnet.ahttp_post("http://127.0.0.1:9/selftest", retry_read=False, breaker_key="")
        assert status == 503 and raw == b"service unavailable"
        assert calls["n"] == 1, "ahttp_post(retry_read=False) 遇 503 不得重试，实际调用 %d 次" % calls["n"]
    finally:
        abnet.get_http_session = orig_get_sess
        abnet.clear_token_cache()
        abnet.reset_breakers()
        _purge_pkg(pkg_core)

    # 4b: astr-tools/tools_cache.py —— TTLCache 过期 / LRU / 前缀失效
    pkg_tools = "_ab_st_tools4"
    _purge_pkg(pkg_tools)
    _register_pkg(pkg_tools, "astr-tools")
    try:
        tcache = importlib.import_module(pkg_tools + ".tools_cache")
        now_box = [100.0]
        cache = tcache.TTLCache(max_items=2, default_ttl=10.0, clock=lambda: now_box[0])

        # LRU 淘汰
        cache.set("k1", "v1")
        cache.set("k2", "v2")
        assert cache.get("k1") == "v1"
        cache.set("k3", "v3")
        assert cache.get("k2") is None, "LRU 应淘汰最久未用的 k2"
        assert cache.get("k1") == "v1" and cache.get("k3") == "v3"

        # TTL 过期
        now_box[0] = 110.5
        assert cache.get("k1") is None and cache.get("k3") is None, "超过 TTL 后条目应过期"

        # 前缀失效（含 str 键与首元素为 str 的 tuple 键）
        cache2 = tcache.TTLCache(max_items=8, default_ttl=30.0, clock=lambda: now_box[0])
        cache2.set("user:1", "a")
        cache2.set(("user:2", "meta"), "b")
        cache2.set("group:1", "c")
        removed = cache2.invalidate_prefix("user:")
        assert removed == 2, "前缀 user: 应清除 2 条，实际=%d" % removed
        assert cache2.get("user:1") is None and cache2.get(("user:2", "meta")) is None
        assert cache2.get("group:1") == "c", "非匹配前缀 group:1 不得被误清"
    finally:
        _purge_pkg(pkg_tools)


# ── 用例 5：P0 跨群列表权限 + P1 abnet probing/chmod000/引用计数 + astr-tts 不误杀 ──
async def _case5_abnet_hardening_and_tts(tmp_dir: str) -> None:
    pkg_core = "_ab_st_core5"
    _purge_pkg(pkg_core)
    _register_pkg(pkg_core, "astr-core")
    abnet = importlib.import_module(pkg_core + ".abnet")
    orig_get_sess = abnet.get_http_session
    orig_make_timeout = abnet._make_timeout
    orig_aiohttp = abnet.aiohttp
    cfg_p = os.path.join(tmp_dir, "secret_token.json")
    try:
        abnet.clear_token_cache()
        abnet.reset_breakers()

        # 5a: 半开单探测占位后，_make_timeout 抛异常与 CancelledError 均必须在 finally 释放 probing
        box = abnet._state()
        with box.lock:
            box.breakers["probe_err"] = {
                "fails": 0, "open_until": 0.0, "half_open": True, "probing": False
            }

        def _boom_timeout(_t):
            raise ValueError("bad_timeout_injected")

        abnet._make_timeout = _boom_timeout
        err_caught = False
        try:
            await abnet.ahttp_get("http://127.0.0.1:9/p", retry_read=False, breaker_key="probe_err")
        except ValueError:
            err_caught = True
        assert err_caught, "_make_timeout 异常应透出"
        assert box.breakers["probe_err"]["probing"] is False, "异常退出后必须释放 probing 占位"

        # 恢复 _make_timeout，验证 CancelledError 同样释放 probing
        abnet._make_timeout = orig_make_timeout
        with box.lock:
            box.breakers["probe_cancel"] = {
                "fails": 0, "open_until": 0.0, "half_open": True, "probing": False
            }

        cancel_evt = asyncio.Event()

        class _CancelRespCtx:
            async def __aenter__(self):
                cancel_evt.set()
                await asyncio.Future()

            async def __aexit__(self, *_a):
                return False

        class _CancelSess:
            def request(self, *_a, **_kw):
                return _CancelRespCtx()

        abnet.get_http_session = lambda: _CancelSess()
        t = asyncio.create_task(
            abnet.ahttp_get("http://127.0.0.1:9/c", retry_read=False, breaker_key="probe_cancel")
        )
        await asyncio.wait_for(cancel_evt.wait(), timeout=2.0)
        t.cancel()
        cancelled = False
        try:
            await t
        except asyncio.CancelledError:
            cancelled = True
        assert cancelled, "CancelledError 必须重新 raise"
        assert box.breakers["probe_cancel"]["probing"] is False, "取消后必须释放 probing 占位"

        # 5b: chmod 000 撤权后 read_token_cached 必须清缓存并抛 PermissionError
        with open(cfg_p, "w", encoding="utf-8") as fh:
            json.dump({"network": {"httpServers": [{"token": "tok_secret"}]}}, fh)
        assert abnet.read_token_cached(cfg_p) == "tok_secret"
        if os.name == "nt":
            # Windows 的 os.chmod(0o000) 不撤属主读权限；在 abnet.os.access 边界模拟拒读，验证清缓存与 PermissionError 分支
            orig_access = abnet.os.access

            def _deny_access(_path, _mode):
                return False

            try:
                abnet.os.access = _deny_access
                perm_denied = False
                try:
                    abnet.read_token_cached(cfg_p)
                except PermissionError:
                    perm_denied = True
                assert perm_denied, "拒读后不得返回旧缓存 Token，必须抛 PermissionError"
                with box.lock:
                    assert cfg_p not in box.token_cache, "无权限后应同步清理该路径缓存"
            finally:
                abnet.os.access = orig_access
        else:
            os.chmod(cfg_p, 0o000)
            perm_denied = False
            try:
                abnet.read_token_cached(cfg_p)
            except PermissionError:
                perm_denied = True
            assert perm_denied, "chmod 000 后不得返回旧缓存 Token，必须抛 PermissionError"
            with box.lock:
                assert cfg_p not in box.token_cache, "无权限后应同步清理该路径缓存"
            os.chmod(cfg_p, 0o600)
        assert abnet.read_token_cached(cfg_p) == "tok_secret"

        # 5c: acquire/release 引用计数保护 + astr-tts 卸载不误杀共享池
        abnet.get_http_session = orig_get_sess

        class _MockConnector:
            def __init__(self, **_kw):
                self.closed = False

            def close(self):
                self.closed = True

        class _MockClientSession:
            def __init__(self, connector=None, timeout=None):
                self.connector = connector
                self.timeout = timeout
                self.closed = False

            async def close(self):
                self.closed = True

        class _MockAiohttp:
            TCPConnector = _MockConnector
            ClientSession = _MockClientSession
            ClientTimeout = lambda total=15.0: total  # noqa: E731
            ClientError = RuntimeError

        abnet.aiohttp = _MockAiohttp
        with box.lock:
            box.session = None
            box.session_loop = None
            box.session_refs = 0

        s1 = abnet.acquire_http_session()
        s2 = abnet.acquire_http_session()
        assert s1 is s2 and not s1.closed
        assert await abnet.close_http_session() is False, "存在活跃引用时普通 close 不得关闭共享池"
        assert not s1.closed
        assert await abnet.release_http_session() is False, "计数降为 1 时不得关闭共享池"
        assert not s1.closed

        # 装载 astr-tts 并触发 terminate()，验证不误杀另 4 件共用的共享池
        saved_mods = {}
        stub_names = (
            "aiohttp",
            "astrbot.core",
            "astrbot.core.provider",
            "astrbot.core.provider.entities",
            "astrbot.core.provider.provider",
            "astrbot.core.provider.register",
            "astrbot.core.utils",
            "astrbot.core.utils.astrbot_path",
            "astrbot.core.utils.datetime_utils",
            "abnet_shared",
            "_ab_st_tts5",
        )
        for nm in stub_names:
            saved_mods[nm] = sys.modules.get(nm)
        try:
            sys.modules["abnet_shared"] = abnet
            if "aiohttp" not in sys.modules:
                sys.modules["aiohttp"] = _MockAiohttp
            m_core = types.ModuleType("astrbot.core")
            m_prov = types.ModuleType("astrbot.core.provider")
            m_ent = types.ModuleType("astrbot.core.provider.entities")
            m_ent.ProviderType = types.SimpleNamespace(TEXT_TO_SPEECH="tts")
            m_pcls = types.ModuleType("astrbot.core.provider.provider")

            class _TTSProvider:
                def __init__(self, cfg, settings):
                    self.cfg = cfg
                    self.settings = settings

            m_pcls.TTSProvider = _TTSProvider
            m_reg = types.ModuleType("astrbot.core.provider.register")
            m_reg.provider_cls_map = {}

            def _reg_adapter(name, _desc, **_kw):
                def _dec(cls):
                    m_reg.provider_cls_map[name] = cls
                    return cls
                return _dec

            m_reg.register_provider_adapter = _reg_adapter
            m_utils = types.ModuleType("astrbot.core.utils")
            m_path = types.ModuleType("astrbot.core.utils.astrbot_path")
            m_path.get_astrbot_temp_path = lambda: tmp_dir
            m_dt = types.ModuleType("astrbot.core.utils.datetime_utils")
            m_dt.generate_timestamp_id = lambda: "20261212"

            sys.modules["astrbot.core"] = m_core
            sys.modules["astrbot.core.provider"] = m_prov
            sys.modules["astrbot.core.provider.entities"] = m_ent
            sys.modules["astrbot.core.provider.provider"] = m_pcls
            sys.modules["astrbot.core.provider.register"] = m_reg
            sys.modules["astrbot.core.utils"] = m_utils
            sys.modules["astrbot.core.utils.astrbot_path"] = m_path
            sys.modules["astrbot.core.utils.datetime_utils"] = m_dt

            _register_pkg("_ab_st_tts5", "astr-tts")
            tts_mod = importlib.import_module("_ab_st_tts5.main")
            tts = tts_mod.AstrTTS(_DummyContext())
            await tts.terminate()
            assert not s1.closed, "astr-tts 卸载不得误杀进程级共享 ClientSession"
            assert box.session is s1

            # 归零释放后共享池正确关闭
            assert await abnet.release_http_session() is True
            await asyncio.sleep(0)
            assert s1.closed is True
        finally:
            _purge_pkg("_ab_st_tts5")
            for nm, old in saved_mods.items():
                if old is None:
                    sys.modules.pop(nm, None)
                else:
                    sys.modules[nm] = old
    finally:
        if os.path.exists(cfg_p):
            try:
                os.chmod(cfg_p, 0o600)
            except OSError:
                pass
        abnet.get_http_session = orig_get_sess
        abnet._make_timeout = orig_make_timeout
        abnet.aiohttp = orig_aiohttp
        abnet.clear_token_cache()
        abnet.reset_breakers()
        _purge_pkg(pkg_core)


# ── 用例 6：P0 跨群列表拒绝 + P2 tools_probe 裁剪/UTF-8 扩窗读 + memory_select 确定性排序 ──
async def _case6_acl_probe_and_memory_sort(tmp_dir: str) -> None:
    # 6a: 群非主人拒 qq_list_groups / get_friend_list（含预置 global 缓存仍拦截）
    pkg_tools = "_ab_st_tools6"
    _purge_pkg(pkg_tools)
    _register_pkg(pkg_tools, "astr-tools")
    try:
        nap = importlib.import_module(pkg_tools + ".tools_napcat")
        nap._OB_CACHE.clear()
        nap._OB_CACHE.set("global:get_group_list", '{"status":"ok","retcode":0,"data":[{"id":999}]}', ttl=60.0)
        nap._OB_CACHE.set("global:get_friend_list", '{"status":"ok","retcode":0,"data":[{"id":888}]}', ttl=60.0)

        class _FakePlugin:
            def _gate(self, _k):
                return True

        class _Evt:
            def __init__(self, umo, priv=False, admin=False):
                self.unified_msg_origin = umo
                self._priv = priv
                self._admin = admin

            def is_private_chat(self):
                return self._priv

            def is_admin(self):
                return self._admin

        plug = _FakePlugin()
        evt_grp_member = _Evt("aiocqhttp:GroupMessage:20002", priv=False, admin=False)
        res_g = await nap.qq_list_groups(plug, evt_grp_member)
        assert "已拒绝" in res_g and "999" not in res_g, "群非主人必须拒绝 qq_list_groups 且不得泄缓存: %r" % (res_g,)

        res_f = await nap.onebot_action(plug, evt_grp_member, "get_friend_list", "{}")
        assert "已拒绝" in res_f and "888" not in res_f, "群非主人必须拒绝 get_friend_list 且不得泄缓存: %r" % (res_f,)

        # 私聊或群主人放行（可命中投影缓存）
        evt_priv = _Evt("aiocqhttp:FriendMessage:10001", priv=True, admin=False)
        res_p = await nap.qq_list_groups(plug, evt_priv)
        assert "999" in res_p, "私聊应允许 qq_list_groups: %r" % (res_p,)

        evt_grp_master = _Evt("aiocqhttp:GroupMessage:20002", priv=False, admin=True)
        res_m = await nap.qq_list_groups(plug, evt_grp_master)
        assert "999" in res_m, "群聊主人应允许 qq_list_groups: %r" % (res_m,)

        # 缓存键 sess:<umo>: 完整性检查（空 umo 不得生成共享键）
        assert nap._cache_key("get_msg", {"message_id": 12}, "") == ""
        assert nap._cache_key("get_group_msg_history", {"group_id": 1, "count": 5}, "") == ""
        assert nap._cache_key("get_group_msg_history", {"group_id": 1, "count": 5}, "u1").startswith("sess:u1:")

        # 6b: tools_probe session_tail 字符上限裁最旧保最新与 _span_note + _count_dup_send rb 尾部扩窗读
        probe = importlib.import_module(pkg_tools + ".tools_probe")
        db_p = os.path.join(tmp_dir, "archive_probe.db")
        con = sqlite3.connect(db_p)
        try:
            con.execute(
                "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, umo TEXT, role TEXT, sender TEXT, text TEXT)"
            )
            for i in range(1, 21):
                con.execute(
                    "INSERT INTO messages (ts, umo, role, sender, text) VALUES (?, ?, ?, ?, ?)",
                    (
                        "2026-12-12 10:%02d:00" % i,
                        "aiocqhttp:GroupMessage:777",
                        "user" if i % 2 else "assistant",
                        "u",
                        ("第%02d条消息_" % i) + ("甲" * 60),
                    ),
                )
            con.commit()
        finally:
            con.close()

        orig_db_fn = probe.archive_db_path
        orig_cap = probe.TAIL_OUT_MAX
        orig_chunk = probe.LOG_TAIL_CHUNK
        orig_log_root = probe.AB_PLUGIN_LOG_ROOT
        orig_now_bj = probe.now_bj
        try:
            probe.archive_db_path = lambda: db_p
            probe.TAIL_OUT_MAX = 420
            probe._PROBE_CACHE.clear()
            out_tail = probe.session_tail("aiocqhttp:GroupMessage:777", 20)
            assert "第20条消息_" in out_tail, "session_tail 必须保留最新尾段: %r" % (out_tail,)
            assert "第01条消息_" not in out_tail, "session_tail 超限时应裁剪最旧条: %r" % (out_tail,)
            assert "本会话归档覆盖" in out_tail, "session_tail 必须保留 _span_note: %r" % (out_tail,)
            assert len(out_tail) <= 420, "session_tail 长度应受 TAIL_OUT_MAX 约束: len=%d" % len(out_tail)

            # _count_dup_send: rb 尾部读 + 丢弃多字节 UTF-8 首行残片 + 块起点 >= since 向前扩窗
            log_dir = os.path.join(tmp_dir, "probe_logs")
            os.makedirs(log_dir, exist_ok=True)
            fixed_now = datetime(2026, 12, 12, 12, 30, 0)
            log_file = os.path.join(log_dir, "astr-core-2026-12-12.log")
            lines = [
                "2026-12-12T11:00:00 INFO old_event 很长的中文填充用于跨块边界测试dup_send\n",
                "2026-12-12T12:20:00 WARN dup_send 中文一二三四五六七八九十甲乙丙丁\n",
                "2026-12-12T12:22:00 INFO normal_log 中文填充字节对齐边界测试内容\n",
                "2026-12-12T12:25:00 WARN dup_send 中文测试第二条重复外发拦截记录\n",
                "2026-12-12T12:29:00 WARN dup_send 中文测试第三条重复外发拦截记录\n",
            ]
            with open(log_file, "wb") as fh:
                fh.write("".join(lines).encode("utf-8"))

            probe.AB_PLUGIN_LOG_ROOT = log_dir
            probe.now_bj = lambda: fixed_now
            probe.LOG_TAIL_CHUNK = 64  # 故意设小块，强迫切在 UTF-8 字符中间并多次向前扩窗
            cnt = probe._count_dup_send(15)
            assert cnt == 3, "_count_dup_send 应准确统计窗口内 3 次 dup_send，实际=%d" % cnt
        finally:
            probe.archive_db_path = orig_db_fn
            probe.TAIL_OUT_MAX = orig_cap
            probe.LOG_TAIL_CHUNK = orig_chunk
            probe.AB_PLUGIN_LOG_ROOT = orig_log_root
            probe.now_bj = orig_now_bj
    finally:
        _purge_pkg(pkg_tools)

    # 6c: memory_select 同分记忆按 mid 确定性排序
    pkg_mem = "_ab_st_mem6"
    _purge_pkg(pkg_mem)
    _register_pkg(pkg_mem, "astr-memory")
    try:
        msel = importlib.import_module(pkg_mem + ".memory_select")
        orig_load = msel._load
        orig_entries = msel._entries
        orig_dead = msel.superseded_ids
        orig_counts = msel._load_counts
        orig_bump = msel._bump_count
        orig_touch = msel._stale_touch
        try:
            msel._load = lambda: "stub"
            msel.superseded_ids = lambda: set()
            msel._load_counts = lambda: {}
            msel._bump_count = lambda _x: None
            msel._stale_touch = lambda _x: None

            e_a = ("事实", "关于星河计划的第一条同分记录A")
            e_b = ("事实", "关于星河计划的第二条同分记录B")
            e_c = ("事实", "关于星河计划的第三条同分记录C")

            msel._entries = lambda _raw: [e_a, e_b, e_c]
            blk1, n1 = msel.pick_memo_block({"星河计划"}, private=True)
            msel._entries = lambda _raw: [e_c, e_b, e_a]
            blk2, n2 = msel.pick_memo_block({"星河计划"}, private=True)
            assert n1 == 3 and n2 == 3 and blk1 == blk2, (
                "同分记忆输入顺序颠倒后排序结果必须完全确定:\n%r\nvs\n%r" % (blk1, blk2)
            )
        finally:
            msel._load = orig_load
            msel._entries = orig_entries
            msel.superseded_ids = orig_dead
            msel._load_counts = orig_counts
            msel._bump_count = orig_bump
            msel._stale_touch = orig_touch
    finally:
        _purge_pkg(pkg_mem)


def _case7_core_guard_nested_placeholders() -> None:
    """A-NEW-1 回归：URL/路径中夹行内代码时，内层行内占位符必须完整还原，不得泄漏 @@C0@@。"""
    pkg = "_ab_st_core7"
    _purge_pkg(pkg)
    _register_pkg(pkg, "astr-core")
    try:
        cg = importlib.import_module(pkg + ".core_guard")
        cases = [
            "https://e.test/a`b`c@@CC",
            "https://e.test/a`b`c@@UU",
            "看 https://e.test/@@C`@@C` 结束",
            r"C:\tmp\a`b`c@@CC",
            "`https://example.com/@@CC` 和正文@@UU",
        ]
        for raw in cases:
            body, holds = cg._protect(raw)
            got = cg._restore(body, holds)
            assert got == raw, "protect/restore 改写了嵌套占位符: got=%r want=%r" % (got, raw)
            assert "@@C0@@" not in got and "@@U0U@@" not in got, "占位符泄漏: %r" % got
            norm, _hits = cg.normalize(raw)
            assert "@@C0@@" not in norm and "@@U0U@@" not in norm, "normalize 泄漏占位符: %r" % norm
            if raw.isascii():
                assert norm == raw, "normalize 改写了 ASCII URL/行内代码原串: got=%r want=%r" % (norm, raw)
    finally:
        _purge_pkg(pkg)


def run_selftest() -> int:
    _install_astrbot_stub()
    real_pulse_data = os.path.join(PLUGINS_ROOT, "astr-pulse", "data")
    had_pulse_data_before = os.path.exists(real_pulse_data)
    pulse_data_before = set(os.listdir(real_pulse_data)) if had_pulse_data_before else set()

    tmp_dir = tempfile.mkdtemp(prefix="ab-cli-selftest-")
    env_keys = (
        "AB_TURN_INJECTS_FILE", "AB_DATA_DIR", "AB_PLUGIN_LOG_ROOT", "PULSE_ARCHIVE_DB",
        "AB_GUARD_OFF", "AB_MEMORY_WRITE_OFF", "AB_ARCHIVE_DB", "AST_CORE_INTIMATE_STATE",
    )
    saved_env = {k: os.environ.get(k) for k in env_keys}
    os.environ["AB_TURN_INJECTS_FILE"] = ""
    os.environ["AB_DATA_DIR"] = tmp_dir
    os.environ["AB_PLUGIN_LOG_ROOT"] = os.path.join(tmp_dir, "logs")
    os.environ["PULSE_ARCHIVE_DB"] = os.path.join(tmp_dir, "archive.db")
    os.environ["AB_GUARD_OFF"] = "0"
    os.environ["AB_MEMORY_WRITE_OFF"] = "0"
    os.environ["AB_ARCHIVE_DB"] = os.path.join(tmp_dir, "archive.db")
    os.environ["AST_CORE_INTIMATE_STATE"] = os.path.join(tmp_dir, "intimate_state.json")

    cases = [
        ("case1_reply_guard", lambda: _case1_reply_guard()),
        ("case2_send_gates_breaker_cancel", lambda: asyncio.run(_case2_send_gates_breaker_cancel(os.path.join(tmp_dir, "c2")))),
        ("case3_run_db_lifecycle", lambda: asyncio.run(_case3_run_db_lifecycle(os.path.join(tmp_dir, "c3")))),
        ("case4_abnet_and_tools_cache", lambda: asyncio.run(_case4_abnet_and_tools_cache(os.path.join(tmp_dir, "c4")))),
        ("case5_abnet_hardening_and_tts", lambda: asyncio.run(_case5_abnet_hardening_and_tts(os.path.join(tmp_dir, "c5")))),
        ("case6_acl_probe_and_memory_sort", lambda: asyncio.run(_case6_acl_probe_and_memory_sort(os.path.join(tmp_dir, "c6")))),
        ("case7_core_guard_nested_placeholders", lambda: _case7_core_guard_nested_placeholders()),
    ]

    passed = 0
    failed = 0
    try:
        for name, fn in cases:
            for sub_d in ("c2", "c3", "c4", "c5", "c6"):
                os.makedirs(os.path.join(tmp_dir, sub_d), exist_ok=True)
            try:
                fn()
                print("[PASS] %s" % name)
                passed += 1
            except Exception as e:  # noqa: BLE001
                print("[FAIL] %s: %s: %s" % (name, type(e).__name__, e))
                failed += 1
    finally:
        for k, v in saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(tmp_dir, ignore_errors=True)

    # 断言绝不在 astr-pulse/data/ 留下脏文件且临时目录已清理
    dirty_err = ""
    if os.path.exists(tmp_dir):
        dirty_err = "临时目录未清理: %s" % tmp_dir
    elif not had_pulse_data_before and os.path.exists(real_pulse_data):
        dirty_err = "污染了 astr-pulse/data/（原本不存在）"
    elif had_pulse_data_before and set(os.listdir(real_pulse_data)) != pulse_data_before:
        dirty_err = "astr-pulse/data/ 产生新增文件"

    if dirty_err:
        print("[FAIL] hygiene: %s" % dirty_err)
        failed += 1
    else:
        print("[PASS] hygiene: temp_cleaned & astr-pulse/data clean")

    print("AB_CLI_SELFTEST: %d/%d PASS (failed=%d)" % (passed, len(cases), failed))
    return 0 if failed == 0 else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="ab-cli.py",
        description="AB 侧统一运维与离线行为自测 CLI",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sync", help="同步/校验共享件 (shared-sync.py)", add_help=False)
    sub.add_parser("prune", help="日志留存清理 (prune-logs.py)", add_help=False)
    sub.add_parser("snapshot", help="SQLite 一致快照 (ab-snapshot-db.py)", add_help=False)
    sub.add_parser("persona", help="人格回灌数据库 (sync-persona-db.py)", add_help=False)
    p_self = sub.add_parser("selftest", help="常驻离线行为自测套件")

    ns, extra = ap.parse_known_args(argv)
    if ns.cmd in _FORWARD_SCRIPTS:
        return _forward(ns.cmd, extra)
    if ns.cmd == "selftest":
        p_self.parse_args(extra)
        return run_selftest()
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
