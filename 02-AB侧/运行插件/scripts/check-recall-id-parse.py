# check-recall-id-parse.py —— 撤回 message_id 解析的自测(13-450 复裁自决的判据)
# 做什么：从 tools_recall.py 里按 AST 取出 _id_int 单独编译，逐条断言边界值，证明解析不再依赖 tools_gates
# 入口：py -3 -X utf8 scripts/check-recall-id-parse.py
# 判据：末行 RECALL_ID_PARSE_OK 且退出 0；把 tools_recall.py 的 _id_int 换回 _int_arg(函数消失)→ 直接判红
# 变更：2026-11-01 建(执行-2 13-450)：原先只有「换成不依赖 _int_arg 的兜底」这个选项，没有判据
# 踩过：不 import 整个模块——tools_recall 顶部 import astrbot，本机没有运行态；只取函数节点编译，够验纯解析
import ast
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), "astr-tools", "tools_recall.py")

CASES = [
    (123, 123),
    ("123", 123),
    (" 42 ", 42),
    ("abc", 0),
    ("", 0),
    (True, 0),
    (1.9, 1),
    (-5, 0),
    (10 ** 19, 10 ** 18),
]


def _load_id_int():
    tree = ast.parse(open(SRC, encoding="utf-8").read())
    nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_id_int"]
    if not nodes:
        print("RECALL_ID_PARSE_FAIL tools_recall.py 里没有 _id_int（退回单点依赖了）")
        sys.exit(1)
    ns = {}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<id_int>", "exec"), ns)
    return ns["_id_int"]


def main():
    fn = _load_id_int()
    bad = []
    for arg, want in CASES:
        got = fn(arg)
        if got != want:
            bad.append("%r -> %r（期望 %r）" % (arg, got, want))
    for b in bad:
        print("  用例不符：" + b)
    if bad:
        print("RECALL_ID_PARSE_FAIL %d 处" % len(bad))
        return 1
    print("RECALL_ID_PARSE_OK %d 个用例全过" % len(CASES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
