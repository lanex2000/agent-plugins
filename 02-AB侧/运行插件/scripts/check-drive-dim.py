# check-drive-dim.py —— 注释里的维度数必须等于 DEFAULTS 现键数(执行-1 03-045)
# 做什么：以 pulse_const.DEFAULTS 的键数为准，扫 astr-pulse/astr-tools 的 .py，
#         凡注释里写「N 维」而 N 不等于现键数、且不带历史标记(当时/原来/曾/之前/旧)的判红
# 入口：py -3 -X utf8 check-drive-dim.py [--root 目录] [--selftest]
# 判据：正常扫末行 DIM_MISMATCH: 0 且退出 0；--selftest 注入假样本必须判红退出 1
# 变更：2026-11-01 建(原口径靠人看，「18 维」注释与现盘 23 键脱节)
# 变更：2026-11-29(deepseek) ROOTS 补 astr-tts，五包一起管
# 踩过：「第 19 维」是序数不是计数，必须排除；否则每加一维就误报一次
import os
import re
import sys

HIST_MARK = ("当时", "原来", "曾", "之前", "旧", "踩过")
DIM_RE = re.compile(r"(\d{1,2})\s*维")
ROOTS = ("astr-pulse", "astr-tools", "astr-core", "astr-memory", "astr-tts")
SKIP = {"__pycache__", ".git", "data", "node_modules", "spec"}


def _drive_count(root):
    """直接把 DEFAULTS 数出来：不 import 插件（会触发 astrbot 依赖与副作用）。"""
    src = open(os.path.join(root, "astr-pulse", "pulse_drives.py"), encoding="utf-8").read()
    m = re.search(r"^DEFAULTS\s*=\s*\{", src, re.M)
    if not m:
        raise SystemExit("找不到 DEFAULTS 定义")
    i = src.index("{", m.start())
    depth = 0
    for j in range(i, len(src)):
        if src[j] == "{":
            depth += 1
        elif src[j] == "}":
            depth -= 1
            if depth == 0:
                block = src[i + 1:j]
                break
    else:
        raise SystemExit("DEFAULTS 块没闭合")
    keys = re.findall(r'^\s{4}"([a-z_]+)"\s*:', block, re.M)
    return len(keys) or len(re.findall(r'"([a-z_]+)"\s*:', block))


def scan(root, n):
    hits = []
    for r in ROOTS:
        base = os.path.join(root, r)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP]
            for fn in filenames:
                if not fn.endswith(".py"):
                    continue
                p = os.path.join(dirpath, fn)
                for k, line in enumerate(open(p, encoding="utf-8", errors="replace").read().split("\n"), 1):
                    if "维" not in line:
                        continue
                    for mm in DIM_RE.finditer(line):
                        num = int(mm.group(1))
                        if num == n or num > 99:
                            continue
                        if num < n - 8:          # 5 维／3 维这类是子集，不是总数
                            continue
                        prev = line[mm.start() - 1] if mm.start() else ""
                        if prev in "-/.：:":
                            continue             # 「2026-10-30 维持」这类：数字是日期尾巴
                        if line[max(0, mm.start() - 3):mm.start()].rstrip().endswith("第"):
                            continue             # 「第 24 维」是序数
                        if any(t in line for t in HIST_MARK):
                            continue
                        hits.append("%s:%d  %s" % (os.path.relpath(p, root), k, line.strip()[:100]))
    return hits


def main(argv):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if "--root" in argv:
        root = argv[argv.index("--root") + 1]
    n = _drive_count(root)
    if "--selftest" in argv:
        import tempfile
        d = tempfile.mkdtemp()
        os.makedirs(os.path.join(d, "astr-pulse"))
        open(os.path.join(d, "astr-pulse", "bad.py"), "w", encoding="utf-8").write("# 统一 18 维：缺的补基线\n")
        open(os.path.join(d, "astr-pulse", "pulse_drives.py"), "w", encoding="utf-8").write('DEFAULTS = {\n    "a": {},\n    "b": {},\n}\n')
        got = scan(d, 2)
        print("SELFTEST: %s %s" % ("RED_OK" if got else "RED_MISS", got))
        return 0 if got else 1
    hits = scan(root, n)
    for h in hits:
        print(h)
    print("DRIVE_KEYS: %d" % n)
    print("DIM_MISMATCH: %d" % len(hits))
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
