# scripts/ab-snapshot-db.py —— 快照用 sqlite 一致副本(02-034 配套)
# 做什么：把正在被后端占用的库走 sqlite3 backup API 复制到暂存目录，躲开「文件被锁」
# 入口：py -3 scripts/ab-snapshot-db.py <暂存目录>
# 判据：退出码 0＝每个库都出了副本且能 select 一行；1＝有库备份失败
import contextlib
import os
from pathlib import Path
import shutil
import sqlite3
import sys

# === 路径配置 ===
DATA = (os.environ.get("AB_DATA_DIR") or os.environ.get("ASTRBOT_DATA_DIR") or "").strip() or os.path.join(
    os.path.expanduser("~"), ".astrbot", "data"
)
PLUG = os.path.join(DATA, "plugins")


# === 库识别与目标收集 ===
def is_sqlite(path):
    """插件树里混着浏览器缓存一类的 .db（非 sqlite），按文件头认，别看扩展名"""
    try:
        with open(path, "rb") as fh:
            return fh.read(16) == b"SQLite format 3\x00"
    except OSError:
        return False


def archive_target():
    p = (os.environ.get("AB_ARCHIVE_DB") or "").strip()
    if not p:
        adir = (os.environ.get("AB_ARCHIVE_DIR") or "").strip() or os.path.join(
            os.path.expanduser("~"), "Documents", "AB存档"
        )
        p = os.path.join(adir, "聊天记录.db")
    return p if os.path.exists(p) and is_sqlite(p) else ""


def targets():
    out = [os.path.join(DATA, "data_v4.db")]
    for base, dirs, files in os.walk(PLUG):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in files:
            if f.endswith(".db"):
                out.append(os.path.join(base, f))
    res = [x for x in out if os.path.exists(x)]
    arch = archive_target()
    if arch and os.path.abspath(arch) not in {os.path.abspath(x) for x in res}:
        res.append(arch)
    return res


# === 快照执行入口 ===
def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print("用法：py -3 scripts/ab-snapshot-db.py <暂存目录>", file=sys.stderr)
        return 2
    stage = sys.argv[1]
    bad = 0
    data_abs = os.path.normcase(os.path.abspath(DATA))
    for src in targets():
        src_abs = os.path.abspath(src)
        if os.path.normcase(src_abs).startswith(data_abs + os.sep):
            rel = os.path.relpath(src_abs, DATA)
            dst = os.path.join(stage, rel)
        else:
            rel = os.path.join("archive", os.path.basename(src_abs))
            dst = os.path.join(stage, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if not is_sqlite(src_abs):
            try:
                shutil.copy2(src_abs, dst)
                print("DB-COPY %s bytes=%d" % (rel, os.path.getsize(dst)))
            except Exception as e:
                bad += 1
                print("DB-FAIL %s %s" % (rel, e))
            continue
        s = d = None
        try:
            uri = Path(src_abs).as_uri() + "?mode=ro"
            s = sqlite3.connect(uri, uri=True, timeout=5.0)
            d = sqlite3.connect(dst, timeout=5.0)
            with d:
                s.backup(d, pages=100, sleep=0.05)
            n = d.execute("select count(*) from sqlite_master").fetchone()[0]
            print("DB %s objects=%d" % (rel, n))
        except Exception as e:
            bad += 1
            if d is not None:
                with contextlib.suppress(Exception):
                    d.close()
                d = None
            if os.path.exists(dst):
                try:
                    os.unlink(dst)
                except OSError:
                    pass
            print("DB-FAIL %s %s" % (rel, e))
        finally:
            if d is not None:
                with contextlib.suppress(Exception):
                    d.close()
            if s is not None:
                with contextlib.suppress(Exception):
                    s.close()
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
