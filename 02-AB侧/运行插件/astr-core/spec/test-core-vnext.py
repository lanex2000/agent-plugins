# test-core-vnext.py —— astr-core vNext Phase 1 全量单元测试
# 做什么:独立验证 abshared.py 与 astr-core 重构后的全部核心契约与边界回归
# 入口:python3 astr-core/spec/test-core-vnext.py
# 判据:全部用例 PASS 且退出码为 0
# 变更:2026-12-02(Gemini 4 Neon):新建 Phase 1 vNext 验收测试集，并补齐三路圆桌共识 8 项优化新契约测试；2026-12-03(Gemini 4 Neon):补充出站句号闸（fix_punct/normalize 零全角句号）断言
# 依赖:仅 Python 标准库 + 被测 astr-core 模块（内置最小 astrbot 宿主桩）
# 不许做:不触碰线上数据目录（临时目录与环境变量全隔离）

import asyncio
import importlib
import json
import logging
import os
import sqlite3
import sys
import tempfile
import time
import types

# ── 1. 隔离环境变量与安装最小 astrbot 桩 ──────────────────────────────
_TMP_DIR = tempfile.mkdtemp(prefix="astr_core_vnext_")
os.environ["AB_DATA_DIR"] = _TMP_DIR
os.environ["AB_ARCHIVE_DIR"] = _TMP_DIR
os.environ["AB_ARCHIVE_DB"] = os.path.join(_TMP_DIR, "archive_test.db")
os.environ["AB_TURN_INJECTS_FILE"] = ""
os.environ["AST_CORE_INTIMATE_STATE"] = os.path.join(_TMP_DIR, "intimate_state.json")


def _install_astrbot_stubs() -> None:
    astrbot = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    star = types.ModuleType("astrbot.api.star")
    event_mod = types.ModuleType("astrbot.api.event")
    filter_mod = types.ModuleType("astrbot.api.event.filter")
    provider_mod = types.ModuleType("astrbot.api.provider")
    comp_mod = types.ModuleType("astrbot.api.message_components")

    class Context:
        def get_config(self):
            return {}

    class Star:
        _star_inited = False

        def __init__(self, context):
            self.context = context
            self._star_inited = True

    class AstrMessageEvent:
        pass

    class ProviderRequest:
        pass

    class Plain:
        def __init__(self, text=""):
            self.text = text

    class Image:
        def __init__(self, url="", file=""):
            self.url = url
            self.file = file

    class Face:
        pass

    class Record:
        pass

    class Video:
        pass

    class File:
        pass

    class At:
        pass

    class EventMessageType:
        ALL = "ALL"

    def _dec(*_a, **_kw):
        def _wrap(fn):
            return fn
        return _wrap

    filter_mod.EventMessageType = EventMessageType
    for name in (
        "on_astrbot_loaded",
        "event_message_type",
        "on_llm_request",
        "on_using_llm_tool",
        "on_llm_tool_respond",
        "on_llm_response",
        "on_decorating_result",
    ):
        setattr(filter_mod, name, _dec)

    star.Context = Context
    star.Star = Star
    event_mod.AstrMessageEvent = AstrMessageEvent
    event_mod.filter = filter_mod
    provider_mod.ProviderRequest = ProviderRequest
    for cls in (Plain, Image, Face, Record, Video, File, At):
        setattr(comp_mod, cls.__name__, cls)

    api.star = star
    api.event = event_mod
    api.logger = logging.getLogger("astrbot_stub")

    for mod_name, mod_obj in (
        ("astrbot", astrbot),
        ("astrbot.api", api),
        ("astrbot.api.star", star),
        ("astrbot.api.event", event_mod),
        ("astrbot.api.event.filter", filter_mod),
        ("astrbot.api.provider", provider_mod),
        ("astrbot.api.message_components", comp_mod),
    ):
        sys.modules[mod_name] = mod_obj


_install_astrbot_stubs()

_CORE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PKG_NAME = "astr_core_vnext_pkg"
_pkg = types.ModuleType(_PKG_NAME)
_pkg.__path__ = [_CORE_DIR]
sys.modules[_PKG_NAME] = _pkg

abshared = importlib.import_module(f"{_PKG_NAME}.abshared")
core_const = importlib.import_module(f"{_PKG_NAME}.core_const")
core_group = importlib.import_module(f"{_PKG_NAME}.core_group")
core_guard = importlib.import_module(f"{_PKG_NAME}.core_guard")
core_hygiene = importlib.import_module(f"{_PKG_NAME}.core_hygiene")
core_inject = importlib.import_module(f"{_PKG_NAME}.core_inject")
core_intimate = importlib.import_module(f"{_PKG_NAME}.core_intimate")
core_merge = importlib.import_module(f"{_PKG_NAME}.core_merge")
core_archive = importlib.import_module(f"{_PKG_NAME}.core_archive")
core_toolguard = importlib.import_module(f"{_PKG_NAME}.core_toolguard")
core_main = importlib.import_module(f"{_PKG_NAME}.main")
Plain = sys.modules["astrbot.api.message_components"].Plain


# ── 测试辅助对象 ──────────────────────────────────────────────────────
class FakeEvent:
    def __init__(self, text="", private=True, umo="qq:friend:1001", sender="u1", msg_id="m1"):
        self.message_str = text
        self._private = private
        self.unified_msg_origin = umo
        self._sender = sender
        self._extras = {}
        self._result = None
        self._stopped = False
        self.message_obj = types.SimpleNamespace(
            message_id=msg_id,
            message=[Plain(text)],
            sender=types.SimpleNamespace(nickname="tester"),
            type="private" if private else "group",
        )

    def is_private_chat(self):
        return self._private

    def get_sender_id(self):
        return self._sender

    def get_extra(self, k, default=None):
        return self._extras.get(k, default)

    def set_extra(self, k, v):
        self._extras[k] = v

    def get_result(self):
        return self._result

    def stop_event(self):
        self._stopped = True

    def is_stopped(self):
        return self._stopped


class FakeReq:
    def __init__(self, prompt="", system_prompt="", contexts=None):
        self.prompt = prompt
        self.system_prompt = system_prompt
        self.contexts = [] if contexts is None else contexts


class FakeResp:
    def __init__(self, completion_text="", reasoning_content="", chain=None, usage=None):
        self.completion_text = completion_text
        self.reasoning_content = reasoning_content
        self.result_chain = types.SimpleNamespace(chain=chain) if chain is not None else None
        self.usage = usage
        self.tools_call_name = None
        self.tools_call_args = None
        self.tool_calls = None
        self.role = "assistant"


_FAILS = []


def check(name: str, cond: bool, detail: str = "") -> None:
    if cond:
        print(f"PASS  {name}")
    else:
        msg = f"FAIL  {name}" + (f" | {detail}" if detail else "")
        print(msg)
        _FAILS.append(msg)


# ── T1: abshared 公共格与对外契约 ─────────────────────────────────────
def test_abshared_contract() -> None:
    box = abshared._pack_box()
    check("abshared: _pack_box 不含废弃键 injected", not hasattr(box, "injected"))
    check("abshared: 已删 note_injected/is_injected",
          not hasattr(abshared, "note_injected") and not hasattr(abshared, "is_injected"))
    required = (
        "env_or_winreg", "sha12", "bigrams", "swallow", "SWALLOWED",
        "push_system", "push_turn", "cut_injected_suffix", "purge_injected_turns", "purge_marks",
        "bot_id", "napcat_base", "napcat_cfg_path", "napcat_send", "last_napcat_sent_text",
        "napcat_delete", "napcat_login_ok", "archive_db_path", "_archive_state", "archive_direct",
        "register_outgoing_normalizer", "outgoing_text", "reply_guard",
        "remember_user_text", "last_user_text", "last_time_tell_ts", "mark_time_tell",
        "register_intimate_phase_checker", "register_intimate_checker", "intimate_phase", "is_intimate",
        "set_memory_pack", "get_memory_pack", "unload_memory_pack", "pack_generation",
        "clear_memory_pack", "memory_pack_state",
    )
    missing = [k for k in required if not hasattr(abshared, k)]
    check("abshared: 37 项对外契约全部保留", not missing, f"missing={missing}")

    # 验证 clear_memory_pack 与 memory_pack_state 正常可用
    abshared.clear_memory_pack()
    ok = abshared.set_memory_pack(seed=lambda: "s")
    st1 = abshared.memory_pack_state()
    cleared = abshared.clear_memory_pack()
    st2 = abshared.memory_pack_state()
    check("abshared: clear_memory_pack & memory_pack_state 正常",
          ok and st1["has_pack"] and cleared and not st2["has_pack"], f"{st1} -> {st2}")


# ── T2: abshared 三条精准正则与停删观测规则清理 ────────────────────────
def test_abshared_regexes() -> None:
    # 1) _ROLE_RE
    for keep in ("这个女主人设挺好", "女主人公出场了", "主人房在二楼", "主人翁意识", "主人公是谁"):
        out, _ = abshared.reply_guard(keep, {"umo_kind": "group"})
        check(f"_ROLE_RE 保留「{keep}」", out == keep, f"got={out!r}")
    out_r, mk_r = abshared.reply_guard("女主人找主人和女仆聊聊", {"umo_kind": "group"})
    check("_ROLE_RE 群聊替换主仆称呼", out_r == "你找你和我聊聊" and any("group_role" in m for m in mk_r),
          f"got={out_r!r} mk={mk_r}")

    # 2) _KAOMOJI_RE
    for keep in ("HTTP STATUS 200", "STATE_OK", "Forza Horizon", "foo_TAT_bar", "等下(...)", "沉默(……)"):
        out, mk = abshared.reply_guard(keep, {"umo_kind": "group"})
        check(f"_KAOMOJI_RE 保留「{keep}」", out == keep and not any("kaomoji" in m for m in mk),
              f"got={out!r} mk={mk}")
    out_k, mk_k = abshared.reply_guard("今天好累 orz", {"umo_kind": "group"})
    check("_KAOMOJI_RE 拦截独立 orz", "orz" not in out_k and any("kaomoji" in m for m in mk_k),
          f"got={out_k!r} mk={mk_k}")

    # 3) _TIME_RE
    now = time.time()
    for keep in ("今天暖和一点了", "喝完舒服一点了", "声音小一点了", "我们走快一点了"):
        out, mk = abshared.reply_guard(keep, {"umo_kind": "friend", "last_time_tell_ts": now})
        check(f"_TIME_RE 保留「{keep}」", out == keep and "time_cool" not in mk, f"got={out!r} mk={mk}")
    for hit in ("都十一点半了，快歇着", "十一点多了，别熬着", "十一点钟了，歇会儿", "一点多了，早点睡", "快一点了，去睡吧"):
        out, mk = abshared.reply_guard(hit, {"umo_kind": "friend", "last_time_tell_ts": now})
        check(f"_TIME_RE 命中冷却「{hit}」", "time_cool" in mk, f"got={out!r} mk={mk}")

    # 4) 规则①③⑨仅观测死代码已清
    out_obs, mk_obs = abshared.reply_guard(
        "(笑了笑)这会儿窗缝里吹进风，心里拿着杯子。",
        {"umo_kind": "friend", "recent": ["窗缝冷风", "窗缝凉风", "这会儿心里拿着杯子", "杯子在这会儿"]},
    )
    bad_marks = [m for m in mk_obs if m.startswith(("motif_obs:", "action_paren:", "lead_obs:", "empty_obs:", "prop_dup_obs:"))]
    check("reply_guard: 无规则①③⑨残留观测标", not bad_marks, f"mk={mk_obs}")


# ── T3: 单次 normalize 保留代码块 # 注释与反引号 + fix_punct 保护代码 ──
def test_guard_single_normalize_and_fix_punct() -> None:
    code_msg = "看这段：\n```python\n# keep this comment\narr[0], arr[1]\n```\n行内 `foo(bar).` 也别动"
    ev = FakeEvent(text="写段代码", private=True, umo="qq:friend:t3")
    resp = FakeResp(completion_text=code_msg, chain=[Plain(code_msg)])
    og = core_guard.OutputGuard(None)

    asyncio.run(og.polish_response(ev, resp))
    check("polish_response: 严禁调用 normalize，原样保留正文与代码块",
          resp.completion_text == code_msg and resp.result_chain.chain[0].text == code_msg)

    # 泄漏思考块仍会被 polish_response 剥除并置 astr_think_blob=True
    leak = "{'type': 'think', 'think': 'internal reasoning blob exceeding 32 chars'}"
    ev_leak = FakeEvent(text="hi", private=True, umo="qq:friend:t3_leak")
    resp_leak = FakeResp(completion_text=leak, chain=[Plain(leak)])
    asyncio.run(og.polish_response(ev_leak, resp_leak))
    check("polish_response: 剥除 _is_think_blob 并置 astr_think_blob",
          resp_leak.completion_text == "" and resp_leak.result_chain.chain[0].text == ""
          and ev_leak.get_extra("astr_think_blob") is True)

    # guard 跑唯一一次 normalize
    ev._result = types.SimpleNamespace(chain=[Plain(code_msg)])
    asyncio.run(og.guard(ev))
    final_txt = ev._result.chain[0].text
    check("guard 单次 normalize: 保留代码块 # 注释", "# keep this comment" in final_txt, repr(final_txt))
    check("guard 单次 normalize: 保留代码块与行内反引号",
          "```python" in final_txt and "`foo(bar).`" in final_txt, repr(final_txt))

    # fix_punct 专项
    p1 = core_guard.fix_punct("你看 arr[0], arr[1] 对不对")
    p2 = core_guard.fix_punct("直接调用 foo(bar).")
    p3 = core_guard.fix_punct("她(笑了笑), 说行")
    check("fix_punct: 保护 arr[0], arr[1]", "arr[0], arr[1]" in p1, repr(p1))
    check("fix_punct: 保护 foo(bar).", "foo(bar)." in p2, repr(p2))
    check("fix_punct: 括号内含汉字时转全角逗号", "她(笑了笑)， 说行" == p3, repr(p3))
    n3, _ = core_guard.normalize("她(笑了笑), 说行")
    check("normalize: 括号内含汉字时转全角逗号并收空格", "她(笑了笑)，说行" == n3, repr(n3))
    # 2026-12-03(Gemini 4 Neon): 出站句号闸断言
    p4 = core_guard.fix_punct("先歇会儿.一会儿再聊...")
    check("fix_punct: 不把中文语境 '.' 转全角且保留 ... → …", p4 == "先歇会儿.一会儿再聊…", repr(p4))
    n4, h4 = core_guard.normalize("先歇会儿。一会儿再聊。")
    check("normalize: 去句末句号并将句中全角句号转 '.'",
          n4 == "先歇会儿.一会儿再聊" and "句末句号" in h4 and "全角句号" in h4, f"out={n4!r} hits={h4}")
    n5, _ = core_guard.normalize("说明。\n```python\n# 代码注释。\n```\n行内 `a。b` 保留。")
    check("normalize: 围栏与行内代码内全角句号受保护，正文零全角句号",
          "# 代码注释。" in n5 and "`a。b`" in n5 and "说明\n" in n5 and n5.endswith("保留"), repr(n5))


# ── T4: empty_reply_fallback 统一兜底「我在」 ──────────────────────────
def test_empty_reply_fallback() -> None:
    og = core_guard.OutputGuard(None)
    ev = FakeEvent(text="在吗", private=True, umo="qq:friend:t4")

    r_no_mark = FakeResp(completion_text="", reasoning_content="thinking without marker")
    asyncio.run(og.empty_reply_fallback(ev, r_no_mark))
    check("empty_reply_fallback: 无边界标记兜底「我在」", r_no_mark.completion_text == "我在", repr(r_no_mark.completion_text))

    r_en = FakeResp(completion_text="", reasoning_content="plan\nend\nHello this is pure english draft")
    asyncio.run(og.empty_reply_fallback(ev, r_en))
    check("empty_reply_fallback: reject_en 兜底「我在」", r_en.completion_text == "我在", repr(r_en.completion_text))

    r_empty = FakeResp(completion_text="", reasoning_content="plan\nend\n   ")
    asyncio.run(og.empty_reply_fallback(ev, r_empty))
    check("empty_reply_fallback: not cand 兜底「我在」", r_empty.completion_text == "我在", repr(r_empty.completion_text))

    r_ok = FakeResp(completion_text="", reasoning_content="草稿:\n旧的\n最终回复:\n刚忙完，你说")
    asyncio.run(og.empty_reply_fallback(ev, r_ok))
    check("empty_reply_fallback: 取最后一个边界标记的中文草稿", r_ok.completion_text == "刚忙完，你说", repr(r_ok.completion_text))


# ── T5: core_hygiene 四要素剥除与 _block_len 不重复计数 ────────────────
def test_hygiene_and_block_len() -> None:
    umo = "qq:friend:t5"
    req = FakeReq(prompt="今晚吃什么")
    abshared.push_turn(req, "【此刻】晚上有些凉", umo=umo)
    ctxs = [
        {"role": "user", "content": req.prompt},
        {"role": "user", "content": "我自己打的\n\n【此刻】晚上有些凉"},
    ]
    saved, touched, _uncleared = core_hygiene._strip_inject_tails(ctxs, umo=umo)
    check("hygiene: 四要素证明成立才剥尾部块",
          touched == 1 and saved > 0 and ctxs[0]["content"] == "今晚吃什么", repr(ctxs[0]))
    check("hygiene: 用户手打【此刻】不被误剥",
          ctxs[1]["content"] == "我自己打的\n\n【此刻】晚上有些凉", repr(ctxs[1]))

    # _block_len 结束标记覆盖 _SYS_MARK_*，防止重复计数
    b_rules = core_const._SYS_MARK_RULES + "\n规则正文一二三"
    b_scene = core_const._SYS_MARK_SCENE + "\n场景正文四五六"
    b_cond = core_const._SYS_MARK_COND + "\n条件正文七八九"
    b_int = core_const._SYS_MARK_INTIMATE + "\n亲密正文十"
    sp = "\n\n".join((b_rules, b_scene, b_cond, b_int))
    l_rules = core_hygiene._block_len(sp, core_const._SYS_MARK_RULES)
    l_scene = core_hygiene._block_len(sp, core_const._SYS_MARK_SCENE)
    check("_block_len: RULES 在 SCENE 处截止不重复计数",
          l_rules == len(b_rules) + 2 and l_scene == len(b_scene) + 2,
          f"l_rules={l_rules} want={len(b_rules)+2}, l_scene={l_scene} want={len(b_scene)+2}")


# ── T6: core_merge 群前缀不重复拼接 ────────────────────────────────────
def test_merge_group_prefix_dedup() -> None:
    mm = core_merge.MsgMerge(None, {})
    ev1 = FakeEvent(text="第二句", private=False, umo="qq:group:9001")
    ev1.set_extra("abmerge_pre", "第一句")
    mm._sync_merged_text(ev1)
    req1 = FakeReq(prompt="[群友A]: 第一句\n第二句")
    asyncio.run(mm.inject(ev1, req1))
    check("core_merge: abmerge_synced 已置位时不重复拼接",
          req1.prompt == "[群友A]: 第一句\n第二句", repr(req1.prompt))

    ev2 = FakeEvent(text="第二句", private=False, umo="qq:group:9001")
    ev2.set_extra("abmerge_pre", "第一句")
    req2 = FakeReq(prompt="[群友A]: 第一句\n第二句")
    asyncio.run(mm.inject(ev2, req2))
    check("core_merge: pre in cur_prompt 时不重复拼接",
          req2.prompt == "[群友A]: 第一句\n第二句", repr(req2.prompt))

    ev3 = FakeEvent(text="第二句", private=False, umo="qq:group:9001")
    ev3.set_extra("abmerge_pre", "第一句")
    req3 = FakeReq(prompt="第二句")
    asyncio.run(mm.inject(ev3, req3))
    check("core_merge: 未含 pre 时正常拼接", req3.prompt == "第一句\n第二句", repr(req3.prompt))


# ── T7: core_intimate 三态、轻亲昵降级、角色锁与静音断联 ───────────────
def test_intimate_three_states() -> None:
    # 1) 轻亲昵降级入 WARM：单句「抱紧我」不直接点亮，叠加第二个弱信号「亲一下」平滑点亮
    umo_warm = "qq:friend:t7_warm"
    check("core_intimate: 轻亲昵单句「抱紧我」不直接点亮",
          core_intimate.mark(FakeEvent(text="抱紧我", private=True, umo=umo_warm)) is False
          and core_intimate.phase(umo_warm) == "off")
    check("core_intimate: 5 分钟内叠加「亲一下」平滑点亮",
          core_intimate.mark(FakeEvent(text="亲一下", private=True, umo=umo_warm)) is True
          and core_intimate.phase(umo_warm) == "intimate")

    # 2) 作息屏蔽：晚安/困了/睡觉 屏蔽弱信号点亮
    umo_sleep = "qq:friend:t7_sleep"
    core_intimate.mark(FakeEvent(text="困了，抱抱我", private=True, umo=umo_sleep))
    core_intimate.mark(FakeEvent(text="晚安，亲亲", private=True, umo=umo_sleep))
    check("core_intimate: 晚安/困了作息屏蔽不点亮亲密", core_intimate.phase(umo_sleep) == "off")

    # 3) 强信号直入 + 演 M 角色锁 + 落盘 + 切回 default
    umo = "qq:friend:t7"
    ev_in = FakeEvent(text="烟青主人，罚我", private=True, umo=umo)
    check("core_intimate: 强信号「烟青主人/罚我」点亮 intimate 且锁 role=dom",
          core_intimate.mark(ev_in) is True
          and core_intimate.phase(umo) == "intimate"
          and core_intimate.role(umo) == "dom")
    with open(os.environ["AST_CORE_INTIMATE_STATE"], encoding="utf-8") as f:
        saved = json.load(f)
    check("core_intimate: role 持久化到 intimate_state.json",
          (saved.get("role") or {}).get(umo) == "dom", repr(saved.get("role")))

    # 情趣求饶「不要了」「不动了」不误熄灯
    core_intimate.mark(FakeEvent(text="不要了，不动了", private=True, umo=umo))
    check("core_intimate: 不要了/不动了不误熄灯", core_intimate.phase(umo) == "intimate")

    # 切回 default 角色
    core_intimate.mark(FakeEvent(text="换我来", private=True, umo=umo))
    check("core_intimate: 「换我来」切回 role=default", core_intimate.role(umo) == "default")

    ev_q = FakeEvent(text="你先这样吗？", private=True, umo=umo)
    core_intimate.mark(ev_q)
    check("core_intimate: 退出词问句不熄灯", core_intimate.phase(umo) == "intimate")

    # 自然收尾口语转 afterglow（不写 _abandoned，且清 role）
    ev_exit = FakeEvent(text="先到这，去洗澡", private=True, umo=umo)
    core_intimate.mark(ev_exit)
    check("core_intimate: 自然收尾词转 afterglow、active=False、无 abandoned",
          core_intimate.phase(umo) == "afterglow"
          and core_intimate.active(umo) is False
          and core_intimate.consume_abandoned(umo) is False)

    # 4) 静音超时（exp <= now）不再补转 afterglow，直退 off 并写 _abandoned，一次性消费
    umo2 = "qq:friend:t7_timeout"
    now = time.time()
    with core_intimate._STATE_LOCK:
        core_intimate._state[umo2] = now - 60
        core_intimate._role[umo2] = "dom"
        core_intimate._afterglow.pop(umo2, None)
        core_intimate._abandoned.pop(umo2, None)
    check("core_intimate: 静音超时直转 off（不补 afterglow）并清 role",
          core_intimate.phase(umo2) == "off" and core_intimate.role(umo2) == "default")
    # mark 普通闲聊不应提前静默清掉 _abandoned
    core_intimate.mark(FakeEvent(text="刚才去拿了个外卖", private=True, umo=umo2))
    check("core_intimate: consume_abandoned 首轮消费返回 True，二次返回 False",
          core_intimate.consume_abandoned(umo2) is True
          and core_intimate.consume_abandoned(umo2) is False)


# ── T8: core_archive 11 列归档与显式 urllib.request ────────────────────
def test_archive_11_cols() -> None:
    check("core_archive: 顶部显式导入 urllib.request", hasattr(core_archive, "urllib") and hasattr(core_archive.urllib, "request"))
    db_path = os.environ["AB_ARCHIVE_DB"]
    core_archive._arch_write("qq:friend:t8", "user", "归档测试入站", msg_id="m100", sender="lane", receipt_id="m100")
    core_archive._arch_write("qq:friend:t8", "assistant", "归档测试出站", msg_id="a:m100:12345678", receipt_id="r200")
    con = sqlite3.connect(db_path)
    cols = [r[1] for r in con.execute("pragma table_info(messages)").fetchall()]
    rows = con.execute("select role, text, receipt_id from messages order by id").fetchall()
    con.close()
    check("core_archive: 11 列 DDL 建表成功", len(cols) == 11 and "receipt_id" in cols, f"cols={cols}")
    check("core_archive: 入出站双行落库与 receipt_id 正确",
          rows == [("user", "归档测试入站", "m100"), ("assistant", "归档测试出站", "r200")], repr(rows))


# ── T9: AstrCorePlugin 宿主契约、core_const/core_group/core_inject 新契约 ──
def test_plugin_and_inject_and_const() -> None:
    cfg = {"enabled": True, "win_min": 2.0}
    plugin = core_main.AstrCorePlugin(sys.modules["astrbot.api.star"].Context(), config=cfg)
    check("main: 显式执行 star.Star.__init__ 与 self.config",
          getattr(plugin, "_star_inited", False) is True and plugin.config is cfg)
    check("main: terminate 在类体 __dict__ 中", "terminate" in core_main.AstrCorePlugin.__dict__)
    check("main: budget_warn 存在且已移除 cache_probe",
          hasattr(plugin, "budget_warn") and not hasattr(plugin, "cache_probe"))

    # capture_reasoning 不再因 input_cached=None 崩溃
    ev = FakeEvent(text="hi", private=True, umo="qq:friend:t9")
    resp = FakeResp(reasoning_content="", usage=types.SimpleNamespace(input_cached=None))
    asyncio.run(plugin.capture_reasoning(ev, resp))
    check("main: capture_reasoning 遇 input_cached=None 零异常", True)

    # core_inject 群聊跳过 BASE_SCENE，私聊（含纯表情包空文本）正常注入
    req_g = FakeReq(prompt="大家好")
    ev_g = FakeEvent(text="大家好", private=False, umo="qq:group:99")
    asyncio.run(plugin.inject_detail(ev_g, req_g))
    check("core_inject: 群聊不注入 BASE_SCENE", core_const._SYS_MARK_SCENE not in req_g.system_prompt)

    req_p = FakeReq(prompt="")
    ev_p = FakeEvent(text="", private=True, umo="qq:friend:99")
    asyncio.run(plugin.inject_detail(ev_p, req_p))
    check("core_inject: 私聊纯表情包/图片(空文本)仍注入 BASE_SCENE",
          core_const._SYS_MARK_SCENE in req_p.system_prompt)

    # 办事态收窄 + 牢骚轻过滤
    req_bare = FakeReq(prompt="今天代码写得头大")
    asyncio.run(plugin.inject_cond(FakeEvent(text="今天代码写得头大", private=True, umo="qq:friend:c1"), req_bare))
    check("core_inject: 裸词「代码」不误触发条件口径",
          core_const._SYS_MARK_COND not in req_bare.system_prompt)

    req_vent = FakeReq(prompt="报错好烦啊")
    asyncio.run(plugin.inject_cond(FakeEvent(text="报错好烦啊", private=True, umo="qq:friend:c2"), req_vent))
    check("core_inject: 含牢骚词且无明确指令词不注入条件口径",
          core_const._SYS_MARK_COND not in req_vent.system_prompt)

    req_cmd = FakeReq(prompt="报错好烦，帮我查一下")
    asyncio.run(plugin.inject_cond(FakeEvent(text="报错好烦，帮我查一下", private=True, umo="qq:friend:c3"), req_cmd))
    check("core_inject: 含牢骚词但有明确指令词正常注入条件口径",
          core_const._SYS_MARK_COND in req_cmd.system_prompt)

    req_narrow = FakeReq(prompt="帮我改代码")
    asyncio.run(plugin.inject_cond(FakeEvent(text="帮我改代码", private=True, umo="qq:friend:c4"), req_narrow))
    check("core_inject: 收窄短语「改代码」正常注入条件口径",
          core_const._SYS_MARK_COND in req_narrow.system_prompt)

    # inject_cond: 亲密 dom 锁态句 + 静音断联软着陆衔接句
    umo_dom = "qq:friend:t9_dom"
    core_intimate.mark(FakeEvent(text="请主人管教我", private=True, umo=umo_dom))
    req_dom = FakeReq(prompt="嗯")
    asyncio.run(plugin.inject_cond(FakeEvent(text="嗯", private=True, umo=umo_dom), req_dom))
    check("core_inject: 亲密 dom 角色锁追加锁态句",
          "本段角色已锁：她已交出主动权，全程只称「你」，绝不喊「主人」或「您」。" in req_dom.system_prompt)

    umo_ab = "qq:friend:t9_ab"
    with core_intimate._STATE_LOCK:
        core_intimate._state[umo_ab] = time.time() - 30
        core_intimate._afterglow.pop(umo_ab, None)
        core_intimate._abandoned.pop(umo_ab, None)
    req_ab1 = FakeReq(prompt="刚回来")
    asyncio.run(plugin.inject_cond(FakeEvent(text="刚回来", private=True, umo=umo_ab), req_ab1))
    req_ab2 = FakeReq(prompt="在干嘛")
    asyncio.run(plugin.inject_cond(FakeEvent(text="在干嘛", private=True, umo=umo_ab), req_ab2))
    check("core_inject: 静音断联首轮注入【衔接】软着陆，次轮不重复",
          "【衔接】刚才亲密中途她突然没影了" in req_ab1.system_prompt
          and "【衔接】" not in req_ab2.system_prompt)

    # core_const 与 core_group 文本契约校验
    check("core_const: 已删死常量 ARCHIVE_MEDIA", not hasattr(core_const, "ARCHIVE_MEDIA"))
    check("core_const: RULES_CORE_身份 含碎片短回与破节拍器",
          "碎片/单字/表情包可只回一两句短话（10–30 字）" in core_const.RULES_CORE_身份
          and "不必每轮都补半句态度，有时一句落地就行" in core_const.RULES_CORE_身份)
    check("core_const: RULES_CORE_场景 含牢骚接情绪与扩充动作避让",
          "接住她最在意的那句具体人、事或情绪；她发牢骚先站她这边接情绪，不急着讲道理给方案" in core_const.RULES_CORE_场景
          and "掌心/指腹/抬眼/勾嘴角/轻笑" in core_const.RULES_CORE_场景)
    check("core_const: RULES_CORE_亲密 含防抢戏硬规与防打转",
          "绝不替她写动作、台词或替她结算高潮" in core_const.RULES_CORE_亲密
          and "隔一两轮落一处具体触感" in core_const.RULES_CORE_亲密
          and "不连轮用问句结尾" in core_const.RULES_CORE_亲密)
    check("core_const: RULES_CORE_余韵 含安顿收口",
          "安顿动作只做一次不反复，称呼自然缓回「你」或「您」" in core_const.RULES_CORE_余韵)
    check("core_group: 两档长度、熟人局自然挡回与无客服腔",
          "闲聊插话最多两行" in core_group.RULES_GROUP
          and "熟人局里松弛自然，不端着也不越界" in core_group.RULES_GROUP
          and "这边不方便说" not in core_group.RULES_GROUP
          and "被熟人打趣时顺着轻接或轻轻怼回去" in core_group.RULES_GROUP)

    asyncio.run(plugin.terminate())
    check("main: terminate 注销 normalizer", getattr(abshared._pack_box(), "outgoing_normalizer", None) is None)


def test_split_clauses_halfwidth_period() -> None:
    _sc = abshared._split_clauses
    check("split_clauses: 中文半角句点切分", _sc("今天累了.早点睡") == ["今天累了.", "早点睡"])
    check("split_clauses: 小数不误切", _sc("圆周率3.14没错") == ["圆周率3.14没错"])
    check("split_clauses: 文件名不误切", _sc("打开test.py看看") == ["打开test.py看看"])
    check("split_clauses: URL不误切", _sc("看https://a.b/c这里") == ["看https://a.b/c这里"])


def main() -> int:
    for fn in (
        test_abshared_contract,
        test_abshared_regexes,
        test_split_clauses_halfwidth_period,
        test_guard_single_normalize_and_fix_punct,
        test_empty_reply_fallback,
        test_hygiene_and_block_len,
        test_merge_group_prefix_dedup,
        test_intimate_three_states,
        test_archive_11_cols,
        test_plugin_and_inject_and_const,
    ):
        fn()
    if _FAILS:
        print(f"\nFAILED: {len(_FAILS)} assertion(s)")
        return 1
    print("\nALL_CORE_VNEXT_TESTS_PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
