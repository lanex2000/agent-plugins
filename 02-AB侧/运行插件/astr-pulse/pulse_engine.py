# pulse_engine.py —— pulse 的引擎层:心跳编排(EngineMixin)＋演化/仲裁两件的再导出
# 做什么:EngineMixin 保留状态演化/触碰/启动自报等核心方法；每拍编排在 pulse_beat
# 入口:class EngineMixin；_beat 与拍内方法在 pulse_beat.BeatMixin
# 判据:python3 -m compileall -q astr-pulse && 离线冒烟测试 _run_db 与开机自报
# 变更:2026-12-12(Gemini 4 Neon): 接入 pulse_drives/pulse_rules/pulse_send；_boot_notice 经 _call_llm 生成并经 _run_db 串行落库
# 变更:2026-12-29: _touch 的兜底默认值改读 DEFAULTS；_tick_drives 随 tick_table 去掉 quiet_raw 参
# 变更:2026-12-29: 触碰包改读 pulse_drives.TOUCH_*，删 text_len/positive_bump 与本地增益常量，正向统一 damp_up
# 踩过:_boot_notice 必须先置进程内 _boot_notice_fired 再落库，防库写失败时每拍重报
import asyncio
from datetime import timedelta
import time


from .pluginlog import info, warn
from .pulse_arbiter import over_hits_table, resolve_table, tier_table
from .pulse_beat import BeatMixin
from .pulse_breaker import boot_note_attempt, boot_should_send
from .pulse_compose import BOOT_NOTICE_PROMPT, SYSTEM_PROMPT
from .pulse_drives import (
    DEFAULTS,
    STAGE_CLOSE_GATE,
    STAGE_DAY_KEY,
    STAGE_DEFAULT,
    STAGE_HIST_DAYS,
    STAGE_INTIMATE_GATE,
    STAGE_NEW_GATE,
    TOUCH_BASE,
    TOUCH_COAX_SULK,
    TOUCH_FATIGUE_DAY_DROP,
    TOUCH_FATIGUE_NIGHT_ADD,
    TOUCH_WARM,
    TOUCH_WARM_RELIEF,
    damp_up,
    positive_eval,
    touch_scale,
)
from .pulse_rules import (
    BEAT_TIMEOUT_S,
    BOOT_NOTICE_ATTEMPT_GAP_MIN,
    BOOT_NOTICE_RETRY_GAP_SECONDS,
    BOOT_NOTICE_RETRY_MAX,
    BOOT_RUN_COOLDOWN_MINUTES,
    FLOOR_MIN_GAP_SEC,
    QUIET_HOURS,
    slot_bounds,
)
from .pulse_send import SEND_OK, SEND_UNKNOWN
from .pulse_text import _now, _parse
from .pulse_tick import _RUN_ID, DRIVE_TABLE, balance_table, tick_table

# === 兼容导出 ===
_REEXPORT_FOR_SPEC = (over_hits_table, resolve_table, tier_table, DRIVE_TABLE, BEAT_TIMEOUT_S)


class EngineMixin(BeatMixin):
    @property
    # === 基础工具与驱动推进 ===
    def _umo(self):
        """历史/落库的唯一出口：私聊优先、群兜底。"""
        return self._umo_private or self._umo_group

    @staticmethod
    def _clamp(v):
        return max(0.0, min(100.0, round(v, 4)))

    def _tick_drives(self, drives, quiet_hours, dt_hours=1.0 / 12.0, boost=0.0,
                     bias=None):
        """驱动条一拍（tick_table）。"""
        return tick_table(drives, quiet_hours, dt_hours, boost=boost, bias=bias)

    # === 阶段更新与触碰响应 ===
    def _stage_update(self, st):
        """关系阶段日级慢判定：每日首次 _beat 更新 st['stage']，逐拍只读。"""
        day = _now().strftime("%Y-%m-%d")
        cur = st.get("stage") or STAGE_DEFAULT
        if st.get(STAGE_DAY_KEY) == day:
            return cur
        avg = self.hist_avgs(STAGE_HIST_DAYS)
        if not avg:
            self.save_fields(st, stage=cur, stage_day=day)
            return cur
        close_avg, trust_avg = avg["close"], avg["trust"]
        if trust_avg < STAGE_NEW_GATE["trust"] or close_avg < STAGE_NEW_GATE["close"]:
            new_stage = "new"
        elif close_avg >= STAGE_INTIMATE_GATE["close"] and trust_avg >= STAGE_INTIMATE_GATE["trust"]:
            new_stage = "intimate"
        elif close_avg >= STAGE_CLOSE_GATE["close"] and trust_avg >= STAGE_CLOSE_GATE["trust"]:
            new_stage = "close"
        else:
            new_stage = STAGE_DEFAULT
        self.save_fields(st, stage=new_stage, stage_day=day)
        return new_stage

    def _touch(self, drives, gap_seconds=0.0, warm=False, *, coax=False, is_intimate=False):
        """一次触碰只给一份增量；数据全在 pulse_drives.TOUCH_*，正向统一过 damp_up 的增益与软饱和。"""
        d = dict(drives)

        def _v(k):
            return float(d.get(k, DEFAULTS[k]["base"]) or 0.0)

        _pre_pos = {k: float(d.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}
        scale = touch_scale(gap_seconds)
        sulk_scale = max(scale, 0.5)
        w_scale = max(scale, 0.45) if (warm or is_intimate) else scale
        for _k, _delta in TOUCH_BASE.items():
            d[_k] = self._clamp(_v(_k) + _delta * scale)
        _h_now = _now().hour
        if _h_now >= 23 or _h_now < 6:
            d["fatigue"] = self._clamp(_v("fatigue") + TOUCH_FATIGUE_NIGHT_ADD * scale)
        else:
            d["fatigue"] = self._clamp(_v("fatigue") + TOUCH_FATIGUE_DAY_DROP * scale)
        _warm_bl = None
        if warm:
            for _k, _delta in TOUCH_WARM.items():
                d[_k] = self._clamp(_v(_k) + _delta * w_scale)
            for _dim, _need, _extra in TOUCH_WARM_RELIEF:
                if _v(_dim) >= _need:
                    d[_dim] = self._clamp(_v(_dim) - _extra * scale)
            _bl = dict(_pre_pos)
            if not any(_bl.values()):
                _head = self.hist_slot_head()
                if _head:
                    _bl = _head
            _warm_bl = _bl
        if coax:
            d["sulk"] = self._clamp(_v("sulk") - TOUCH_COAX_SULK * sulk_scale)
        for _k in list(d.keys()):
            _base_k = DEFAULTS[_k]["base"] if _k in DEFAULTS else 0.0
            _old = float(drives.get(_k, _base_k) or 0.0)
            _new = float(d.get(_k, 0.0) or 0.0)
            if _new > _old:
                d[_k] = self._clamp(_old + damp_up(_old, _new - _old))
        if _warm_bl is not None:
            _ev = positive_eval(_warm_bl, {k: float(d.get(k, 0.0) or 0.0) for k in ("joy", "closeness")}, "warm")
            _s, _e = slot_bounds(_now().hour)
            info("positive", tag="warm", slot="%02d-%02d" % (_s, _e),
                 joy_base=_ev["baseline"]["joy"], clo_base=_ev["baseline"]["closeness"],
                 joy_now=_ev["reading"]["joy"], clo_now=_ev["reading"]["closeness"],
                 pct_joy=(_ev["pct"] or {}).get("joy"), pct_clo=(_ev["pct"] or {}).get("closeness"),
                 verdict=_ev["verdict"])
            self._pos_pending = {"at": time.monotonic(), "baseline": _ev["baseline"], "tag": "warm",
                                 "slot": "%02d-%02d" % (_s, _e), "verdict0": _ev["verdict"]}
        return d

    def _balance(self, d):
        """互斥压值（balance_table）。"""
        return balance_table(d)

    # === 启动通知与重试 ===
    async def _boot_notice(self, st, drives):
        """新进程起来后自报平安：统一走 _call_llm 生成，不拼台词池。"""
        if str(st.get("boot_run_id") or "") == _RUN_ID:
            return False
        if not boot_should_send(st, _RUN_ID):
            return False
        if getattr(self, "_boot_notice_fired", False):
            return False
        if not getattr(self, "_umo_private", ""):
            return False
        _now_dt = _now()
        _qlo, _qhi = QUIET_HOURS[0], QUIET_HOURS[1]
        _in_quiet = (_qlo <= _now_dt.hour < _qhi) if _qlo < _qhi else ((_now_dt.hour >= _qlo or _now_dt.hour < _qhi) if _qlo > _qhi else False)
        if _in_quiet:
            return False
        _prev = _parse(st.get("last_boot_notice_at") or "")
        if _prev:
            if _prev.date() == _now_dt.date():
                await self._run_db(self.save_fields, st, boot_run_id=_RUN_ID)
                return False
            _prev_delta = (_now_dt - _prev).total_seconds()
            if _prev_delta < 0.0:
                warn("boot_notice", where="clock", why="last_boot_in_future")
                await self._run_db(self.save_fields, st, boot_run_id=_RUN_ID)
                return False
            if _prev_delta < BOOT_RUN_COOLDOWN_MINUTES * 60:
                await self._run_db(self.save_fields, st, boot_run_id=_RUN_ID)
                return False
        _att = _parse(st.get("boot_attempt_at") or "")
        if _att:
            _att_delta = (_now_dt - _att).total_seconds()
            if _att_delta < 0.0:
                warn("boot_notice", where="clock", why="attempt_in_future")
                return False
            if _att_delta < BOOT_NOTICE_ATTEMPT_GAP_MIN * 60:
                return False
        # 在首个 await 前同步占位，防止并发协程或重入拍双发 boot_notice
        self._boot_notice_fired = True
        await self._run_db(self.save_fields, st, boot_attempt_at=_now_dt.isoformat(timespec="seconds"))
        text, err = await self._call_llm(SYSTEM_PROMPT, BOOT_NOTICE_PROMPT, max_tokens=80)
        text = (text or "").strip()
        if not text:
            _done = boot_note_attempt(st, _RUN_ID)
            _kv = {"boot_attempt_run": _RUN_ID,
                   "boot_attempt_n": int(st.get("boot_attempt_n") or 0)}
            if _done:
                _kv["boot_run_id"] = _RUN_ID
            else:
                self._boot_notice_fired = False
            await self._run_db(self.save_fields, st, **_kv)
            warn("boot_notice", where="llm", why=str(err or "empty"), exhausted=_done)
            return False
        self._last_reason_src = "boot_notice"
        _boot_res = await self._send_boot_with_retry(text, drives)
        if _boot_res is SEND_UNKNOWN:
            self._boot_notice_fired = True
            await self._run_db(self.save_fields, st, boot_run_id=_RUN_ID)
            warn("[astr-pulse] 重启自报结果不明，不重发、待对账：%s" % text[:24])
            return False
        if not _boot_res:
            _done = boot_note_attempt(st, _RUN_ID)
            _kv = {"boot_attempt_run": _RUN_ID,
                   "boot_attempt_n": int(st.get("boot_attempt_n") or 0)}
            if _done:
                _kv["boot_run_id"] = _RUN_ID
            else:
                self._boot_notice_fired = False
            await self._run_db(self.save_fields, st, **_kv)
            return False
        self._boot_notice_fired = True
        _boot_dt = _now()
        _cool_until = _boot_dt + timedelta(seconds=FLOOR_MIN_GAP_SEC)
        _cur_next = _parse(st.get("next_allowed") or "")
        if _cur_next is not None and _cur_next.tzinfo is None and _cool_until.tzinfo is not None:
            _cur_next = _cur_next.replace(tzinfo=_cool_until.tzinfo)
        _next_dt = _cur_next if (_cur_next and _cur_next > _cool_until) else _cool_until
        await self._run_db(
            self.save_fields, st,
            last_boot_notice_at=_boot_dt.isoformat(timespec="seconds"),
            next_allowed=_next_dt.isoformat(timespec="seconds"),
            boot_run_id=_RUN_ID,
        )
        info("[astr-pulse] 重启后自报平安：%s" % text)
        return True

    async def _send_boot_with_retry(self, text, drives):
        """报平安发送：ApiNotAvailable 退避重试，SEND_UNKNOWN 立即停手。"""
        for _attempt in range(1, BOOT_NOTICE_RETRY_MAX + 1):
            try:
                _res = await self._send(text, "boot_notice", drives, respect_quota=False)
                if _res is SEND_OK:
                    return True
                if _res is SEND_UNKNOWN:
                    warn("boot_notice", where="send", why="unknown_no_retry")
                    return SEND_UNKNOWN
                break
            except Exception as e:  # noqa: BLE001
                if type(e).__name__ != "ApiNotAvailable":
                    raise
                warn("boot_notice", where="send", attempt=_attempt, err=type(e).__name__)
                if _attempt < BOOT_NOTICE_RETRY_MAX:
                    await asyncio.sleep(BOOT_NOTICE_RETRY_GAP_SECONDS)
        warn("boot_notice", where="send", why="window_exhausted")
        return False
