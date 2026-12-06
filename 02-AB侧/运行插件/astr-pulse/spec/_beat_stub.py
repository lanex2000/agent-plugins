# _beat_stub.py —— 让离线夹具跑到 _beat 的桩(vNext 独立版，不依赖 sim.py/pulse_const)
# 做什么:把 EngineMixin._beat 的外界依赖换成内存记录器与假时钟，离线端到端运行每拍决策链
# 入口:python3 spec/_beat_stub.py；from _beat_stub import BeatStub, make_state
# 判据:python3 spec/_beat_stub.py 退出码 0，输出含 "beats=1" 与一次 _save 记录
# 变更:2026-12-02(Gemini 4 Neon): 内联 astrbot 桩与假时钟移除 sim.py 依赖，切换导入至 pulse_drives/pulse_rules
# 踩过:假时钟必须带 +08:00 时区，否则与 _parse 的 aware datetime 相减抛 TypeError
import asyncio
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
PKG = "pulse_beat_pkg"
TZ = timezone(timedelta(hours=8))

CLOCK = {"now": datetime(2026, 11, 27, 14, 0, 0)}


def _stub_astrbot():
    """最小 astrbot 桩（仅够脉冲各模块导入，无外部依赖）。"""
    if "astrbot.api" in sys.modules:
        return
    noop = lambda *a, **k: None
    ast = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    api.logger = types.SimpleNamespace(info=noop, warning=noop, error=noop, debug=noop)
    ev = types.ModuleType("astrbot.api.event")

    class MessageChain:
        def __init__(self, chain=None):
            self.chain = list(chain or [])

    class AstrMessageEvent:
        pass

    class _Filter:
        class EventMessageType:
            ALL = "all"

        def __getattr__(self, name):
            def _dec(*a, **k):
                return lambda fn: fn
            return _dec

    ev.MessageChain = MessageChain
    ev.AstrMessageEvent = AstrMessageEvent
    ev.filter = _Filter()

    comp = types.ModuleType("astrbot.api.message_components")

    class Plain:
        type = "plain"

        def __init__(self, text=""):
            self.text = text

    comp.Plain = Plain

    st = types.ModuleType("astrbot.api.star")

    class Star:
        def __init__(self, context=None, config=None):
            self.context = context
            self.config = config

    class Context:
        pass

    st.Star = Star
    st.Context = Context

    ast.api = api
    api.event = ev
    api.message_components = comp
    api.star = st
    sys.modules.update({
        "astrbot": ast,
        "astrbot.api": api,
        "astrbot.api.event": ev,
        "astrbot.api.message_components": comp,
        "astrbot.api.star": st,
    })


SIM = types.SimpleNamespace(CLOCK=CLOCK, _stub_astrbot=_stub_astrbot)


def fake_now():
    """假时钟带 +08:00：与 _parse 返回的 aware datetime 对齐。"""
    return CLOCK["now"].replace(tzinfo=TZ)


def load_modules():
    """把 _beat 需要的模块装进同一个假包（相对 import 才成立）。"""
    _stub_astrbot()
    if PKG not in sys.modules:
        pkg = types.ModuleType(PKG)
        pkg.__path__ = [PLUG]
        sys.modules[PKG] = pkg
        plog = types.ModuleType(PKG + ".pluginlog")
        noop = lambda *a, **k: None
        plog.exc = plog.info = plog.warn = plog.error = noop
        sys.modules[PKG + ".pluginlog"] = plog

    def _load(name):
        full = PKG + "." + name
        if full in sys.modules:
            return sys.modules[full]
        spec = importlib.util.spec_from_file_location(full, os.path.join(PLUG, name + ".py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
        return mod

    order = (
        "pulse_drives", "pulse_rules", "pulse_text_guards", "pulse_text",
        "pulse_tables", "pulse_tick", "pulse_arbiter", "pulse_store",
        "pulse_compose", "pulse_beat", "pulse_engine",
    )
    mods = {}
    for name in order:
        mods[name] = _load(name)
    for m in mods.values():
        if hasattr(m, "_now"):
            m._now = fake_now
    return types.SimpleNamespace(**mods)


MODS = load_modules()
eng, comp, store = MODS.pulse_engine, MODS.pulse_compose, MODS.pulse_store
drives_mod, rules_mod = MODS.pulse_drives, MODS.pulse_rules

for _m in vars(MODS).values():
    if hasattr(_m, "probe_transport"):
        _m.probe_transport = lambda: True


def _dt(**kw):
    return CLOCK["now"] + timedelta(**kw)


def make_state(drives=None, **fields):
    """造一份能过 _beat 前几道门的库快照。"""
    base = {}
    for k, v in drives_mod.DEFAULTS.items():
        base[k] = float(v["base"]) if isinstance(v, dict) else float(v)
    base.update(drives or {})
    now = CLOCK["now"]
    st = {
        "enabled": 1,
        "drives": json.dumps(base, ensure_ascii=False),
        "last_tick": (_dt(minutes=-5)).strftime("%Y-%m-%d %H:%M:%S"),
        "last_user_msg": (_dt(hours=-3)).strftime("%Y-%m-%d %H:%M:%S"),
        "last_send": "",
        "last_proactive_at": "",
        "last_proactive_text": "",
        "last_proactive_replied": -1,
        "proactive_batch": "[]",
        "sent_day": "",
        "over_n": 0,
        "veto_streak": 0,
        "noreply": 0,
        "boot_run_id": getattr(eng, "_RUN_ID", ""),
        "stage": drives_mod.STAGE_DEFAULT,
        "stage_day": now.strftime("%Y-%m-%d"),
    }
    st.update(fields)
    return st


class Harness(store.StoreMixin, eng.EngineMixin, comp.ComposeMixin):
    """最小宿主：只给 _beat 要的字段与 I/O 桩。"""

    def __init__(self, stub, state):
        self._stub = stub
        self.store = dict(state)
        self._umo_private = "私聊:h14"
        self._umo_group = None
        self._peak_state = {}
        self._last_over = None
        self._over_pending = {}
        self._quota_floor = False
        self._last_reason_src = ""
        self._last_thr_all = []
        self._last_tier = "daily"
        self._last_line = ""
        self._td_log = None
        self._skip_log_at = None
        self._skip_log_key = ""
        self._pos_pending = None
        self._burst_task = None
        self._terminated = False
        self._last_worth_net_skip = False
        self._last_sent_text = ""

    def _load(self):
        self._stub.loads += 1
        return dict(self.store)

    def _save(self, **fields):
        self._stub.saves.append(dict(fields))
        self.store.update(fields)

    def save_fields(self, st, **kv):
        self._stub.saves.append(dict(kv))
        st.update(kv)
        self.store.update(kv)

    def _save_if_changed(self, **kv):
        self._stub.saves.append(dict(kv))
        self.store.update(kv)

    async def _send(self, text, reason, drives, respect_quota=True, force=False, **kw):
        self._stub.sends.append({
            "text": text, "reason": reason,
            "respect_quota": respect_quota,
            "force": bool(force),
            "tier": self._last_tier, "line": self._last_line,
        })
        return self._stub.send_ok

    def _log(self, kind, drives, why, extra=None):
        self._stub.effects.append({"effect": "log", "kind": kind, "why": why})

    def _log_peaks(self, drives):
        self._stub.effects.append({"effect": "peaks", "count": 1})

    def _write_memory(self, group, text):
        self._stub.effects.append({"effect": "memory", "group": group, "text": text})

    def _snapshot(self, *a, **k):
        self._stub.effects.append({"effect": "snapshot"})

    def _due_reminders(self):
        return list(self._stub.reminders)

    def _done_reminder(self, rid, token=""):
        self._stub.effects.append({"effect": "reminder_done", "id": rid})

    async def _scan_reminder(self, text, umo=""):
        self._stub.effects.append({"effect": "scan_reminder"})

    async def _call_llm(self, system_prompt, user_prompt, max_tokens=200):
        self._stub.gen_calls.append({"max_tokens": max_tokens})
        return self._stub.next_text, ""

    async def _worth_saying(self, reason, drives, quiet_hours, st):
        self._stub.worth_calls.append({"reason": reason})
        return True

    async def _compose(self, reason, drives, quiet_hours, over=None):
        self._stub.compose_calls.append({"reason": reason, "over": over})
        return self._stub.next_text


class BeatStub:
    """上下文管理器：把 asyncio.sleep 关掉，持有记录器，按拍跑 _beat。"""

    def __init__(self, state=None, *, seed=7, send_ok=True, next_text="嗯，我在。", reminders=None):
        self.state = state if state is not None else make_state()
        self.seed = seed
        self.send_ok = send_ok
        self.next_text = next_text
        self.reminders = reminders or []
        self.reset()

    def reset(self):
        self.beats = 0
        self.loads = 0
        self.saves = []
        self.sends = []
        self.effects = []
        self.gen_calls = []
        self.worth_calls = []
        self.compose_calls = []
        self.tiers = []
        self.overs = []
        self.harness = Harness(self, self.state)

    async def _beat_once(self, force=False):
        await self.harness._beat(force=force)
        self.beats += 1
        self.tiers.append(self.harness._last_tier)
        self.overs.append((self.harness._last_over or {}).get("act") or "")

    def run_beats(self, n=1, force=False, step_s=610):
        import random as _r
        _r.seed(self.seed)
        for _ in range(n):
            asyncio.run(self._beat_once(force=force))
            CLOCK["now"] = CLOCK["now"] + timedelta(seconds=step_s)
        return self

    def summary(self):
        return {"beats": self.beats, "sends": len(self.sends), "saves": len(self.saves),
                "tiers": list(self.tiers), "acts": list(self.overs)}

    def __enter__(self):
        self._orig_sleep = asyncio.sleep

        async def _nosleep(*a, **k):
            return None
        asyncio.sleep = _nosleep
        return self

    def __exit__(self, *exc):
        asyncio.sleep = self._orig_sleep
        return False


if __name__ == "__main__":
    with BeatStub(make_state()) as stub:
        stub.run_beats(1)
        print("[自检] beats=%d sends=%d saves=%d" % (stub.beats, len(stub.sends), len(stub.saves)))
        if stub.saves:
            print("[自检] 首次 _save 字段：", sorted(stub.saves[0].keys()))
        print("[自检] tiers=%s acts=%s" % (stub.tiers, stub.overs))
    raise SystemExit(0 if stub.beats == 1 else 1)
