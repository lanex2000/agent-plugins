#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ab-smoke.py —— 纯标准库离线冒烟脚本（覆盖核心规则与 v10 回归点）

验证范围：
1. astr-core.core_guard.normalize：中文标点归一、闭引号 ”’』… 语境、行内代码保护、intimate 形参兼容
2. astr-core.core_reply_guard.reply_guard：行内代码与未闭合围栏代码块保护
3. astr-core.core_const.is_private_safe：私聊/群聊/异常 fail-closed 边界
4. astr-tts.main：220-360 字句界软截断、>360 跳过、_strip_stage_parens 清洗 ** / ~~ 与行首孤立标点
5. astr-memory.memory_const：EXTRACT_EVERY 滑窗常量与 15 组轻同义词 1 跳扩展
"""

from __future__ import annotations

import asyncio
import importlib
import os
import sys
import types


PLUGINS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _install_stubs() -> None:
    """注入最小标准库桩，使插件模块可在无 AstrBot/aiohttp 环境下离线导入。"""
    if "astrbot" not in sys.modules:
        astrbot = types.ModuleType("astrbot")
        api = types.ModuleType("astrbot.api")
        star = types.ModuleType("astrbot.api.star")
        ev_mod = types.ModuleType("astrbot.api.event")
        mc_mod = types.ModuleType("astrbot.api.message_components")

        class _Star:
            def __init__(self, context=None, config=None):
                self.context = context
                self.config = config

        class _Context:
            pass

        class _Logger:
            def info(self, *a, **k): pass
            def warning(self, *a, **k): pass
            def error(self, *a, **k): pass
            def debug(self, *a, **k): pass

        class _Filter:
            class EventMessageType:
                ALL = "all"

            @staticmethod
            def _dec(*a, **k):
                return lambda fn: fn

            on_llm_request = on_llm_response = on_decorating_result = _dec
            on_plugin_loaded = on_astrbot_loaded = event_message_type = _dec
            command = llm_tool = _dec

        star.Star = _Star
        star.Context = _Context
        ev_mod.AstrMessageEvent = object
        ev_mod.MessageChain = list
        ev_mod.filter = _Filter
        mc_mod.Plain = type("Plain", (), {"__init__": lambda self, text="": setattr(self, "text", text)})
        api.star = star
        api.event = ev_mod
        api.message_components = mc_mod
        api.logger = _Logger()
        astrbot.api = api

        core = types.ModuleType("astrbot.core")
        prov = types.ModuleType("astrbot.core.provider")
        ent = types.ModuleType("astrbot.core.provider.entities")
        p_mod = types.ModuleType("astrbot.core.provider.provider")
        reg = types.ModuleType("astrbot.core.provider.register")
        utils = types.ModuleType("astrbot.core.utils")
        apath = types.ModuleType("astrbot.core.utils.astrbot_path")
        dtu = types.ModuleType("astrbot.core.utils.datetime_utils")

        class _ProviderType:
            TEXT_TO_SPEECH = "tts"

        class _TTSProvider:
            def __init__(self, provider_config=None, provider_settings=None):
                self.provider_config = provider_config
                self.provider_settings = provider_settings

        ent.ProviderType = _ProviderType
        p_mod.TTSProvider = _TTSProvider
        reg.provider_cls_map = {}
        reg.register_provider_adapter = lambda *a, **k: (lambda cls: cls)
        apath.get_astrbot_temp_path = lambda: "/tmp"
        dtu.generate_timestamp_id = lambda: "0"

        for name, mod in (
            ("astrbot", astrbot),
            ("astrbot.api", api),
            ("astrbot.api.star", star),
            ("astrbot.api.event", ev_mod),
            ("astrbot.api.message_components", mc_mod),
            ("astrbot.core", core),
            ("astrbot.core.provider", prov),
            ("astrbot.core.provider.entities", ent),
            ("astrbot.core.provider.provider", p_mod),
            ("astrbot.core.provider.register", reg),
            ("astrbot.core.utils", utils),
            ("astrbot.core.utils.astrbot_path", apath),
            ("astrbot.core.utils.datetime_utils", dtu),
        ):
            sys.modules[name] = mod

    if "aiohttp" not in sys.modules:
        aio = types.ModuleType("aiohttp")
        aio.ClientError = Exception
        aio.ClientTimeout = lambda **k: k
        aio.ClientSession = object
        sys.modules["aiohttp"] = aio


def _load_pkg(alias: str, dirname: str):
    pkg_dir = os.path.join(PLUGINS_DIR, dirname)
    if alias not in sys.modules:
        pkg = types.ModuleType(alias)
        pkg.__path__ = [pkg_dir]
        sys.modules[alias] = pkg
    return pkg_dir


def test_normalize() -> None:
    _load_pkg("ab_core_pkg", "astr-core")
    cg = importlib.import_module("ab_core_pkg.core_guard")

    # 1) 行内代码保护 + 中文标点 + 句末句号剥离
    out, _ = cg.normalize("试试 `a, b.c` 吧,好不好。", intimate=False)
    assert "`a, b.c`" in out, f"inline code damaged: {out!r}"
    assert "吧，好不好" in out, f"cjk punct not normalized: {out!r}"
    assert not out.endswith("。"), f"trailing period kept: {out!r}"

    # 2) 中文闭引号 ”’』… 后半角逗号转全角
    out2, _ = cg.normalize("她说“好的”,明天再聊", intimate=True)
    assert "“好的”，明天再聊" in out2, f"closing quote punct failed: {out2!r}"
    out3, _ = cg.normalize("等等…,马上就好")
    assert "等等…，马上就好" in out3, f"ellipsis punct failed: {out3!r}"


def test_reply_guard() -> None:
    _load_pkg("ab_core_pkg", "astr-core")
    rg = importlib.import_module("ab_core_pkg.core_reply_guard")

    # 1) 行内代码里的禁词/代词/波浪号不得被改写
    txt = "运行 `echo 宝宝~ 他` 看看"
    out, _ = rg.reply_guard(txt, {"umo_kind": "friend", "user_text": "测试"})
    assert "`echo 宝宝~ 他`" in out, f"inline code altered by reply_guard: {out!r}"

    # 2) 未闭合围栏代码块不得被改写
    unclosed = "前面正常\n```python\nmsg = '宝宝 他~'\n"
    out2, _ = rg.reply_guard(unclosed, {"umo_kind": "friend", "user_text": "测试"})
    assert "msg = '宝宝 他~'" in out2, f"unclosed fence altered: {out2!r}"


def test_is_private_safe() -> None:
    _load_pkg("ab_core_pkg", "astr-core")
    cc = importlib.import_module("ab_core_pkg.core_const")

    class _Ev:
        def __init__(self, val, boom=False):
            self._v = val
            self._b = boom

        def is_private_chat(self):
            if self._b:
                raise RuntimeError("boom")
            return self._v

    assert cc.is_private_safe(_Ev(True)) is True
    assert cc.is_private_safe(_Ev(False)) is False
    assert cc.is_private_safe(_Ev(True, boom=True)) is False


def test_tts_soft_truncate_and_clean() -> None:
    _load_pkg("ab_tts_pkg", "astr-tts")
    tts = importlib.import_module("ab_tts_pkg.main")

    # 清洗 ** / ~~ 与行首孤立标点，保留换行与中文序号
    cleaned = tts._strip_stage_parens("**你好**（轻笑）\n，~~测试~~（一）")
    assert "**" not in cleaned and "~~" not in cleaned, f"md markers left: {cleaned!r}"
    assert "轻笑" not in cleaned, f"stage paren left: {cleaned!r}"
    assert "（一）" in cleaned, f"cn numeral stripped: {cleaned!r}"
    assert "\n测试" in cleaned, f"line-start orphan punct left: {cleaned!r}"

    # 220-360 字按最后句界 (！？…\n) 软截断至 <=220
    s_mid = "这是一段很长的口语测试" * 16 + "！后面还有几十个字凑到两百六十字左右" * 3
    assert 220 < len(s_mid) <= 360
    trunc = tts._soft_truncate_tts(s_mid, max_chars=220, hard_skip=360)
    assert 0 < len(trunc) <= 220 and trunc.endswith("！"), f"soft truncate failed: len={len(trunc)} tail={trunc[-10:]!r}"

    # >360 字跳过
    s_long = "长句" * 200
    assert tts._soft_truncate_tts(s_long, max_chars=220, hard_skip=360) == ""


def test_memory_const() -> None:
    _load_pkg("ab_mem_pkg", "astr-memory")
    mc = importlib.import_module("ab_mem_pkg.memory_const")

    assert mc.EXTRACT_EVERY == 9, f"unexpected EXTRACT_EVERY: {mc.EXTRACT_EVERY}"
    assert len(mc.SYNONYM_GROUPS) == 15, f"expected 15 synonym groups, got {len(mc.SYNONYM_GROUPS)}"
    aliases = mc.expand_synonyms({"失眠"})
    assert "熬夜" in aliases and "失眠" not in aliases, f"synonym expand failed: {aliases!r}"



def test_pulse_run_db_closing_guards() -> None:
    """2026-12-17(Gemini 4 Neon): _run_db 关停期返回 None 时各调用方不得抛 TypeError 且早闸必须 fail-closed"""
    _load_pkg("ab_pulse_pkg", "astr-pulse")
    ps = importlib.import_module("ab_pulse_pkg.pulse_store")
    pr = importlib.import_module("ab_pulse_pkg.pulse_remind")
    pe = importlib.import_module("ab_pulse_pkg.pulse_engine")
    pb = importlib.import_module("ab_pulse_pkg.pulse_beat")
    pc = importlib.import_module("ab_pulse_pkg.pulse_compose")
    pd = importlib.import_module("ab_pulse_pkg.pulse_send")
    ph = importlib.import_module("ab_pulse_pkg.pulse_hooks")

    class _ClosingPulse(ps.StoreMixin, pr.RemindMixin, pe.EngineMixin, pb.BeatMixin, pc.ComposeMixin, pd.SendMixin):
        def __init__(self):
            self._closing = True
            self._terminated = False
            self._stopping = False
            self._db_executor = None
            self._umo_private = "aiocqhttp:FriendMessage:10001"
            self._umo_group = ""
            self._quota_floor = False
            self._last_tier = "daily"
            self._last_reason_src = "beat"
            self._last_over = None
            self._abandoned_hint_pending = 0.0
            self._reply_shapes = {}
            self._compose_called = False
            self._send_called = False
            self._llm_called = False

        def _dominant(self, drives):
            return ("attachment", 50.0)

        async def _compose(self, *a, **k):
            self._compose_called = True
            return "不应到达"

        async def _call_llm(self, *a, **k):
            self._llm_called = True
            return "不应到达", ""

        async def _send(self, *a, **k):
            self._send_called = True
            return pd.SEND_OK

    async def _run():
        obj = _ClosingPulse()
        # _run_db 在 closing 时必须返回 None
        assert await obj._run_db(lambda: 123) is None

        # _beat_preempt / _beat_allowed_gate 不得抛 TypeError 且 fail-closed
        assert await obj._beat_preempt({}, {}) is False
        assert await obj._beat_allowed_gate({}, {}, "miss", None, False, 1.0) is False

        # _beat_deliver 遇到 _beat_early_send_gate 返回 None 时必须 fail-closed，不得继续 _compose/_send
        await obj._beat_deliver({"veto_streak": 0}, {"attachment": 50.0}, "miss", None, True, 2.0, None)
        assert not obj._compose_called and not obj._send_called, "_beat_early_send_gate bypassed on None!"

        # ComposeMixin._compose 与 _night_soliloquy 不得抛 TypeError
        assert await pc.ComposeMixin._compose(obj, "miss", {}, 1.0) == ""
        await pc.ComposeMixin._night_soliloquy(obj, {}, {})
        assert not obj._llm_called, "_night_soliloquy should bail on None"

        # SendMixin._send 在 _pre_send 返回 None 时返回 SEND_FAIL 且不抛 TypeError
        res_send = await pd.SendMixin._send(obj, "你好", "miss", {}, umo=obj._umo)
        assert res_send is pd.SEND_FAIL, f"expected SEND_FAIL on closing, got {res_send!r}"

        # pulse_hooks.check_state 与 inject_mood 在 _run_db 返回 None 时不抛 TypeError
        class _PrivEv:
            unified_msg_origin = "aiocqhttp:FriendMessage:10001"
            message_str = "你好"
            def is_private_chat(self):
                return True

        orig_master = ph.is_master_private
        try:
            ph.is_master_private = lambda ev: True
            out_cs = await ph.check_state(obj, _PrivEv(), mode="feel")
            assert isinstance(out_cs, str) and "关闭" in out_cs, f"unexpected check_state output: {out_cs!r}"
            req = types.SimpleNamespace(system_prompt="", prompt="")
            await ph.inject_mood(obj, _PrivEv(), req)
        finally:
            ph.is_master_private = orig_master

    asyncio.run(_run())


def test_core_guard_cross_session_sent_flag() -> None:
    """2026-12-17(Gemini 4 Neon): 跨会话 send_message_to_user 不设 _ab_tool_sent_in_turn，同会话与 generate_speech 正常置位"""
    _load_pkg("ab_core_pkg", "astr-core")
    cg = importlib.import_module("ab_core_pkg.core_guard")

    class _Ev:
        def __init__(self, umo):
            self.unified_msg_origin = umo
            self._extras = {}
        def get_extra(self, k, default=None):
            return self._extras.get(k, default)
        def set_extra(self, k, v):
            self._extras[k] = v

    class _Tool:
        def __init__(self, name):
            self.name = name

    async def _run():
        guard = cg.OutputGuard(object())
        guard._archive_direct = lambda *a, **k: None

        # 1) 跨会话 send_message_to_user: 不应设置 _ab_tool_sent_in_turn
        ev_cross = _Ev("aiocqhttp:FriendMessage:10001")
        tool_send = _Tool("send_message_to_user")
        await guard.remember_send(ev_cross, tool_send, {"session": "aiocqhttp:GroupMessage:99999", "messages": ["跨群通知"]})
        await guard.tool_respond(ev_cross, tool_send, {"session": "aiocqhttp:GroupMessage:99999", "messages": ["跨群通知"]}, "ok")
        assert not ev_cross.get_extra("_ab_tool_sent_in_turn", False), "cross-session send_message_to_user set _ab_tool_sent_in_turn!"

        # 2) 同会话 send_message_to_user: 应设置 _ab_tool_sent_in_turn
        ev_same = _Ev("aiocqhttp:FriendMessage:10001")
        await guard.remember_send(ev_same, tool_send, {"messages": ["同会话直发"]})
        await guard.tool_respond(ev_same, tool_send, {"messages": ["同会话直发"]}, "ok")
        assert ev_same.get_extra("_ab_tool_sent_in_turn", False) is True, "same-session send_message_to_user did not set flag!"

        # 3) generate_speech: 应设置 _ab_tool_sent_in_turn
        ev_tts = _Ev("aiocqhttp:FriendMessage:10001")
        tool_tts = _Tool("generate_speech")
        await guard.remember_send(ev_tts, tool_tts, {"text": "语音播报"})
        await guard.tool_respond(ev_tts, tool_tts, {"text": "语音播报"}, "ok")
        assert ev_tts.get_extra("_ab_tool_sent_in_turn", False) is True, "generate_speech did not set flag!"

    asyncio.run(_run())


def test_memory_seq_trim_and_single_retry() -> None:
    """2026-12-17(Gemini 4 Neon): astr-memory 并发追加下单调 seq 精确裁剪 + 失败单次重试且不死循环"""
    _load_pkg("ab_mem_pkg", "astr-memory")
    mm = importlib.import_module("ab_mem_pkg.main")
    mc = importlib.import_module("ab_mem_pkg.memory_const")

    class _Ev:
        def __init__(self, umo, msg):
            self.unified_msg_origin = umo
            self.message_str = msg
        def is_private_chat(self):
            return True

    class _Resp:
        def __init__(self, text):
            self.completion_text = text

    async def _run():
        orig_run_extract = mm.run_extract
        orig_intimate = mm.intimate_phase
        orig_write_off = mm.WRITE_OFF
        orig_register = mm._register_pack
        orig_ensure = mm._ensure
        try:
            mm.intimate_phase = lambda umo: "off"
            mm.WRITE_OFF = False
            mm._register_pack = lambda: True
            mm._ensure = lambda: None

            # 1) 并发追加下，按 seq > snap_last_seq 裁剪，只保留并发新到的消息
            gate = asyncio.Event()
            started = asyncio.Event()
            seen_batches = []

            async def _slow_extract(pairs, umo_k, chat_fn=None):
                seen_batches.append(list(pairs))
                started.set()
                await gate.wait()

            mm.run_extract = _slow_extract
            mem = mm.AstrMemory(context=object())
            umo = "aiocqhttp:FriendMessage:20001"
            for i in range(mc.EXTRACT_EVERY):
                await mem.after_response(_Ev(umo, f"msg-{i}"), _Resp(f"rep-{i}"))
            await asyncio.wait_for(started.wait(), timeout=2.0)
            # 抽取进行中并发到达 2 条新消息
            await mem.after_response(_Ev(umo, "concurrent-1"), _Resp("c-rep-1"))
            await mem.after_response(_Ev(umo, "concurrent-2"), _Resp("c-rep-2"))
            gate.set()
            await asyncio.gather(*list(mem._extract_tasks))
            rem = [u for _, u, _ in mem._pairs[umo]]
            assert rem == ["concurrent-1", "concurrent-2"], f"unexpected remaining pairs: {rem!r}"
            assert len(seen_batches) == 1 and len(seen_batches[0]) == mc.EXTRACT_EVERY

            # 2) 失败单次重试且最多连续重试 1 次（不死循环）
            fail_calls = []

            async def _always_fail(pairs, umo_k, chat_fn=None):
                fail_calls.append(len(pairs))
                raise RuntimeError("llm timeout")

            mm.run_extract = _always_fail
            mem2 = mm.AstrMemory(context=object())
            umo2 = "aiocqhttp:FriendMessage:20002"
            for i in range(mc.EXTRACT_EVERY):
                await mem2.after_response(_Ev(umo2, f"f-{i}"), _Resp("r"))
            await asyncio.gather(*list(mem2._extract_tasks))
            assert len(fail_calls) == 1
            assert mem2._extract_retry_pending.get(umo2) is True

            # 下一轮触发唯一一次重试
            await mem2.after_response(_Ev(umo2, "next-1"), _Resp("r"))
            await asyncio.gather(*list(mem2._extract_tasks))
            assert len(fail_calls) == 2
            assert not mem2._extract_retry_pending.get(umo2), "retry should stop after 1 consecutive failure"

            # 再下一轮不再无限重试
            await mem2.after_response(_Ev(umo2, "next-2"), _Resp("r"))
            await asyncio.gather(*list(mem2._extract_tasks))
            assert len(fail_calls) == 2, f"retried more than once: {len(fail_calls)}"
        finally:
            mm.run_extract = orig_run_extract
            mm.intimate_phase = orig_intimate
            mm.WRITE_OFF = orig_write_off
            mm._register_pack = orig_register
            mm._ensure = orig_ensure

    asyncio.run(_run())


def test_tts_period_and_short_prefix_fallback() -> None:
    """2026-12-17(Gemini 4 Neon): _soft_truncate_tts 支持句号截断与过早句界回退逗号/顿号/分号"""
    _load_pkg("ab_tts_pkg", "astr-tts")
    tts = importlib.import_module("ab_tts_pkg.main")

    # 1) 句号位于 >= max_chars // 3 处：按句号截断
    s_period = ("今天天气很好适合出门散步" * 10) + "。" + ("后面还有补充说明文字凑字数" * 10)
    assert 220 < len(s_period) <= 360
    out1 = tts._soft_truncate_tts(s_period, max_chars=220, hard_skip=360)
    assert out1.endswith("。") and len(out1) >= 220 // 3, f"period truncate failed: len={len(out1)} tail={out1[-8:]!r}"

    # 2) 句界过早 (< max_chars // 3)：回退到逗号/顿号/分号 (>= max_chars // 3)
    s_early = "嗯。" + ("一二三四五六七八九十" * 12) + "，" + ("甲乙丙丁戊己庚辛壬癸" * 14)
    assert 220 < len(s_early) <= 360
    out2 = tts._soft_truncate_tts(s_early, max_chars=220, hard_skip=360)
    assert out2.endswith("，") and len(out2) >= 220 // 3, f"comma fallback failed: len={len(out2)} tail={out2[-8:]!r}"

    # 3) 无任何合格句界或次级标点：回退 raw head
    s_plain = "无标点长文本测试内容" * 26
    assert 220 < len(s_plain) <= 360
    out3 = tts._soft_truncate_tts(s_plain, max_chars=220, hard_skip=360)
    assert len(out3) == 220, f"raw head fallback failed: len={len(out3)}"


def test_core_archive_gen_overlap_reload() -> None:
    """2026-12-17(Gemini 4 Neon): ChatArchive 代际计数 _ARCH_GEN 防止热重载交叠时旧 close 踩坏新实例"""
    _load_pkg("ab_core_pkg", "astr-core")
    ca = importlib.import_module("ab_core_pkg.core_archive")

    async def _run():
        closed_all_calls = []
        orig_close_all = ca._arch_close_all
        try:
            ca._arch_close_all = lambda: closed_all_calls.append(True)
            a1 = ca.ChatArchive(context=object())
            g1 = a1._gen
            assert not ca._is_arch_closed()
            assert not ca._is_arch_closed(g1)

            # 热重载交叠：新实例 a2 在 a1.close() 前创建
            a2 = ca.ChatArchive(context=object())
            g2 = a2._gen
            assert g2 == g1 + 1
            assert ca._is_arch_closed(g1) is True, "stale gen should be treated as closed"
            assert ca._is_arch_closed(g2) is False, "active gen should remain open"

            # 旧实例 close 不得把活跃代际置关闭，也不得关闭共享连接池
            await a1.close()
            assert not ca._is_arch_closed(), "old close clobbered active generation!"
            assert not ca._is_arch_closed(g2), "old close closed active generation!"
            assert len(closed_all_calls) == 0, "old close unexpectedly called _arch_close_all!"

            # 当前活跃实例 close 才真正关闭
            await a2.close()
            assert ca._is_arch_closed() is True
            assert len(closed_all_calls) == 1
        finally:
            ca._arch_close_all = orig_close_all

    asyncio.run(_run())


def test_intimate_paren_and_pulse_hooks() -> None:
    """回归：亲密口语负例防误触、括号技术缩写不误杀、pulse_hooks 口头禅归并计数。"""
    import tempfile
    tmp = tempfile.mkdtemp(prefix="ab_smoke_int_")
    os.environ["AST_CORE_INTIMATE_STATE"] = os.path.join(tmp, "intimate.json")
    for k in list(sys.modules):
        if k.startswith("_sm_int_"):
            sys.modules.pop(k, None)
    for alias, sub in (("_sm_int_core", "astr-core"), ("_sm_int_pulse", "astr-pulse")):
        p = types.ModuleType(alias)
        p.__path__ = [os.path.join(PLUGINS_DIR, sub)]
        p.__package__ = alias
        sys.modules[alias] = p
    ci = importlib.import_module("_sm_int_core.core_intimate")
    cg = importlib.import_module("_sm_int_core.core_guard")
    ph = importlib.import_module("_sm_int_pulse.pulse_hooks")

    def _ev(umo, txt):
        return types.SimpleNamespace(
            is_private_chat=lambda: True,
            unified_msg_origin=umo,
            message_str=txt,
            raw_message=types.SimpleNamespace(group_id=None),
        )

    # 括号技术缩写不被误杀，非技术纯小写漂移词被剥
    for keep in ("(tts音频)", "(api请求失败)", "(pdf文件)", "(url链接)", "(git提交完)", "(json格式)", "(css样式乱了)"):
        out, _ = cg.normalize(keep)
        assert out == keep, f"tech paren clobbered: {keep} -> {out}"
    out_g, _ = cg.normalize("(library手在围裙那把结上搭着)")
    assert out_g == "(手在围裙那把结上搭着)", out_g

    # 语义分类解析与三态写入（core_intent + core_intimate.apply_classified）
    cint = importlib.import_module("_sm_int_core.core_intent")
    v1 = cint._parse_verdict('{"phase":"intimate","move":"none","role":"dom","tone":["warm","coax"]}')
    assert v1 == ("intimate", "none", "dom", ("warm", "coax")), v1
    v2 = cint._parse_verdict('{"phase":"off","move":"none","role":"default","tone":["joke","cold_reject"]}')
    assert v2 == ("off", "none", "default", ("joke", "cold_reject")), v2
    v3 = cint._parse_verdict('{"phase":"afterglow","move":"return","role":"default"}')
    assert v3 == ("afterglow", "return", "default", ("neutral",)), v3
    assert ci.apply_classified("pos_u1", "intimate", "dom") == "off" and ci.phase("pos_u1") == "intimate"
    assert ci.role("pos_u1") == "dom"
    assert ci.apply_classified("pos_u1", "afterglow", "default") == "intimate" and ci.phase("pos_u1") == "afterglow"
    assert ci.apply_classified("pos_u1", "off", "default") == "afterglow" and ci.phase("pos_u1") == "off"

    # 单条多处中文短动作括号确定性清洗（保第一处、剥第 2 处及以上，护说明括号与英文/代码）
    out_b1, h_b1 = cg.normalize("(隔着门应一声，声音不硬)知道了，那我熄灯睡我的 (顿了顿)你要是翻来覆去")
    assert out_b1 == "(隔着门应一声，声音不硬)知道了，那我熄灯睡我的你要是翻来覆去", (out_b1, h_b1)
    assert "多余动作括号" in h_b1, h_b1
    out_b2, _ = cg.normalize("(顿了顿)嗯，这个参数(例如：超时秒数)改好了")
    assert "(顿了顿)" in out_b2 and "(例如：超时秒数)" in out_b2, out_b2
    out_b3, _ = cg.normalize("路径 SnowLuma onebot_12345")
    assert "SnowLuma" not in out_b3 and "onebot_12345" not in out_b3, out_b3

    # pulse_hooks 口头禅归并提醒
    nd = ph._rhythm_nudges([{"pet_hits": ["你倒是"]}, {"pet_hits": ["你倒是"]}], intimate=False)
    assert any("你倒是" in x for x in nd), nd


def test_v2_audit_regressions() -> None:
    """v2 补丁全量回归测试：列式持久化、意图提示词与拆分、括号/问号清洗、短应答、伪否定、boredom 吸引子。"""
    import ast
    import json
    import tempfile
    import time

    tmp = tempfile.mkdtemp(prefix="ab_smoke_v2_")
    state_path = os.path.join(tmp, "intimate_v2.json")
    os.environ["AST_CORE_INTIMATE_STATE"] = state_path
    for k in list(sys.modules):
        if k.startswith("_sm_v2_"):
            sys.modules.pop(k, None)
    for alias, sub in (
        ("_sm_v2_core", "astr-core"),
        ("_sm_v2_mem", "astr-memory"),
        ("_sm_v2_pulse", "astr-pulse"),
    ):
        p = types.ModuleType(alias)
        p.__path__ = [os.path.join(PLUGINS_DIR, sub)]
        p.__package__ = alias
        sys.modules[alias] = p

    ci = importlib.import_module("_sm_v2_core.core_intimate")
    cint = importlib.import_module("_sm_v2_core.core_intent")
    cg = importlib.import_module("_sm_v2_core.core_guard")
    ms = importlib.import_module("_sm_v2_mem.memory_select")
    mc = importlib.import_module("_sm_v2_mem.memory_const")
    pt = importlib.import_module("_sm_v2_pulse.pulse_tick")

    # 1) core_intimate 列式持久化 schema 往返 + 兼容旧版行式 JSON
    now = time.time()
    key_col = "aiocqhttp:FriendMessage:30001"
    key_exp = "aiocqhttp:FriendMessage:30002"
    ci.apply_classified(key_col, "intimate", "dom")
    ci._sessions[key_exp] = {"state": now - 10.0, "start": now - 600.0, "role": "default"}
    ci._save()
    ci.flush_sync()
    with open(state_path, "r", encoding="utf-8") as f:
        disk = json.load(f)
    assert isinstance(disk.get("state"), dict) and key_col in disk["state"], f"missing columnar state: {disk!r}"
    assert isinstance(disk.get("abandoned"), dict), f"missing columnar abandoned: {disk!r}"
    abandoned_ts = (disk.get("abandoned") or {}).get(key_exp, 0)
    assert abandoned_ts > now, f"pulse_compose-style abandoned read failed: {abandoned_ts!r}"

    # 旧版行式 JSON 兼容
    legacy_path = os.path.join(tmp, "intimate_legacy.json")
    key_leg = "aiocqhttp:FriendMessage:30003"
    with open(legacy_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                key_leg: {
                    "state": now + 600.0,
                    "start": now,
                    "role": "dom",
                    "abandoned": now + 3600.0,
                }
            },
            f,
            ensure_ascii=False,
        )
    ci._STATE_PATH = legacy_path
    ci._sessions.clear()
    ci._loaded = False
    assert ci.phase(key_leg) == "intimate", f"legacy row-major load failed for {key_leg}"
    assert ci.role(key_leg) == "dom"
    assert ci._sessions.get(key_leg, {}).get("abandoned", 0) > now

    # 2) core_intent._SYS_PROMPT、_norm_tones 按 | 拆分上限 3、max_tokens == 112
    sp = cint._SYS_PROMPT
    assert "冷拒" in sp and "退场" in sp, f"missing cold-reject exit rule in _SYS_PROMPT"
    assert '"away"' in sp, f"missing away rule in _SYS_PROMPT"
    tones = cint._norm_tones("warm|coax|praise|distress")
    assert tones == ("warm", "coax", "praise"), f"unexpected _norm_tones result: {tones!r}"
    intent_src = os.path.join(PLUGINS_DIR, "astr-core", "core_intent.py")
    with open(intent_src, "r", encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=intent_src)
    max_tok_vals = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            for k, v in zip(node.keys, node.values):
                if isinstance(k, ast.Constant) and k.value == "max_tokens" and isinstance(v, ast.Constant):
                    max_tok_vals.append(v.value)
    assert max_tok_vals == [112], f"expected max_tokens == 112, got {max_tok_vals!r}"

    # 3) core_guard.normalize：26 字动作括号去重剥第 2 处、保留版本/标签括号、剥尾问号
    s_act = "(起身去按了灯，屋里只剩窗外的光，走回来的时候声音轻了)你歇会儿，(顿了顿)我就在旁边"
    out_act, h_act = cg.normalize(s_act)
    assert "(起身去按了灯，屋里只剩窗外的光，走回来的时候声音轻了)" in out_act, out_act
    assert "(顿了顿)" not in out_act and "多余动作括号" in h_act, (out_act, h_act)

    s_ver = "可以先用B方案(第二版)，或者切C方案(备用)"
    out_ver, _ = cg.normalize(s_ver)
    assert "B方案(第二版)" in out_ver and "C方案(备用)" in out_ver, out_ver

    out_q, _ = cg.normalize("我先回去了？")
    assert not out_q.endswith("？") and not out_q.endswith("?"), f"trailing question mark kept: {out_q!r}"

    # 4) memory_select._PURE_SHORT_ACK_RE 匹配短应答
    for ack in ("收到", "明白", "ok", "行吧", "算了", "随便"):
        assert ms._PURE_SHORT_ACK_RE.match(ack), f"_PURE_SHORT_ACK_RE missed {ack!r}"

    # 5) memory_const.has_neg() 伪否定 False 与真否定 True
    for word in ("区别", "多少", "停车", "未来", "不过"):
        assert mc.has_neg(word) is False, f"has_neg false positive on {word!r}"
    for word in ("不吃", "没去"):
        assert mc.has_neg(word) is True, f"has_neg false negative on {word!r}"

    # 6) pulse_tick boredom_lt88 在 boredom=82 时为 False（打破吸引子）
    assert pt._WHEN["boredom_lt88"]({"boredom": 82}, {}) is False, "boredom_lt88 should be False at 82"


def main() -> int:
    os.environ["AB_GUARD_OFF"] = "0"
    _install_stubs()
    tests = [
        ("normalize", test_normalize),
        ("reply_guard", test_reply_guard),
        ("is_private_safe", test_is_private_safe),
        ("tts_soft_truncate_and_clean", test_tts_soft_truncate_and_clean),
        ("memory_const", test_memory_const),
        ("pulse_run_db_closing_guards", test_pulse_run_db_closing_guards),
        ("core_guard_cross_session_sent_flag", test_core_guard_cross_session_sent_flag),
        ("memory_seq_trim_and_single_retry", test_memory_seq_trim_and_single_retry),
        ("tts_period_and_short_prefix_fallback", test_tts_period_and_short_prefix_fallback),
        ("core_archive_gen_overlap_reload", test_core_archive_gen_overlap_reload),
        ("intimate_paren_and_pulse_hooks", test_intimate_paren_and_pulse_hooks),
        ("v2_audit_regressions", test_v2_audit_regressions),
    ]
    for name, fn in tests:
        fn()
        print(f"PASS {name}")
    print(f"ALL {len(tests)}/{len(tests)} PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
