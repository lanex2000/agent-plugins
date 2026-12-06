# scan-guard:allow 本闸的职责就是遍历五件的 .py 查文件头；只读、不写盘、不改仓
# check-doc-header.py —— 文件头五段齐的闸(执行-1 02-035)
# 做什么：扫 astr-core/astr-pulse/astr-tools/astr-memory/astr-tts 的 .py，头 16 行里缺哪一段就报哪一段；一 key 一行、行首注释
# 变更：2026-11-29(deepseek) ROOTS 补 astr-tts，五包一起管
# 入口：py -3 -X utf8 check-doc-header.py [--root 目录] [--selftest]
# 判据：正常扫末行 DOC_HEADER: 0 且退出 0；--selftest 缺任意一段的样本必须判红、五段齐的样本不许误报
# 变更：2026-11-04 task-32 升级：从「头 16 行里出现关键词」改为「一 key 一行、行首 # + 键 + 冒号」；--selftest 两组样本
# 踩过：只查关键词会把正文里的同名动词算进去；头 16 行之外不算——五段头是文件头，不是全文
import os
import re
import sys
import tempfile

KEYS = ('做什么', '入口', '判据', '变更', '踩过')
ROOTS = ('astr-core', 'astr-pulse', 'astr-tools', 'astr-memory', 'astr-tts')
SKIP = {'__pycache__', '.git', 'data', 'spec', 'node_modules'}
LINE = re.compile(r'^\s*#\s*(?:⚠\s*)?(做什么|入口|判据|变更|踩过)\s*[:：]')


def scan(root):
    hits = []
    for r in ROOTS:
        base = os.path.join(root, r)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP]
            for fn in filenames:
                if not fn.endswith('.py'):
                    continue
                p = os.path.join(dirpath, fn)
                rel = os.path.relpath(p, root).replace('\\', '/')
                head = open(p, encoding='utf-8', errors='replace').read().split('\n')[:16]
                seen = set()
                for line in head:
                    m = LINE.match(line)
                    if m:
                        seen.add(m.group(1))
                miss = [k for k in KEYS if k not in seen]
                if miss:
                    hits.append('%s 缺：%s' % (rel, '、'.join(miss)))
    return hits


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if '--root' in argv:
        root = argv[argv.index('--root') + 1]
    if '--selftest' in argv:
        d = tempfile.mkdtemp()
        os.makedirs(os.path.join(d, 'astr-pulse'))
        open(os.path.join(d, 'astr-pulse', 'bad.py'), 'w', encoding='utf-8').write(
            '# 做什么：x\n# 入口：y\n# 判据：z\nimport os\n')
        os.makedirs(os.path.join(d, 'astr-memory'))
        open(os.path.join(d, 'astr-memory', 'good.py'), 'w', encoding='utf-8').write(
            '# 做什么：x\n# 入口：y\n# 判据：z\n# 变更：w\n# 踩过：v\nVALUE = 1\n')
        got = scan(d)
        ok = len(got) == 1 and 'bad.py' in got[0]
        print('SELFTEST: %s %s' % ('RED_OK' if ok else 'RED_MISS', got))
        return 0 if ok else 1
    hits = scan(root)
    for h in hits:
        print(h)
    print('DOC_HEADER: %d' % len(hits))
    return 1 if hits else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))