# prune-logs.py —— AB 日志留存执行件(G-117：口径在参数总表，一直没有实现)
# 做什么：按「活区 7 天、归档再留 14 天」列(默认只列不删)过期日志；--apply 才真删
# 入口：py -X utf8 scripts/prune-logs.py [--root 日志根] [--keep-days 7] [--archive-days 14] [--apply] [--selftest]
# 判据：默认 dry-run 一个都不删(前后文件数相同)；--selftest 含归档嵌套子目录用例，末行 PRUNE_LOGS: OK 退出 0
# 变更：2026-11-01 建(复裁 G-117)；2026-12-12 改为检查相对路径所有目录段命中归档名，补嵌套子目录自测
# 踩过：删除一律先列清单再删；--apply 交给大人点，脚本自己不做默认删除
import argparse
import os
import shutil
import sys
import tempfile
import time

DAYS = 86400.0
_ARCH_NAMES = frozenset({"archive", "arch", "归档"})


def pick(root, keep_days, archive_days, now=None):
    """返回 (待删, 保留)：活区按 keep_days、相对路径任一目录段命中归档名按 archive_days。"""
    now = time.time() if now is None else now
    dead, alive = [], []
    for dirpath, _dirs, files in os.walk(root):
        rel = os.path.relpath(dirpath, root)
        parts = () if rel in (".", "") else rel.split(os.sep)
        arch = any(seg.lower() in _ARCH_NAMES for seg in parts)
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
    try:
        os.makedirs(os.path.join(root, "archive", "2026-12"))
        now = time.time()
        fresh = os.path.join(root, "fresh.log")
        old = os.path.join(root, "old.log")
        arch_old = os.path.join(root, "archive", "day-9.log")
        nested_keep = os.path.join(root, "archive", "2026-12", "nested-9.log")
        nested_dead = os.path.join(root, "archive", "2026-12", "nested-20.log")
        for p, age_days in (
            (fresh, 1), (old, 20), (arch_old, 9), (nested_keep, 9), (nested_dead, 20),
        ):
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("x")
            os.utime(p, (now - age_days * DAYS, now - age_days * DAYS))
        dead, alive = pick(root, 7, 14, now)
        fails = []
        if old not in dead:
            fails.append("20 天的活区日志没被选中")
        if nested_dead not in dead:
            fails.append("20 天的归档嵌套子目录日志没被选中")
        if arch_old in dead:
            fails.append("9 天的归档件被误选（归档留 14 天）")
        if nested_keep in dead:
            fails.append("9 天的归档嵌套子目录件被误选（应走 14 天阈值）")
        if fresh in dead:
            fails.append("1 天的日志被误选")
        if len(alive) != 3 or len(dead) != 2:
            fails.append("预期待删 2 保留 3，实际待删 %d 保留 %d" % (len(dead), len(alive)))
        before = len(os.listdir(root))
        print("SELFTEST 待删 %d｜保留 %d｜根目录件数 %d" % (len(dead), len(alive), before))
        print("\n".join(fails) if fails else "无问题")
        print("PRUNE_LOGS: %s" % ("OK" if not fails else "RED"))
        return 1 if fails else 0
    finally:
        shutil.rmtree(root, ignore_errors=True)


def _default_log_root():
    base = (os.environ.get("AB_DATA_DIR") or os.environ.get("ASTRBOT_DATA_DIR") or "").strip()
    if base:
        return os.path.join(base, "logs")
    return os.path.join(os.path.expanduser("~"), ".astrbot", "data", "logs")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=_default_log_root())
    ap.add_argument("--keep-days", type=float, default=7)
    ap.add_argument("--archive-days", type=float, default=14)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    if not os.path.isdir(a.root):
        print("PRUNE_LOGS: 根目录不存在 %s" % a.root, file=sys.stderr)
        return 2
    dead, alive = pick(a.root, a.keep_days, a.archive_days)
    print("日志根 %s｜待删 %d｜保留 %d｜模式 %s" % (a.root, len(dead), len(alive), "apply" if a.apply else "dry-run"))
    for p in dead:
        print("  " + p)
    if not a.apply:
        print("PRUNE_LOGS: DRY-RUN（未删任何文件）")
        return 0
    deleted = 0
    errors = []
    for p in dead:
        try:
            os.remove(p)
            deleted += 1
        except OSError as e:
            errors.append((p, e))
    if errors:
        for p, e in errors:
            print("PRUNE_ERR %s: %s" % (p, e), file=sys.stderr)
        print("PRUNE_LOGS: APPLIED %d FAILED %d" % (deleted, len(errors)))
        return 1
    print("PRUNE_LOGS: APPLIED %d" % deleted)
    return 0


if __name__ == "__main__":
    sys.exit(main())