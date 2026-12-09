# prune-logs.py —— AB 日志留存执行件(G-117：口径在参数总表，一直没有实现)
# 做什么：按「活区 7 天、归档再留 14 天」列(默认只列不删)过期日志；--apply 才真删
# 入口：py -X utf8 scripts/prune-logs.py [--root 日志根] [--keep-days 7] [--archive-days 14] [--apply] [--selftest]
# 判据：默认 dry-run 一个都不删(前后文件数相同)；--selftest 造三份假 mtime 文件，
#       必须只选中该删的那份且不删，末行 PRUNE_LOGS: OK 退出 0；改坏选件逻辑会红
# 变更：2026-11-01 建(复裁 G-117)：参数总表 §四 的留存口径此前只有文字
# 踩过：删除一律先列清单再删；--apply 交给大人点，脚本自己不做默认删除
import argparse
import os
import shutil
import sys
import tempfile
import time

DAYS = 86400.0


def pick(root, keep_days, archive_days, now=None):
    """返回 (待删, 保留)：活区按 keep_days、arch 子目录按 archive_days"""
    now = time.time() if now is None else now
    dead, alive = [], []
    for dirpath, _dirs, files in os.walk(root):
        arch = os.path.basename(dirpath).lower() in ("archive", "arch", "归档")
        limit = archive_days if arch else keep_days
        for name in files:
            if not name.lower().endswith((".log", ".log.1", ".txt")):
                continue
            full = os.path.join(dirpath, name)
            try:
                age = (now - os.path.getmtime(full)) / DAYS
            except OSError:
                continue
            (dead if age > limit else alive).append(full)
    return dead, alive


def selftest():
    root = tempfile.mkdtemp(prefix="prunelogs-")
    # 2026-12-07(Gemini 4 Neon): try/finally 清理临时目录，避免自检残留
    try:
        os.makedirs(os.path.join(root, "archive"))
        now = time.time()
        fresh = os.path.join(root, "fresh.log")
        old = os.path.join(root, "old.log")
        arch_old = os.path.join(root, "archive", "day-9.log")
        for p, age_days in ((fresh, 1), (old, 20), (arch_old, 9)):
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("x")
            os.utime(p, (now - age_days * DAYS, now - age_days * DAYS))
        dead, alive = pick(root, 7, 14, now)
        fails = []
        if old not in dead:
            fails.append("20 天的活区日志没被选中")
        if arch_old in dead:
            fails.append("9 天的归档件被误选（归档留 14 天）")
        if fresh in dead:
            fails.append("1 天的日志被误选")
        if len(alive) != 2:
            fails.append("保留数应为 2，实际 %d" % len(alive))
        before = len(os.listdir(root))
        print("SELFTEST 待删 %d｜保留 %d｜根目录件数 %d" % (len(dead), len(alive), before))
        print("\n".join(fails) if fails else "无问题")
        print("PRUNE_LOGS: %s" % ("OK" if not fails else "RED"))
        return 1 if fails else 0
    finally:
        shutil.rmtree(root, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    # 2026-12-07(Gemini 4 Neon): 默认 --root 改为基于用户主目录动态拼接
    ap.add_argument("--root", default=os.path.join(os.path.expanduser("~"), ".astrbot", "data", "logs"))
    ap.add_argument("--keep-days", type=float, default=7)
    ap.add_argument("--archive-days", type=float, default=14)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    dead, alive = pick(a.root, a.keep_days, a.archive_days)
    print("日志根 %s｜待删 %d｜保留 %d｜模式 %s" % (a.root, len(dead), len(alive), "apply" if a.apply else "dry-run"))
    for p in dead:
        print("  " + p)
    if not a.apply:
        print("PRUNE_LOGS: DRY-RUN（未删任何文件）")
        return 0
    for p in dead:
        os.remove(p)
    print("PRUNE_LOGS: APPLIED %d" % len(dead))
    return 0


if __name__ == "__main__":
    sys.exit(main())