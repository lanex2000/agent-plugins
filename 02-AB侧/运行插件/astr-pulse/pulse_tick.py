# pulse_tick.py —— pulse 引擎的「tick 演化」件:驱动条表、噪声与衰减、每拍演进、平衡与阶段口径
# 做什么:表驱动演化——_WHEN/_SCALE/DRIVE_TABLE、噪声流、_src_delta、tick_table、balance_table、eff_need/
#   stage_need_eff/stage_when_k
# 入口:tick_table/balance_table/eff_need/stage_when_k/stage_need_eff
# 判据:python3 -m compileall -q astr-pulse；16 维表驱动演化与软拉回读数一致
# 变更:2026-12-02(Gemini 4 Neon): 切换导入至 pulse_drives/pulse_rules；16 维表驱动演化(惯性/到顶溢出/无人封顶/一天底色)；per_hour 全开 dt_cap，balance_table 按 dt_hours 软拉回
# 踩过:「按拍计」的量在细拍下须折算回 300 秒基准，避免维度被钉在基线
# 依赖:pulse_drives(常量与阈值) + pulse_rules(时序常量) + pulse_tables(STAGES/STAGE_OF) + pulse_text(boost_factor) + pluginlog；标准库 hashlib/os/random/time/zlib
# 被谁用:pulse_arbiter(eff_need/stage_when_k)、pulse_engine(EngineMixin 每拍)
# 不许做:不拼文案、不发消息、不读写库；不做超限仲裁(在 pulse_arbiter)
import hashlib
import os
import random
import time
import zlib

from .pluginlog import (
    info,
)
from .pulse_drives import (
    BOOST_UNITS,
    DAILY_BIAS_MAX,
    DEFAULTS,
    FATIGUE_NO_TOUCH,
    INERTIA_KEEP,
    NOBODY_CAP,
    NOBODY_CAPS,
    NOBODY_QUIET_HOURS,
    OVERFLOW_AT,
    OVERFLOW_MAP,
    K_HOUR,
    SAT_DAMP,
    STAGE_DEFAULT,
    STAGE_NEED_K,
    STAGE_ORDER,
    STAGE_WHEN_K,
)
from .pulse_rules import BASE_DT_HOURS, TICK_BASE_SECONDS
from .pulse_tables import (
    STAGES,
    STAGE_OF,
)
from .pulse_text import boost_factor
from . import pulse_text as _pulse_text


# === 时间与追踪常量 ===
def _now():
    """运行期转发 pulse_text._now(勿改成导入期绑定，以免外部替换 pulse_text._now 假时钟失效)。"""
    return _pulse_text._now()


# 表驱动引擎：条件一律用具名谓词(_WHEN/_SCALE)，禁止 eval；
# STAGES 顺序影响演化结果，同一段同一维的多源先求和再落地一次。
# 仅 AB_PULSE_TRACE=1 时开启每拍 top3 贡献日志，关闭时零额外分配。
_TRACE = os.environ.get("AB_PULSE_TRACE") == "1"
_TRACE_N = 0   # 仅 _TRACE 开启时自增

BASE_SECONDS_T = TICK_BASE_SECONDS      # 5 分钟基准格分母

_CAP_UNITS = 3.0          # units_eff 封顶
_CAP_NOISE_UNITS = 12.0   # 噪声 units 封顶
_CAP_DT_H = 0.25          # dt_eff 封顶(小时)
_QUANT = 4                # 量化小数位
_RATIO_STEP = 0.02        # 归一超出度步长
_DEBT_CAP = 3             # 欠账封顶拍数
_W_DEBT, _W_RATIO, _W_EXPR, _W_LAST, _W_ROW = 1e12, 1e9, 1e6, 1e3, 1.0


def _q(v):
    """夹紧到 [0, 100] 并 round 到 _QUANT 位。"""
    return max(0.0, min(100.0, round(v, _QUANT)))


# 谓词表：条件全部为具名函数
_WHEN = {
    "always": lambda d, c: True,
    "attach_gt94": lambda d, c: d["attachment"] > 94,
    "missing_gt94": lambda d, c: d["missing"] > 94,
    "stress_ge55": lambda d, c: d["stress"] >= 18,
    "joy_pen": lambda d, c: d["stress"] >= 20 and d["joy"] > DEFAULTS["joy"]["base"],
    "quiet_ge2": lambda d, c: c["quiet"] >= 2.0,
    "quiet_ge3": lambda d, c: c["quiet"] >= 3.0,
    "quiet_ge6": lambda d, c: c["quiet"] >= 6.0,
    "joy_ge75": lambda d, c: d["joy"] >= 24,
    "glow_ge40": lambda d, c: d["afterglow"] >= 22,
    "attach_ge65_night": lambda d, c: d["attachment"] >= 45 and c["night"],
    "close_ge55": lambda d, c: d["closeness"] >= 33.3,
    "fat_day_active": lambda d, c: (c["quiet"] < 2.0 and 7 <= c["hour"] < 23) or (c["quiet"] < 1.5 and 6 <= c["hour"] < 7),
    "fat_night_owl": lambda d, c: c["quiet"] < 1.5 and (c["hour"] >= 23 or c["hour"] < 6),
    "fat_day_rest": lambda d, c: c["quiet"] >= 2.0 and 8 <= c["hour"] < 24,
    "fat_night_sleep": lambda d, c: c["quiet"] >= 1.5 and 0 <= c["hour"] < 8,
    "fatigue_ge50_here": lambda d, c: d["fatigue"] >= 45 and c["quiet"] < 4,
    "fatigue_ge60": lambda d, c: d["fatigue"] >= 60,
    "she_gave": lambda d, c: bool(c.get("gave")),
    "boredom_ge88": lambda d, c: d["boredom"] >= 88,
    "boredom_lt88": lambda d, c: d["boredom"] < 88,
    "boredom_ge70": lambda d, c: d["boredom"] >= 70,   # 滞回带下沿
    "boredom_gt40": lambda d, c: d["boredom"] > 40,
}

_SCALE = {
    "one": lambda d, c: 1.0,
    "quiet": lambda d, c: c["quiet"],
    "quiet_hab": lambda d, c: c["quiet"] * max(0.6, 1.0 - c["quiet"] / 36.0),
    "q_fat": lambda d, c: c["q_fat"],
    "stress": lambda d, c: d["stress"],
}


# 单步限幅 + 软饱和 + 拆拍：出口处统一对全部来源生效，超出部分记入 pending 由后续拍补回
# === 步长限幅与软饱和 ===
EVENT_STEP_CAP = 10.0   # 值域点：单拍单维净变化上限(超出拆拍)
SAT_SOFT_R = 25.0       # 值域点：离 0／100 少于 R 点时，增益按 R/SAT_SOFT_R 线性衰减


def limit_step(old, new, pending=None, cap=EVENT_STEP_CAP, sat_r=SAT_SOFT_R):
    """一拍出口的单步限幅＋软饱和；返回 (限幅后 drives, 新 pending)。

    软饱和：朝轨道方向的增益乘 min(1, 剩余空间 / sat_r) —— 离 0 还有 R 点时，负向增益最多按 R/25 打折，
            所以贴边那一拍只会走很小一步，不会一盏灯直接顶到 0／100。
    拆拍：被 cap 截下的余量按维记进 pending，下一拍连同新增量一起走（仍受同样的 cap 与饱和约束），
          因此一次 +45 的事件会在 5 拍左右走完，而不是一拍跳到 93.3。
    """
    out = dict(new)
    pend = dict(pending or {})
    for k, v in new.items():
        cur = float(old.get(k, v) or 0.0)
        try:
            want = float(v) - cur + float(pend.pop(k, 0.0) or 0.0)
        # 可吞:外部写进来的期望值不是数，跳过这一维，别的维照走
        except (TypeError, ValueError):
            continue
        if want == 0.0:
            out[k] = cur
            continue
        # 软饱和只压朝轨道去的一侧：上行看离 100 的余量，下行看离 0 的余量
        room = (100.0 - cur) if want > 0 else cur
        # 软饱和只压大步事件(|want| > 2.0)，避免小幅噪声被单向整流
        mul = max(0.0, min(1.0, room / sat_r)) if sat_r > 0 and abs(want) > 2.0 else 1.0
        want *= mul
        step = max(-cap, min(cap, want))
        left = want - step
        out[k] = _q(cur + step)
        if abs(left) > 1e-6:
            pend[k] = left
    return out, pend


def _src(kind, raw, when, scale=None, dt_cap=False, of=None, off=None, unit=None):
    return {"k": kind, "raw": raw, "when": when, "scale": scale,
            "dt_cap": dt_cap, "of": of, "off": off, "unit": unit}


# 16 维源表(base/decay 由 pulse_drives.DEFAULTS 注入；饱和阻尼见 SAT_DAMP)
# === 驱动力配置主表 ===
DRIVE_TABLE = {
    "attachment": {
        "sources": [_src("per_hour", 0.32, "always", "quiet", True, unit="per_hour")],
    },
    "curiosity": {"sources": [_src("per_hour", 0.12, "always", "quiet_hab", True, unit="per_hour")]},
    "joy": {
        "sources": [_src("per_hour", -3.0, "joy_pen", None, True, unit="per_hour")],
    },
    "stress": {"sources": [_src("per_hour", 1.0, "quiet_ge6", None, True, unit="per_hour")]},
    "fatigue": {
        "sources": [_src("per_hour", 1.2, "fat_day_active", None, True, unit="per_hour"),
                    _src("per_hour", 5.5, "fat_night_owl", None, True, unit="per_hour"),
                    _src("per_hour", -2.5, "fat_day_rest", None, True, unit="per_hour"),
                    _src("per_hour", -6.0, "fat_night_sleep", None, True, unit="per_hour")],
    },
    "missing": {
        "sources": [_src("per_hour", 0.28, "always", "quiet_hab", True, unit="per_hour")],
    },
    "sulk": {
        "sources": [_src("per_hour", 0.28, "quiet_ge2", "quiet", True, unit="per_hour")],
    },
    "pride": {
        "sources": [_src("base300", 1.4, "joy_ge75", unit="per_base300"),
                    _src("base300", 0.6, "glow_ge40", unit="per_base300")],
    },
    "shy": {"sources": []},
    "anticipation": {
        "sources": [_src("per_hour", 0.12, "always", "quiet", True, unit="per_hour")],
    },
    "desire": {
        "sources": [_src("per_hour", 0.8, "always", "tide", True, unit="per_hour"),
                    _src("base300", 1.3, "attach_ge65_night", unit="per_base300"),
                    _src("base300", 0.5, "close_ge55", unit="per_base300"),
                    _src("per_hour", -0.5, "quiet_ge6", None, True, unit="per_hour")],
    },
    "closeness": {
        "sources": [_src("base300", 0.5, "close_ge55", unit="per_base300"),
                    _src("per_hour", -0.4, "quiet_ge6", None, True, unit="per_hour")],
    },
    "afterglow": {"sources": []},
    "trust": {"sources": []},
    "boredom": {
        # 无状态滞回带：>=88 快速回落(-12/h)，70~88 缓降(-1/h)，<70 缓慢累积
        "sources": [_src("per_hour", 0.4, "boredom_lt88", "quiet_hab", True, unit="per_hour"),
                    _src("per_hour", -12.0, "boredom_ge88", None, True, unit="per_hour"),
                    _src("per_hour", -1.0, "boredom_ge70", None, True, unit="per_hour")],
    },
    "gratitude": {"sources": [_src("per_hour", 21.6, "she_gave", None, True, unit="per_hour"),
                              _src("base300", 0.8, "glow_ge40", unit="per_base300")]},
}

# base/decay 只留 DEFAULTS 一处，此处按维度名注入并在 import 期校验一致
for _k, _row in DRIVE_TABLE.items():
    _row["base"] = float(DEFAULTS[_k]["base"])
    _row["decay"] = DEFAULTS[_k]["decay"]
if set(DRIVE_TABLE) != set(DEFAULTS):
    raise RuntimeError("DRIVE_TABLE 与 DEFAULTS 维度不一致：%s"
                       % sorted(set(DRIVE_TABLE) ^ set(DEFAULTS)))

# unit 与 kind 一一对应校验(import 期)
_UNIT_OF_KIND = {"per_hour": "per_hour", "base300": "per_base300",
                 "tick": "tick_per_tick", "tick_lin": "tick_lin_per_tick"}
for _k, _row in DRIVE_TABLE.items():
    for _i, _s in enumerate(_row["sources"]):
        if _s["unit"] != _UNIT_OF_KIND[_s["k"]]:
            raise RuntimeError("%s.sources[%d] 的 unit=%r 与 kind=%r 不一致"
                               % (_k, _i, _s["unit"], _s["k"]))

# 表自洽自检(用 raise 不用 assert，防 python -O 剥离)：只校验有源的维度
_KEYS_WITH_SRC = {k for k, r in DRIVE_TABLE.items() if r["sources"]}
if set(STAGE_OF) != _KEYS_WITH_SRC:
    raise RuntimeError("STAGE_OF 与有源维度不一致：%s" % sorted(set(STAGE_OF) ^ _KEYS_WITH_SRC))
for _k in _KEYS_WITH_SRC:
    if len(STAGE_OF[_k]) != len(DRIVE_TABLE[_k]["sources"]):
        raise RuntimeError("%s 的 sources 数(%d) 与 STAGE_OF(%d) 不一致"
                           % (_k, len(DRIVE_TABLE[_k]["sources"]), len(STAGE_OF[_k])))



# === 潮汐噪声与源增量 ===
def _tide_of(hour):
    """欲望潮汐 ±1 曲线：20 点到 1 点顶、1→6 落、6–12 谷、12→20 回升。"""
    if hour >= 20.0 or hour < 1.0:
        return 1.0
    if hour < 6.0:
        return 1.0 - (hour - 1.0) / 5.0 * 2.0
    if hour < 12.0:
        return -1.0
    return -1.0 + (hour - 12.0) / 8.0 * 2.0


_NOISE_SALT = None
def _noise_slot_rng(dim, slot):
    """按「维 × 基准格」派生的独立噪声流：同格恒定、跨格独立，保障拍长无关性。"""
    global _NOISE_SALT
    if _NOISE_SALT is None:
        _NOISE_SALT = random.getrandbits(32)
    return random.Random((_NOISE_SALT << 32) ^ (zlib.crc32(dim.encode("utf-8")) & 0xFFFFFFFF) ^ (slot * 2654435761 & 0xFFFFFFFF))


def _boost_applies(src):
    """增益层只作用于「正向(raw > 0) + 白名单单位(BOOST_UNITS)」的源。"""
    return src["raw"] > 0 and src["unit"] in BOOST_UNITS


def _src_delta(src, snap, ctx):
    k = src["k"]
    # tick/tick_lin 按 units_eff 折算回 300 秒基准格，确保不同拍长下速率一致
    if k == "tick":
        return src["raw"] * ctx["units_eff"]
    if k == "tick_lin":
        return src["raw"] * max(0.0, snap[src["of"]] - src["off"]) * ctx["units_eff"]
    if k == "base300":
        d = src["raw"] * ctx["units_eff"]
        return d * ctx["boost_mul"] if _boost_applies(src) else d
    step = ctx["dt_eff"] if src["dt_cap"] else ctx["dt"]
    if src["scale"] == "tide":
        d = src["raw"] * ctx["tide"] * ctx["dt_eff"]
        return d * ctx["boost_mul"] if _boost_applies(src) else d
    d = src["raw"] * _SCALE[src["scale"] or "one"](snap, ctx) * step
    return d * ctx["boost_mul"] if _boost_applies(src) else d


# 增益层白名单与禁乘规则 import 期自检
if set(BOOST_UNITS) != {"per_hour", "per_base300"}:
    raise RuntimeError("BOOST_UNITS 只能是 per_hour／per_base300，现在是 %r" % (BOOST_UNITS,))
_TICK_UNITS = {"tick_per_tick", "tick_lin_per_tick"}
if _TICK_UNITS & set(BOOST_UNITS):
    raise RuntimeError("禁乘清单第 3 条：tick 系不得进增益层白名单")
_UNKNOWN_UNITS = set(BOOST_UNITS) - set(_UNIT_OF_KIND.values())
if _UNKNOWN_UNITS:
    raise RuntimeError("BOOST_UNITS 里有不存在的单位：%r" % sorted(_UNKNOWN_UNITS))
for _k, _row in DRIVE_TABLE.items():
    for _s in _row["sources"]:
        if _s["unit"] in _TICK_UNITS and _boost_applies(_s):
            raise RuntimeError("禁乘清单第 3 条：%s 有 tick 源进了增益层" % _k)
        if _s["raw"] <= 0 and _boost_applies(_s):
            raise RuntimeError("禁乘清单第 4 条：%s 的负向源被乘了" % _k)


# 时段表归一与阶段系数 import 期自检
if sorted(K_HOUR) != list(range(24)):
    raise RuntimeError("K_HOUR 必须正好 24 项（0..23），现在是 %r" % sorted(K_HOUR))
if abs(sum(K_HOUR.values()) / 24.0 - 1.0) >= 1e-6:
    raise RuntimeError("时段表没归一：Σ/24 = %.9f（必须 1±1e-6）" % (sum(K_HOUR.values()) / 24.0,))
if set(STAGE_NEED_K) != set(STAGE_ORDER) or set(STAGE_WHEN_K) != set(STAGE_ORDER):
    raise RuntimeError("阶段系数表与 STAGE_ORDER 的键不一致")
if STAGE_NEED_K[STAGE_DEFAULT] != 1.0 or STAGE_WHEN_K[STAGE_DEFAULT] != 1.0:
    raise RuntimeError("熟档必须全 1.00（恒等反证的主键），现在是 %r" % (STAGE_DEFAULT,))


# === 阶段系数与偏置 ===
def stage_need_eff(need, stage=None, hour=None):
    """需求阈有效值：need * k_stage * k_hour(hour=None 时 k_hour=1.0)。"""
    k = STAGE_NEED_K[stage or STAGE_DEFAULT]
    if hour is not None:
        k *= K_HOUR[hour]
    return need * k


# 进程 run id(模块 import 一次生成一个可比时间序 id)
_RUN_ID = str(time.time_ns())

# 24 小时加性偏移(两列依次为 over_tired 与 over_stress；仅作用于 eff_need 比较处)
HOUR_OFFSET = {
    0:  (-6.0, +2.0), 1:  (-6.0, +2.0), 2:  (-5.0, +5.0), 3:  (-4.0, +6.0),
    4:  (-4.0, +6.0), 5:  (-3.0, +5.0), 6:  (-2.0, +4.0), 7:  (-1.0, +3.0),
    8:  (0.0, 0.0), 9:  (0.0, 0.0), 10: (0.0, 0.0), 11: (0.0, 0.0),
    12: (0.0, 0.0), 13: (0.0, 0.0), 14: (0.0, 0.0), 15: (0.0, 0.0),
    16: (0.0, 0.0), 17: (0.0, 0.0), 18: (-3.0, -1.0), 19: (-3.0, -1.0),
    20: (-4.0, -1.0), 21: (-4.0, 0.0), 22: (-5.0, +1.0), 23: (-6.0, +2.0),
}
_HOUR_KEY_COL = {"over_tired": 0, "over_stress": 1}


def eff_need(need, stage=None, hour=None, key=""):
    """需求阈唯一有效值：stage/hour 乘子(stage_need_eff) + 时段加性偏移。

    hour=None 且 stage=familiar 时返回原值 need。
    """
    v = stage_need_eff(need, stage, hour)
    if hour is not None:
        col = _HOUR_KEY_COL.get(key)
        if col is not None:
            v += HOUR_OFFSET[hour][col]
    return v

def stage_when_k(stage=None, hour=None):
    """动作门槛系数：k_stage / k_hour。"""
    k = STAGE_WHEN_K[stage or STAGE_DEFAULT]
    if hour is not None:
        k /= K_HOUR[hour]
    return k


def daily_bias(day):
    """一天底色：按日期字符串派生 ±DAILY_BIAS_MAX 的逐维偏移(纯函数，同日同值)。"""
    h = hashlib.sha256(str(day).encode("utf-8")).digest()
    out = {}
    for i, k in enumerate(DRIVE_TABLE):
        n = (h[(2 * i) % len(h)] << 8) | h[(2 * i + 1) % len(h)]
        out[k] = round((n / 65535.0 * 2.0 - 1.0) * DAILY_BIAS_MAX, 2)
    return out


# === 节拍推进与平衡闸 ===
def tick_table(drives, quiet_hours, dt_hours=BASE_DT_HOURS,
               quiet_raw=None, gave=None, boost=0.0, bias=None):
    """表驱动的一拍情绪演化(bias 为可选的一天底色；惯性由 INERTIA_KEEP 全局控制)。"""
    d = dict(drives)
    for k, row in DRIVE_TABLE.items():
        d.setdefault(k, row["base"])
    dt_hours = max(0.0, float(dt_hours))
    quiet_hours = max(0.0, float(quiet_hours))
    units = max(1e-3, dt_hours * 3600.0 / BASE_SECONDS_T)
    # 噪声按 300 秒基准格量化，同一格内只抽一次并按子拍数平摊
    _dt_sec = max(1e-3, dt_hours * 3600.0)
    _sub = max(1, int(round(BASE_SECONDS_T / _dt_sec)))
    ctx = {"quiet": quiet_hours, "dt": dt_hours, "slot": int(_now().timestamp() // BASE_SECONDS_T), "sub": _sub,
           "units_eff": min(units, _CAP_UNITS),
           "dt_eff": min(dt_hours, _CAP_DT_H),
           "q_fat": min(max(0.0, float(quiet_raw if quiet_raw is not None else quiet_hours)), 96.0)}
    hour_f = _now().hour + _now().minute / 60.0
    ctx["tide"] = _tide_of(hour_f)
    ctx["night"] = _now().hour >= 22 or _now().hour < 3
    ctx["hour"] = _now().hour
    ctx["gave"] = bool(gave)
    ctx["boost_mul"] = boost_factor(boost)
    trace = [] if _TRACE else None   # 关闭时不建列表
    for stage in STAGES:
        snap = dict(d)
        if stage == "noise":
            n_coarse = 0.3 * (min(1.0, _CAP_NOISE_UNITS) ** 0.5) / ctx["sub"]
            # 每维使用独立噪声流(按维名+槽号派生)，增删维度不影响其他维
            for k in d:
                d[k] = _q(d[k] + _noise_slot_rng(k, ctx["slot"]).uniform(-n_coarse, n_coarse))
            continue
        if stage == "decay":
            for k, row in DRIVE_TABLE.items():
                if row["decay"] is None:
                    continue
                dv = 1.0 - (1.0 - row["decay"]) ** ctx["units_eff"]
                # 回归目标叠加上一天底色
                _base = row["base"] + (float(bias.get(k) or 0.0) if bias else 0.0)
                # 惯性通过折减回归速率实现(INERTIA_KEEP=0 即无惯性)
                step = (_base - d[k]) * dv * (1.0 - INERTIA_KEEP)
                if trace is not None:
                    trace.append((k, stage, "base", step, 1.0))
                d[k] = _q(d[k] + step)
            continue
        for dim, row in DRIVE_TABLE.items():
            total = 0.0
            touched = False
            for idx, src in enumerate(row["sources"]):
                if STAGE_OF[dim][idx] != stage:
                    continue
                if not _WHEN[src["when"]](snap, ctx):
                    continue
                delta = _src_delta(src, snap, ctx)
                total += delta
                touched = True
                if trace is not None:
                    trace.append((dim, stage, src["when"], delta, 1.0))
            if touched:
                # 贴顶让位：源项超过 base+40 时只衰减上行(total > 0)
                _base40 = float(row["base"]) + 40.0
                if total > 0 and snap[dim] > _base40:
                    total *= min(1.0, max(0.0, (100.0 - snap[dim]) / (100.0 - _base40)))
                # 饱和阻尼：超过 SAT_DAMP["gt"] 时只压上行，不拖慢回落
                if total > 0 and snap[dim] > SAT_DAMP["gt"]:
                    total *= SAT_DAMP["mul"]
                    if trace is not None:
                        trace.append((dim, "sat_damp", "gt94", total, SAT_DAMP["mul"]))
                if dim == "fatigue" and total < 0:
                    _floor = min(float(d[dim]), float(row["base"]))
                    d[dim] = _q(max(_floor, float(d[dim]) + total))
                else:
                    d[dim] = _q(d[dim] + total)
    # 长期无人封顶优先于到顶溢出；有人时超过 OVERFLOW_AT 的部分按比例转给承接维
    for dim in list(d):
        _tgt, _ratio = OVERFLOW_MAP.get(dim, ("", 0.0))
        _nobody = quiet_hours >= NOBODY_QUIET_HOURS and dim in ("missing", "sulk")
        _ncap = NOBODY_CAPS.get(dim, NOBODY_CAP)
        _top = min(_ncap, OVERFLOW_AT) if (_nobody and _tgt) else (
            _ncap if _nobody else (OVERFLOW_AT if _tgt else 100.0))
        if d[dim] <= _top:
            continue
        _over = d[dim] - _top
        d[dim] = _q(_top)
        if not _nobody and _tgt and _ratio:
            d[_tgt] = _q(min(100.0, float(d[_tgt]) + _over * _ratio))
            if trace is not None:
                trace.append((dim, "overflow", _tgt, _over * _ratio, _ratio))
    if trace:
        global _TRACE_N
        _TRACE_N += 1
        _top = sorted(trace, key=lambda x: (-abs(x[3]), x[0], x[1]))[:3]
        for _r, (_dm, _st, _wh, _dl, _mu) in enumerate(_top, 1):
            info("trace", tick=_TRACE_N, rank=_r, dim=_dm, when=_wh, stage=_st,
                 delta=round(_dl, 4), mul=round(_mu, 3))
    return d


BAL_SOFT_H = 6.0   # 平衡闸软拉回时间常数(小时)


def balance_table(d, dt_hours=None):
    """表驱动互斥压值；传入 dt_hours 时按 BAL_SOFT_H 软拉回，不传则硬截断。"""
    d = dict(d)
    _keep = None if dt_hours is None else max(0.0, min(1.0, 1.0 - max(0.0, float(dt_hours)) / BAL_SOFT_H))

    def cur(k, dflt=0.0):
        return float(d.get(k, dflt) or 0.0)

    def pull(field, limit):
        _cur = cur(field)
        if _cur > limit:
            d[field] = limit + (_cur - limit) * _keep if _keep is not None else limit

    def cap(field, limit):
        pull(field, limit)

    def cap_joy(limit, why):
        _cur = cur("joy")
        if _cur - limit >= 1.0:
            info("[astr-pulse] 平衡闸压愉悦：%s ⇒ 上限 %.0f（joy %.1f→%.1f）"
                        % (why, limit, _cur, limit))
        pull("joy", limit)

    _snap = dict(d)
    ctx = {"joy": _snap.get("joy", 0.0), "sulk": _snap.get("sulk", 0.0),
           "missing": _snap.get("missing", 0.0), "stress": _snap.get("stress", 0.0),
           "fatigue": _snap.get("fatigue", 0.0), "desire": _snap.get("desire", 0.0),
           "closeness": _snap.get("closeness", 0.0),
           "afterglow": _snap.get("afterglow", 0.0), "trust": _snap.get("trust", DEFAULTS["trust"]["base"])}
    _BAL_WHEN = {
        "joy_ge75": ctx["joy"] >= 24,
        "stress_ge75": ctx["stress"] >= 22,
        "fatigue_ge88": ctx["fatigue"] >= FATIGUE_NO_TOUCH,
        "sulk_ge58": ctx["sulk"] >= 58,
        "glow_ge40": ctx["afterglow"] >= 22,
        "trust_le40": ctx["trust"] <= 9.0,
    }
    if _BAL_WHEN["joy_ge75"]:
        cap("sulk", 40.0)
        cap("missing", 72.0)
    if _BAL_WHEN["stress_ge75"]:
        cap("desire", 35.0)
        cap_joy(70.0, "压力 %.0f≥75" % ctx["stress"])
    if _BAL_WHEN["fatigue_ge88"]:
        # 软逼近 28.0；加 >28.0 守卫避免低欲时反向抬升
        if cur("desire") > 28.0:
            d["desire"] = 28.0 + (cur("desire") - 28.0) * 0.5
        cap("closeness", 48.0)
    if _BAL_WHEN["sulk_ge58"]:
        cap_joy(62.0, "委屈 %.0f≥58" % ctx["sulk"])
        if ctx["afterglow"] < 25:
            cap("desire", 40.0)
    if _BAL_WHEN["glow_ge40"]:
        cap("stress", 45.0)
        cap("sulk", 30.0)
    if _BAL_WHEN["trust_le40"]:
        cap("closeness", 52.0)
    return {k: _q(v) for k, v in d.items()}
