# pulse_arbiter.py —— pulse 引擎的「仲裁」件:超限命中、档位、deep 放行与动作取用
# 做什么:看状态定动作——over_hits_table/over_level_table/tier_table/deep_ok_table/resolve_table 与三个兼容壳
# 入口:resolve_table/over_hits_table/tier_table/deep_ok_table/_resolve_overdrive
# 判据:py_compile；spec/sim.py 同参数读数与拆前逐字一致
# 变更:2026-12-02(Gemini 4 Neon): 切换导入至 pulse_drives，移除 pulse_const 依赖
# 变更:2026-10-28 T10 自 pulse_engine.py 机械拆出(逐行搬运，只搬不改)
# 踩过:_tier_by_state 垫片原不接 stage，生档禁 clear/sex 空转(2026-10-28 audit-1 撞出)；
#   B-S2 实测 _overdrive 只调 _over_hits 不传 stage，生档下与 resolve_table 有 9 个键不一致
# 依赖:pulse_drives(阈值与权重)＋ pulse_tick(eff_need/stage_when_k)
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


def _now():
    """⚠ 2026-10-28 T10：运行期转发 pulse_text._now（别改成导入期绑定）。

    为什么：spec/sim.py 用 txt._now = 假时钟 打桩，且只换 pulse_text／pulse_engine 两处属性。
    拆分前 tick_table 住在 pulse_engine 里，靠 eng._now = 假时钟 生效；搬走后若 from .pulse_text
    import _now，绑定发生在导入期 ⇒ 假时钟失效、sim 读数不可复现（2026-10-28 T10 实测 NameError）。
    """
    return _pulse_text._now()

# ── 超限仲裁/档位/动作解析的表实现 ──────────────────────────────
def _expr_rank(key, hit_keys):
    """表达优先（旧 _over_hits.L605-610）：双线并存时 taste 先、close 次；单独 close 仍 0。"""
    if key == "over_taste" and "over_close" in hit_keys:
        return 0
    if key == "over_close":
        return 1 if "over_taste" in hit_keys else 0
    return 2


def over_level_table(v, need):
    """peak 线：比阈值再高 2 分。

    ⚠ 2026-11-01（执行-3 P3-7）：旧口径 max(96, min(100, need+2)) 是阈值还在 70–95 时代留下的；
      阈值重标到 20–60 后 96 恒不可达 ⇒ 五个 peak 重动作(say_plain/sleep_off/big_project/
      burst_share/burst_ask)全成死码。现改成与阈值同尺的 need+2（仍以 100 封顶）。
    """
    return "peak" if v >= min(100.0, need + 2.0) else "over"


def over_hits_table(drives, last_key="", pending=None, stage=None, hour=None, group=False):
    """命中排序：五层（欠账／归一超出度 0.02 一格／表达优先／last_key／表序），与旧实现同序。

    2026-10-28（P5 ①）：需求阈按 `need * k_stage * k_hour` 折算（`stage_need_eff`）——
    **只动比较处的阈值，不动drives[dim]**；stage/hour缺省 ⇒ 熟档 ×1.00/不接时段 = 恒等。

    2026-10-28（P5 ④ 段2）：群聊第三个乘子（need / GROUP_K[key]，阈值抬 1/k 倍＝更难命中）。
    ⚠ over_taste 的 GROUP_K 是 **0.0**（恒不命中，不是概率低）⇒ 必须先特判跳过再谈除法，除 0 会炸。
    group=False（私聊缺省）⇒ 与本次改动前逐字恒等。
    """
    order = [k for k, _dim, _need in OVER_NEED]
    best = {}
    for key, dim, need in OVER_NEED:
        v = float(drives.get(dim, 0.0) or 0.0)
        need = eff_need(need, stage, hour, key)
        if group:
            _kg = float(GROUP_K.get(key, GROUP_K_DEFAULT))
            if _kg <= 0.0:
                continue            # 群聊恒 0：不命中（不是 need/0）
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
    """五档路由（旧 _tier_by_state）：浅尝→情爱、接触→亲密、其余日常。

    2026-10-28（P5 ① ③）：**只加档位条件、不动数值**——生档禁 clear／sex（一律降 daily）；
    熟档与现盘逐字相同（恒等）；近档允许 clear 与 base 行为一致，故这条路在路由层不加分支。
    2026-11-27(E组):deep 档**退役**——生产侧没有任何 core 接口能证明「场景内」，
      故本函数不再产出 deep；over_taste 一律落到 sex（与旧行为在 deep_ok=False 时逐字相同）。
    时段偏移**不作用**于本函数（否则「深夜更容易进深档」是最不该出现的副作用）。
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
        # deep 已退役：不新建 core 接口、不猜 sys.modules，生产不可达 ⇒ 一律 sex
        return "sex"
    if key == "over_close" or act in ("ask_touch", "lean_in", "hold_me", "come_here"):
        return "clear" if (act in ("hold_me", "come_here") or line == "clear") else "light"
    if line == "clear":
        return "clear"
    if line == "light":
        return "light"
    return "daily"


def deep_ok_table(drives, in_scene, ask_today, deep_in_week, line="", stage=None, hour=None):
    """deep 档已退役：恒 False。

    保留函数签名供旧调用/夹具导入；不再读取 DEEP_GATE，也不新建 core 场景接口。
    池子里未提交的 deep 文案保留，但生产路由不会产出 deep，故不影响 daily/light/clear/sex。
    """
    return False


def _umo_is_group(umo):
    """umo 形如 <adapter>:<Kind>:<id>；第二段含 group/temp 即群（判段，不判子串）。"""
    _parts = str(umo or "").split(":")
    _kind = (_parts[1] if len(_parts) >= 3 else "").lower()
    return ("group" in _kind) or ("temp" in _kind)


def chat_is_group(st, umo=None):
    """这一条主动消息【会发进群】⇒ True（P5 ④ 段2；2026-10-29 task-23 R4 重写）。

    ⚠ 为什么重写：旧实现是 bool(umo_group) and not bool(umo_private)，而**写侧从不写 umo_private 列**
      （main.py 只在内存里留 _umo_private，落盘字段是旧列 umo）⇒ 现盘 umo_group 有值、umo_private 为 NULL，
      判定恒为 True：私聊也被当成群压（over_taste 恒不命中）。这不是「压制没生效」，是**压制压错了会话**。
    ⚠ 现在的口径：判「这一拍实际会发到哪」——engine._umo = _umo_private or _umo_group（私聊优先）；
      调用方把 _umo 直接传进来最准，不传就按同一优先序从库里还原（旧列 umo 就是私聊地址）。
    """
    target = str(umo or "")
    if not target:
        st = st or {}
        target = str(st.get("umo_private") or st.get("umo") or st.get("umo_group") or "")
    return _umo_is_group(target)


def resolve_table(drives, st, window, last_key="", pending=None, umo=None):
    """动作解析（旧 _resolve_overdrive）：按 ACTION_TABLE 逐条 first-match。"""
    g = lambda k, dflt=0.0: float(drives.get(k, dflt) or 0.0)
    # 2026-10-28(P5 ① ②):阶段逐拍**只读** st["stage"](日级慢判定写在 _stage_update 里)；
    #   时段偏移由 HOUR_SHIFT_ON 决定接不接(夹具留 False ⇒ 恒等反证才成立)
    _stage = st.get("stage") or STAGE_DEFAULT
    _hour = _now().hour if HOUR_SHIFT_ON else None
    hits = over_hits_table(drives, last_key, pending, stage=_stage, hour=_hour,
                           group=chat_is_group(st, umo))
    if not hits:
        return None
    _ratio, key, dim, need = hits[0]
    lv = over_level_table(g(dim), need)
    # 2026-10-30(P4 ①，随 task-109 正序):desire 顶格(≥88)走三档出口，优先序索取 → 自抑 → 描述，禁随机
    #   先按索取档问一句「要」，被压着(stress≥50)或累(TASTE_SWALLOW_FATIGUE)才落回自抑，落不下去才描述——口径以
    #   pulse_text.taste_peak_act 为准
    #   日上限共用 OVERDRIVE_DAILY_CAP，但**自抑向不计入**(它是压下去的动作，计进去等于鼓励开口要)
    #   上限只管「非自抑」两档:超了就让回普通模式(现成语义)，不再升档
    if key == "over_taste" and g("desire") >= TASTE_PEAK:
        act = taste_peak_act(drives)
        used = int(st.get("over_n", 0) or 0)
        if not taste_peak_counts(act) or used < OVERDRIVE_DAILY_CAP:
            # peak=True 是「顶格三档真的出手了」的标记:日上限用尽后这里不再返回带 peak 的 dict，
            # 调用方退回普通模式——判据与探针就看这个字段(act 名与 64 档重合，光看名字分不出来)
            return {"act": act, "burst": 1,
                    "silence_min": 90 if act == "swallow_it" else 0,
                    "key": "over_taste", "lvl": lv, "peak": True}
        # ⚠ 2026-10-28 复验3-甲①:名额用尽时必须在这里收手，不许往下走到 ACTION_TABLE——
        #   over_taste 的 when 是 always、选择器挑的是 ask_for_it ⇒ 描述档会被「升级」成索求，
        #   与「上限只管非自抑两档，超了退回普通模式」正好相反(实测 over_n=2 时 30/30 走了升级路径)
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



def _over_hits(drives, last_key="", pending=None):
    """超限命中排序（表版；调用点保留这个名字，别再起第二个名字）。"""
    return over_hits_table(drives, last_key, pending)


def _tier_by_state(over=None, line="", deep_ok=False, stage=None):
    """五档路由（表版）。

    ⚠ 2026-10-28（audit-1 在 P5 草案里撞出来的真 bug）：这个垫片原来**不接 stage**，而三条定档路径
      （_beat 两处 + 回复路径一处）全走它 ⇒ `tier_table` 里「生档禁 clear/sex」那条规则**从上线起就是空转**：
      收到 stage=None 一律按熟档恒等返回，生档照样能进 clear／sex。现在把 stage 透传下去；
      调用方一律传 st["stage"]（逐拍只读，日级判定在 _stage_update）。
    """
    return tier_table(over, line, deep_ok, stage=stage)


def _resolve_overdrive(drives, st, window, last_key="", pending=None, umo=None):
    """动作解析（表版）。"""
    return resolve_table(drives, st, window, last_key, pending, umo=umo)


# 2026-11-22(总纲 v3 第 48 行):每日保底判定已随 force_daily 删除(深夜零主动、不设保底)
