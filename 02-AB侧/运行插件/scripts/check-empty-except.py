# scan-guard:allow 本闸的职责就是遍历五件的 .py 找异常子句；只读、不写盘、不改仓
# check-empty-except.py —— 异常子句闸：裸 except 与空体 except 一起管(P2a 判据债 M2)
# 做什么：扫五件(astr-core/astr-memory/astr-pulse/astr-tools/astr-tts)下所有 .py，报两类：裸 except 与体里只有 pass 的 except
# 变更：2026-11-29(deepseek) ROOTS 补 astr-tts，五包一起管
# 入口：py -3 -X utf8 check-empty-except.py [--selftest]；默认扫本脚本上一级目录
# 判据：正常扫末行 BARE_EXCEPT: 0 与 EMPTY_EXCEPT: 0 且退出 0；--selftest 两个假样本都要判红、干净样本不许误报
# 变更：2026-11-04 task-32 升级：覆盖裸 except(原只认空体)；ROOTS 补 astr-memory(四份副本一起管)；--selftest 加反例
# 踩过：只认「体里恰好一个 pass」会漏掉裸 except 后跟注释再 pass 的写法；本闸按缩进找体，注释行不计入体
import os
import re
import sys
import tempfile

ROOTS = ('astr-core', 'astr-memory', 'astr-pulse', 'astr-tools', 'astr-tts')
SKIP_DIRS = {'__pycache__', '.git', 'data', 'node_modules'}
BARE = re.compile(r'^\s*except\s*:')
HEAD = re.compile(r'^\s*except\b')


def _body_is_only_pass(lines, idx):
    base = len(lines[idx]) - len(lines[idx].lstrip())
    seen = 0
    for j in range(idx + 1, len(lines)):
        raw = lines[j]
        if not raw.strip():
            continue
        ind = len(raw) - len(raw.lstrip())
        if ind <= base:
            return seen == 1
        if raw.strip().startswith('#'):
            continue
        seen += 1
        if raw.strip() != 'pass':
            return False
    return seen == 1


def scan(paths):
    bare, empty = [], []
    for p in paths:
        try:
            lines = open(p, encoding='utf-8').read().split('\n')
        except (OSError, UnicodeDecodeError) as e:
            bare.append('%s:0 读不开：%s' % (p, e))
            continue
        for i, line in enumerate(lines):
            s = line.strip()
            if not s.startswith('except'):
                continue
            if BARE.match(line):
                bare.append('%s:%d  %s' % (p, i + 1, s))
                continue
            if HEAD.match(line) and _body_is_only_pass(lines, i):
                empty.append('%s:%d  %s' % (p, i + 1, s))
    return bare, empty


def _all_py(root=None):
    base = root or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = []
    for r in ROOTS:
        d = os.path.join(base, r)
        if not os.path.isdir(d):
            continue
        for dirpath, dirnames, filenames in os.walk(d):
            dirnames[:] = [x for x in dirnames if x not in SKIP_DIRS]
            out.extend(os.path.join(dirpath, f) for f in filenames if f.endswith('.py'))
    return out


def main(argv):
    if '--selftest' in argv:
        d = tempfile.mkdtemp()
        bad = os.path.join(d, 'bad.py')
        open(bad, 'w', encoding='utf-8').write(
            'def f():\n    try:\n        g()\n    except:\n        h()\n'
            'def k():\n    try:\n        g()\n    except Exception:\n        pass\n')
        good = os.path.join(d, 'good.py')
        open(good, 'w', encoding='utf-8').write('def m():\n    try:\n        g()\n    except Exception as e:\n        raise e\n')
        bare, empty = scan([bad, good])
        ok = len(bare) == 1 and len(empty) == 1
        print('SELFTEST: %s bare=%d empty=%d' % ('RED_OK' if ok else 'RED_MISS', len(bare), len(empty)))
        return 0 if ok else 1
    bare, empty = scan(_all_py())
    for h in bare:
        print(h)
    for h in empty:
        print(h)
    print('BARE_EXCEPT: %d' % len(bare))
    print('EMPTY_EXCEPT: %d' % len(empty))
    return 1 if (bare or empty) else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))