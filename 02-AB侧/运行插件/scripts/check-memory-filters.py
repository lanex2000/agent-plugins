# check-memory-filters.py —— 抽取侧两把过滤闸的判据(G-128 / C-5)
# 做什么：直接加载 memory_extract 模块，拿它的 _MECH_RE 与 _SELF_LOOK_RE 打样：
#         内部机制读数与「她自己」段的外形/来历必须命中，正常记忆必须不命中
# 入口：py -3 -X utf8 scripts/check-memory-filters.py [--selftest]
# 判据：正常扫末行 MEMORY_FILTERS: OK 且退出 0；--selftest 把期望反过来，必须判红退出 1
# 变更：2026-11-01 建(执行-3 G-128/C-5)：两把过滤靠注释约定，没有可跑判据
# 踩过：模块 import 会拉 astrbot，必须先塞桩；且 _MECH_RE 一度写在函数里，判据取不到，已提到模块级
import importlib.util
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.join(os.path.dirname(HERE), "astr-memory")


def load_module():
    """加 astrbot 桩后按路径加载 memory_extract（插件目录名带连字符，不能当包名 import）"""
    if "astrbot" not in sys.modules:
        bot = types.ModuleType("astrbot")
        api = types.ModuleType("astrbot.api")

        class _L:
            def info(self, *a, **k): pass
            def warning(self, *a, **k): pass
            def error(self, *a, **k): pass
            def debug(self, *a, **k): pass

        api.logger = _L()
        bot.api = api
        sys.modules["astrbot"] = bot
        sys.modules["astrbot.api"] = api
    name = "astr_mem_extract"
    spec = importlib.util.spec_from_file_location(name, os.path.join(PKG, "memory_extract.py"),
                                                  submodule_search_locations=[PKG])
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


RED_MECH = ("她情绪数值：闷气34、安稳100", "情绪档位：clear", "18 维维度读数 42")
RED_LOOK = ("我一米七，偏瘦，穿深灰的便捷女仆装", "我住在这台机器里", "十九岁，短发带疤")
GREEN = ("大人叫十纱。", "大人在弄一套自己的 AI 伙伴，白天黑夜地调插件和脚本。", "她答应过跟大人不用先配合")


def run(selftest=False):
    mod = load_module()
    fails = []
    for s in RED_MECH:
        hit = bool(mod._MECH_RE.search(s))
        if selftest:
            hit = not hit
        if not hit:
            fails.append("机制读数没拦住: %s" % s)
    for s in RED_LOOK:
        hit = bool(mod._SELF_LOOK_RE.search(s))
        if selftest:
            hit = not hit
        if not hit:
            fails.append("外形/来历没拦住: %s" % s)
    for s in GREEN:
        hit = bool(mod._MECH_RE.search(s) or mod._SELF_LOOK_RE.search(s))
        if selftest:
            hit = not hit
        if hit:
            fails.append("正常记忆被误拦: %s" % s)
    return fails


def main():
    selftest = "--selftest" in sys.argv
    fails = run(selftest)
    print("样本 %d 条，失败 %d 条" % (len(RED_MECH) + len(RED_LOOK) + len(GREEN), len(fails)))
    print("\n".join(fails) if fails else "无问题")
    print("MEMORY_FILTERS: %s" % ("OK" if not fails else "RED"))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())