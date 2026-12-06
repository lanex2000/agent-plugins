# spec/test-push-turn.py -- push_turn 幂等守卫的定点用例(task-21 / 04-085)
# 做什么:①证明 abshared.push_turn 的幂等守卫真的挡住重复注入 ②把守卫删掉后用例必须红(变异打红)
# 依赖:仅标准库；被测件 spec/../abshared.py 按文件路径载入(它只 import 标准库，不需要 astrbot 桩)
# 被谁用:人；任何动 push_turn 的改动都先跑它
# 不许做:不碰真库、不写插件 data、不改被测文件(变异用内存里的副本函数)
# 入口:py -3 spec/test-push-turn.py
# 判据:退出码 0；末行 [OK] 同时出现「守卫绿」与「变异红」两行
"""为什么要有这份用例：

push_turn 的幂等守卫是\u300cif block in cur: return 0\u300d一行——它防的是同一段注入被追加两次
（实测路径：core_hygiene 每轮按标记剥、注入侧每轮重拼，重复一次就让前缀缓存整段失效）。
这一行删了不会有任何报错，只会让 prompt 里出现两份同样的块，属「静默回归」。
故本件不只验证正常路径，还把守卫从源码里抠掉跑一遍，必须看见红。
"""
import importlib.util
import inspect
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ABS = os.path.normpath(os.path.join(HERE, "..", "abshared.py"))
BLK = "【记忆】她今天说过：别熬夜"

FAILS = []


def check(name, ok, detail=""):
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name, ("：" + detail) if detail else ""))
    if not ok:
        FAILS.append(name)


class Req:
    """最小 req 桩：只给 push_turn 用到的两个属性。"""

    def __init__(self):
        self.prompt = ""
        self.system_prompt = "SYS"


def load_abshared():
    spec = importlib.util.spec_from_file_location("abshared_under_test", ABS)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def mutant_push_turn(ab):
    """把真实源码里的幂等守卫抠掉，得到「坏掉的 push_turn」——变异靶。"""
    src = inspect.getsource(ab.push_turn)
    guard = next(
        (g for g in ("    if blk in cur:\n        return 0\n", "    if block in cur:\n        return 0\n") if g in src),
        "",
    )
    if not guard:
        raise SystemExit("变异失败：源码里找不到幂等守卫原句，用例已过期，请重对 abshared.py:push_turn")
    ns = dict(ab.__dict__)
    exec(compile(src.replace(guard, ""), "<mutant:push_turn>", "exec"), ns)
    return ns["push_turn"]


def case_guard(ab):
    req = Req()
    n1 = ab.push_turn(req, BLK)
    check("首次注入返回块长", n1 == len(BLK), "n1=%d" % n1)
    check("首次注入写进 prompt 末尾", req.prompt.endswith(BLK), repr(req.prompt[-20:]))
    before = req.prompt
    n2 = ab.push_turn(req, BLK)
    check("同块二次注入被挡（返回 0）", n2 == 0, "n2=%d" % n2)
    check("同块二次注入不改 prompt", req.prompt == before)
    check("块只出现一次", req.prompt.count(BLK) == 1, "命中 %d 次" % req.prompt.count(BLK))
    check("没碰 system_prompt（前缀缓存口径）", req.system_prompt == "SYS")
    req2 = Req()
    ab.push_turn(req2, BLK, cap=8)
    check("cap 生效且带截断标记", len(req2.prompt) > 8 and "截断" in req2.prompt, repr(req2.prompt[:30]))


def case_mutant_red(ab):
    mut = mutant_push_turn(ab)
    req = Req()
    mut(req, BLK)
    n2 = mut(req, BLK)
    check("变异：删守卫后二次注入不再被挡（必须非 0）", n2 > 0, "n2=%d" % n2)
    check("变异：块出现两次（判据能红）", req.prompt.count(BLK) == 2,
          "命中 %d 次" % req.prompt.count(BLK))


def main():
    ab = load_abshared()
    print("[CASE] 守卫：同块二次注入必须被挡")
    case_guard(ab)
    print("[CASE] 变异：把守卫抠掉后必须红")
    case_mutant_red(ab)
    if FAILS:
        print("[FAIL] %d 项不通过：%s" % (len(FAILS), "、".join(FAILS)))
        return 1
    print("[OK] 守卫绿 7 项 + 变异红 2 项，全部符合预期")
    return 0


if __name__ == "__main__":
    sys.exit(main())
