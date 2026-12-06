# test-send-bookkeeping.py —— 发出去但记账炸了，_send 不许改判成失败(执行-1 04-095)
# 做什么:用真 ComposeMixin._send，把 I/O 换成桩，造「消息已发出、记账抛异常」的场景，
#         断言 _send 仍返回 True 且只发一次。旧实现在这里返回 False ⇒ 调用方当没发出、下一拍重发。
# 入口:py -3 spec/test-send-bookkeeping.py            # 退出 0＝绿
# 判据:两例都对才绿——①记账正常→True；②记账抛错→True 且 send 次数 1；
#       把 pulse_compose.py 的 _sent_ok 判断改回旧形态，本件必须转红(控制组见 --control)
# 变更:2026-11-01 建(10-31 03:01~04:11 真机 474 条刷屏事故的回归判据)
# 变更:2026-12-02(Gemini 4 Neon): 适配 vNext schema（proactive_batch + pulse_unknown，移除已废弃 scalar 列与 pulse_archive）
# 变更:2026-11-28(Gemini 4 Neon): 补齐 astrbot.api.star.Context 桩，修复 core_guard 导入失败
# 变更:2026-11-27 PULSE3 caseE 补 unknown 不退预约、认领崩溃回收、unknown 不重放三条
# 踩过:_send 读的是 pulse_compose 模块命名空间里的名字，patch 必须打在 comp 上而不是本件全局
import asyncio
import importlib.util
import os
import shutil
import sys
import tempfile
import types
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import _beat_stub as bs   # noqa: E402  复用 sim 的 astrbot 桩与假时钟

MODS = bs.load_modules()
comp = MODS.pulse_compose
eng = MODS.pulse_engine
ARCH = []


class Host(eng.EngineMixin, comp.ComposeMixin):
    """只桩 I/O：_send 的业务判断（闸门/配额/记账顺序）全走现盘实现。"""

    def __init__(self, save_raises=False):
        self._umo_private = "私聊:771126903"
        self._umo_group = None
        self._last_reason_src = "boot_notice"
        self._last_tier = "daily"
        self._last_thr_all = []
        self._save_raises = save_raises
        self.sends = []
        self.saves = []
        self.logs = []
        self.errors = []
        self.reservations = []
        self.releases = []
        self.unknowns = []
        self.store = {"last_send": "", "sent_count": 0, "quota": "{}", "drives": "{}"}

    def _add_unknown(self, reason, umo, text, channel, created_at="", reserved=None):
        self.unknowns.append({"reason": reason, "umo": umo, "channel": channel,
                              "reserved": reserved})
        return "req-stub"

    def _load(self):
        return dict(self.store)

    def _save(self, **fields):
        self.saves.append(dict(fields))
        if self._save_raises:
            raise RuntimeError("stub: 库写不进去")
        self.store.update(fields)

    def save_fields(self, st, **fields):
        self.saves.append(dict(fields))
        if self._save_raises:
            raise RuntimeError("stub: 库写不进去")
        st.update(fields)
        self.store.update(fields)
        return True

    def _reserve_quota(self, window, cap):
        self.reservations.append(window)
        return ("2026-11-27", window)

    def _release_quota(self, reserved):
        self.releases.append(reserved)

    def _log(self, kind, drives, why, meta=None, **kw):
        self.logs.append({"kind": kind, "why": why, "meta": meta or {}})

    def _log_decision(self, *a, **k):
        pass

    async def _remember(self, text):
        return None

    async def _send_via_napcat(self, text, umo=""):
        self.sends.append(text)
        return "mid-stub-1", ""

    def _apply_reply_guard(self, text, umo=""):
        return text

    def _shape_gate(self, text):
        return True, ""

    async def _guard_prior(self, text, reason, drives, qh, recent, extra):
        return text

    def _quota(self, st):
        import json
        return json.loads(st.get("quota") or "{}")

    def _quota_limits(self, st, win):
        return 3, 4

    def _dominant(self, drives):
        return "stress", 12.0

    def _noreply(self, st):
        return 0

    def _clamp(self, v):
        return v

    def _balance(self, drives):
        return drives


class _Provider:
    def __init__(self):
        self.calls = 0

    async def text_chat(self, **k):
        self.calls += 1
        return type("R", (), {"completion_text": "刚缓过来，大人。"})()


class _Ctx:
    def __init__(self, prov):
        self._prov = prov

    def get_using_provider(self):
        return self._prov


def run_boot_case(save_raises):
    """报平安连打两拍：记账抛错时第二拍不许再发（10-31 刷屏的现场）。"""
    host = Host(save_raises=save_raises)
    prov = _Provider()
    host.context = _Ctx(prov)
    st = {"boot_run_id": "someone-else", "last_boot_notice_at": "", "drives": "{}"}
    # 记账写不进去时异常会往外冒(库坏了要响)，但「已发过」这件事必须留在进程里
    got = []
    for _ in range(2):
        try:
            got.append(asyncio.run(eng.EngineMixin._boot_notice(host, dict(st), {"stress": 12.0})))
        except RuntimeError as e:
            got.append("raise:" + str(e)[:12])
    return got[0], got[1], len(host.sends), prov.calls


def _patch():
    """把 _send 用到的模块级名字换成桩（patch 打在 comp 命名空间）。"""
    comp.env_or_winreg = lambda *a, **k: ""
    comp.min_interval_ok = lambda last, *a, **k: (True, float("inf"))
    comp.prior_markers_in = lambda text: False
    comp._strip_lead_action = lambda text: text
    comp._window = lambda hour=None: "day"
    comp._now = lambda: datetime(2026, 11, 27, 12, 0, tzinfo=timezone(timedelta(hours=8)))
    eng._now = comp._now
    comp.info = lambda *a, **k: None
    comp.warn = lambda *a, **k: None

    def _exc(*a, **k):
        print("STUB_EXC", *a, **k)
    comp.exc = _exc
    comp.swallow = lambda *a, **k: None
    if hasattr(comp, "archive_direct"):
        comp.archive_direct = lambda *a, **k: ARCH.append((a, k))
    comp.CLOCK_RE = comp.CLOCK_RE if hasattr(comp, "CLOCK_RE") else None


def run_case(save_raises, boost=None):
    host = Host(save_raises=save_raises)
    if boost is not None:
        host.store["boost"] = boost
    ok = asyncio.run(comp.ComposeMixin._send(host, "刚缓过来，大人。", "boot_notice",
                                             {"stress": 12.0}, respect_quota=False))
    metas = [x["meta"] for x in host.logs if str(x["kind"]).startswith("sent") and x["meta"]]
    return ok, len(host.sends), metas


def _load_core_guard():
    """把 astr-core 装进假包：core 没有独立 spec，双发回归就落在这个发送套件里。"""
    import astrbot.api  # noqa: F401  _beat_stub 已建 astrbot 桩，这里只补 star/event 两个名字
    ev_mod = sys.modules["astrbot.api.event"]
    if not hasattr(ev_mod, "AstrMessageEvent"):
        class AstrMessageEvent:
            pass
        ev_mod.AstrMessageEvent = AstrMessageEvent
    if "astrbot.api.star" not in sys.modules:
        st = types.ModuleType("astrbot.api.star")

        class Star:
            def __init__(self, *a, **k):
                pass
        class Context:
            pass
        st.Star = Star
        st.Context = Context
        sys.modules["astrbot.api.star"] = st
        sys.modules["astrbot.api"].star = st
    elif not hasattr(sys.modules["astrbot.api.star"], "Context"):
        sys.modules["astrbot.api.star"].Context = type("Context", (), {})
    root = os.path.join(os.path.dirname(HERE), "..", "astr-core")
    pkg = "core_pkg"
    if pkg not in sys.modules:
        m = types.ModuleType(pkg)
        m.__path__ = [root]
        sys.modules[pkg] = m

    def _load(name):
        full = pkg + "." + name
        if full in sys.modules:
            return sys.modules[full]
        spec = importlib.util.spec_from_file_location(full, os.path.join(root, name + ".py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
        return mod
    for name in ("pluginlog", "abshared", "core_const", "core_intimate"):
        _load(name)
    return _load("core_guard")


def run_core_dedup():
    """工具回执后 respond 同文不许再发：_SENT 的键必须与 _is_dup_send 读的同一把。"""
    og = _load_core_guard()
    og.OutputGuard._archive_direct = lambda self, *a, **k: None

    class Tool:
        name = "send_message_to_user"

    class Result:
        isError = False
        content = []

    ev = types.SimpleNamespace(unified_msg_origin="umo-core-A")
    ev.get_extra = lambda k, d=None: []
    ev.set_extra = lambda k, v: None
    g = object.__new__(og.OutputGuard)
    text = "今晚早点睡。"
    args = {"messages": [text]}
    asyncio.run(g.remember_send(ev, Tool(), args))
    asyncio.run(g.tool_respond(ev, Tool(), args, Result()))
    rec = og._SENT.get(og._sess_key(ev))
    if not rec:
        return False
    # 用 _SENT 里真正存下的文本再走一次去重判定——这条才证明两处键是同一把
    return bool(og._is_dup_send(ev, "\n".join(rec[0])))


def run_new_guards():
    """本批新增回归：预留释放、无预约双失败、真实配额表和提醒UMO/认领。"""
    out = {}
    old_mono = comp.mono_window_blocked
    old_detect = comp.is_monologue
    comp.is_monologue = lambda text: True
    comp.mono_window_blocked = lambda hist, mono: True
    try:
        host = Host()
        ok = asyncio.run(comp.ComposeMixin._send(host, "测试", "band", {"stress": 1.0}))
        out["mono_release"] = (ok is False and host.releases == [("2026-11-27", "day")])
    finally:
        comp.mono_window_blocked = old_mono
        comp.is_monologue = old_detect

    class FailHost(Host):
        async def _send_via_napcat(self, text, umo=""):
            return None, "down"

    class FailCtx:
        async def send_message(self, umo, chain):
            raise RuntimeError("down too")

    host = FailHost()
    host.context = FailCtx()
    ok = asyncio.run(comp.ComposeMixin._send(host, "测试", "reminder", {"stress": 1.0},
                                           respect_quota=False))
    out["no_reserved_failure"] = (ok is False and host.releases == [None])

    store_mod = MODS.pulse_store
    tmp = tempfile.mkdtemp(prefix="pulse-send-guard-")
    try:
        store_mod.DB_PATH = os.path.join(tmp, "pulse.db")
        store = store_mod.StoreMixin()
        store._umo_private = "umo-A"
        # vNext schema: pulse_state 含 proactive_batch 且 pulse_unknown 表可写可查
        try:
            store._init_db()
            _st0 = store._load() or {}
            store.save_fields(_st0, proactive_batch='[["2026-11-27T12:00:00", "测试"]]')
            _st1 = store._load() or {}
            _rid_u = store._add_unknown("band", "umo-A", "测试", "napcat")
            _ul = store._list_unknown()
            out["vnext_schema_ok"] = (
                "测试" in str(_st1.get("proactive_batch") or "")
                and bool(_rid_u) and len(_ul) == 1)
        except Exception as e:  # noqa: BLE001
            out["vnext_schema_ok"] = False
            print("SCHEMA_FAIL", type(e).__name__, str(e)[:80])
        first = store._reserve_quota("day", 1)
        second = store._reserve_quota("day", 1)
        store._release_quota(first)
        third = store._reserve_quota("day", 1)
        out["quota_date_cap_release"] = bool(first and second is None and third)
        # 跨日隔离：次日同 win 的 n 必须重新从 0 起算，不能继承昨天的累计
        _old_now = store_mod._now
        try:
            store_mod._now = lambda: datetime(2026, 11, 28, 12, 0,
                                              tzinfo=timezone(timedelta(hours=8)))
            next_day = store._reserve_quota("day", 1)
            out["quota_next_day"] = bool(next_day) and next_day[0] == "2026-11-28"
        finally:
            store_mod._now = _old_now
        due = datetime(2020, 1, 1, 0, 0, tzinfo=timezone(timedelta(hours=8)))
        store._add_reminder(due, "测试提醒", umo="umo-A")
        claimed = store._due_reminders()
        claimed_again = store._due_reminders()
        out["reminder_umo_claim"] = (len(claimed) == 1 and claimed[0][2] == "umo-A" and claimed_again == [])
        if claimed:
            store._release_reminder(claimed[0][0], claimed[0][3])
            retry = store._due_reminders()
            if retry:
                store._done_reminder(retry[0][0], retry[0][3])
            done = store._due_reminders()
            out["reminder_retry_done"] = (len(retry) == 1 and done == [])
        else:
            out["reminder_retry_done"] = False
        # 旧代次晚回：拿过期 token 结算不得改新认领者的状态(随机 token + 强制回传)
        store._add_reminder(due, "旧代次", umo="umo-A")
        c1 = store._due_reminders()
        out["reminder_stale_token_rejected"] = False
        if c1:
            rid_t = c1[0][0]
            with store._conn() as c:
                c.execute("UPDATE pulse_reminders SET claimed_at=? WHERE id=?",
                          ((store_mod._now() - timedelta(seconds=900)).isoformat(timespec="seconds"), rid_t))
            c2 = store._due_reminders()          # 超时回收后重新认领
            if c2:
                stale = c1[0][3]
                released = store._release_reminder(rid_t, stale)
                still = store._due_reminders() == []   # 新认领还在,不能被旧 token 退回
                returnless = store._release_reminder(rid_t, None)
                out["reminder_stale_token_rejected"] = (released is False and still
                                                        and returnless is False)
        # 过闸判为不发：落 suppressed 终态，下一拍不再取
        store._add_reminder(due, "闸判不发", umo="umo-A")
        s1 = store._due_reminders()
        out["reminder_suppressed_terminal"] = False
        if s1:
            _ok_sup = store._suppress_reminder(s1[0][0], s1[0][3])
            out["reminder_suppressed_terminal"] = bool(_ok_sup) and store._due_reminders() == []
        # 认领后崩溃：sending 挂着不动，claimed_at 超十分钟必须能回收再发
        due2 = datetime(2020, 1, 1, 0, 0, tzinfo=timezone(timedelta(hours=8)))
        store._add_reminder(due2, "崩溃回收", umo="umo-A")
        got2 = store._due_reminders()
        out["reminder_claim_timeout"] = False
        if got2:
            rid2 = got2[0][0]
            stale_at = (store_mod._now() - timedelta(seconds=900)).isoformat(timespec="seconds")
            with store._conn() as c:
                c.execute("UPDATE pulse_reminders SET claimed_at=? WHERE id=?", (stale_at, rid2))
            again = store._due_reminders()
            out["reminder_claim_timeout"] = bool(again and again[0][0] == rid2)
        # 结果不明：挂 uncertain，不再出现在待发队列(不自动重放)
        store._add_reminder(due2, "结果不明", umo="umo-A")
        got3 = store._due_reminders()
        out["reminder_unknown_no_retry"] = False
        if got3:
            rid3 = got3[0][0]
            store._mark_reminder_unknown(rid3, got3[0][3])
            out["reminder_unknown_no_retry"] = store._due_reminders() == []
        # NapCat 结果不明：只发一次、不退预约、返回值走第三态
        class UnknownHost(Host):
            async def _send_via_napcat(self, text, umo=""):
                self.sends.append(text)
                return None, "unknown:timeout"

        host_u = UnknownHost()
        host_u.context = None
        ok_u = asyncio.run(comp.ComposeMixin._send(host_u, "测试", "band", {"stress": 1.0}))
        out["unknown_no_release"] = (ok_u is comp.SEND_UNKNOWN and host_u.releases == []
                                     and len(host_u.sends) == 1)
        out["unknown_recorded_once"] = (len(host_u.unknowns) == 1
                                        and host_u.unknowns[0].get("reason") == "band"
                                        and host_u.unknowns[0].get("channel") == "napcat"
                                        and host_u.unknowns[0].get("reserved") == ("2026-11-27", "day"))
        # NapCat 明确失败、context 回落成功：补档走共享 archive_direct，receipt 留空
        class FallbackHost(Host):
            async def _send_via_napcat(self, text, umo=""):
                return None, "down"

        class OkCtx:
            async def send_message(self, umo, chain):
                return None

        ARCH.clear()
        _ab_mod = sys.modules["pulse_beat_pkg.abshared"]
        _old_norm = getattr(_ab_mod._pack_box(), "outgoing_normalizer", None)
        _ab_mod.register_outgoing_normalizer(lambda t: (t, []))
        try:
            host_fb = FallbackHost()
            host_fb.context = OkCtx()
            ok_fb = asyncio.run(comp.ComposeMixin._send(host_fb, "测试", "band", {"stress": 1.0},
                                                        respect_quota=False))
        finally:
            _ab_mod.register_outgoing_normalizer(_old_norm)
        out["fallback_archive_direct"] = (
            ok_fb is comp.SEND_OK and len(ARCH) == 1
            and ARCH[0][0][:3] == ("私聊:771126903", "assistant", "测试")
            and ARCH[0][1].get("receipt") == ""
            and ARCH[0][1].get("src") == "ab-pulse-fallback")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    out["core_tool_then_respond_dedup"] = run_core_dedup()
    return out


def main():
    _patch()
    ok_a, n_a, metas_a = run_case(False)
    ok_b, n_b, _ = run_case(True)
    _, _, metas_d = run_case(False, boost=0.42)
    b1, b2, n_c, calls = run_boot_case(True)
    print("case A 记账正常: return=%s sends=%d" % (ok_a, n_a))
    print("case B 记账抛错: return=%s sends=%d" % (ok_b, n_b))
    print("case D boost 观测: meta.boost=%s（期望 0.42）" % (metas_d[0].get("boost") if metas_d else None))
    print("case C 报平安两拍: 第一拍=%s 第二拍=%s sends=%d provider调用=%d" % (b1, b2, n_c, calls))
    guards = run_new_guards()
    print("case E 新增闸回归: " + str(guards))
    bad = []
    if not (b2 is False and n_c == 1 and calls == 1):
        bad.append("C 第二拍又发了（进程内标记没生效）：sends=%d provider=%d" % (n_c, calls))
    if not (ok_a and n_a == 1):
        bad.append("A 记账正常却判失败或发送次数不为 1")
    if not (ok_b and n_b == 1):
        bad.append("B 已发出却 return=False（旧实现的刷屏根因）或发送次数不为 1")
    if not (metas_d and metas_d[0].get("boost") == 0.42):
        bad.append("D sent 行的 meta 没带 boost（增益不可观测）")
    for name, passed in guards.items():
        if not passed:
            bad.append("E 新增回归失败：" + name)
    if bad:
        print("FAIL: " + "；".join(bad))
        return 1
    print("PASS: 发送与记账已解耦，记账失败不改判返回值")
    return 0


if __name__ == "__main__":
    sys.exit(main())
