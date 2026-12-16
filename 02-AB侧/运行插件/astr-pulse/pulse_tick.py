# pulse_tick.py —— pulse 引擎的「tick 演化」件:驱动条表、噪声与衰减、每拍演进、平衡与阶段口径
# 做什么:表驱动演化——_WHEN/_SCALE/DRIVE_TABLE、噪声流、_src_delta、tick_table、balance_table、eff_need/
#   stage_need_eff/stage_when_k
# 入口:tick_table/balance_table/eff_need/stage_when_k/stage_need_eff
# 判据:python3 -m compileall -q astr-pulse；16 维表驱动演化与软拉回读数一致
# 变更:2026-10-28 T10 自 pulse_engine.py 机械拆出(逐行搬运，只搬不改)
# 变更:2026-11-22 情绪 v2 第一/二批:惯性(回归速率打折)、到顶溢出、无人封顶、一天底色；五档按最强维判
# 变更:2026-12-02(Gemini 4 Neon): 切换导入至 pulse_drives/pulse_rules，移除 pulse_const 依赖
# 变更:2026-11-30(deepseek 批四): per_hour 源全开 dt_cap(长停不再按 2h 补满)；balance_table 按 dt_hours 软拉回
# ⚠ 踩过:「按拍计」的量在 5 秒拍下没折算回 300 秒基准 ⇒ 全部维度被钉在基线(2026-10-27 实测 attachment 57.3→45.2)
# 依赖:pulse_drives(常量与阈值)＋ pulse_rules(时序常量)＋ pulse_tables(STAGES/STAGE_OF)＋ pulse_text(boost_factor)＋ pluginlog；标准库 random/time/os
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


def _now():
    """⚠ 2026-10-28 T10：运行期转发 pulse_text._now（别改成导入期绑定）。

    为什么：spec/sim.py 用 txt._now = 假时钟 打桩，且只换 pulse_text／pulse_engine 两处属性。
    拆分前 tick_table 住在 pulse_engine 里，靠 eng._now = 假时钟 生效；搬走后若 from .pulse_text
    import _now，绑定发生在导入期 ⇒ 假时钟失效、sim 读数不可复现（2026-10-28 T10 实测 NameError）。
    """
    return _pulse_text._now()

# ══════════════════════════════════════════════════════════════════
# 表驱动引擎(2026-10-27 task-20 落盘；草案与双跑脚本原在 Cache/dsh-scratch/spec/，已清)
#
# 2026-10-28(S0/S1，决议 §二):旧的逐拍实现与它的环境变量开关**已删**——只剩表版一条路
#   回退看 git(`git show HEAD~1:astr-pulse/pulse_engine.py`)；对拍入口当时是 `spec/diff-legacy.py`(该件
#   2026-10-28 已删)
#   (走 wrapper、**换进程**设 env，见 spec/README「三条实测坑」；**该件 2026-10-28 已删**，现对拍看 `spec/
#   compare-baseline.py`)
#
# ⚠ 条件一律具名谓词(_WHEN/_SCALE/_ACT_SEL)，**不许 eval**:
#   草案里条件曾是字符串 + eval，落盘前全部换掉(eval 进插件既是性能坑也是注入面)
# ⚠ 阶段顺序是语义:attachment 的静默增长在旧实现里早于 noise/decay(实测第 45 拍起漂 0.0001)，
#   顺序表 STAGES 原样保留，别按"看起来更整齐"重排
# ⚠ 同一段同一维的多个源要**先求和再落地一次**:旧实现是一行语句一次 clamp+round(4)，
#   逐个源各夹一次会让 fatigue(5 个源一句)每拍多舍入 4 次
# ══════════════════════════════════════════════════════════════════
# 2026-10-28(task-26 P0 观测):每拍 top3 贡献 trace。只有 AB_PULSE_TRACE=1 才开；
#   关掉时热路径上只多一次布尔判断(不建列表、不算倍率、不拼字符串)
_TRACE = os.environ.get("AB_PULSE_TRACE") == "1"
_TRACE_N = 0   # 只在 _TRACE 打开时自增(日志里带拍号，才能对着某一拍回看)

BASE_SECONDS_T = TICK_BASE_SECONDS      # 旧实现的「5 分钟基准格」分母

_CAP_UNITS = 3.0          # units_eff 封顶(旧 L2346)
_CAP_NOISE_UNITS = 12.0   # 噪声的 units 封顶(旧 L2349)
_CAP_DT_H = 0.25          # dt_eff 封顶，小时(旧 L2382)
_QUANT = 4                # _clamp 的量化位数(旧 L2321-2326)
_RATIO_STEP = 0.02        # 归一超出度的一格(旧 _over_hits L623)
_DEBT_CAP = 3             # 欠账封顶拍数
_W_DEBT, _W_RATIO, _W_EXPR, _W_LAST, _W_ROW = 1e12, 1e9, 1e6, 1e3, 1.0


def _q(v):
    """与旧 _clamp 同口径：先夹再 round(v, 4)。"""
    return max(0.0, min(100.0, round(v, _QUANT)))


# ── 谓词表:条件全是具名函数，键名与草案里的字符串一一对应 ──────────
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
    # 2026-10-28(P3 批 1):烦躁的触发条件——「累了，而且她还在场」才谈得上烦
    #   ⚠ 工单原写 `stress>=55 and fatigue>=55 and quiet<2`：标定实测 stress 的 max 只有 31.59，
    #   55 永远打不到 ⇒ 装上就是死维(p95 11.13＝base+1)。故 stress 从「门」降为「增益」
    #   (源的 scale="stress")，门只剩「fatigue≥50 且 quiet<2」
    "fatigue_ge50_here": lambda d, c: d["fatigue"] >= 45 and c["quiet"] < 4,
    "fatigue_ge60": lambda d, c: d["fatigue"] >= 60,
    # 2026-10-28(P3 批 2):感激靠事件键(_beat 在她给东西/说软话那一拍传 gave=1)
    "she_gave": lambda d, c: bool(c.get("gave")),
    "boredom_ge88": lambda d, c: d["boredom"] >= 88,
    "boredom_lt88": lambda d, c: d["boredom"] < 88,
    "boredom_ge70": lambda d, c: d["boredom"] >= 70,   # 2026-10-28（P2d M3）：滞回带下沿
    "boredom_gt40": lambda d, c: d["boredom"] > 40,
}

_SCALE = {
    "one": lambda d, c: 1.0,
    "quiet": lambda d, c: c["quiet"],
    "quiet_hab": lambda d, c: c["quiet"] * max(0.6, 1.0 - c["quiet"] / 36.0),
    "q_fat": lambda d, c: c["q_fat"],
    "stress": lambda d, c: d["stress"],
}


# 2026-10-28(P2b ④ M5):单位字段化
#   为什么要显式写死 unit：`tick`/`tick_lin` 是「每**拍**固定量」，`per_hour` 是每小时、
#   `base300` 是每基准格(300 秒)。拍长一变，只有 tick 系按时长线性放大——线上 5 秒拍 vs
#   夹具 300 秒拍差 **60 倍**(这也是「同一条公式两种拍长读数差 60 倍」的根)。以前这个口径
#   只活在 kind 字符串里，读表的人看不出来
#   ⚠ 2026-10-28:tick/tick_lin 已改成按 units_eff 折算(见 _src_delta)，四种 kind 现在都吃 dt；
#     基准拍(5 分钟)的 units_eff=1.0，所以夹具读数不变
# ── 2026-10-29(task-22):单步限幅 ＋ 软饱和 ＋ 拆拍 ─────────────────────────
# 为什么放在这里而不是各事件里:一拍里所有来源(tick 表、_touch、没被接的罚)最后都汇到
#   一个 drives 字典；只在出口卡一次，才能保证「任何一维的单步 |Δ| ≤ EVENT_STEP_CAP」这条
#   对**全部来源**成立。超出部分不丢，记进 pending 按后续拍补回 —— 这就是「拆成多拍渐变」
EVENT_STEP_CAP = 10.0   # 值域点：单拍单维净变化上限（超出拆拍）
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
        # 软饱和只压「朝轨道去」的那一半:上行看离 100 还有多少，下行看离 0 还有多少
        #   ⚠ 首版写成 min(cur, 100-cur) 双向都压 ⇒ 贴到 100 之后连回落也被压成 0，值黏在轨上
        #   (实测撞轨 2.3%→22.5%，比不改还差)。方向必须与增益同号
        room = (100.0 - cur) if want > 0 else cur
        # 2026-11-30:软饱和只压大步事件——低基线噪声只 ±0.3,被它整流后静默一天能凭空涨 8 分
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


# 16 维:sources(base/decay 在 pulse_drives.DEFAULTS 派生；饱和阻尼是表级默认，见 SAT_DAMP，别逐维写)
# 变更:2026-11-22 16 维(总纲 v3 附录 C-3):_WHEN 与 DRIVE_TABLE 删七条下线维，sulk/fatigue 各去掉依赖它们的源
# 单位口径见 spec/sim.py 文件头与本行下方的 _src(...) 注释(A 衰减、B 每基准格、C 每小时、D 每小时带 dt 封顶、E 按拍)；
#   人读版在 spec/README.md。⚠ 2026-10-28(task-99 丙-03):这里原来指向 spec/DRIVE_SPECS.py —— 该文件不存在，
#   跟着注释去找口径的人会扑空(判据 V9「幽灵判据」正是抓这类)
DRIVE_TABLE = {
    "attachment": {
        "sources": [_src("per_hour", 0.32, "always", "quiet", True, unit="per_hour")],
    },
    # 2026-10-28(P2c M1 刀2):好奇在 tick 内一个源都没有，只能靠 _touch +3 攒；静默久了回落到 base 40
    #   再也够不到阈值。补一条 quiet_hab 慢源(不走 always 防常驻抬高；更不用 tick——tick 系在 5 秒拍上快 60 倍，见 M5 unit)
    "curiosity": {"sources": [_src("per_hour", 0.12, "always", "quiet_hab", True, unit="per_hour")]},
    "joy": {
        "sources": [_src("per_hour", -3.0, "joy_pen", None, True, unit="per_hour")],
    },
    # TD N1(2026-10-28):stress 在 tick 内本来一个源都没有(只靠 _touch/aftermath 抬)，
    #   分布被钉在 base 附近(p50 25.9/max 31.5)，over_stress 33.0 是死阈值
    #   补一条「静默升压」慢源:连续静默 ≥6h 才涨，1.0/h(per_hour＝拍长无关；不加 scale，
    #   加了会让长静默二次放大——12/h 实测 p95 冲到 52，整维过热)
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
        # 2026-10-28(P2d M3):原来 ≥88 一拍 −22 是**硬重置**(实测相邻跳变 24.14，肉眼就是锯齿)，
        #   而且它同时还牵着别的维，一掉就是 22 分。改成「滞回带 + 连续衰减」:
        #   上沿 88 以上按 12/h 抽(300 秒拍＝1/tick)、70~88 只叠 1/h，落到 70 以下才恢复 +0.4/h 生长
        #   ⚠ 下沿那条为什么只能是 −1/h:−3/h 时净增量被 decay+band 抵掉，长静默档**再也到不了 88**
        #   (实测 max 71.7)。−1/h 时净增 +1.5/h，慢爬 12h 到 88、再快速滑回 70 ⇒ 真正的滞回环
        #   ⚠ 这是**无状态**的滞回近似:不带记忆，靠「进入 88/退出 70」两个阈值分开上下行(差 18 分)，
        #   读数见 spec/baseline-20261028e(boredom jump_max 24.14，长静默档仍能跨 88)；旧注释的「1.7」该基线里查不到，2026-11-01 删
        "sources": [_src("per_hour", 0.4, "boredom_lt88", "quiet_hab", True, unit="per_hour"),
                    _src("per_hour", -12.0, "boredom_ge88", None, True, unit="per_hour"),
                    _src("per_hour", -1.0, "boredom_ge70", None, True, unit="per_hour")],
    },
    # 2026-11-22(总纲 v3 附录 C-3):烦躁/失望/怀念/体感/困/专注六行随 16 维下线删除
    # 2026-10-28(P3 批 2):感激＝事件型(sim 喂不进 gave，20 天夹具里只有 glow_ge40 那条会涨)
    "gratitude": {"sources": [_src("per_hour", 21.6, "she_gave", None, True, unit="per_hour"),
                              # TD N2(2026-10-28):慢源 0.4→0.8 —— 夹具里只有这条路会涨(gave 喂不进)
                              _src("base300", 0.8, "glow_ge40", unit="per_base300")]},
}

# 2026-10-28(P2a ③):base/decay **只留 DEFAULTS 一处**(pulse_drives)，本表只描述 sources
#   原来每个维度两处各写一份，当场就漂了一个维度(当时的 sleepiness；该维 2026-11-22 已下线)
#   ⇒ 停机后它一路积到 100，谁也说不清哪个算数。现在按维度名从 DEFAULTS 填，缺维度 import 期就炸
for _k, _row in DRIVE_TABLE.items():
    _row["base"] = float(DEFAULTS[_k]["base"])
    _row["decay"] = DEFAULTS[_k]["decay"]
if set(DRIVE_TABLE) != set(DEFAULTS):
    raise RuntimeError("DRIVE_TABLE 与 DEFAULTS 维度不一致：%s"
                       % sorted(set(DRIVE_TABLE) ^ set(DEFAULTS)))

# 2026-10-28(P2b ④ M5):unit 与 kind 必须一一对上，缺了/写错在 import 期就炸
_UNIT_OF_KIND = {"per_hour": "per_hour", "base300": "per_base300",
                 "tick": "tick_per_tick", "tick_lin": "tick_lin_per_tick"}
for _k, _row in DRIVE_TABLE.items():
    for _i, _s in enumerate(_row["sources"]):
        if _s["unit"] != _UNIT_OF_KIND[_s["k"]]:
            raise RuntimeError("%s.sources[%d] 的 unit=%r 与 kind=%r 不一致"
                               % (_k, _i, _s["unit"], _s["k"]))
# ── 表自洽自检(2026-10-27 加，必须在两张表都定义之后)────────────────
# 加一维情绪要改两处数据:DRIVE_TABLE 加行 + STAGE_OF 加同序号列表(sources 顺序决定 idx)
# ⚠ 实测:只加 DRIVE_TABLE 会在 tick_table 里抛 KeyError('新维度')——最难查的一类，提前到 import 期报
# ⚠ 2026-10-27 实测:当时 18 维(现盘维数以 DEFAULTS 为准)里有 5 维(afterglow/curiosity/shy/stress/trust)**在 tick
#   内无源**，
#   它们的驱动在 _touch/_beat/aftermath，STAGE_OF 本就不该有它们 ⇒ 只校验「有源的维度」
_KEYS_WITH_SRC = {k for k, r in DRIVE_TABLE.items() if r["sources"]}
# ⚠ 2026-10-27 task-55:这两条自检原来写成 assert —— 实测 python -O 下 assert 被整段剥掉，
#   只加 DRIVE_TABLE 不加 STAGE_OF 的坏表照样 import 成功(task-46 复核)。改显式 raise:
#   任何启动参数下都必须拦住，这是数据完整性，不是调试断言
if set(STAGE_OF) != _KEYS_WITH_SRC:
    raise RuntimeError("STAGE_OF 与有源维度不一致：%s" % sorted(set(STAGE_OF) ^ _KEYS_WITH_SRC))
for _k in _KEYS_WITH_SRC:
    if len(STAGE_OF[_k]) != len(DRIVE_TABLE[_k]["sources"]):
        raise RuntimeError("%s 的 sources 数(%d) 与 STAGE_OF(%d) 不一致"
                           % (_k, len(DRIVE_TABLE[_k]["sources"]), len(STAGE_OF[_k])))



def _tide_of(hour):
    """欲望潮汐 ±1 的形状（旧 L2412-2425）：20 点起到 1 点顶、1→6 落、6–12 谷、12→20 回升。"""
    if hour >= 20.0 or hour < 1.0:
        return 1.0
    if hour < 6.0:
        return 1.0 - (hour - 1.0) / 5.0 * 2.0
    if hour < 12.0:
        return -1.0
    return -1.0 + (hour - 12.0) / 8.0 * 2.0


_NOISE_SALT = None
def _noise_slot_rng(dim, slot):
    """按「维 × 基准格」派生的噪声流：同一格恒定，格与格之间独立（V7 拍长无关性的实现）。

    用槽号当流种子的一部分 ⇒ 细拍（60 子拍/格）与粗拍（1 拍/格）在**同一格**内拿到同一次抽取，
    格边界上两条路径重合；5 分钟基准拍的读数与改前完全一致（子拍数=1，amplitude 不变）。
    """
    global _NOISE_SALT
    if _NOISE_SALT is None:
        _NOISE_SALT = random.getrandbits(32)
    return random.Random((_NOISE_SALT << 32) ^ (zlib.crc32(dim.encode("utf-8")) & 0xFFFFFFFF) ^ (slot * 2654435761 & 0xFFFFFFFF))


def _boost_applies(src):
    """增益层只乘「上行 + 白名单单位」的源（工单 §2.2 白名单法）。

    四条禁乘清单（硬，改这里之前先读完）：
      1. `base`／`decay` —— 乘了就把「回中点」和「回中速度」一起改掉，之后所有半衰期判据作废；
      2. `THRESHOLDS`／`OVER_NEED`／`CLOSE_LIGHT`／`CLOSE_CLEAR`／`TASTE_NEED`／`DEEP_NEED_DESIRE`
         —— 阈值乘了等于偷偷改口径，命中次数不可比；
      3. `tick`／`tick_lin` 源 —— 线上 5 秒拍已放大 60 倍，再乘一层就是 90 倍；
      4. `raw < 0` 的负向源 —— 放大只会让她更快冷下来，方向反了。
    前两条根本不在源里（base/decay 在 DEFAULTS、阈值在 THRESHOLDS），所以这里只需守住 3、4。
    """
    return src["raw"] > 0 and src["unit"] in BOOST_UNITS


def _src_delta(src, snap, ctx):
    k = src["k"]
    # ⚠ 2026-10-28(V7 修源):tick/tick_lin 原来是**按拍**给的绝对量(不吃 dt)⇒ 同一物理速率在
    #   5 分钟拍与 5 秒拍下差 60 倍。实测:sulk 的 tick_lin「boredom>40 时压 sulk」在 5 分钟拍是
    #   -0.135/小时、5 秒拍是 -6.965/小时(52 倍)，这就是 V7「拍长无关性」红的真根因(不是 sulk
    #   那两条 per_hour/base300 源——它们本来就按 dt 折算，逐项读数一致)
    #   改法:按 units_eff 折算成「每基准格」量。基准拍(dt=5 分钟)的 units_eff 恰为 1.0 ⇒
    #   **5 分钟拍的读数一个字节都不变**(基线不用重生成)，只有更细的拍长被拉回同一速率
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


# ── 2026-10-28(P4 ②):增益层「四条禁乘」的 import 期自检 ─────────────────
# 断言而不是注释:注释会被下一个人无视，断言不会(改白名单或让 tick 混进来，import 直接炸)
# 必须放在 `_boost_applies` 定义之后(下面它还用得到)，所以位置在 tick_table 前面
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


# ── 2026-10-28(P5):时段表归一 + 阶段系数两条 import 期自检 ───────────────
if sorted(K_HOUR) != list(range(24)):
    raise RuntimeError("K_HOUR 必须正好 24 项（0..23），现在是 %r" % sorted(K_HOUR))
if abs(sum(K_HOUR.values()) / 24.0 - 1.0) >= 1e-6:
    raise RuntimeError("时段表没归一：Σ/24 = %.9f（必须 1±1e-6）" % (sum(K_HOUR.values()) / 24.0,))
if set(STAGE_NEED_K) != set(STAGE_ORDER) or set(STAGE_WHEN_K) != set(STAGE_ORDER):
    raise RuntimeError("阶段系数表与 STAGE_ORDER 的键不一致")
if STAGE_NEED_K[STAGE_DEFAULT] != 1.0 or STAGE_WHEN_K[STAGE_DEFAULT] != 1.0:
    raise RuntimeError("熟档必须全 1.00（恒等反证的主键），现在是 %r" % (STAGE_DEFAULT,))


def stage_need_eff(need, stage=None, hour=None):
    """① 需求阈的有效值：`need * k_stage * k_hour` —— **一处乘完**（分层各乘一次会双重惩罚）。

    hour=None 表示时段偏移没接线（夹具口径）⇒ k_hour 取 1.0，恒等反证才成立。
    """
    k = STAGE_NEED_K[stage or STAGE_DEFAULT]
    if hour is not None:
        k *= K_HOUR[hour]
    return need * k


# ── 2026-10-28(P5 ④ 段2 时段表):24 小时加性偏移 ──────────────────────────
#   两列:(fatigue 类 → over_tired 的 need, stress 类 → over_stress 的 need)，其余键恒 0
#   ⚠ 只作用**比较处**(统一走 eff_need)，THRESHOLDS/OVER_NEED/CLOSE_* 原值不动，
#     源表(DRIVE_TABLE 的 raw/base/decay)也不动——改源会让整条曲线挪位，判据 J1 直接崩
#   ⚠ 负偏移＝门槛降低＝更容易命中(夜里累了更容易说累)；正偏移＝更不易命中
#   数值来自规格 §2.2/§2.4(相邻小时跳变 ≤3 已核)
# 本进程的 run id(2026-10-28 task-120):模块 import 一次 = 一个进程一个 id
#   ⚠ 不用 uuid4 是为了它可比、可读(时间序)，也方便日志里跟时间对照
_RUN_ID = str(time.time_ns())

HOUR_OFFSET = {
    0:  (-6.0, +2.0), 1:  (-6.0, +2.0), 2:  (-5.0, +5.0), 3:  (-4.0, +6.0),
    4:  (-4.0, +6.0), 5:  (-3.0, +5.0), 6:  (-2.0, +4.0), 7:  (-1.0, +3.0),
    8:  (0.0, 0.0), 9:  (0.0, 0.0), 10: (0.0, 0.0), 11: (0.0, 0.0),
    12: (0.0, 0.0), 13: (0.0, 0.0), 14: (0.0, 0.0), 15: (0.0, 0.0),
    16: (0.0, 0.0), 17: (0.0, 0.0), 18: (-3.0, -1.0), 19: (-3.0, -1.0),
    20: (-4.0, -1.0), 21: (-4.0, 0.0), 22: (-5.0, +1.0), 23: (-6.0, +2.0),
}
# 键 → 用哪一列(不在表里的键一律不偏移)
_HOUR_KEY_COL = {"over_tired": 0, "over_stress": 1}


def eff_need(need, stage=None, hour=None, key=""):
    """需求阈的**唯一**有效值：stage/hour 乘子（stage_need_eff）＋ 时段加性偏移。

    ⚠ 为什么只有这一处：over_hits_table／_pick_reason／deep_ok_table 三处都调它——
      各写一份时，改了偏移忘了第三处，夜里「累」会走动、而「压力」不动，症状极难认。
    ⚠ hour=None（HOUR_SHIFT_ON=False 或还没接线）⇒ 偏移不施加；配合 stage=familiar
      （乘子 1.0）时 eff_need(n) == n **浮点精确相等**，恒等反证才成立。
    """
    v = stage_need_eff(need, stage, hour)
    if hour is not None:
        col = _HOUR_KEY_COL.get(key)
        if col is not None:
            v += HOUR_OFFSET[hour][col]
    return v

def stage_when_k(stage=None, hour=None):
    """② 动作门槛的倒数系数：门槛写 `60 * k`，时段按 `75 / k_hour` 折进同一个 k。"""
    k = STAGE_WHEN_K[stage or STAGE_DEFAULT]
    if hour is not None:
        k /= K_HOUR[hour]
    return k


def daily_bias(day):
    """一天底色：按日期字符串抽一次 ±DAILY_BIAS_MAX 的逐维偏移。

    同日同值、跨日不同——纯函数，不落库；落不落 st 都不影响结果，少一个状态就少一处漂
    """
    h = hashlib.sha256(str(day).encode("utf-8")).digest()
    out = {}
    for i, k in enumerate(DRIVE_TABLE):
        n = (h[(2 * i) % len(h)] << 8) | h[(2 * i + 1) % len(h)]
        out[k] = round((n / 65535.0 * 2.0 - 1.0) * DAILY_BIAS_MAX, 2)
    return out


def tick_table(drives, quiet_hours, dt_hours=BASE_DT_HOURS,
               quiet_raw=None, gave=None, boost=0.0, bias=None):
    """表驱动的一拍情绪演化。

    bias：可选的一天底色（daily_bias 的返回值）——不传就是零偏移
    惯性不走参数：它是回归速率的全局系数（INERTIA_KEEP），改常量即改全部维

    2026-10-28（S0/S1）：旧的逐拍实现已删，这里就是唯一实现；等价性读数见 `spec/README`
    与 06-落实核对/S0S1-删legacy-20261028.md（两进程对拍 17,280 拍同 sha）。
    """
    d = dict(drives)
    for k, row in DRIVE_TABLE.items():
        d.setdefault(k, row["base"])
    dt_hours = max(0.0, float(dt_hours))
    quiet_hours = max(0.0, float(quiet_hours))
    units = max(1e-3, dt_hours * 3600.0 / BASE_SECONDS_T)
    # 2026-10-28(V7 修源②):噪声按**基准格**量化——同一 300 秒格内只抽一次，按子拍数平摊
    #   为什么:噪声是随机游走，per-tick 抽样即便「方差等价」，两条路径的**具体实现**仍互相独立 ⇒
    #   5 分钟拍与 5 秒拍读到的是两次不同抽取，p95 天然差 0.1–1.5(实测同时刻平均绝对差 1.19)
    #   按格量化后:粗拍 1 子拍＝原样，细拍 60 子拍共用同一次抽取 ⇒ 两条路径在格边界上重合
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
    # 2026-10-28(P3 批 2):感激的事件键——由 _beat 在她给东西/说软话那一拍传 True；
    #   夹具与回话路径不传 ⇒ 默认 None → False(这条维在 20 天夹具里只剩 glow_ge40 那条会涨)
    ctx["gave"] = bool(gave)
    # 2026-10-28(P4):增益层乘子——boost 是 st 里的独立标量，只在这一处折算成倍数；
    #   boost=0 时 boost_factor 直接返回 1.0(热路径不乘)
    ctx["boost_mul"] = boost_factor(boost)
    trace = [] if _TRACE else None   # 关掉时是 None：下面每个 if 都不建对象
    for stage in STAGES:
        snap = dict(d)
        if stage == "noise":
            # 按基准格量化(见 ctx["slot"]/ctx["sub"]):每格抽一次，子拍平摊 ⇒ 拍长无关
            n_coarse = 0.3 * (min(1.0, _CAP_NOISE_UNITS) ** 0.5) / ctx["sub"]
            # 2026-10-28(task-85 ①):噪声**每维一条独立流**，按维名派生
            #   ⚠ 原来是单条全局流 + 逐维取数 ⇒ 加一个维，后面所有维的噪声整体错位:实测 f→h
            #   只加两维就让 21 个共存维 p95 全变(disappoint max 19.6072→19.0484，越过 19.2 ⇒ 命中 11→0)
            #   盐从全局流惰性取一次:随 seed 变(3 seed 仍有差异)，与本进程有几个维无关
            for k in d:
                d[k] = _q(d[k] + _noise_slot_rng(k, ctx["slot"]).uniform(-n_coarse, n_coarse))
            continue
        if stage == "decay":
            for k, row in DRIVE_TABLE.items():
                if row["decay"] is None:
                    continue
                dv = 1.0 - (1.0 - row["decay"]) ** ctx["units_eff"]
                # 2026-11-22(v2 §二 B7):回归目标带上一天底色，同日稳定、跨日换一点
                _base = row["base"] + (float(bias.get(k) or 0.0) if bias else 0.0)
                # 2026-11-22(v2 §二 B3):惯性＝回归速率打折，不是给误差加滤波器
                #   实测:把一阶滞后挂在误差上/步长上，回落耗时 1770 vs 1771 拍(几乎不变)——
                #   滞后跟在一个正在衰减的误差后面，反而喂出更大的拉力。要「收手慢」只能降回归速率
                #   INERTIA_KEEP=0 即无惯性(判据①的红侧就是把它设 0)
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
                # 2026-11-22(情绪数值改法 §二):贴顶让位——源项顶到 base+40 以上时，
                #   上行按剩余空间衰减，平台从 94–100 压到 70 出头；下行(total<=0)不碰
                _base40 = float(row["base"]) + 40.0
                if total > 0 and snap[dim] > _base40:
                    total *= min(1.0, max(0.0, (100.0 - snap[dim]) / (100.0 - _base40)))
                # 2026-10-28(P2c M6):饱和阻尼(表级默认，常量在 pulse_drives.SAT_DAMP)
                #   只压上行(total>0):下行也压会把回落拖慢，值域反而更黏在顶上
                if total > 0 and snap[dim] > SAT_DAMP["gt"]:
                    total *= SAT_DAMP["mul"]
                    if trace is not None:
                        trace.append((dim, "sat_damp", "gt94", total, SAT_DAMP["mul"]))
                if dim == "fatigue" and total < 0:
                    _floor = min(float(d[dim]), float(row["base"]))
                    d[dim] = _q(max(_floor, float(d[dim]) + total))
                else:
                    d[dim] = _q(d[dim] + total)
    # 2026-11-22(v2 §二 B5/B6):值层面的两条规则——长期无人封顶、到顶溢出
    #   无人时优先封顶(80 低于溢出线 96)；有人时才轮到溢出，多出来的转给承接维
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
        # 排序键固定:|增量| 降序 → 维度名 → 阶段(同值也稳定，同 seed 两跑逐字节相同)
        _top = sorted(trace, key=lambda x: (-abs(x[3]), x[0], x[1]))[:3]
        for _r, (_dm, _st, _wh, _dl, _mu) in enumerate(_top, 1):
            info("trace", tick=_TRACE_N, rank=_r, dim=_dm, when=_wh, stage=_st,
                 delta=round(_dl, 4), mul=round(_mu, 3))
    return d


BAL_SOFT_H = 6.0   # 平衡闸软拉回时间常数(小时):长停后一拍只拉回 dt/H 的越界量,不再一拍砍到线


def balance_table(d, dt_hours=None):
    """表驱动的互斥压值；与旧 _balance 等价（含压愉悦时那一行 log）。

    dt_hours 给了就按实际经过时长软拉回（时间常数 BAL_SOFT_H）：断网长停恢复时
    越界量按 dt 比例回落，不再一拍硬截断成断崖；不给＝旧硬截断口径。
    """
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
        # 2026-11-22(情绪数值改法 §三):硬 cap 会留下连续 17 条 28.0 的死值，改软逼近
        # 2026-12-02(Gemini 4 Neon):加 >28.0 守卫，避免低欲时反向抬升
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
    # 2026-11-22(总纲 v3 附录 C-3):安心维下线，这条「踏实了就压委屈」的规则一并删除
    return {k: _q(v) for k, v in d.items()}
