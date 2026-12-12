# pulse_gates.py —— pulse 的判据闸:超限档位判定与欠账步进(纯函数，不读写库)
# 做什么:只判不改——_over_level 把强度折成 over/peak，_debt_step 维护「连续命中却没出手」的欠账
# 入口:_over_level(v, need)/_debt_step(pend, hit_keys, picked, picked0, blocked)
# 判据:python3 -m compileall -q astr-pulse；同参数档位与欠账读数与拆前一致
# 变更:2026-11-01 执行-3 06-224 首刀——两件纯函数从 pulse_text_guards 外移，逐行搬运只搬不改
# ⚠ 踩过:先拆带外部常量依赖的 _over_hits 会牵出 OVER_NEED/_expr_rank，首刀只取零依赖的两件
# 依赖:无(纯函数，便于假输入判据)
# 被谁用:pulse_text_guards(再导出)/pulse_engine(_debt_step)/pulse_text(_over_level)
# 不许做:不读 st、不写库、不 import guards(防环)


def _over_level(v, need):
    """过线＝over；比阈值高 2 分＝peak。

    ⚠ 2026-11-01（执行-3 P3-7）：旧口径 max(96, need+2) 的 96 是阈值 70–95 时代的残留，
      阈值重标到 20–60 后恒不可达 ⇒ 五个 peak 重动作成死码。现与 pulse_arbiter.over_level_table 同尺。
    """
    return "peak" if v >= min(100.0, need + 2.0) else "over"


def _debt_step(pend, hit_keys, picked, picked0="", blocked=""):
    """欠账走一步：命中但没出手的键 +1，真出手的键清零（纯函数，便于假输入判据）。

    2026-10-27 P2：改前三处都错——
    (a) 无条件 +1：连静默门槛没过的那拍也加，5 秒一拍 ⇒ 对话期约 15 秒全部键顶到 3，
        排序退化成比例序，欠账在它最该起作用的时候自我抵消（调用方现在只在 _quiet_ok 时调）；
    (b) 按返回的 key 清零：over_taste 降级时 key 被改写成 over_close（见 _taste_action），
        taste 的账永不清零 ⇒ 一旦到 3 就长期霸占首位；
    (c) 被频率闸压住的键根本不可能出手，攒账只会让它长期占着首位——blocked 传它，直接清零。
    """
    bank = dict(pend)
    for _k in hit_keys:
        if _k == picked or _k == picked0 or _k == blocked:
            bank[_k] = 0
        else:
            bank[_k] = min(9, int(bank.get(_k, 0)) + 1)
    return bank
