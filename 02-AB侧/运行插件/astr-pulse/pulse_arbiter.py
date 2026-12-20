# pulse_arbiter.py —— pulse 引擎的「仲裁」件:超限命中、档位、deep 放行与动作取用
# 做什么:看状态定动作——over_hits_table/over_level_table/tier_table/deep_ok_table/resolve_table
# 入口:resolve_table/over_hits_table/tier_table/deep_ok_table
# 判据:python3 -m compileall -q astr-pulse；同参数仲裁读数与拆前逐字一致
# 变更:2026-12-02(Gemini 4 Neon): 切换导入至 pulse_drives，移除 pulse_const 依赖
# 踩过:_tier_by_state 垫片原不接 stage 导致生档下与 resolve_table 不一致
# 依赖:pulse_drives(阈值与权重) + pulse_tick(eff_need/stage_when_k)
# 被谁用:pulse_engine(EngineMixin 取仲裁结果)
# 不许做:不演化驱动条、不拼文案、不发消息、不读写库

from .pulse_drives import (
    GROUP_K,
    GROUP_K_DEFAULT,
    HOUR_SHIFT_ON,
    OVERDRIVE_DAILY_CAP,
    OVER_NEED,
    STAGE_DEFAULT,
    TASTE_PEAK,
)
from .pulse_tables import (
    ACTION_TABLE,
    _ACT_SEL,
    _ACT_WHEN,
)


from .pulse_tick import (
    _DEBT_CAP,
    _RATIO_STEP,
    eff_need,
    stage_when_k,
)
from .pulse_text import taste_peak_act, taste_peak_counts
from . import pulse_text as _pulse_text


# === 基础工具与排序 ===
def _now():
    """运行期转发 pulse_text._now（避免导入期绑定导致测试假时钟失效）。"""
    return _pulse_text._now()

# ── 超限仲裁/档位/动作解析的表实现 ──────────────────────────────
def _expr_rank(key, hit_keys):
    """表达优先：双线并存时 taste 先、close 次；单独 close 仍 0。"""
    if key == "over_taste" and "over_close" in hit_keys:
        return 0
    if key == "over_close":
        return 1 if "over_taste" in hit_keys else 0
    return 2


# === 越界与等级判定 ===
def over_level_table(v, need):
    """peak 线：比阈值再高 2 分（以 100 封顶）。"""
    return "peak" if v >= min(100.0, need + 2.0) else "over"


def over_hits_table(drives, last_key="", pending=None, stage=None, hour=None, group=False):
    """命中排序：五层（欠账 / 归一超出度 0.02 一格 / 表达优先 / last_key / 表序）。

    需求阈经 eff_need 按 stage/hour 折算；group=True 时再除以 GROUP_K[key]（0.0 直接跳过防除零）。
    """
    order = [k for k, _dim, _need in OVER_NEED]
    best = {}
    for key, dim, need in OVER_NEED:
        v = float(drives.get(dim, 0.0) or 0.0)
        need = eff_need(need, stage, hour, key)
        if group:
            _kg = float(GROUP_K.get(key, GROUP_K_DEFAULT))
            if _kg <= 0.0:
                continue            # 群聊恒 0：不命中(不是 need/0)
            need = need / _kg       # 阈值抬 1/k 倍＝更难命中
        if v < need:
            continue
        r = (v - need) / max(1.0, 100.0 - need)
        cur = best.get(key)
        if cur is None or r > cur[0]:
            best[key] = (r, key, dim, need)
    keys = set(best)
    pend = pending or {}
    out = list(best.values())
    out.sort(key=lambda x: (-min(_DEBT_CAP, int(pend.get(x[1], 0))),
                            -round(x[0] / _RATIO_STEP),
                            _expr_rank(x[1], keys),
                            0 if x[1] != last_key else 1,
                            order.index(x[1])))
    return out


def tier_table(over=None, line="", deep_ok=False, stage=None):
    """档位路由：浅尝→情爱(sex)、接触→亲密(clear/light)、其余 daily；生档禁 clear/sex。

    deep 档已退役（不再产出 deep）；时段偏移不作用于本函数。
    """
    _stage = stage or STAGE_DEFAULT
    if _stage == "new":
        _t = _tier_base(over, line)
        return "daily" if _t in ("clear", "sex") else _t
    return _tier_base(over, line)


def _tier_base(over=None, line=""):
    """档位路由原实现（deep 分支已退役；deep_ok 参数保留在调用面但不再影响结果）。"""
    key = str((over or {}).get("key") or "")
    act = str((over or {}).get("act") or "")
    line = str(line or "")
    if key == "over_taste" or act == "ask_for_it" or line == "ask":
        # deep 已退役，一律落到 sex
        return "sex"
    if key == "over_close" or act in ("ask_touch", "lean_in", "hold_me", "come_here"):
        return "clear" if (act in ("hold_me", "come_here") or line == "clear") else "light"
    if line == "clear":
        return "clear"
    if line == "light":
        return "light"
    return "daily"


# === 深度与群聊判定 ===
def deep_ok_table(drives, in_scene, ask_today, deep_in_week, line="", stage=None, hour=None):
    """deep 档已退役：恒 False（保留签名兼容旧调用与夹具）。"""
    return False


def _umo_is_group(umo):
    """umo 形如 <adapter>:<Kind>:<id>；第二段含 group/temp 即群（判段，不判子串）。"""
    _parts = str(umo or "").split(":")
    _kind = (_parts[1] if len(_parts) >= 3 else "").lower()
    return ("group" in _kind) or ("temp" in _kind)


def chat_is_group(st, umo=None):
    """判定主动消息目标是否为群聊（优先使用传入 umo，否则按 umo_private/umo/umo_group 兜底）。"""
    target = str(umo or "")
    if not target:
        st = st or {}
        target = str(st.get("umo_private") or st.get("umo") or st.get("umo_group") or "")
    return _umo_is_group(target)


# === 决策仲裁主表 ===
def resolve_table(drives, st, window, last_key="", pending=None, umo=None):
    """动作解析：按 ACTION_TABLE 逐条 first-match。"""
    g = lambda k, dflt=0.0: float(drives.get(k, dflt) or 0.0)
    # 阶段逐拍只读 st["stage"](日级更新在 _stage_update)；时段偏移受 HOUR_SHIFT_ON 控制
    _stage = st.get("stage") or STAGE_DEFAULT
    _hour = _now().hour if HOUR_SHIFT_ON else None
    hits = over_hits_table(drives, last_key, pending, stage=_stage, hour=_hour,
                           group=chat_is_group(st, umo))
    if not hits:
        return None
    _ratio, key, dim, need = hits[0]
    lv = over_level_table(g(dim), need)
    # desire 顶格(>=TASTE_PEAK)走三档出口(索取→自抑→描述)；自抑向不计入日上限
    if key == "over_taste" and g("desire") >= TASTE_PEAK:
        act = taste_peak_act(drives)
        _over_day = st.get("over_day")
        used = int(st.get("over_n", 0) or 0) if (not _over_day or _over_day == _now().strftime("%Y-%m-%d")) else 0
        if not taste_peak_counts(act) or used < OVERDRIVE_DAILY_CAP:
            # peak=True 标记顶格三档实际出手，供调用方与探针区分普通档
            return {"act": act, "burst": 1,
                    "silence_min": 90 if act == "swallow_it" else 0,
                    "key": "over_taste", "lvl": lv, "peak": True}
        # 名额用尽必须在此收手，避免落入 ACTION_TABLE 被升级成 ask_for_it
        return None
    ctx = {"window": window, "lv": lv, "k_act": stage_when_k(_stage, _hour),
           "stage": _stage, "trust": g("trust", 55.0),
           "fatigue": g("fatigue"), "closeness": g("closeness"),
           "stress": g("stress"), "joy": g("joy"), "afterglow": g("afterglow")}
    for when, spec in ACTION_TABLE[key]:
        if not _ACT_WHEN[when](ctx):
            continue
        act = spec["act"] if "act" in spec else _ACT_SEL[spec["act_sel"]](ctx)
        return {"act": act, "burst": spec["burst"], "silence_min": spec["silence_min"],
                "key": spec.get("key", key), "lvl": lv}
    return None
