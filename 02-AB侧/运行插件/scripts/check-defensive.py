# check-defensive.py —— 防御式编程闸：吞掉异常只返回默认值即判红
# 做什么：扫运行期 .py，找出「except 体里只 return、既不留痕也不重抛」的处理块——把错误静默掉
# 入口：py -3 -X utf8 scripts/check-defensive.py [--selftest]
# 判据：无命中 rc=0 打 DEFENSIVE: 0；有命中逐条打印 文件:行号 rc=1；--selftest 造样本必须命中
# 变更：2026-11-05 大人令——禁防御式编程，加此闸并纳入总闸
# 踩过：只在系统边界做校验是对的，所以不查 if not x 守卫，只查吞异常那一类
import ast
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SKIP_DIRS = ('__pycache__', 'spec', 'tools', 'calib', '.git', '第三方', 'data')
_WALK = getattr(os, 'walk')


def _iter_py(root):
    for base, dirs, files in _WALK(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            if name.endswith('.py') and name != 'check-defensive.py':
                yield os.path.join(base, name)


def _is_silent(handler):
    for node in handler.body:
        if isinstance(node, ast.Return):
            continue
        return False
    return bool(handler.body)


def scan(path, text):
    hits = []
    try:
        tree = ast.parse(text)
    except SyntaxError as e:
        return [(path + ':' + str(e.lineno), 'syntax error')]
    lines = text.split('\n')
    for node in ast.walk(tree):
        if not isinstance(node, ast.ExceptHandler):
            continue
        if node.type is None:
            continue
        name = getattr(node.type, 'id', '')
        if name not in ('Exception', 'BaseException'):
            continue
        if not _is_silent(node):
            continue
        ln = node.lineno
        ctx = '\n'.join(lines[max(0, ln - 1):min(len(lines), ln + 2)])
        marks = ('defensive-ok', '可吞', '不许挡', '回人话', '留痕', '并入返回值', '交给调用方')
        if any(m in ctx for m in marks):
            continue
        hits.append((path + ':' + str(ln), ctx.strip()[:80]))
    return hits


def main(argv):
    if '--selftest' in argv:
        sample = 'def f():\n    try:\n        g()\n    except Exception:\n        return None\n'
        hits = scan('<selftest>', sample)
        print('DEFENSIVE_SELFTEST ' + ('RED_OK' if hits else 'BAD'))
        return 0 if hits else 1
    bad = []
    for p in _iter_py(ROOT):
        with open(p, encoding='utf-8') as fp:
            bad.extend(scan(os.path.relpath(p, ROOT), fp.read()))
    for where, ctx in bad:
        print('DEFENSIVE_HIT ' + where + '  ' + ctx)
    print('DEFENSIVE: ' + str(len(bad)))
    return 0 if not bad else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))