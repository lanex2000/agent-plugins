# pulse_breaker.py —— 传送门熔断与探活:NapCat 不可达时别再决策、别再调模型
# 做什么:一次只读登录探活(napcat_login_ok)、连续失败熔断、拍首闸(gate)、开机通知的一次性额度
# 入口:FAIL_LIMIT/PAUSE_HOURS/BOOT_MAX_ATTEMPTS/napcat_login_ok/probe_transport/breaker_active/note_fail/note_ok/
#   beat_gate/boot_should_send/boot_note_attempt
# 判据:连续 note_fail 三次后 beat_gate 返回 skip；probe 传 False 且 context 不可用时 beat_gate 也返回 skip
# 变更:2026-11-22 建(空转诊断 §四:熔断＋探活＋开机通知去重)
# 变更:2026-12-02(Gemini 4 Neon): breaker_active 对 naive 时间补 now.tzinfo 并捕获 (ValueError, TypeError)
# 变更:2026-12-12[Neon小姐]: 承接 abshared.napcat_login_ok 下沉实现，仅依赖 abshared._napcat_post
# 踩过:原来用 TCP 连端口——端口开着不代表登录有效；现在只读 get_login_info，要求 status/retcode/user_id
# 依赖:abshared._napcat_post；标准库 logging/time/datetime
# 被谁用:pulse_beat(拍首闸)、pulse_send(发送成败记数)、pulse_engine(开机通知)
# 不许做:不发消息、不写库、不碰文案与配额；状态一律由调用方存进 st
import logging
import threading
import time
from datetime import datetime, timedelta

from .abnet import anapcat_post
from .abshared import _napcat_post

_log = logging.getLogger(__name__)

FAIL_LIMIT = 3          # 连续失败三次就熔断(空转诊断 §四-1)
PAUSE_HOURS = 6         # 熔断六小时
PROBE_TIMEOUT_S = 0.5   # 一次探活的耗时上限(秒)
# 同一次启动只尝试一次(这一轮内部最多退避两次，见 pulse_rules.BOOT_NOTICE_RETRY_MAX)
#   常量取 1 而不是 2:一次外呼 × 内部最多两次退避 = 最多两条，与「最多两次」对齐
BOOT_MAX_ATTEMPTS = 1

PROBE_CACHE_S = 30.0    # 2026-11-24:拍长 5 秒，探活结果缓存 30 秒，别每拍都请求一次
# 2026-12-06(Neon P0): 初值 at 从 0.0 改为 None——开机/新容器不满 30 秒时
# monotonic() < 30 会命中这条初始假缓存, 直接判 NapCat 离线(CI test-s3 红即此因)
_probe_lock = threading.Lock()
_probe_cache = {"at": None, "ok": False}


def _probe_cache_get():
    now = time.monotonic()
    with _probe_lock:
        at = _probe_cache["at"]
        if at is not None and now - at < PROBE_CACHE_S:
            return bool(_probe_cache["ok"])
    return None


def _probe_cache_set(ok: bool) -> bool:
    val = bool(ok)
    now = time.monotonic()
    with _probe_lock:
        _probe_cache["ok"] = val
        _probe_cache["at"] = now
    return val


def _check_login_payload(payload) -> bool:
    """校验 get_login_info 返回体：status=ok 且 retcode=0 且 data.user_id>0 才 True。"""
    if not isinstance(payload, dict):
        _log.warning("napcat_login_ok 响应不是对象")
        return False
    try:
        retcode = int(payload.get("retcode"))
    except (TypeError, ValueError):
        retcode = -1
    if str(payload.get("status") or "").lower() != "ok" or retcode != 0:
        _log.warning("napcat_login_ok 状态失败 status=%s retcode=%s",
                     payload.get("status"), retcode)
        return False
    data = payload.get("data")
    if not isinstance(data, dict):
        _log.warning("napcat_login_ok 响应缺 data")
        return False
    try:
        ok = int(data.get("user_id")) > 0
    except (TypeError, ValueError):
        ok = False
    if not ok:
        _log.warning("napcat_login_ok data.user_id 无效")
    return bool(ok)


async def anapcat_login_ok(timeout: float = 2.0) -> bool:
    """异步只读探活：经 abnet.anapcat_post(retry_read=True) 调 get_login_info。"""
    try:
        payload = await anapcat_post("/get_login_info", None, timeout=float(timeout), retry_read=True)
    except Exception as e:  # noqa: BLE001
        _log.warning("napcat_login_ok 请求失败 %s", type(e).__name__)
        return False
    return _check_login_payload(payload)


def napcat_login_ok(timeout=2) -> bool:
    """同步只读探活（兼容同步调用方与线程池调用）：调 get_login_info 校验登录态。"""
    try:
        payload = _napcat_post("/get_login_info", None, timeout=timeout)
    except Exception as e:  # noqa: BLE001
        _log.warning("napcat_login_ok 请求失败 %s", type(e).__name__)
        return False
    return _check_login_payload(payload)


async def aprobe_transport(timeout: float = PROBE_TIMEOUT_S) -> bool:
    """异步只读探活 NapCat：`anapcat_login_ok` 有效才 True（共用 30 秒缓存）。"""
    cached = _probe_cache_get()
    if cached is not None:
        return cached
    ok = await anapcat_login_ok(timeout=float(timeout))
    return _probe_cache_set(ok)


def probe_transport(timeout=PROBE_TIMEOUT_S):
    """只读探活 NapCat：`get_login_info` 有效才 True（带 30 秒缓存）。"""
    cached = _probe_cache_get()
    if cached is not None:
        return cached
    ok = napcat_login_ok(timeout=float(timeout))
    return _probe_cache_set(ok)


def breaker_active(st, now):
    """熔断期内返回 True；到期或时间戳读不出返回 False（到期即恢复）。"""
    raw = str((st or {}).get("send_pause_until") or "")
    if not raw:
        return False
    try:
        until = datetime.fromisoformat(raw)
        if until.tzinfo is None and getattr(now, "tzinfo", None) is not None:
            until = until.replace(tzinfo=now.tzinfo)
        return 0.0 < (until - now).total_seconds() <= PAUSE_HOURS * 3600 + 60
    # 可吞:截止时间写坏或时区不兼容就当没暂停，与"从未暂停"同一后果
    except (ValueError, TypeError):
        return False


def note_fail(st, now):
    """记一次发送失败；连续到 FAIL_LIMIT 就开熔断。返回是否**刚刚**开闸。"""
    n = int(st.get("send_fail_n") or 0) + 1
    st["send_fail_n"] = n
    if n < FAIL_LIMIT:
        return False
    st["send_fail_n"] = 0
    st["send_pause_until"] = (now + timedelta(hours=PAUSE_HOURS)).isoformat(timespec="seconds")
    return True


def note_ok(st):
    """发成功或探活恢复：计数与熔断一起清零。"""
    st["send_fail_n"] = 0
    st["send_pause_until"] = ""


def beat_gate(st, now, probe, context_ok=False):
    """拍首闸：返回 ("go"|"skip", why)。why 空串＝正常放行。

    恢复条件只有两条，写死在这儿：①到期（now 过了 send_pause_until）②到期后探活也通
    ⚠ 熔断期内**不拿探活放行**：探活通、发送照样失败（token 错／被踢）时，
      一次成功探活就能把 6 小时熔断当场清掉——那等于没有熔断。
    2026-11-27(E组):区分两条通道——NapCat 登录无效但 AstrBot context 可用时返回
      ("go","context_only")，让发送走 context 回落，而不是把整拍判死。
    探活由调用方传进来（bool），闸本身是纯函数，能离线喂。
    """
    if breaker_active(st, now):
        return "skip", "transport_down"
    if not probe and not context_ok:
        return "skip", "transport_down"
    if not probe and context_ok:
        if st.get("send_pause_until"):
            note_ok(st)
        return "go", "context_only"
    if st.get("send_pause_until"):
        note_ok(st)
        return "go", "breaker_recovered"
    return "go", ""


def boot_should_send(st, run_id):
    """同一次启动还有没有开机通知的额度（BOOT_MAX_ATTEMPTS＝1，即一次）。"""
    if str(st.get("boot_attempt_run") or "") != str(run_id):
        return True
    return int(st.get("boot_attempt_n") or 0) < BOOT_MAX_ATTEMPTS


def boot_note_attempt(st, run_id):
    """记一次开机通知尝试；返回 True＝额度用尽，这次之后不再试。"""
    if str(st.get("boot_attempt_run") or "") != str(run_id):
        st["boot_attempt_run"] = str(run_id)
        st["boot_attempt_n"] = 0
    st["boot_attempt_n"] = int(st.get("boot_attempt_n") or 0) + 1
    return st["boot_attempt_n"] >= BOOT_MAX_ATTEMPTS
