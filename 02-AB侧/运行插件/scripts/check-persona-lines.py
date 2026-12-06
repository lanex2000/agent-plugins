# scripts/check-persona-lines.py —— 人设关键句复核(01-004 落地件)
# 做什么:按人设-三线增补.md §六 的口径，查 personas 表里关键句各命中几次；缺句即判红
# 依赖:仅标准库；对 data_v4.db 只读打开(mode=ro)，不写库、不改人设
# 入口:py -3 scripts/check-persona-lines.py                     # 全表按默认基线查
#       py -3 scripts/check-persona-lines.py --persona 烟青      # 只查一个
#       py -3 scripts/check-persona-lines.py --require "某句"    # 追加必中句(不中即 red)
# 判据:退出码 0＝所有必中句命中≥1 或离线无库 SKIP；1＝有必中句 0 命中(红)；2＝库存在但人设空或打开失败
# 变更:2026-11-01(task-32 解包批)从归档 人设-三线增补.md §六 的内联脚本抽成独立件
# 变更:2026-11-28(Gemini 4 Neon): 支持 PERSONA_DB/ASTRBOT_DATA_DB 环境变量覆盖，离线找不到本地 data_v4.db 时明确 SKIP 并返回 0
# 踩过:不能把本机盘符写死进门禁，否则离线与 CI 环境必红
import argparse
import os
import sqlite3
import sys

DEFAULT_DB = os.path.expanduser("~/.astrbot/data/data_v4.db")
# 归档 §六 的「关键词基线」＋三线底座句；只打印不作闸，0 命中不判红
BASELINE = [
    "不写小作文",
    "不在文字里假装发语音",
    "绝不照抄原句",
    "想要什么、想怎样，当场一句说出来",
]


def _resolve_db():
    for k in ("PERSONA_DB", "ASTRBOT_DATA_DB"):
        v = os.environ.get(k, "").strip()
        if v:
            return v
    return DEFAULT_DB


def load(db_path, pid=None):
    if not os.path.isfile(db_path):
        print("SKIP NO-DB %s" % db_path)
        return "SKIP"
    try:
        c = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
    except sqlite3.OperationalError as e:
        print("NO-DB %s" % e)
        return None
    sql = "select persona_id, system_prompt from personas"
    args = ()
    if pid:
        sql += " where persona_id=?"
        args = (pid,)
    rows = [r for r in c.execute(sql, args) if r[1]]
    c.close()
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--persona", default="")
    ap.add_argument("--require", action="append", default=[])
    ap.add_argument("--db", default="")
    a = ap.parse_args()
    db_path = a.db.strip() or _resolve_db()
    rows = load(db_path, a.persona or None)
    if rows == "SKIP":
        # 2026-12-03(Gemini 4 Neon): 无库时回落读取仓内 人格/*.md，离线也能巡检红线句
        pdir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "人格"))
        md_rows = []
        for pid_name in ("烟青", "烟青-群聊"):
            if a.persona and a.persona != pid_name:
                continue
            mp = os.path.join(pdir, pid_name + ".md")
            if os.path.isfile(mp):
                with open(mp, "r", encoding="utf-8") as mf:
                    md_rows.append((pid_name, mf.read()))
        if not md_rows:
            return 0
        rows = md_rows
    if rows is None:
        return 2
    if not rows:
        print("NO-PERSONA %s" % (a.persona or "(全表空)"))
        return 2
    bad = 0
    for pid, sp in rows:
        print("[%s]" % pid)
        for k in BASELINE:
            print("  %-24s %d" % (k, sp.count(k)))
        for k in a.require:
            n = sp.count(k)
            print("  REQUIRE %-20s %d" % (k, n))
            if n == 0:
                bad += 1
    if bad:
        print("VERDICT RED %d 条必中句 0 命中" % bad)
        return 1
    print("VERDICT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
