# scripts/sync-persona-db.py —— 将 人格/烟青.md 与 烟青-群聊.md 安全回灌 data_v4.db 的 personas 表
# 做什么:更新烟青与烟青-群聊两条 system_prompt 与 updated_at；支持 --dry-run
# 变更:2026-12-04 去掉 .bak 副本(违房规) —— 回退靠 ab-snapshot 的 7z 快照或 git diff,不再就地搓备份
# 判据:--dry-run 只打印 old_len->new_len 末行 DRY_RUN_OK 不落盘;缺库或缺 md 返 2;
#      真跑末行 SYNC_OK,回退走 ab-snapshot 的 7z 快照
# 依赖:仅标准库
import argparse
from datetime import datetime, timezone, timedelta
import os
import sqlite3
import sys

BJ_TZ = timezone(timedelta(hours=8))
DEFAULT_DB = os.path.expanduser("~/.astrbot/data/data_v4.db")
DEFAULT_PDIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "人格"))


def _resolve_db():
    for k in ("PERSONA_DB", "ASTRBOT_DATA_DB"):
        v = os.environ.get(k, "").strip()
        if v:
            return v
    return DEFAULT_DB


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="")
    ap.add_argument("--persona-dir", default=DEFAULT_PDIR)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    db_path = a.db.strip() or _resolve_db()
    if not os.path.isfile(db_path):
        print("DB_NOT_FOUND:", db_path)
        return 2

    targets = {}
    for pid in ("烟青", "烟青-群聊"):
        mp = os.path.join(a.persona_dir, pid + ".md")
        if not os.path.isfile(mp):
            print("MD_NOT_FOUND:", mp)
            return 2
        with open(mp, "r", encoding="utf-8") as f:
            targets[pid] = f.read()

    now_s = datetime.now(BJ_TZ).strftime("%Y-%m-%d %H:%M:%S")
    con = sqlite3.connect(db_path, timeout=5.0)
    try:
        missing = []
        for pid, prompt in targets.items():
            row = con.execute("select length(system_prompt) from personas where persona_id=?", (pid,)).fetchone()
            old_len = row[0] if row else None
            print(f"{pid}: old_len={old_len} -> new_len={len(prompt)}")
            if row is None:
                missing.append(pid)
                continue
            if not a.dry_run:
                con.execute("update personas set system_prompt=?, updated_at=? where persona_id=?", (prompt, now_s, pid))
        if missing:
            print("PERSONA_NOT_FOUND:", ",".join(missing))
            return 2
        if not a.dry_run:
            con.commit()
            print("SYNC_OK")
        else:
            print("DRY_RUN_OK")
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
