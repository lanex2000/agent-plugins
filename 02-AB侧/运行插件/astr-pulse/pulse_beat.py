# pulse_beat.py —— pulse 的节拍件:每拍编排(BeatMixin:_beat/心跳/动作选取/发送收尾)
# 做什么:BeatMixin 的每拍编排；演化在 pulse_tick、仲裁在 pulse_arbiter、生成在 pulse_compose、外发在 pulse_send
# 入口:class BeatMixin(_beat 与拍内各闸门方法)
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试 _run_db 串行与提醒取消防重发
# 变更:2026-12-12(Gemini 4 Neon): 异步热路径 DB 读写收口至 _run_db 闭包，外发常量/门禁切至 pulse_send，透传 _over 给 _compose 与 _scene_only_guard
# 变更:2026-12-29: _step_drives 调用 _tick_drives 去掉已删的 quiet_raw 参
# 变更:2026-12-29: _pick_reason 对同一由头做 12h 冷却并对高值驱动软衰减，避免常驻高值反复抢占
# 变更:2026-12-29: 冷却覆盖超限与 band 理由；连发补句接入 _check_draft 全量查重与最近对话主题护栏
# 变更:2027-01-02(P1-5): _beat 每拍经 _run_db 闭包把到期/超时 away_state=away 自动回 home；静默到期置 away_ask_pending 后由 _pick_reason 出一拍 away_check(固定 AWAY_ASK_TEXT、跳过 worth_saying、让出 overdrive、_claim_away_ask 先领后发只问一次)
# 判据:自动回 home 与连聊满3条只走 away_home_fields；询问须 quiet_hours>=MIN_QUIET_HOURS 且经 _beat_allowed_gate/_beat_early_send_gate/_send 配额频控；同一外出 pending 只消费一次
# 踩过:away_home_fields 清空 return_confirmed_at(仅显式回家另写)；away_check 须在 _send 前 claim 防重复问；写库不得绕开 _run_db 闭包
# 变更:2027-01-02: reason_cooldown 日志按 key 每日一条节流(换 key 或换日再记)，不再每拍刷屏
# 踩过:连发补句须透传启动前快照的 tier/reason_src，断网跳拍不累加 veto_streak
import asyncio
from datetime import timedelta
import hashlib
import json
import os
import random
import time


from .abshared import swallow
from .pluginlog import debug, exc, info, warn
from .pulse_arbiter import (
    chat_is_group,
    over_hits_table,
    resolve_table,
    tier_table,
)
from .pulse_breaker import aprobe_transport, beat_gate, breaker_active
from .pulse_compose import SYSTEM_PROMPT
from .pulse_drives import (
    AFTERMATH,
    BACKLOG_BYPASS,
    CLOSE_CLEAR,
    CLOSE_LIGHT,
    FATIGUE_NO_TOUCH,
    FATIGUE_SHORT,
    HOUR_SHIFT_ON,
    NEG_PER_NOREPLY,
    OVERDRIVE_DAILY_CAP,
    PENALTY_DROP,
    STAGE_DEFAULT,
    TASTE_NEED,
    THRESHOLDS,
    URGENCY_BYPASS,
    positive_eval,
)
from .pulse_rules import (
    ASK_DAILY_MAX,
    ASK_DECLINE_MIN,
    ASK_GAP_HOURS,
    ASK_MAX_IN_WINDOW,
    ASK_QUIET_IN_SCENE,
    ASK_QUIET_IN_WINDOW,
    ASK_SULK_ON_REJECT,
    ASK_WINDOW_DAYS,
    ASK_WINDOW_END,
    ASK_WINDOW_GRACE,
    ASK_WINDOW_START,
    AWAY_ASK_TEXT,
    AWAY_AUTO_HOME_CHAT_N,
    AWAY_INVITE_ACTS,
    AWAY_INVITE_KEYS,
    BASE_DT_HOURS,
    BEAT_TIMEOUT_S,
    DAILY_SEND_CAP,
    FLOOR_MIN_GAP_SEC,
    FLOOR_TOPIC_GAP_SEC,
    IGNORE_HOURS,
    LONG_ABSENT_HOURS,
    MIN_QUIET_HOURS,
    PRESENCE_MINUTES,
    SHAPE_SILENT_S,
    SLOT_HOURS,
    SLOT_MAX,
    SOLILOQUY_GAP_MIN,
    TICK_SECONDS,
    WINDOW_QUOTA,
    away_home_fields,
    slot_allow,
)
from .pulse_send import (
    SEND_FAIL,
    SEND_OK,
    SEND_SUPPRESS,
    SEND_UNKNOWN,
    check_send_gates,
    deadline_state,
    send_gap_ok,
)
from .pulse_text import (
    _now,
    _parse,
    _window,
    boost_after,
    taste_peak_counts,
)
from .pulse_text_guards import _debt_step, _scene_only_guard
from .pulse_tick import balance_table, daily_bias, eff_need, limit_step

# === 常量与截止判定 ===
DAY_CAP = DAILY_SEND_CAP


def _deadline_active(ts, now, max_sec):
    """截止时间未到期且未因时钟回拨超前于合理上限。"""
    return deadline_state(ts, now, max_sec) == "active"


def _away_blocks_invite(st, over):
    """外出未确认回家时拦截轻邀约/情爱档动作（状态只看 away_state，不看 away_until 是否到期）。"""
    if str((st or {}).get("away_state") or "home") != "away":
        return False
    if not isinstance(over, dict):
        return False
    _key = str(over.get("key") or "")
    _act = str(over.get("act") or "")
    return (_key in AWAY_INVITE_KEYS) or (_act in AWAY_INVITE_ACTS)


def _ctx_draft_hash(text):
    return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()[:16]


def _ctx_review_enforce(rev):
    return str((rev or {}).get("mode") or "").strip().lower() == "enforce"


class BeatMixin:
    """单拍执行链。"""

    # === 节拍主流程 ===
    async def _beat(self, force=False):
        """单拍整体超时闸：超时落 WARN 并原样抛出 TimeoutError。"""
        _lock = getattr(self, "_beat_lock", None)
        if _lock is None:
            _lock = asyncio.Lock()
            self._beat_lock = _lock
        if _lock.locked():
            warn("beat", where="_beat", action="skip", why="already_running")
            return
        async with _lock:
            try:
                return await asyncio.wait_for(self._beat_impl(force=force), timeout=BEAT_TIMEOUT_S)
            except asyncio.TimeoutError:
                warn("beat", where="_beat", etype="timeout", sec=BEAT_TIMEOUT_S)
                raise

    def _context_ok(self):
        ctx = self.context
        return ctx is not None and callable(getattr(ctx, "send_message", None))

    def _step_drives(self, st, drives, *, min_dt_s=0.0, update_stage=False):
        """统一驱动演化步进（供 _beat_impl 与 _evolve_offline 共用）。"""
        last_msg = _parse(st.get("last_user_msg") or "")
        quiet_hours = max(0.0, (_now() - last_msg).total_seconds() / 3600.0) if last_msg else 99.0
        if update_stage:
            self._stage_update(st)
        dt_hours = self._beat_dt_hours(st)
        if min_dt_s > 0.0 and dt_hours * 3600.0 < min_dt_s:
            return None
        _boost = self._boost_decay(st, dt_hours)
        _bias = daily_bias(_now().strftime("%Y-%m-%d"))
        drives = balance_table(self._apply_aftermath(
            self._tick_drives(drives, min(quiet_hours, 24), dt_hours,
                              boost=_boost, bias=_bias),
            st, dt_hours), dt_hours)
        if int((st or {}).get("noreply") or 0) >= 2 and quiet_hours >= 12.0:
            drives["sulk"] = min(float(drives.get("sulk", 0.0)), 38.0)
            drives["fatigue"] = min(float(drives.get("fatigue", 0.0)), 55.0)
            drives["stress"] = min(float(drives.get("stress", 0.0)), 25.0)
        return drives, quiet_hours, dt_hours

    async def _beat_impl(self, force=False):
        self._last_reason_src = ""
        self._last_thr_all = []
        self._last_tier = "daily"
        self._last_line = ""

        def _load_and_prep():
            _s = self._load()
            if not _s:
                return None
            _day = _now().strftime("%Y-%m-%d")
            if _s.get("over_day") != _day:
                self.save_fields(_s, over_day=_day, over_n=0)
                _s["over_day"] = _day
                _s["over_n"] = 0
            _s = self._reset_decline(_s)
            return self._probe_positive(_s)

        st = await self._run_db(_load_and_prep)
        if not st:
            return
        _probe_ok = await aprobe_transport()
        _ctx_ok = bool(self._context_ok())
        _had_pause = bool(st.get("send_pause_until"))
        _gate, _why = beat_gate(dict(st), _now(), _probe_ok, context_ok=_ctx_ok)
        if _why in ("context_only", "context_only_recovered"):
            _ts_ctx = time.monotonic()
            _last_ctx = getattr(self, "_ctx_fb_log_ts", 0.0)
            if (_ts_ctx - _last_ctx) >= 600.0:
                self._ctx_fb_log_ts = _ts_ctx
                info("probe", action="context_fallback", napcat="down", context="ok")
        if _gate == "skip" and not (force and (_probe_ok or _ctx_ok)):
            _why_gate = "breaker" if breaker_active(st, _now()) else "probe"
            _ts = time.monotonic()
            _last = self._td_log
            if _last is None or _last[0] != _why_gate or (_ts - _last[1]) >= 600.0:
                self._td_log = (_why_gate, _ts)
                info("skip", reason="transport_down", gate=_why_gate, force=bool(force))
            await self._run_db(self._evolve_offline, st)
            return
        if _why in ("breaker_recovered", "context_only_recovered"):
            info("breaker", action="recovered", why="context_ok" if _why == "context_only_recovered" else "probe_ok")
            await self._run_db(self.save_fields, st, send_fail_n=0, send_pause_until="")
        drives = json.loads(st["drives"])
        if await self._beat_preempt(st, drives):
            return
        await self._boot_notice(st, drives)

        def _step_and_penalize():
            _fresh = self._load()
            if isinstance(_fresh, dict):
                st.update(_fresh)
            _base_d = json.loads(st["drives"]) if isinstance(_fresh, dict) and _fresh.get("drives") else drives
            _d1, _qh, _dth = self._step_drives(st, _base_d, update_stage=True)
            _d2 = self._beat_penalize_ignored(st, _d1, _base_d, _dth)
            return _d2, _qh, _dth

        # 关停期 _run_db 返回 None 时直接收拍
        _stepped = await self._run_db(_step_and_penalize)
        if _stepped is None:
            return
        drives, quiet_hours, dt_hours = _stepped

        def _away_timeout_check():
            _s = self._load()
            if not isinstance(_s, dict):
                return None
            if str(_s.get("away_state") or "home") != "away":
                return {}
            _chat3 = int(_s.get("away_chat_n") or 0) >= AWAY_AUTO_HOME_CHAT_N
            _due = not _deadline_active(_s.get("away_until"), _now(), 12 * 3600)
            if not (_chat3 or _due):
                return {}
            _ask = 0 if (_chat3 or str(_s.get("away_ask_at") or "")) else 1
            _fields = away_home_fields(ask_pending=_ask)
            if _chat3:
                _aw_dt = _parse(_s.get("away_until") or "")
                _na_dt = _parse(_s.get("next_allowed") or "")
                _min_until = _now() + timedelta(hours=MIN_QUIET_HOURS)
                if _na_dt and _aw_dt and _min_until < _na_dt <= _aw_dt:
                    _fields["next_allowed"] = _min_until.isoformat(timespec="seconds")
            if not self.save_fields(_s, **_fields):
                warn("store", where="pulse_beat._away_timeout_check", etype="save_failed")
                return None
            info("decide", what="away_auto_home",
                 why=("外出中连聊满 %d 条" % AWAY_AUTO_HOME_CHAT_N) if _chat3 else "away_until 到期/超时",
                 ask_pending=_ask)
            return _fields

        _away_home = await self._run_db(_away_timeout_check)
        if _away_home is None:
            return
        if _away_home:
            st.update(_away_home)
        win = _window()
        if await self._beat_night_gate(st, drives, win, force, quiet_hours):
            return

        _lk = (self._last_over or {}).get("key", "")
        _pend = self._over_pending
        _quiet_ok = quiet_hours >= MIN_QUIET_HOURS
        _over = resolve_table(drives, st, win, last_key=_lk, pending=_pend, umo=self._umo) \
            if _quiet_ok else None
        _ask_need = MIN_QUIET_HOURS
        if 19 <= _now().hour < 24:
            _ask_need = min(_ask_need, ASK_QUIET_IN_WINDOW)
        if _over is None and quiet_hours >= _ask_need:
            _cand = resolve_table(drives, st, win, last_key=_lk, pending=_pend, umo=self._umo)
            if _cand and _cand.get("key") == "over_taste" and quiet_hours >= _ask_need:
                _over = _cand
                debug("[astr-pulse] ask 走放宽门槛（静默 %.2fh）" % quiet_hours)
        _over = self._fatigue_override(drives, _over)
        self._beat_tier_now(st, drives, _over)
        _over = self._beat_taste_gate(st, drives, win, _over, _quiet_ok, _pend, _lk)
        if _over and _away_blocks_invite(st, _over):
            info("gate", rule="away_no_invite", hits=str(_over.get("key") or ""),
                 act=str(_over.get("act") or ""), away_kind=str(st.get("away_kind") or ""),
                 action="drop_over")
            _over = None
        if str((st or {}).get("away_state") or "home") == "away":
            self._last_line = ""
            self._last_tier = "daily"
        if int((st or {}).get("away_ask_pending") or 0) > 0 and str((st or {}).get("away_state") or "home") == "home":
            # 静默到期后先问一次「回来了吗」，本拍让出 overdrive，避免问句与轻邀约撞车
            _over = None
            self._last_over = None
            self._last_line = ""
            self._last_tier = "daily"
        if _over:
            _cooled_ov = await self._run_db(self._recent_reasons, 12.0) or set()
            if _over.get("key") in _cooled_ov:
                self._log_reason_cooldown(_over.get("key"))
                _over = None

        _handled, reason, _mark_over = await self._beat_overdrive(st, drives, _over, force, quiet_hours)
        if _handled:
            return
        if not await self._beat_allowed_gate(st, drives, reason, _over, force, quiet_hours):
            return
        await self._beat_deliver(st, drives, reason, _over, force, quiet_hours, _mark_over)

    # === 离线演化与闸门 ===
    def _evolve_offline(self, st):
        """断网期本地演化：只推 tick 与 last_tick，不发消息、不调模型。"""
        try:
            drives = json.loads(st["drives"])
            stepped = self._step_drives(st, drives, min_dt_s=60.0, update_stage=False)
            if stepped is None:
                return
            drives, _, _ = stepped
            self.save_fields(st, drives=json.dumps(drives),
                             last_tick=_now().isoformat(timespec="seconds"))
        except Exception as e:  # noqa: BLE001
            exc("pulse_beat._evolve_offline", e)

    def _beat_penalize_ignored(self, st, drives, _prev_drives, dt_hours=None):
        """上次那条没人接的罚：白天/夜晚/凌晨三档，罚完落盘并返回改过的 drives。"""
        at = _parse(st.get("last_proactive_at") or "")
        if (st.get("last_proactive_text")
                and st.get("last_proactive_replied") == 0
                and at and (_now() - at).total_seconds() > IGNORE_HOURS * 3600):
            win = _window(at.hour) if at else _window()
            n_nr = min(3, self._noreply(st) + 1)
            drives["attachment"] = self._clamp(drives["attachment"] + 4.0)
            drives["stress"] = self._clamp(drives["stress"] + 5.0)
            _pen = {}
            if win == "day":
                drives["sulk"] = self._clamp(drives.get("sulk", 10.0) + NEG_PER_NOREPLY * n_nr)
                _, _pen = self._joy_pen(st, drives, 6.0, "主动消息被晾（白天·未接 %d 次）" % n_nr)
                drives["trust"] = self._clamp(drives.get("trust", 55.0) - 1.5 * n_nr)
            elif win == "night":
                drives["sulk"] = self._clamp(drives.get("sulk", 10.0) + 4.0)
                _, _pen = self._joy_pen(st, drives, 3.0, "主动消息被晾（夜晚·未接 %d 次）" % n_nr)
            if win == "dawn":
                drives["missing"] = self._clamp(drives.get("missing", 18.0) + 5.0)
            _extra = {}
            _ask_dt = _parse(st.get("last_ask_at") or "")
            _rej_dt = _parse(st.get("last_ask_rejected_at") or "")
            if (_ask_dt and at and abs((_ask_dt - at).total_seconds()) <= 5.0
                    and not (_rej_dt and _rej_dt >= _ask_dt)):
                drives["sulk"] = self._clamp(drives.get("sulk", 10.0) + ASK_SULK_ON_REJECT)
                _dn = int(st.get("decline_n") or 0) + 1
                _extra = {
                    "last_ask_rejected_at": _now().isoformat(timespec="seconds"),
                    "ask_decline_until": (_now() + timedelta(minutes=ASK_DECLINE_MIN)).isoformat(timespec="seconds"),
                    "decline_n": _dn,
                }
                if _dn >= 3:
                    _extra["decline_silent_until"] = (
                        _now() + timedelta(seconds=SHAPE_SILENT_S)
                    ).isoformat(timespec="seconds")
                info("[astr-pulse] 索求被拒：委屈 +%.0f，冷却 %d 分钟，连拒 %d 次%s"
                            % (ASK_SULK_ON_REJECT, ASK_DECLINE_MIN, _dn,
                               "（静默 %d 秒）" % SHAPE_SILENT_S if _dn >= 3 else ""))
            drives = balance_table(drives, dt_hours)
            drives, _spend = self._settle_step(drives, _prev_drives, st)
            self.save_fields(st, drives=json.dumps(drives), step_pending=json.dumps(_spend),
                             last_tick=_now().isoformat(timespec="seconds"),
                             last_proactive_replied=-1,
                             noreply=n_nr, **_extra, **_pen)
            info(f"[astr-pulse] 上次那条没人接（第 {n_nr} 次，{win}），情绪按 {win} 规则走")
        else:
            drives, _spend = self._settle_step(drives, _prev_drives, st)
            self.save_fields(st, drives=json.dumps(drives), step_pending=json.dumps(_spend),
                             last_tick=_now().isoformat(timespec="seconds"))
        try:
            self._log_peaks(drives)
        except Exception as e:  # noqa: BLE001
            exc("pulse_engine._log_peaks", e)
        return drives

    async def _beat_preempt(self, st, drives):
        """到点提醒优先于一切：四态分别结算；取消时先标 uncertain 防 600s stale 重发。"""
        # 关停期 _run_db 返回 None 时跳过提醒抢占
        due_rows = await self._run_db(self._due_reminders)
        if not due_rows:
            return False
        for _rid, _txt, _umo, _tok in due_rows:
            self._last_reason_src = "reminder"
            _send_t0 = _now().isoformat(timespec="seconds")
            _txt_hash = hashlib.sha256(str(_txt or "").encode("utf-8")).hexdigest()[:16]
            try:
                _res = await self._send(_txt, "reminder", drives, respect_quota=False, umo=_umo)
            except asyncio.CancelledError:
                def _settle_cancel():
                    _sent_maybe = False
                    try:
                        with self._conn() as c:
                            rows = c.execute(
                                "SELECT meta FROM pulse_log WHERE kind='decision' AND ts >= ? ORDER BY id DESC LIMIT 20",
                                (_send_t0,),
                            ).fetchall()
                        for (_raw_meta,) in rows:
                            try:
                                _m = json.loads(_raw_meta or "{}")
                            except ValueError:
                                continue
                            if (
                                _m.get("reason") == "reminder"
                                and _m.get("text_hash") == _txt_hash
                                and _m.get("gate") in ("unknown", "ok")
                            ):
                                _sent_maybe = True
                                break
                    except Exception:  # noqa: BLE001
                        _sent_maybe = True
                    if _sent_maybe:
                        self._mark_reminder_unknown(_rid, _tok)
                    else:
                        self._release_reminder(_rid, _tok)
                    return _sent_maybe
                _marked = await asyncio.shield(self._run_db(_settle_cancel, _allow_closing=True))
                if _marked:
                    warn("[astr-pulse] 到点提醒发送被取消，已挂账待对账（不重发）：%s" % str(_txt)[:24])
                else:
                    warn("[astr-pulse] 到点提醒发送前被取消，已退回待重试：%s" % str(_txt)[:24])
                raise
            if _res is SEND_OK:
                await asyncio.shield(self._run_db(self._done_reminder, _rid, _tok, _allow_closing=True))
                info("[astr-pulse] 到点提醒已发：%s" % str(_txt)[:24])
            elif _res is SEND_SUPPRESS:
                await asyncio.shield(self._run_db(self._suppress_reminder, _rid, _tok, _allow_closing=True))
                warn("[astr-pulse] 到点提醒被出口闸判为不发，置终态不再重试：%s" % str(_txt)[:24])
            elif _res is SEND_FAIL:
                await asyncio.shield(self._run_db(self._release_reminder, _rid, _tok, _allow_closing=True))
                info("[astr-pulse] 到点提醒未发成，已退回待重试：%s" % str(_txt)[:24])
            else:
                await asyncio.shield(self._run_db(self._mark_reminder_unknown, _rid, _tok, _allow_closing=True))
                warn("[astr-pulse] 到点提醒结果不明，已挂账待对账（不重发）：%s" % str(_txt)[:24])
            return True
        return False

    async def _beat_night_gate(self, st, drives, win, force, quiet_hours):
        """夜晚/凌晨闸：转独白就返回 True。"""
        win = win if win in ("day", "night", "dawn") else _window()
        if win in ("night", "dawn") and not force:
            at = _parse(st.get("last_proactive_at") or "")
            unanswered = (st.get("last_proactive_text") and st.get("last_proactive_replied") == 0
                          and at and (_now() - at).total_seconds() > SOLILOQUY_GAP_MIN * 60)
            if win == "dawn":
                _q = self._quota(st)
                _floor = int(_q.get(win, 0)) < int(WINDOW_QUOTA.get(win, (0, 0))[0])
                if not _floor and not self._overdrive(drives, st, win) and quiet_hours < 10.0:
                    await self._night_soliloquy(st, drives)
                    return True
            elif unanswered and not self._overdrive(drives, st, win):
                await self._night_soliloquy(st, drives)
                return True
        return False

    def _beat_tier_now(self, st, drives, _over, *, preserve_line=False):
        try:
            if str((st or {}).get("away_state") or "home") == "away":
                self._last_line = ""
                self._last_tier = "daily"
                return
            _clo = float(drives.get("closeness", 0) or 0)
            _is_ask = bool(_over and _over.get("key") == "over_taste" and _over.get("act") == "ask_for_it")
            if _is_ask:
                _line = "ask"
            elif preserve_line and self._last_line in ("light", "clear", "cooldown", "quotagap", "window"):
                _line = self._last_line
            else:
                _line = "clear" if _clo >= CLOSE_CLEAR else ("light" if _clo >= CLOSE_LIGHT else "")
            self._last_line = _line
            self._last_tier = tier_table(_over, _line, stage=st.get("stage"))
            if not preserve_line and _over is None and not _line:
                self._last_tier = "daily"
        except Exception:  # noqa: BLE001
            if not preserve_line:
                self._last_tier = "daily"
            else:
                swallow("pulse_engine._beat")

    def _beat_taste_gate(self, st, drives, win, _over, _quiet_ok, _pend, _lk):
        _taste_no_debt = False
        if _over and _over.get("key") == "over_taste":
            if _over.get("peak") and _over.get("act") in ("swallow_it", "describe_it"):
                self._last_line = ""
                self._last_tier = tier_table(_over, "", stage=st.get("stage"))
            else:
                _line, _over = self._taste_action(drives, st, win)
                _taste_no_debt = _line != "ask"
                self._last_line = _line
                self._last_tier = tier_table(_over, _line, stage=st.get("stage"))
                if win != "dawn":
                    if _line in ("light", "clear"):
                        debug("[astr-pulse] 欲望线被频率压住（%s），降级为 %s" % (_line, _over["act"]))
                    elif _line != "ask":
                        debug("[astr-pulse] 欲望线冷却中（%s），本拍不提" % _line)
        if _quiet_ok:
            _stage = st.get("stage") or STAGE_DEFAULT
            _hour = _now().hour if HOUR_SHIFT_ON else None
            _hits = over_hits_table(
                drives, _lk, _pend,
                stage=_stage, hour=_hour, group=chat_is_group(st, self._umo),
            )
            self._over_pending = _debt_step(
                _pend, [x[1] for x in _hits],
                str(((_over or {}).get("key") or "")),
                str(((_over or {}).get("key0") or "")),
                "over_taste" if _taste_no_debt else "")
        return _over

    async def _beat_overdrive(self, st, drives, _over, force, quiet_hours):
        _now_dt = _now()
        _day = _now_dt.strftime("%Y-%m-%d")
        _over_n = int(st.get("over_n") or 0) if st.get("over_day") == _day else 0
        _until = _parse(st.get("over_until") or "")
        if _deadline_active(_until, _now_dt, 12 * 3600) and not force:
            debug("[astr-pulse] 超限后的静默窗口内，不说话")
            return True, "", None
        _mark_over = None
        _over_counts = bool(_over) and taste_peak_counts(_over.get("act"))
        if _over and (not _over_counts or _over_n < OVERDRIVE_DAILY_CAP):
            reason = _over["key"]
            self._last_reason_src = "overdrive"
            _aft = AFTERMATH.get(_over["act"]) or {}

            def _mark_over():  # noqa: F811
                _fresh = self._load() or st
                _now_o = _now()
                _day_o = _now_o.strftime("%Y-%m-%d")
                _base_n = int(_fresh.get("over_n") or 0) if str(_fresh.get("over_day") or "") == _day_o else 0
                self._last_over = _over
                self._boost_renew(_fresh)
                self.save_fields(
                    _fresh,
                    over_day=_day_o,
                    over_key=_over["key"],
                    over_lvl=_over["lvl"],
                    over_n=_base_n + (1 if _over_counts else 0),
                    over_until=(_now_o + timedelta(minutes=_over["silence_min"])).isoformat(timespec="seconds")
                    if _over["silence_min"] else "",
                    after_key=_over["act"] if _aft else "",
                    after_until=(_now_o + timedelta(hours=float(_aft.get("hours") or 0))).isoformat(timespec="seconds")
                    if _aft else "",
                )

            if _over["act"] == "silent":
                info("[astr-pulse] 超限沉默：%s（不发送，只记独白）" % _over["key"])
                await self._run_db(_mark_over)
                await self._night_soliloquy(st, drives, force=True)
                return True, "", None
        else:
            self._last_over = None
            reason = await self._run_db(self._pick_reason, drives, quiet_hours)
        if not reason:
            return True, "", None
        return False, reason, _mark_over

    async def _beat_allowed_gate(self, st, drives, reason, _over, force, quiet_hours):
        # 关停期 _run_db 返回 None 时 fail-closed 拒放行
        if _over and _away_blocks_invite(st, _over):
            info("skip", reason="away_no_invite", gate="allowed", reason_src=str(reason),
                 hits=str(_over.get("key") or ""), away_kind=str(st.get("away_kind") or ""))
            return False
        _allow = await self._run_db(
            self._allowed, st, quiet_hours,
            relax_presence=bool(_over and _over.get("key") == "over_taste"),
        )
        if _allow is None:
            return False
        ok, why = _allow
        if not ok and not force:
            _now2 = time.monotonic()
            _key = str(why)
            _last_at = self._skip_log_at
            _last_key = self._skip_log_key
            if (_last_at is None or _key != _last_key
                    or (_now2 - _last_at) >= 600.0):
                self._skip_log_at = _now2
                self._skip_log_key = _key
                info("skip", reason="allowed_denied", gate="allowed", why=_key,
                     reason_src=str(reason), gap_h=round(float(quiet_hours), 2), umo=self._umo)
                try:
                    await self._run_db(self._log, "skip", drives, "", {"gate": "allowed", "why": _key, "reason": str(reason)})
                except Exception:  # noqa: BLE001
                    swallow("pulse_engine._beat.skip")
            if why == "还没有可用会话":
                warn(f"[astr-pulse] 触发{reason}但拦住：{why}（重启后还没收到过私聊消息）")
            return False
        return True

    def _beat_early_send_gate(self, st, force=False, relax_presence=False):
        """防空烧早闸：复用 check_send_gates 纯函数。"""
        _st = st if isinstance(st, dict) and st else (self._load() or {})
        _umo = str(self._umo or "")
        _blocked, _meta, _, _ = check_send_gates(
            _st,
            now=_now(),
            umo=_umo,
            umo_kind=self._umo_kind(_umo) if _umo else "",
            force=force,
            relax_presence=relax_presence,
            early=True,
        )
        if _blocked and _blocked != "decide_gap":
            info("skip", reason=_blocked, **_meta)
        return _blocked

    # === 投递与连发处理 ===
    async def _beat_deliver(self, st, drives, reason, _over, force, quiet_hours, _mark_over):
        """第二关 + LLM 直生 + 轻量守卫 + 发送 + 连发。"""
        veto = int(st.get("veto_streak") or 0)
        _, top = self._dominant(drives)
        floor = bool(self._quota_floor)
        if floor and reason:
            _prev_reason = str(st.get("last_reason") or "")
            _prev_at = _parse(st.get("last_send") or "")
            if (reason == _prev_reason and _prev_at
                    and 0.0 <= (_now() - _prev_at).total_seconds() < FLOOR_TOPIC_GAP_SEC):
                debug("[astr-pulse] 保底同话题去重：%s 刚说过，跳过本拍" % reason)
                return
        # 关停期 _run_db 返回 None 时必须 fail-closed 拦截，不得绕过早闸
        _gate = await self._run_db(
            self._beat_early_send_gate, st, force=force,
            relax_presence=bool(_over and _over.get("key") == "over_taste"),
        )
        if _gate is None or _gate:
            return
        await self._run_db(self.save_fields, st, last_try=_now().isoformat(timespec="seconds"))
        _is_away_check = str(reason) == "away_check"
        if (not _is_away_check and not force and not floor and not _over
                and top < URGENCY_BYPASS and veto < BACKLOG_BYPASS):
            if not await self._worth_saying(reason, drives, quiet_hours, st):
                if not self._last_worth_net_skip:
                    await self._run_db(self.save_fields, st, veto_streak=veto + 1)
                return
        await self._run_db(self.save_fields, st, veto_streak=0)

        self._beat_tier_now(st, drives, _over, preserve_line=True)
        if _is_away_check:
            self._last_line = ""
            self._last_tier = "daily"
            self._last_ctx_review = None
            text = AWAY_ASK_TEXT
        else:
            text = await self._compose(reason, drives, quiet_hours, over=_over)
        if not text:
            return
        _cur_ov = _over if _over is not None else self._last_over
        _gact = str((_cur_ov or {}).get("act") or "") or None
        text, _gch = _scene_only_guard(text, self._last_tier, _gact)
        if _gch:
            info("[astr-pulse] 括号守卫整理过一次（tier=%s）" % self._last_tier)
        _ctx_rev = getattr(self, "_last_ctx_review", None)
        if _ctx_rev:
            _rev_mode = str(_ctx_rev.get("mode") or "").strip().lower()
            _rev_enforce = _ctx_review_enforce(_ctx_rev)
            if _ctx_rev.get("state_key"):
                _fresh_st = await self._run_db(self._load) or {}
                if self._ctx_state_key(_fresh_st) != _ctx_rev.get("state_key"):
                    self._ctx_review_log(text, drives, stage="pre_send", mode=_rev_mode, verdict="drop", code="stale_after_review", reason="复核后状态已变", draft_hash=str(_ctx_rev.get("draft_hash") or ""), ctx_n=int(_ctx_rev.get("ctx_n") or 0), latency_ms=int(_ctx_rev.get("latency_ms") or 0), trigger_reason=str(reason))
                    info("gate", rule="context_review", action=("drop" if _rev_enforce else "pass"), mode=_rev_mode, code="stale_after_review")
                    if _rev_enforce:
                        return
            _rev_hash = str(_ctx_rev.get("draft_hash") or "")
            if _rev_hash and _rev_hash != _ctx_draft_hash(text):
                self._ctx_review_log(text, drives, stage="pre_send", mode=_rev_mode, verdict="drop", code="draft_changed_after_review", reason="复核后文本被守卫改动", draft_hash=_ctx_draft_hash(text), ctx_n=int(_ctx_rev.get("ctx_n") or 0), latency_ms=int(_ctx_rev.get("latency_ms") or 0), trigger_reason=str(reason))
                info("gate", rule="context_review", action=("drop" if _rev_enforce else "pass"), mode=_rev_mode, code="draft_changed_after_review")
                if _rev_enforce:
                    return
        if _is_away_check and not await self._run_db(self._claim_away_ask, st):
            return
        _send_res = await self._send(text, reason, drives, force=force, ctx_meta=(_ctx_rev or {}).get("ctx_meta") if _ctx_rev else None)
        _logged_text = self._last_sent_text or text
        if _send_res is SEND_UNKNOWN:
            warn(f"[astr-pulse] 主动发送结果不明（{reason}|tier={self._last_tier}），不重发、待对账 len={len(_logged_text)}")
        elif _send_res is SEND_SUPPRESS:
            info(f"[astr-pulse] 主动消息被出口闸拦截（{reason}|tier={self._last_tier}）")
        elif _send_res is SEND_OK:
            info(f"[astr-pulse] 主动发出（{reason}|tier={self._last_tier}）len={len(_logged_text)}")
            if _mark_over or reason == "over_taste":
                def _after_ok():
                    if _mark_over:
                        _mark_over()
                    if reason == "over_taste":
                        self._mark_ask(st)
                await self._run_db(_after_ok)
            _ov = self._last_over
            _burst = int((_ov or {}).get("burst") or 1)
            _burst_task = self._burst_task
            if (not getattr(self, "_stopping", False) and not self._closing and not self._terminated
                    and _burst > 1 and SLOT_MAX > 1 and _window() != "dawn"
                    and (_burst_task is None or _burst_task.done())):
                _snap_tier = str(self._last_tier or "daily")
                _snap_src = str(self._last_reason_src or "overdrive")
                self._burst_task = asyncio.create_task(
                    self._burst_follow(reason, drives, _burst - 1, tier=_snap_tier, reason_src=_snap_src,
                                       prev_text=_logged_text)
                )

    async def _burst_follow(self, reason, drives, count, tier="daily", reason_src="overdrive", prev_text=""):
        """连发补句：距上一条 20~90 秒后由 LLM 补一句短话；失败则安静中止。"""
        try:
            for _i in range(min(2, max(0, int(count)))):
                await asyncio.sleep(random.uniform(20, 90) + random.uniform(0.0, 5.0))
                if getattr(self, "_stopping", False) or self._closing or self._terminated:
                    break
                _wake_st = await self._run_db(self._load) or {}
                if getattr(self, "_stopping", False) or self._closing or self._terminated:
                    break
                if int(_wake_st.get("last_proactive_replied") or 0) == 1:
                    info(f"[astr-pulse] 连发中止：她已经回了（{reason}）")
                    break
                if _window() == "dawn":
                    info(f"[astr-pulse] 连发中止：已经在深夜（{reason}）")
                    break
                _hist_sent = await self._run_db(lambda: self._recent_sent(5)) or []
                _chat_raw = await self._recent_chat(6)
                _chat = [
                    (_r, ("〔她的原话已隐去，不许复述或编造她的措辞〕" if _r == "user" else _f))
                    for _r, _f in _chat_raw
                ]
                _user_lines = [f for _r, f in _chat_raw if _r == "user"]
                _assist_lines = [f for _r, f in _chat_raw if _r == "assistant"]
                _prompt_lines = [
                    f"你刚才主动发了一句：「{str(prev_text or '')[:80]}」，她还没回；"
                    f"现在顺着同一股情绪({reason})补一句极短的跟进（6-18字），别重复刚才的话，别问「在吗」，"
                    "不复用最近主动句的话题，别复述她的原话，只输出这一句",
                ]
                if _hist_sent:
                    _prompt_lines.append("最近主动发过（都不许复读）：" + " ｜ ".join(str(t)[:60] for t in _hist_sent[:3]))
                if _chat:
                    _prompt_lines.append("最近对话片段（别原样复述；她的原话已隐去）：")
                    for _r, _f in _chat[-4:]:
                        _prompt_lines.append("  " + ("她：" if _r == "user" else "你：") + _f)
                _prompt = "\n".join(_prompt_lines)
                _line, _err = await self._call_llm(SYSTEM_PROMPT, _prompt, max_tokens=60)
                if not _line:
                    break
                _line, _ = _scene_only_guard(_line, tier)
                if not _line:
                    info(f"[astr-pulse] 连发第 {_i + 2} 条被净检/查重拦截（{reason}）")
                    break
                _issues, _ = await self._check_draft(_line, _hist_sent, None, _user_lines, _assist_lines,
                                                     away_block=(str((_wake_st or {}).get("away_state") or "home") == "away"))
                if _issues or self._max_similarity(_line, [str(prev_text or "")]) > 0.55:
                    info(f"[astr-pulse] 连发第 {_i + 2} 条被净检/查重拦截（{reason}）")
                    break
                _rev = await self._context_fit_gate(_line, _wake_st, reason, drives=drives, stage="burst", over=getattr(self, "_last_over", None), quiet_hours=None, msg_type=str(getattr(self, "_last_msg_type", "") or ""), mood_tier=str(getattr(self, "_last_mood_tier", "") or ""))
                if not _rev.get("allow", True):
                    info("gate", rule="context_review", action="drop", code=str(_rev.get("code") or ""))
                    break
                _rev_mode = str(_rev.get("mode") or "").strip().lower()
                _rev_enforce = _ctx_review_enforce(_rev)
                if _rev.get("state_key"):
                    _fresh_st = await self._run_db(self._load) or {}
                    if self._ctx_state_key(_fresh_st) != _rev.get("state_key"):
                        self._ctx_review_log(_line, drives, stage="pre_send", mode=_rev_mode, verdict="drop", code="stale_after_review", reason="复核后状态已变", draft_hash=str(_rev.get("draft_hash") or ""), ctx_n=int(_rev.get("ctx_n") or 0), latency_ms=int(_rev.get("latency_ms") or 0), trigger_reason=str(reason))
                        info("gate", rule="context_review", action=("drop" if _rev_enforce else "pass"), mode=_rev_mode, code="stale_after_review")
                        if _rev_enforce:
                            break
                _rev_hash = str(_rev.get("draft_hash") or "")
                if _rev_hash and _rev_hash != _ctx_draft_hash(_line):
                    self._ctx_review_log(_line, drives, stage="pre_send", mode=_rev_mode, verdict="drop", code="draft_changed_after_review", reason="复核后文本被守卫改动", draft_hash=_ctx_draft_hash(_line), ctx_n=int(_rev.get("ctx_n") or 0), latency_ms=int(_rev.get("latency_ms") or 0), trigger_reason=str(reason))
                    info("gate", rule="context_review", action=("drop" if _rev_enforce else "pass"), mode=_rev_mode, code="draft_changed_after_review")
                    if _rev_enforce:
                        break
                _res = await self._send(
                    _line, reason, drives, is_burst=True, tier=tier, reason_src=reason_src,
                    ctx_meta=_rev.get("ctx_meta"),
                )
                if _res is SEND_UNKNOWN:
                    warn(f"[astr-pulse] 连发第 {_i + 2} 条结果不明，停止后续连发（{reason}）")
                    break
                if _res is not SEND_OK:
                    info(f"[astr-pulse] 连发第 {_i + 2} 条被闸（{reason}）")
                    break
                prev_text = _line
                info(f"[astr-pulse] 连发第 {_i + 2} 条（{reason}）")
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            exc("pulse_beat._burst_follow", e)

    # === 动因选择与余波 ===
    def _beat_dt_hours(self, st):
        """本拍实际经过时长（小时）——停机 >30s 按 3:1 压缩，钳位 [15s, 7200s]。"""
        _lt = _parse(st.get("last_tick") or "")
        if not _lt:
            return BASE_DT_HOURS
        raw_s = max(0.0, (_now() - _lt).total_seconds())
        compress = os.environ.get("PULSE_GAP_COMPRESS", "1") != "0"
        stopped = raw_s > 2 * TICK_SECONDS
        applied_s = raw_s / 3.0 if (compress and stopped) else raw_s
        applied_s = max(float(TICK_SECONDS), min(applied_s, 2.0 * 3600.0))
        if compress and stopped and applied_s != raw_s:
            _log = getattr(self, "_log", None)
            if callable(_log):
                _log("gap", {}, "长停机折算", {"raw_s": round(raw_s, 3), "applied_s": round(applied_s, 3)})
        return applied_s / 3600.0

    def _boost_decay(self, st, dt_hours=None):
        b = boost_after(float(st.get("boost") or 0.0), dt_hours=dt_hours)
        if b:
            self.save_fields(st, boost=b)
        elif float(st.get("boost") or 0.0):
            self.save_fields(st, boost=0.0)
        return b

    def _boost_renew(self, st):
        _at = _parse(st.get("boost_at") or "")
        since = max(0.0, (_now() - _at).total_seconds() / 60.0) if _at else 999.0
        b = boost_after(float(st.get("boost") or 0.0), renew=True, since_min=since)
        if b > float(st.get("boost") or 0.0):
            _at_s = _now().strftime("%Y-%m-%d %H:%M:%S")
            self.save_fields(st, boost=b, boost_at=_at_s)
        return b

    def _apply_aftermath(self, d, st, dt_hours=None):
        try:
            key = st.get("after_key") or ""
            until = _parse(st.get("after_until") or "")
            if not key or not _deadline_active(until, _now(), 24 * 3600):
                return d
            eff = (AFTERMATH.get(key) or {}).get("per_h") or {}
            step = float(dt_hours) if dt_hours else (TICK_SECONDS / 3600.0)
            _nr = int(st.get("noreply") or 0)
            if _nr >= 2:
                step *= 0.5
            for f, per_h in eff.items():
                d[f] = self._clamp(float(d.get(f, 0.0)) + per_h * step)
        except Exception:  # noqa: BLE001
            swallow("pulse_engine._apply_aftermath")
        return d

    def _settle_step(self, drives, prev, st):
        try:
            pend = json.loads(st.get("step_pending") or "{}")
            if not isinstance(pend, dict):
                pend = {}
        except Exception as e:  # noqa: BLE001
            exc("pulse_engine._settle_step", e)
            pend = {}
        return limit_step(prev, drives, pend)

    def _dominant(self, drives):
        if not drives:
            return "attachment", 0.0
        k = max(drives, key=lambda x: float(drives.get(x) or 0.0))
        return k, float(drives.get(k) or 0.0)

    def _claim_away_ask(self, st):
        """领取本次「回来了吗」询问名额并落盘(仅可在 _run_db 闭包内调用)."""
        _s = self._load() or st or {}
        if str(_s.get("away_state") or "home") != "home":
            return False
        if int(_s.get("away_ask_pending") or 0) <= 0:
            return False
        if not self.save_fields(_s, away_ask_pending=0,
                                away_ask_at=_now().isoformat(timespec="seconds")):
            warn("store", where="pulse_beat._claim_away_ask", etype="save_failed")
            return False
        return True

    def _log_reason_cooldown(self, key):
        """reason_cooldown 日志节流: 同一 key 每日至多一条，换 key 或跨日再记"""
        _day = _now().strftime("%Y-%m-%d")
        _seen = getattr(self, "_cool_log_seen", None)
        if not isinstance(_seen, dict):
            _seen = {}
            self._cool_log_seen = _seen
        _k = str(key or "")
        if _seen.get(_k) == _day:
            return False
        for _old in [k for k, v in _seen.items() if v != _day]:
            _seen.pop(_old, None)
        _seen[_k] = _day
        info("gate", rule="reason_cooldown", hits=_k, action="skip_overdrive")
        return True

    def _pick_reason(self, drives, quiet_hours):
        self._last_reason_src = ""
        _st = self._load() or {}
        if (str(_st.get("away_state") or "home") == "home"
                and int(_st.get("away_ask_pending") or 0) > 0
                and quiet_hours >= MIN_QUIET_HOURS):
            self._last_reason_src = "away_check"
            return "away_check"
        _cooled = self._recent_reasons(12.0)
        _today = _now().strftime("%Y-%m-%d")
        _over_n = int(_st.get("over_n") or 0) if _st.get("over_day") == _today else 0
        _until = _parse(_st.get("over_until") or "")
        _over_capped = (_over_n >= OVERDRIVE_DAILY_CAP or _deadline_active(_until, _now(), 12 * 3600))
        # 外出未确认回家时，_pick_reason 不得把轻邀约/情爱档由头重新捡回来绕开 away_no_invite
        _away_now = str(_st.get("away_state") or "home") == "away"
        od = "" if (_over_capped or _away_now) else self._overdrive(drives, _st, _window())
        if od == "over_taste" and self._taste_action(drives, _st, _window())[0] != "ask":
            od = ""
        if od and quiet_hours >= MIN_QUIET_HOURS:
            if od in _cooled:
                self._log_reason_cooldown(od)
            else:
                self._last_reason_src = "overdrive"
                return od
        if quiet_hours >= LONG_ABSENT_HOURS:
            self._last_reason_src = "band"
            return "long_absent"
        if quiet_hours < MIN_QUIET_HOURS:
            return None
        if quiet_hours < 5.0:
            band = ["curious", "joy"]
        elif quiet_hours < 10.0:
            band = ["miss"]
        elif quiet_hours < LONG_ABSENT_HOURS:
            band = ["miss", "down"]
        else:
            band = ["long_absent"]
        extra, extra_w, _thr_all = [], {}, []
        _stage_p = _st.get("stage") or STAGE_DEFAULT
        _hour_p = _now().hour if HOUR_SHIFT_ON else None
        for key, cfg in THRESHOLDS.items():
            dim = cfg.get("drive")
            val = eff_need(float(cfg.get("value", 100.0)), _stage_p, _hour_p, key)
            cur = float(drives.get(dim, 0.0))
            ok = cur >= val
            alt = cfg.get("alt")
            if not ok and alt and float(drives.get(alt[0], 0.0)) >= eff_need(
                    float(alt[1]), _stage_p, _hour_p, key):
                ok, cur, val = True, float(drives.get(alt[0], 0.0)), eff_need(float(alt[1]), _stage_p, _hour_p, key)
            if ok:
                _thr_all.append([key, round(cur, 1), val])
            if ok and key not in band and key not in _cooled:
                extra.append(key)
                _excess = min(2.0, (cur - val) / 10.0)
                if cur >= 70.0:
                    _excess *= 0.5
                extra_w[key] = 1.0 + _excess
        band = band + extra
        last = _st.get("last_reason") or ""
        _band_pool = [k for k in band if k != last] or band
        _band_cool = [k for k in _band_pool if k not in _cooled]
        pool = _band_cool or _band_pool
        weights = []
        for k in pool:
            w = extra_w.get(k, 1.0)
            if k == "curious" and drives.get("curiosity", 0) >= 60:
                w += 1.0
            if k == "joy" and drives.get("joy", 0) >= 65:
                w += 1.0
            if k == "miss" and drives.get("attachment", 0) >= 85:
                w += 1.0
            if k == "down" and max(drives.get("stress", 0), drives.get("fatigue", 0)) >= 65:
                w += 1.0
            weights.append(w)
        self._last_thr_all = _thr_all
        chosen = random.choices(pool, weights=weights, k=1)[0]
        self._last_reason_src = "threshold" if chosen in extra else "band"
        return chosen

    def _ask_hist(self, st):
        try:
            raw = json.loads((st or {}).get("ask_hist") or "[]")
        except Exception:  # noqa: BLE001
            raw = []
        out = []
        for t in raw if isinstance(raw, list) else []:
            dt = _parse(t)
            if dt and timedelta(0) <= (_now() - dt) <= timedelta(days=ASK_WINDOW_DAYS):
                out.append(dt)
        return sorted(out)

    def _intimacy_line(self, drives, st, window=None, in_scene=None):
        g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
        st = st or {}
        des, clo = g("desire", 20.0), g("closeness", 30.0)
        glow = g("afterglow", 6.0)
        close_tier = ("clear" if (clo >= CLOSE_CLEAR or glow >= 40.0)
                      else ("light" if clo >= CLOSE_LIGHT else ""))
        decl = _parse(st.get("ask_decline_until") or "")
        last = _parse(st.get("last_ask_at") or "")
        _now_dt = _now()
        if _deadline_active(decl, _now_dt, max(ASK_DECLINE_MIN * 60 * 2, 3600)):
            gate = "cooldown"
        elif len(self._ask_hist(st)) >= ASK_MAX_IN_WINDOW:
            gate = "quotagap"
        elif last and timedelta(0) <= (_now_dt - last) < timedelta(hours=ASK_GAP_HOURS):
            gate = "quotagap"
        else:
            gate = ""
        _h = _now().hour
        _in_window = (ASK_WINDOW_START <= _h < ASK_WINDOW_END
                      or (in_scene is True and _h < ASK_WINDOW_GRACE))
        _today = _now().strftime("%Y-%m-%d")
        _daily = sum(1 for t in self._ask_hist(st) if t.strftime("%Y-%m-%d") == _today)
        if not _in_window or _daily >= ASK_DAILY_MAX:
            gate = gate or "window"
        if in_scene is False and close_tier == "light":
            close_tier = "clear"
        _too_tired = (g("fatigue", 35.0) >= FATIGUE_SHORT or g("stress", 30.0) >= 75.0)
        taste = (des >= TASTE_NEED and not _too_tired)
        if gate == "cooldown":
            return close_tier or "cooldown"
        if taste and not gate:
            return "ask"
        if taste and gate:
            return close_tier or "light"
        return close_tier

    def _taste_action(self, drives, st, window):
        line = self._intimacy_line(drives, st, window, in_scene=False)
        if line == "ask":
            return line, {"act": "ask_for_it", "burst": 1, "silence_min": 0,
                          "key": "over_taste", "lvl": "over"}
        if line in ("light", "clear"):
            return line, {"act": "ask_touch" if line == "light" else "hold_me", "burst": 1,
                          "silence_min": 0, "key": "over_close", "key0": "over_taste",
                          "lvl": "over"}
        return line, None

    def _mark_ask(self, st=None):
        """索求成功：只记活跃列 last_ask_at / ask_hist，不写废弃列 ask_level。"""
        try:
            st = st or self._load() or {}
            hist = [t.isoformat(timespec="seconds") for t in self._ask_hist(st)]
            hist = (hist + [_now().isoformat(timespec="seconds")])[-8:]
            self.save_fields(
                st,
                last_ask_at=_now().isoformat(timespec="seconds"),
                ask_hist=json.dumps(hist, ensure_ascii=False),
            )
            return True
        except Exception as e:  # noqa: BLE001
            warn(f"[astr-pulse] 索求记账失败: {type(e).__name__}")
            return False

    def _on_rejected(self, st=None, drives=None):
        try:
            st = st or self._load() or {}
            at = _parse(st.get("last_ask_at") or "")
            if not at:
                return False
            done = _parse(st.get("last_ask_rejected_at") or "")
            if done and done >= at:
                return False
            if drives is None:
                try:
                    drives = json.loads(st.get("drives") or "{}")
                except Exception:  # noqa: BLE001
                    drives = {}
            drives = self._norm_drives(drives)
            drives["sulk"] = self._clamp(float(drives.get("sulk", 0.0)) + ASK_SULK_ON_REJECT)
            drives = self._balance(drives)
            self.save_fields(
                st,
                drives=json.dumps(drives),
                last_ask_rejected_at=_now().isoformat(timespec="seconds"),
                ask_decline_until=(_now() + timedelta(minutes=ASK_DECLINE_MIN)).isoformat(timespec="seconds"),
            )
            info("[astr-pulse] 索求被拒：委屈 +%.0f，冷却 %d 分钟" % (ASK_SULK_ON_REJECT, ASK_DECLINE_MIN))
            return True
        except Exception as e:  # noqa: BLE001
            warn(f"[astr-pulse] 被拒记账失败: {type(e).__name__}")
            return False

    def _fatigue_override(self, drives, over):
        try:
            if over is None:
                return None
            if float(drives.get("fatigue", 0) or 0) < FATIGUE_NO_TOUCH:
                return over
            if over.get("key") not in ("over_close", "over_taste"):
                return over
            return {"act": "want_held", "burst": 1, "silence_min": 0,
                    "key": "over_close", "lvl": over.get("lvl") or "over"}
        except (TypeError, ValueError, AttributeError):
            return over

    # === 配额与允许判定 ===
    def _quota(self, st):
        try:
            q = json.loads(st.get("quota") or "{}")
        except Exception:  # noqa: BLE001
            q = {}
        if not isinstance(q, dict):
            q = {}
        today = _now().strftime("%Y-%m-%d")
        if q.get("date") != today:
            q = {"date": today, "day": 0, "night": 0, "dawn": 0, "slots": {}}
        if not isinstance(q.get("slots"), dict):
            q["slots"] = {}
        return q

    def _reset_decline(self, st):
        """她回话后清连拒退避计数（不再读写废弃的 shape_* 列）。"""
        try:
            um = _parse(st.get("last_user_msg") or "")
            if not um:
                return st
            rej = _parse(st.get("last_ask_rejected_at") or "")
            if int(st.get("decline_n") or 0) and (not rej or um > rej):
                self.save_fields(st, decline_n=0, decline_silent_until="")
                st["decline_n"] = 0
                st["decline_silent_until"] = ""
        except Exception as e:  # noqa: BLE001
            warn(f"[astr-pulse] 退避计数清零失败: {type(e).__name__}")
        return st

    def _probe_positive(self, st):
        p = self._pos_pending
        if not p:
            return st
        _at = p.get("at")
        _elapsed = (time.monotonic() - _at) if isinstance(_at, (int, float)) else max(0.0, (_now() - _at).total_seconds())
        if _elapsed < 600.0:
            return st
        try:
            try:
                d = json.loads(st.get("drives") or "{}")
            except ValueError:
                d = {}
            rd = {k: float(d.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
            ev = positive_eval(p["baseline"], rd, p.get("tag", "warm"))
            info("positive_eval", slot=p.get("slot"), tag=p.get("tag"),
                 joy_base=ev["baseline"]["joy"], clo_base=ev["baseline"]["closeness"],
                 joy_now=ev["reading"]["joy"], clo_now=ev["reading"]["closeness"],
                 pct_joy=(ev["pct"] or {}).get("joy"), pct_clo=(ev["pct"] or {}).get("closeness"),
                 verdict=ev["verdict"],
                 after_min=round(_elapsed / 60.0, 1))
        finally:
            self._pos_pending = None
        return st

    def _noreply(self, st):
        try:
            return max(0, int((st or {}).get("noreply") or 0))
        except (TypeError, ValueError, AttributeError):
            return 0

    def _quota_limits(self, st, win):
        """本时段配额上下限（含被晾降频）；nr>=2 或 hi<=0 时直接返回 (0, 0)。"""
        lo, hi = WINDOW_QUOTA.get(win, (0, 0))
        if int(hi) <= 0:
            return 0, 0
        nr = self._noreply(st)
        if nr >= 2:
            return 0, 0
        if nr:
            lvl = min(int(nr), 3)
            cap = 1 if win == "dawn" else 3
            hi = max(1, hi - min(int(PENALTY_DROP.get(lvl, 3)), cap))
            lo = 1 if win == "dawn" else 0
        return int(lo), int(hi)

    def _allowed(self, st, quiet_hours, relax_presence=False):
        self._quota_floor = False
        if not st or not st.get("enabled"):
            return False, "开关关闭"
        _need_min = (min(PRESENCE_MINUTES, int(ASK_QUIET_IN_SCENE * 60)) if relax_presence
                     else PRESENCE_MINUTES)
        if quiet_hours * 3600 < _need_min * 60:
            return False, "对方刚说过话，不打扰"
        _now_dt = _now()
        _aw = _parse(st.get("away_until") or "")
        if _deadline_active(_aw, _now_dt, 12 * 3600):
            return False, "对方交代在忙，离开静默中"
        win = _window()
        q = self._quota(st)
        lo, hi = self._quota_limits(st, win)
        self._quota_floor = int(q.get(win, 0)) < int(lo)
        _gap_ok, _ = send_gap_ok(st, now=_now_dt, need=FLOOR_MIN_GAP_SEC)
        if not _gap_ok:
            return False, "距上一条不足 %d 秒（保底也要过最小间隔）" % FLOOR_MIN_GAP_SEC
        if not self._quota_floor:
            nxt = _parse(st.get("next_allowed") or "")
            if _deadline_active(nxt, _now_dt, 12 * 3600):
                return False, "还在冷却里"
        if q.get(win, 0) >= hi:
            return False, "本时段配额已满（%s）" % win
        _slot = str(_now_dt.hour // SLOT_HOURS)
        if not slot_allow((q.get("slots") or {}).get(_slot) or 0):
            return False, "这一时段已经开过口"
        if sum(int(q.get(k, 0)) for k in ("day", "night", "dawn")) >= DAY_CAP:
            return False, "今天说得够多了"
        _dn = int(st.get("decline_n") or 0)
        _sil_raw = st.get("decline_silent_until") or ""
        _sil_st = deadline_state(_sil_raw, _now_dt, SHAPE_SILENT_S * 2)
        if _sil_st == "active":
            return False, "连拒三次静默中"
        if _sil_st in ("expired", "overflow") and _dn:
            self.save_fields(st, decline_n=0, decline_silent_until="")
            st["decline_n"] = 0
        _dec_raw = st.get("ask_decline_until") or ""
        _dec_st = deadline_state(_dec_raw, _now_dt, max(ASK_DECLINE_MIN * 60 * 2, 3600))
        if _dec_st == "active":
            return False, "被拒后 %d 分钟冷却" % ASK_DECLINE_MIN
        _dec = _parse(_dec_raw)
        if _dec and (_now_dt - _dec).total_seconds() >= 7 * 86400 and int(st.get("decline_n") or 0) and _sil_st != "active":
            self.save_fields(st, decline_n=0)
            st["decline_n"] = 0
        if not self._umo:
            return False, "还没有可用会话"
        return True, ""

    def _overdrive(self, drives, st=None, window=None, last_key=""):
        _st = st if isinstance(st, dict) else {}
        _win = window if window is not None else _window()
        _lk = last_key or ((self._last_over or {}).get("key") or "")
        _res = resolve_table(drives, _st, _win, last_key=_lk, umo=self._umo)
        return (_res or {}).get("key", "")
