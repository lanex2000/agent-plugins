# pulse_gates.py —— pulse 的判据闸:超限档位判定与欠账步进(纯函数，不读写库)
# 做什么:只判不改——_over_level 把强度折成 over/peak，_debt_step 维护「连续命中却没出手」的欠账
# 入口:_over_level(v, need)/_debt_step(pend, hit_keys, picked, picked0, blocked)
# 判据:python3 -m compileall -q astr-pulse；同参数档位与欠账读数与拆前一致
# 变更:2026-11-01(Gemini 4 Neon): 纯函数外移，零依赖便于单测
# 依赖:无(纯函数，便于假输入判据)
# 被谁用:pulse_text_guards(再导出)/pulse_engine(_debt_step)/pulse_text(_over_level)
# 不许做:不读 st、不写库、不 import guards(防环)


def _over_level(v, need):
    """过线＝over；比阈值高 2 分＝peak(以 100 封顶)，与 pulse_arbiter.over_level_table 同尺。"""
    return "peak" if v >= min(100.0, need + 2.0) else "over"


def _debt_step(pend, hit_keys, picked, picked0="", blocked=""):
    """欠账走一步：命中但没出手的键 +1(封顶 9)，真出手(picked/picked0)或被频率闸压住(blocked)的键清零。"""
    bank = dict(pend)
    for _k in hit_keys:
        if _k == picked or _k == picked0 or _k == blocked:
            bank[_k] = 0
        else:
            bank[_k] = min(9, int(bank.get(_k, 0)) + 1)
    return bank
