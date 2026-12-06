# pulse_breaker.py —— 传送门熔断与探活:NapCat 不可达时别再决策、别再调模型
# 做什么:一次只读登录探活、连续失败熔断、拍首闸(gate)、开机通知的一次性额度
# 入口:FAIL_LIMIT/PAUSE_HOURS/BOOT_MAX_ATTEMPTS/probe_transport/breaker_active/note_fail/note_ok/
#   beat_gate/boot_should_send/boot_note_attempt
# 判据:连续 note_fail 三次后 beat_gate 返回 skip；probe 传 False 且 context 不可用时 beat_gate 也返回 skip
# 变更:2026-11-22 建(空转诊断 §四:熔断＋探活＋开机通知去重)
# 变更:2026-12-02(Gemini 4 Neon): breaker_active 对 naive 时间补 now.tzinfo 并捕获 (ValueError, TypeError)
# 踩过:原来用 TCP 连端口——端口开着不代表登录有效；现在只读 get_login_info，要求 status/retcode/user_id
# 依赖:abshared.napcat_login_ok；标准库 time/datetime
# 被谁用:pulse_beat(拍首闸)、pulse_compose(发送成败记数)、pulse_engine(开机通知)
# 不许做:不发消息、不写库、不碰文案与配额；状态一律由调用方存进 st
import time
from datetime import datetime, timedelta

from .abshared import napcat_login_ok

FAIL_LIMIT = 3          # 连续失败三次就熔断(空转诊断 §四-1)
PAUSE_HOURS = 6         # 熔断六小时
PROBE_TIMEOUT_S = 0.5   # 一次探活的耗时上限(秒)
# 同一次启动只尝试一次(这一轮内部最多退避两次，见 pulse_rules.BOOT_NOTICE_RETRY_MAX)
#   常量取 1 而不是 2:一次外呼 × 内部最多两次退避 = 最多两条，与「最多两次」对齐
BOOT_MAX_ATTEMPTS = 1

PROBE_CACHE_S = 30.0    # 2026-11-24:拍长 5 秒，探活结果缓存 30 秒，别每拍都请求一次
# 2026-12-06(Neon P0): 初值 at 从 0.0 改为 None——开机/新容器不满 30 秒时
# monotonic() < 30 会命中这条初始假缓存, 直接判 NapCat 离线(CI test-s3 红即此因)
_probe_cache = {"at": None, "ok": False}


def probe_transport(host=None, port=None, timeout=PROBE_TIMEOUT_S):
    """只读探活 NapCat：`get_login_info` 有效才 True。host/port 仅为兼容旧签名，不再使用。

    2026-11-27(E组):TCP 能连不等于登录有效；改用 A 交付的 napcat_login_ok。
    """
    use_cache = host is None and port is None
    if use_cache:
        _now = time.monotonic()
        if _probe_cache["at"] is not None and _now - _probe_cache["at"] < PROBE_CACHE_S:
            return _probe_cache["ok"]
    ok = bool(napcat_login_ok(timeout=float(timeout)))
    if use_cache:
        _probe_cache["ok"] = ok
        _probe_cache["at"] = time.monotonic()
    return ok


def breaker_active(st, now):
    """熔断期内返回 True；到期或时间戳读不出返回 False（到期即恢复）。"""
    raw = str((st or {}).get("send_pause_until") or "")
    if not raw:
        return False
    try:
        until = datetime.fromisoformat(raw)
        if until.tzinfo is None and getattr(now, "tzinfo", None) is not None:
            until = until.replace(tzinfo=now.tzinfo)
        return now < until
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
        return "go", "context_only"
    if str(st.get("send_pause_until") or ""):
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
