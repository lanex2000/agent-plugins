# test-pulse-vnext.py —— astr-pulse vNext 全量核心契约回归套件
# 做什么:验证 16 维驱动与指令真源、parse_reminder_time 全边界、proactive_batch 3条/8h与首轮消费、cap=0/dawn 配额、免配额分账、断网安静跳拍、老库兼容与 /pulse ack
# 入口:python3 astr-pulse/spec/test-pulse-vnext.py
# 判据:全部用例 PASS 且退出码 0；不在当前目录留下临时文件
# 变更:2026-12-02(Gemini 4 Neon): 新建 vNext 全量核心契约测试套件
# 变更:2026-12-02(Gemini 4 Neon): 补齐三路场景共识 4 项回归(亲密停注/深夜降温/act_pos+起手字/主动收力/接茬相对时间/断联标记落盘清除)
# 踩过:测试隔离 DB_PATH 须放 tempfile.TemporaryDirectory 并在 finally 还原模块级 _now 与 DB_PATH
import asyncio
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import _beat_stub as bs  # noqa: E402

TZ = timezone(timedelta(hours=8))
FAILS = []


def check(name, cond, detail=""):
    print("  [%s] %s%s" % ("PASS" if cond else "FAIL", name, ("：" + detail) if detail else ""))
    if not cond:
        FAILS.append(name)


def _load_mod(name):
    full = bs.PKG + "." + name
    if full in sys.modules:
        return sys.modules[full]
    spec = importlib.util.spec_from_file_location(full, os.path.join(PLUG, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[full] = mod
    spec.loader.exec_module(mod)
    return mod


def case_drives_and_reasons():
    print("[CASE 1] 16 维驱动演化与指令真源")
    dr = bs.MODS.pulse_drives
    tk = bs.MODS.pulse_tick
    pt = bs.MODS.pulse_text
    check("DEFAULTS 严格 16 维", len(dr.DEFAULTS) == 16, str(len(dr.DEFAULTS)))
    check("DRIVE_TABLE 与 DEFAULTS 键集合一致", set(tk.DRIVE_TABLE) == set(dr.DEFAULTS))
    check("AFTERMATH 13 项完整保留", len(dr.AFTERMATH) == 13, str(len(dr.AFTERMATH)))
    check("REASON_TEXT[curious] 已修正",
          dr.REASON_TEXT["curious"] == "你突然冒出个念头，想听听大人对某件小事的看法",
          dr.REASON_TEXT["curious"])
    check("REASON_STANCE[over_joy] 已修正且无感叹号建议",
          dr.REASON_STANCE["over_joy"] == "直接分享让她乐的那件事，节奏快、句子短，把高兴落在字句里，不用感叹号",
          dr.REASON_STANCE["over_joy"])
    base = {k: float(v["base"]) for k, v in dr.DEFAULTS.items()}
    nxt = tk.tick_table(base, quiet_hours=4.0, dt_hours=1.0 / 12.0, quiet_raw=4.0)
    check("tick_table 保持 16 维且全部在 [0, 100]",
          set(nxt) == set(base) and all(0.0 <= float(v) <= 100.0 for v in nxt.values()))
    bal = tk.balance_table(nxt, 1.0 / 12.0)
    check("balance_table 保持 16 维", set(bal) == set(base))
    lim, pend = tk.limit_step(base, {**base, "joy": base["joy"] + 25.0}, {})
    check("limit_step 限幅 ±10 且余量入 pending",
          abs((lim["joy"] - base["joy"]) - 10.0) < 1e-4 and pend.get("joy", 0) > 10.0,
          f"delta={lim['joy'] - base['joy']}, pend={pend}")
    tier, _hint, until_s, changed = pt._mood_sticky(base, {})
    check("五档心情粘滞初始判档", tier in pt.MOOD_TIERS and changed is True and bool(until_s))
    tier2, _, _, changed2 = pt._mood_sticky(
        {**base, "joy": 90.0}, {"mood_tier": tier, "mood_hint": _hint, "mood_until": until_s}
    )
    check("10 分钟内不换档", tier2 == tier and changed2 is False)


def case_parse_reminder_time():
    print("[CASE 2] parse_reminder_time 全边界")
    fn = bs.store.parse_reminder_time
    now = datetime(2026, 12, 2, 10, 0, 0, tzinfo=TZ)

    # 1. 凌晨六点叫我 → 次日 06:00（6..11不加12，因 06:00 <= 10:00 顺延一天）
    d1 = fn("凌晨六点叫我", now)
    check("凌晨六点叫我 → 2026-12-03 06:00",
          d1 == datetime(2026, 12, 3, 6, 0, tzinfo=TZ), str(d1))

    # 2. 明天凌晨12点叫我 → 明天 00:00（_day_off=1 时不额外加一天）
    # 注意：12月2日10:00 说「明天凌晨12点叫我」，12月3日00:00 > 12月2日10:00
    d2 = fn("明天凌晨12点叫我", now)
    check("明天凌晨12点叫我 → 2026-12-03 00:00",
          d2 == datetime(2026, 12, 3, 0, 0, tzinfo=TZ), str(d2))

    # 3. 明天8点一起吃饭，记得提醒我 → 不把「一」吞成分钟
    d3 = fn("明天8点一起吃饭，记得提醒我", now)
    check("明天8点一起吃饭，记得提醒我 → 2026-12-03 08:00",
          d3 == datetime(2026, 12, 3, 8, 0, tzinfo=TZ), str(d3))

    # 4. 十四点提醒我开会 → 14:00
    d4 = fn("十四点提醒我开会", now)
    check("十四点提醒我开会 → 2026-12-02 14:00",
          d4 == datetime(2026, 12, 2, 14, 0, tzinfo=TZ), str(d4))

    # 5. 二十三点半提醒我睡觉 → 23:30
    d5 = fn("二十三点半提醒我睡觉", now)
    check("二十三点半提醒我睡觉 → 2026-12-02 23:30",
          d5 == datetime(2026, 12, 2, 23, 30, tzinfo=TZ), str(d5))

    # 6. 8点一刻提醒我 → 次日 08:15
    d6 = fn("8点一刻提醒我", now)
    check("8点一刻提醒我 → 2026-12-03 08:15",
          d6 == datetime(2026, 12, 3, 8, 15, tzinfo=TZ), str(d6))

    # 7. 8点零5分提醒我 → 次日 08:05
    d7 = fn("8点零5分提醒我", now)
    check("8点零5分提醒我 → 2026-12-03 08:05",
          d7 == datetime(2026, 12, 3, 8, 5, tzinfo=TZ), str(d7))

    # 8. 无提醒意图陈述句返回 None
    d8 = fn("我记得昨天8点吃过饭", now)
    check("无提醒意图陈述句返回 None", d8 is None, str(d8))


def case_proactive_batch_and_recall():
    print("[CASE 3] proactive_batch 3 条/8h、recall 弹出、_on_msg 保留、inject_mood 首轮消费")
    main_mod = _load_mod("main")
    hooks_mod = _load_mod("pulse_hooks")
    ab_mod = sys.modules[bs.PKG + ".abshared"]

    with tempfile.TemporaryDirectory(prefix="pulse-vnext-batch-") as tmp:
        old_db = bs.store.DB_PATH
        old_now = bs.MODS.pulse_text._now
        old_del = getattr(ab_mod, "napcat_delete", None)
        t0 = datetime(2026, 12, 2, 10, 0, 0, tzinfo=TZ)
        cur_t = [t0]

        def _set_now(dt):
            cur_t[0] = dt
            main_mod._now = lambda: cur_t[0]

        try:
            bs.store.DB_PATH = os.path.join(tmp, "pulse.db")
            _set_now(t0)
            ab_mod.napcat_delete = lambda mid: True

            ctx = types.SimpleNamespace(get_using_provider=lambda: None)
            p = main_mod.AstrPulse(ctx, config={"k": "v"})
            check("AstrPulse.__init__ 显式保存 self.config", p.config == {"k": "v"})
            p._umo_private = "onebot:FriendMessage:10001"

            # 写 4 条跨越 >8h 窗口：第 1 条在 9h 前(应裁剪)，后 3 条在 8h 内
            _set_now(t0 - timedelta(hours=9))
            asyncio.run(p._remember("九小时前的旧句"))
            _set_now(t0 - timedelta(hours=3))
            asyncio.run(p._remember("第一条有效消息"))
            _set_now(t0 - timedelta(hours=1))
            asyncio.run(p._remember("第二条有效消息"))
            _set_now(t0 - timedelta(minutes=1))
            asyncio.run(p._remember("第三条有效消息"))
            # 模拟最近一条通过 NapCat 发出，可撤回
            st = p._load()
            p.save_fields(
                st,
                last_msg_id="9001",
                last_msg_at=(t0 - timedelta(minutes=1)).isoformat(timespec="seconds"),
                last_msg_umo="onebot:FriendMessage:10001",
            )

            _set_now(t0)
            st = p._load()
            batch = json.loads(st.get("proactive_batch") or "[]")
            check("proactive_batch 8h 裁剪且最多留 3 条",
                  len(batch) == 3 and [x[1] for x in batch] == ["第一条有效消息", "第二条有效消息", "第三条有效消息"],
                  str(batch))

            # /pulse recall 弹出末条
            ok_r, why_r = asyncio.run(p._recall_last("onebot:FriendMessage:10001"))
            st_after_r = p._load()
            batch_r = json.loads(st_after_r.get("proactive_batch") or "[]")
            check("recall 成功并弹出 proactive_batch 末条",
                  ok_r and [x[1] for x in batch_r] == ["第一条有效消息", "第二条有效消息"],
                  f"ok={ok_r}, why={why_r}, batch={batch_r}")

            # 重新写回第 3 条(在 10 分钟前)测试 _on_msg 与 inject_mood
            _set_now(t0 - timedelta(minutes=10))
            asyncio.run(p._remember("刚发的第三条\n带换行"))
            _set_now(t0)

            ev = types.SimpleNamespace(
                message_str="刚看到你说的话",
                unified_msg_origin="onebot:FriendMessage:10001",
                is_private_chat=lambda: True,
                get_sender_id=lambda: "10001",
                get_self_id=lambda: "99999",
                is_stopped=lambda: False,
                message_obj=types.SimpleNamespace(message_id="m-101", message=[]),
            )
            asyncio.run(p._on_msg(ev))
            st_msg = p._load()
            batch_msg = json.loads(st_msg.get("proactive_batch") or "[]")
            check("_on_msg 保留 proactive_batch 不清且置 last_proactive_replied=1",
                  len(batch_msg) == 3 and int(st_msg.get("last_proactive_replied") or 0) == 1,
                  f"len={len(batch_msg)}, replied={st_msg.get('last_proactive_replied')}")

            # inject_mood 首轮消费：带 〔你刚主动跟她说过〕 前缀且单行无 \n
            _orig_pub = hooks_mod.publish_mood
            hooks_mod.publish_mood = lambda *a, **kw: None
            try:
                req1 = types.SimpleNamespace(prompt="刚看到你说的话", system_prompt="")
                asyncio.run(hooks_mod.inject_mood(p, ev, req1))
            finally:
                hooks_mod.publish_mood = _orig_pub
            recall_lines = [ln for ln in req1.prompt.splitlines() if ln.startswith("〔你刚主动跟她说过〕")]
            check("inject_mood 首轮注入单行〔你刚主动跟她说过〕且含单条相对时间与严禁硬扯尾句",
                  len(recall_lines) == 1
                  and "〔3小时前〕第一条有效消息" in recall_lines[0]
                  and "〔1小时前〕第二条有效消息" in recall_lines[0]
                  and "〔10分钟前〕刚发的第三条 带换行" in recall_lines[0]
                  and recall_lines[0].endswith("（仅当她这句话明显在回应上面某条时才顺着接、别复述原话；只要她聊新话题或只报近况，就完全当没发过，绝不顺嘴带一句）"),
                  repr(recall_lines))

            # 第二轮应已消费退场
            _orig_pub2 = hooks_mod.publish_mood
            hooks_mod.publish_mood = lambda *a, **kw: None
            try:
                req2 = types.SimpleNamespace(prompt="再聊点别的", system_prompt="")
                asyncio.run(hooks_mod.inject_mood(p, ev, req2))
            finally:
                hooks_mod.publish_mood = _orig_pub2
            check("inject_mood 第二轮不再重复注入接茬回忆",
                  "〔你刚主动跟她说过〕" not in req2.prompt and "〔你早些时候主动跟她说过〕" not in req2.prompt)

            # terminate() 清理不因 pulse_archive 删除而报错
            asyncio.run(p.terminate())
            check("terminate() 正常完成", p._terminated is True)
        finally:
            bs.store.DB_PATH = old_db
            main_mod._now = old_now
            ab_mod.napcat_delete = old_del


def case_quota_and_exempt():
    print("[CASE 4] cap=0 / dawn 配额边界与免配额(reminder/boot_notice)分账")
    ab_mod = sys.modules[bs.PKG + ".abshared"]
    with tempfile.TemporaryDirectory(prefix="pulse-vnext-quota-") as tmp:
        old_db = bs.store.DB_PATH
        old_norm = getattr(ab_mod._pack_box(), "outgoing_normalizer", None)
        old_now = bs.comp._now
        try:
            bs.store.DB_PATH = os.path.join(tmp, "pulse.db")
            ab_mod.register_outgoing_normalizer(lambda t: (t, []))
            t_day = datetime(2026, 12, 2, 12, 0, 0, tzinfo=TZ)
            bs.comp._now = lambda: t_day
            bs.store._now = lambda: t_day
            bs.MODS.pulse_beat._now = lambda: t_day
            bs.MODS.pulse_text._now = lambda: t_day

            class H(bs.store.StoreMixin, bs.eng.EngineMixin, bs.comp.ComposeMixin):
                def __init__(self):
                    self._umo_private = "onebot:FriendMessage:10001"
                    self._umo_group = None
                    self._last_tier = "daily"
                    self._last_reason_src = ""
                    self._last_thr_all = []
                    self._last_sent_text = ""
                    self._peak_state = {}
                    self._nap_mode = "ok"
                    self.context = types.SimpleNamespace(send_message=self._ctx_send)
                    self._init_db()

                async def _ctx_send(self, umo, chain):
                    if self._nap_mode == "ctx_timeout":
                        raise asyncio.TimeoutError("timeout")
                    return None

                async def _send_via_napcat(self, text, umo=""):
                    if self._nap_mode == "ok":
                        return 8888, ""
                    if self._nap_mode == "unknown":
                        return None, "unknown:timeout"
                    return None, "down"

            h = H()
            check("_reserve_quota(cap=0) 返回 None", h._reserve_quota("dawn", 0) is None)
            check("_reserve_quota(cap=-1) 返回 None", h._reserve_quota("dawn", -1) is None)
            check("_quota_limits(dawn) 返回 (0, 0)",
                  h._quota_limits({"noreply": 2, "last_proactive_at": t_day.isoformat()}, "dawn") == (0, 0))

            # 先写一条普通主动消息的回执
            st0 = h._load()
            h.save_fields(st0, last_msg_id="7777", last_msg_at=t_day.isoformat(timespec="seconds"),
                          last_msg_umo="onebot:FriendMessage:10001")

            # reminder 走 NapCat 成功：不得覆写 last_msg_id
            h._nap_mode = "ok"
            r1 = asyncio.run(h._send("到点喝水", "reminder", {"stress": 10.0}, respect_quota=False))
            st1 = h._load()
            check("reminder(NapCat成功) 不覆写 last_msg_id/at/umo",
                  r1 is bs.comp.SEND_OK and st1.get("last_msg_id") == "7777",
                  str(st1.get("last_msg_id")))

            # boot_notice 走 context 回落成功：不得清空 last_msg_id
            h._nap_mode = "fallback"
            r2 = asyncio.run(h._send("我回来了", "boot_notice", {"stress": 10.0}, respect_quota=False))
            st2 = h._load()
            check("boot_notice(context回落成功) 不清空 last_msg_id",
                  r2 is bs.comp.SEND_OK and st2.get("last_msg_id") == "7777",
                  str(st2.get("last_msg_id")))

            # reminder 走 NapCat unknown：不重复写入 pulse_unknown
            h._nap_mode = "unknown"
            r3 = asyncio.run(h._send("到点吃药", "reminder", {"stress": 10.0}, respect_quota=False))
            check("reminder(NapCat unknown) 返回 SEND_UNKNOWN 且不挂 pulse_unknown",
                  r3 is bs.comp.SEND_UNKNOWN and h._list_unknown() == [],
                  str(h._list_unknown()))

            # reminder 走 context timeout unknown：同样不重复写入 pulse_unknown
            h._nap_mode = "ctx_timeout"
            r4 = asyncio.run(h._send("到点开会", "reminder", {"stress": 10.0}, respect_quota=False))
            check("reminder(context unknown) 返回 SEND_UNKNOWN 且不挂 pulse_unknown",
                  r4 is bs.comp.SEND_UNKNOWN and h._list_unknown() == [],
                  str(h._list_unknown()))
        finally:
            bs.store.DB_PATH = old_db
            ab_mod.register_outgoing_normalizer(old_norm)
            bs.comp._now = old_now
            bs.store._now = old_now
            bs.MODS.pulse_beat._now = old_now
            bs.MODS.pulse_text._now = old_now


def case_offline_quiet_skip():
    print("[CASE 5] 断网/空回/无 Provider 安静跳拍且不累 veto_streak")
    old_env = bs.comp.env_or_winreg
    try:
        bs.comp.env_or_winreg = lambda *a, **k: ""

        class QuietHost(bs.store.StoreMixin, bs.eng.EngineMixin, bs.comp.ComposeMixin):
            def __init__(self, prov=None):
                self._umo_private = "onebot:FriendMessage:10001"
                self._umo_group = None
                self._last_tier = "daily"
                self._last_over = None
                self._last_worth_net_skip = False
                self._quota_floor = False
                self.context = types.SimpleNamespace(get_using_provider=lambda: prov)
                self.store = bs.make_state(veto_streak=0)

            def _load(self):
                return dict(self.store)

            def save_fields(self, st, **kv):
                st.update(kv)
                self.store.update(kv)
                return True

            def _recent_sent(self, n=5):
                return []

            async def _recent_chat(self, n=6):
                return []

        # 1. 无 Provider
        h_none = QuietHost(prov=None)
        ok1 = asyncio.run(h_none._worth_saying("miss", {"attachment": 30.0}, 2.0, h_none.store))
        txt1 = asyncio.run(h_none._compose("miss", {"attachment": 30.0}, 2.0))
        check("无 Provider 时 _worth_saying 安静跳过且标 net_skip",
              ok1 is False and h_none._last_worth_net_skip is True)
        check("无 Provider 时 _compose 返回空串不拼模板", txt1 == "", repr(txt1))

        # 2. Provider 返回空串
        class EmptyProv:
            async def text_chat(self, **k):
                return types.SimpleNamespace(completion_text="")

        h_empty = QuietHost(prov=EmptyProv())
        ok2 = asyncio.run(h_empty._worth_saying("miss", {"attachment": 30.0}, 2.0, h_empty.store))
        txt2 = asyncio.run(h_empty._compose("miss", {"attachment": 30.0}, 2.0))
        check("空回时 _worth_saying 安静跳过且标 net_skip",
              ok2 is False and h_empty._last_worth_net_skip is True)
        check("空回时 _compose 返回空串", txt2 == "")

        # 3. Provider 抛网络异常
        class NetErrProv:
            async def text_chat(self, **k):
                raise ConnectionError("offline")

        h_err = QuietHost(prov=NetErrProv())
        asyncio.run(h_err._beat_deliver(h_err.store, {"attachment": 30.0}, "miss", None, False, 2.0, None))
        check("断网时 _beat_deliver 安静跳拍且 veto_streak 保持 0",
              int(h_err.store.get("veto_streak") or 0) == 0,
              str(h_err.store.get("veto_streak")))
    finally:
        bs.comp.env_or_winreg = old_env


def case_legacy_db_and_ack():
    print("[CASE 6] 老版 pulse.db（19 废弃列、无 proactive_batch）兼容加载 + 新库 /pulse ack 不崩溃")
    main_mod = _load_mod("main")
    with tempfile.TemporaryDirectory(prefix="pulse-vnext-legacy-") as tmp:
        old_db = bs.store.DB_PATH
        try:
            # 1) 造老版 pulse.db：含 19 个废弃列、无 proactive_batch
            legacy_db = os.path.join(tmp, "legacy.db")
            con = sqlite3.connect(legacy_db)
            con.execute("""CREATE TABLE pulse_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                drives TEXT NOT NULL, enabled INTEGER DEFAULT 1,
                last_tick TEXT, last_user_msg TEXT, last_send TEXT,
                sent_day TEXT, sent_count INTEGER DEFAULT 0, umo TEXT,
                combo_n INTEGER DEFAULT 5, recent_topics TEXT,
                objects TEXT, objects_day TEXT,
                shape_fail_n INTEGER DEFAULT 2, shape_silent_until TEXT, shape_last_at TEXT,
                ask_level INTEGER DEFAULT 1,
                scene_safety_at TEXT, scene_sid TEXT, scene_started_at TEXT,
                scene_last_hit TEXT, scene_flags TEXT,
                deep_hist TEXT,
                send_unknown_at TEXT, send_unknown_umo TEXT, send_unknown_n INTEGER DEFAULT 1,
                boot_unknown_at TEXT, last_snapshot_at TEXT
            )""")
            con.execute(
                "INSERT INTO pulse_state (id, drives, enabled, umo, combo_n) VALUES (1, ?, 1, ?, 9)",
                (json.dumps({"attachment": 25.0}), "onebot:FriendMessage:10001"),
            )
            con.commit()
            con.close()

            bs.store.DB_PATH = legacy_db
            s = bs.store.StoreMixin()
            s._init_db()
            con2 = sqlite3.connect(legacy_db)
            cols = [r[1] for r in con2.execute("PRAGMA table_info(pulse_state)").fetchall()]
            con2.close()
            st = s._load()
            check("老库自动补齐 proactive_batch 且保留旧列不 DROP",
                  "proactive_batch" in cols and "combo_n" in cols and st.get("combo_n") == 9)

            # 2) 新库执行 /pulse ack 不崩溃
            fresh_db = os.path.join(tmp, "fresh.db")
            bs.store.DB_PATH = fresh_db
            ctx = types.SimpleNamespace(get_using_provider=lambda: None)
            p = main_mod.AstrPulse(ctx, config={})
            p._add_unknown("band", "onebot:FriendMessage:10001", "挂账消息", "napcat")
            sent_replies = []

            async def _fake_send(chain):
                sent_replies.append("".join(getattr(c, "text", "") for c in chain.chain))

            ev = types.SimpleNamespace(
                is_private_chat=lambda: True,
                stop_event=lambda: None,
                send=_fake_send,
                unified_msg_origin="onebot:FriendMessage:10001",
            )
            asyncio.run(p.pulse_cmd(ev, "ack"))
            check("新库执行 /pulse ack 正常返回且忽略 1 条挂账",
                  len(sent_replies) == 1 and "已忽略 1 条" in sent_replies[0],
                  repr(sent_replies))
        finally:
            bs.store.DB_PATH = old_db



def case_hooks_scene_consensus():
    print("[CASE 7] pulse_hooks 亲密停注、深夜降温去报时诱导、act_pos/lead1 去重与接话规则")
    hooks_mod = _load_mod("pulse_hooks")
    drives = {k: float(v["base"]) for k, v in bs.MODS.pulse_drives.DEFAULTS.items()}
    old_phase = hooks_mod.intimate_phase
    old_now = hooks_mod._now
    old_clock = hooks_mod.last_time_tell_ts
    old_scene = hooks_mod._scene
    old_pub = hooks_mod.publish_mood
    old_recall = hooks_mod._proactive_recall_note
    old_off = hooks_mod._note_offline
    old_hint = hooks_mod._offline_hint
    try:
        hooks_mod._scene = lambda *a, **k: "屋里"
        hooks_mod.publish_mood = lambda *a, **k: None
        hooks_mod._proactive_recall_note = lambda st: ""
        hooks_mod._note_offline = lambda: None
        hooks_mod._offline_hint = lambda: ""
        hooks_mod.last_time_tell_ts = lambda umo="": 0.0

        def _mk_host(drv=None, hist=None):
            d = dict(drives)
            if drv:
                d.update(drv)
            st = {
                "enabled": 1,
                "drives": json.dumps(d),
                "mood_until": "",
                "last_clock_at": "",
                "last_proactive_text": "",
                "last_proactive_at": "",
                "last_proactive_replied": 0,
            }
            h = types.SimpleNamespace(
                _umo_private="onebot:FriendMessage:10001",
                _reply_shapes={"onebot:FriendMessage:10001": list(hist or [])},
                _recall_consumed_map={},
                _last_reply_asked=False,
                _load=lambda: dict(st),
                _mood_now=lambda dd, ss: ("松快", "心情不错"),
            )
            return h

        ev = types.SimpleNamespace(
            unified_msg_origin="onebot:FriendMessage:10001",
            is_private_chat=lambda: True,
        )

        # 1. 亲密/余韵无节奏问题 -> 零噪声直接 return
        for ph_name in ("intimate", "afterglow"):
            hooks_mod.intimate_phase = lambda u, _p=ph_name: _p
            req = types.SimpleNamespace(prompt="贴近你", system_prompt="")
            asyncio.run(hooks_mod.inject_mood(_mk_host(), ev, req))
            check(f"{ph_name} 无节奏问题时零注入",
                  req.prompt == "贴近你" and "【此刻】" not in req.prompt and "【本轮节奏避让】" not in req.prompt,
                  repr(req.prompt))

        # 2. 亲密态命中双括号连发 & 连 2 轮 ask_end -> 仅注 1 行【本轮节奏避让】
        hooks_mod.intimate_phase = lambda u: "intimate"
        req_n = types.SimpleNamespace(prompt="嗯", system_prompt="")
        hist_n = [
            {"phase": "intimate", "parens": 2, "act_lead": True, "act_pos": "lead", "ask_end": True},
            {"phase": "intimate", "parens": 2, "act_lead": True, "act_pos": "lead", "ask_end": True},
        ]
        asyncio.run(hooks_mod.inject_mood(_mk_host(hist=hist_n), ev, req_n))
        nudge_lines = [ln for ln in req_n.prompt.splitlines() if ln.startswith("【本轮节奏避让】")]
        check("亲密态命中节奏纠偏仅注 1 行【本轮节奏避让】且不含【此刻】",
              len(nudge_lines) == 1 and "【此刻】" not in req_n.prompt and "发问" in nudge_lines[0],
              repr(req_n.prompt))

        # 3. 深夜(02:30) joy=90 -> 跳过「多说两句」，挂深夜降温尾句，且非冷却期不注入报时诱导
        hooks_mod.intimate_phase = lambda u: "off"
        hooks_mod._now = lambda: datetime(2026, 12, 2, 2, 30, 0, tzinfo=TZ)
        req_ln = types.SimpleNamespace(prompt="还没睡", system_prompt="")
        asyncio.run(hooks_mod.inject_mood(_mk_host(drv={"joy": 90.0}), ev, req_ln))
        check("深夜跳过 joy>=80 加速并挂深夜降温句",
              "多说两句，节奏轻一点" not in req_ln.prompt
              and "深夜安静，声线放轻放慢，不端白天精神头" in req_ln.prompt,
              repr(req_ln.prompt))
        check("非冷却期不再注入「最多提一次时间点」诱导",
              "最多提一次" not in req_ln.prompt and "时间：" not in req_ln.prompt,
              repr(req_ln.prompt))
        check("_talk_rule 已切换为情绪优先新口径",
              "接话：只引本轮上下文里有的原话；字面短或含糊时先顺情绪接，不脑补剧情" in req_ln.prompt)

        # 4. scene_shape_on_reply 记录 lead1 + 日常 act_pos(tail) & lead1 连两轮避让
        hooks_mod._now = lambda: datetime(2026, 12, 2, 14, 0, 0, tzinfo=TZ)
        host_rec = _mk_host()
        for txt in ("您先坐下喝口水（放下杯子）", "您别站着了（拉过椅子）"):
            asyncio.run(hooks_mod.scene_shape_on_reply(
                host_rec, ev, types.SimpleNamespace(completion_text=txt)
            ))
        recs = host_rec._reply_shapes["onebot:FriendMessage:10001"]
        check("scene_shape_on_reply 正确记录 lead1 与 act_pos=tail",
              len(recs) == 2 and all(r.get("lead1") == "您" and r.get("act_pos") == "tail" for r in recs),
              repr(recs))
        req_dedup = types.SimpleNamespace(prompt="好", system_prompt="")
        asyncio.run(hooks_mod.inject_mood(host_rec, ev, req_dedup))
        check("日常分支命中 act_pos=tail 与起手字「您」去重轻推",
              "句末" in req_dedup.prompt and "换个起手词，别再用「您」开头" in req_dedup.prompt,
              repr(req_dedup.prompt))
    finally:
        hooks_mod.intimate_phase = old_phase
        hooks_mod._now = old_now
        hooks_mod.last_time_tell_ts = old_clock
        hooks_mod._scene = old_scene
        hooks_mod.publish_mood = old_pub
        hooks_mod._proactive_recall_note = old_recall
        hooks_mod._note_offline = old_off
        hooks_mod._offline_hint = old_hint


def case_compose_scene_consensus():
    print("[CASE 8] pulse_compose 主动收力、接茬相对时间与亲密断联标记原子清盘")
    comp = bs.comp
    old_now = comp._now
    old_env = comp.env_or_winreg
    old_ab_env = os.environ.get("AST_CORE_INTIMATE_STATE")
    try:
        comp.env_or_winreg = lambda *a, **k: ""

        class PromptHost(comp.ComposeMixin):
            def __init__(self, nr=0, seed="", prov=None):
                self._umo = "onebot:FriendMessage:10001"
                self._nr = nr
                self._seed = seed
                self._last_tier = "daily"
                self._last_over = None
                self.context = types.SimpleNamespace(get_using_provider=lambda: prov)

            def _load(self):
                return {}

            def _noreply(self, st):
                return self._nr

            def _memory_seed(self):
                return self._seed

            def _recent_sent(self, n=5):
                return []

            async def _recent_chat(self, n=6):
                return []

        # 1. 白天窗口收窄为 8..18、noreply>=2 极短字条、长静默/无近聊补记忆话头
        comp._now = lambda: datetime(2026, 12, 2, 7, 30, 0, tzinfo=TZ)
        h7 = PromptHost(nr=2, seed="上次聊到想换个新键盘")
        p7 = h7._build_user_prompt("miss", {"attachment": 40.0}, 5.0, {}, [], [("user", "嗯")])
        check("07:30 不带白天对人提示", "白天对人：" not in p7)
        check("noreply>=2 追加极短字条提示",
              "连续没回：前两条都没回，这次只留一句极短的（15字内）、不带问号，像随手留字条。" in p7)
        check("quiet_hours>=4.0 附可选话头参考",
              "可选话头参考（自然顺口再用，不必硬扯）：上次聊到想换个新键盘" in p7)

        comp._now = lambda: datetime(2026, 12, 2, 10, 0, 0, tzinfo=TZ)
        h10 = PromptHost(nr=0, seed="上次聊到想换个新键盘")
        p10 = h10._build_user_prompt("miss", {"attachment": 40.0}, 1.0, {}, [], [("user", "嗯")])
        check("10:00 带新版白天对人提示且不带连续没回/记忆话头",
              "白天对人：自然带上「您」，可只说一个念头，不必每条都带问句，不盘问行踪，允许整句不写物象。" in p10
              and "连续没回：" not in p10
              and "可选话头参考" not in p10)

        # 2. proactive_recall_note 粗粒度相对时间（刚 / 20分钟前 / 5小时前）
        t_ref = datetime(2026, 12, 2, 15, 0, 0, tzinfo=TZ)
        comp._now = lambda: t_ref
        st_rec = {
            "proactive_batch": json.dumps([
                [(t_ref - timedelta(hours=5)).isoformat(timespec="seconds"), "早些时候的事"],
                [(t_ref - timedelta(minutes=20)).isoformat(timespec="seconds"), "二十分钟前的事"],
                [(t_ref - timedelta(minutes=3)).isoformat(timespec="seconds"), "刚发的事"],
            ], ensure_ascii=False)
        }
        note_s = comp.proactive_recall_note(st_rec)
        check("proactive_recall_note 单行且带〔5小时前〕/〔20分钟前〕/〔刚〕",
              "\n" not in note_s
              and note_s.startswith("〔你刚主动跟她说过〕")
              and "〔5小时前〕早些时候的事" in note_s
              and "〔20分钟前〕二十分钟前的事" in note_s
              and "〔刚〕刚发的事" in note_s,
              repr(note_s))

        # 3. AB-P0-2: _compose 不直写 intimate_state.json，仅在 SEND_OK 后经 abshared.consume_intimate_abandoned 消费
        with tempfile.TemporaryDirectory(prefix="pulse-vnext-ab-") as tmp:
            st_file = os.path.join(tmp, "intimate_state.json")
            future_ts = __import__("time").time() + 3600.0
            with open(st_file, "w", encoding="utf-8") as fh:
                json.dump({
                    "abandoned": {
                        "onebot:FriendMessage:10001": future_ts,
                        "onebot:FriendMessage:20002": future_ts,
                    }
                }, fh)
            os.environ["AST_CORE_INTIMATE_STATE"] = st_file

            class OkProv:
                async def text_chat(self, **k):
                    return types.SimpleNamespace(completion_text="您刚才说走就走，连句交代都没留。")

            h_ab = PromptHost(prov=OkProv())
            out_txt = asyncio.run(h_ab._compose("miss", {"attachment": 40.0}, 1.5))
            with open(st_file, encoding="utf-8") as fh:
                disk_obj = json.load(fh)
            check("_compose 不直写 intimate_state.json 且挂起 _abandoned_hint_pending",
                  bool(out_txt)
                  and not hasattr(comp.ComposeMixin, "_clear_intimate_abandoned")
                  and "onebot:FriendMessage:10001" in (disk_obj.get("abandoned") or {})
                  and float(getattr(h_ab, "_abandoned_hint_pending", 0.0)) == future_ts
                  and float(getattr(h_ab, "_abandoned_hint_used", 0.0)) == 0.0,
                  repr((disk_obj, getattr(h_ab, "_abandoned_hint_pending", 0.0))))
    finally:
        comp._now = old_now
        comp.env_or_winreg = old_env
        if old_ab_env is None:
            os.environ.pop("AST_CORE_INTIMATE_STATE", None)
        else:
            os.environ["AST_CORE_INTIMATE_STATE"] = old_ab_env


def main():
    case_drives_and_reasons()
    case_parse_reminder_time()
    case_proactive_batch_and_recall()
    case_quota_and_exempt()
    case_offline_quiet_skip()
    case_legacy_db_and_ack()
    case_hooks_scene_consensus()
    case_compose_scene_consensus()
    print("[%s] test-pulse-vnext 共 %d 项失败" % ("OK" if not FAILS else "FAIL", len(FAILS)))
    if FAILS:
        print("失败项：", FAILS)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
