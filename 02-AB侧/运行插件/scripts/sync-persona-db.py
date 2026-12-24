# scripts/sync-persona-db.py —— 将 人格/*.md 安全回灌 data_v4.db 的 personas 表
# 做什么:支持 --personas 或自动扫 *.md 更新 system_prompt 与 updated_at；支持 --dry-run；人格目录按 显式参数 > 环境变量 > 私有正本 > 公开镜像兜底 解析，全缺时报错退出 1
# 判据:--dry-run 只打印 old_len->new_len 末行 DRY_RUN_OK 不落盘；缺 人格/ 打印 PERSONA_DIR_NOT_FOUND 返 1；缺库/缺指定 md 返 2
# 踩过:显式 --persona-dir 传空串视为未指定，回落到默认查找链；环境变量一旦设置即覆写默认链，不静默改读别的目录
# 依赖:仅标准库
import argparse
from datetime import datetime, timedelta, timezone
import os
import sqlite3
import sys

# === 常量与路径解析 ===
BJ_TZ = timezone(timedelta(hours=8))
DEFAULT_DB = os.path.expanduser("~/.astrbot/data/data_v4.db")
PUBLIC_PDIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "人格"))
PRIVATE_PDIR = r"E:\Dev\文档\04-数据与媒体\AB存档\人格"


def _resolve_persona_dir(explicit=""):
    """显式参数最高优先；其次 PERSONA_DIR/AB_PERSONA_DIR 覆写；再次私有正本(存在才用)；最后旧公开镜像兜底"""
    explicit = explicit.strip()
    if explicit:
        return explicit
    for k in ("PERSONA_DIR", "AB_PERSONA_DIR"):
        v = os.environ.get(k, "").strip()
        if v:
            return v
    if os.path.isdir(PRIVATE_PDIR):
        return PRIVATE_PDIR
    return PUBLIC_PDIR


def _resolve_db():
    for k in ("PERSONA_DB", "ASTRBOT_DATA_DB"):
        v = os.environ.get(k, "").strip()
        if v:
            return v
    for dk in ("AB_DATA_DIR", "ASTRBOT_DATA_DIR"):
        dv = os.environ.get(dk, "").strip()
        if dv:
            return os.path.join(dv, "data_v4.db")
    return DEFAULT_DB


# === 人格库同步入口 ===
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="")
    ap.add_argument("--persona-dir", default="", help="人格 md 目录；省略时按 环境变量 > 私有正本 > 公开镜像 查找")
    ap.add_argument("--personas", default="", help="逗号分隔的人格名（不含 .md）；留空自动扫目录下 *.md")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    a.persona_dir = _resolve_persona_dir(a.persona_dir)

    if not os.path.isdir(a.persona_dir):
        print("PERSONA_DIR_NOT_FOUND (未找到可用的人格目录):", a.persona_dir)
        return 1

    raw_pids = [x.strip() for x in a.personas.split(",") if x.strip()]
    if raw_pids:
        for pid in raw_pids:
            if "/" in pid or "\\" in pid or ".." in pid or os.sep in pid:
                print("INVALID_PERSONA_ID:", pid)
                return 2
        pids = raw_pids
    else:
        pids = [
            fn[:-3] for fn in sorted(os.listdir(a.persona_dir))
            if fn.endswith(".md") and os.path.isfile(os.path.join(a.persona_dir, fn))
        ]
        if not pids:
            print("NO_PERSONA_MD (目录无 *.md，已跳过):", a.persona_dir)
            return 0

    targets = {}
    for pid in pids:
        mp = os.path.join(a.persona_dir, pid + ".md")
        if not os.path.isfile(mp):
            print("MD_NOT_FOUND:", mp)
            return 2
        with open(mp, "r", encoding="utf-8") as f:
            targets[pid] = f.read()

    db_path = a.db.strip() or _resolve_db()
    if not os.path.isfile(db_path):
        print("DB_NOT_FOUND:", db_path)
        return 2

    now_s = datetime.now(BJ_TZ).strftime("%Y-%m-%d %H:%M:%S")
    try:
        con = sqlite3.connect(db_path, timeout=5.0)
        try:
            missing = []
            updates = []
            for pid, prompt in targets.items():
                row = con.execute("select length(system_prompt) from personas where persona_id=?", (pid,)).fetchone()
                old_len = row[0] if row else None
                print(f"{pid}: old_len={old_len} -> new_len={len(prompt)}")
                if row is None:
                    missing.append(pid)
                    continue
                updates.append((prompt, now_s, pid))
            if missing:
                print("PERSONA_NOT_FOUND:", ",".join(missing))
                return 2
            if not a.dry_run:
                bak_ts = datetime.now(BJ_TZ).strftime("%Y%m%d_%H%M%S_%f")
                bak_path = f"{db_path}.{bak_ts}.bak"
                bak_con = sqlite3.connect(bak_path, timeout=5.0)
                try:
                    con.backup(bak_con)
                except Exception:
                    bak_con.close()
                    if os.path.exists(bak_path):
                        os.unlink(bak_path)
                    raise
                else:
                    bak_con.close()
                print("BACKUP_OK:", bak_path)
                for params in updates:
                    con.execute("update personas set system_prompt=?, updated_at=? where persona_id=?", params)
                con.commit()
                print("SYNC_OK")
            else:
                print("DRY_RUN_OK")
        finally:
            con.close()
    except sqlite3.Error as e:
        print("SQLITE_ERROR:", e)
        return 2
    return 0


# === 脚本执行 ===
if __name__ == "__main__":
    sys.exit(main())
