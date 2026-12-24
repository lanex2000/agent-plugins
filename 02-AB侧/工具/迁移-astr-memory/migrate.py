# -*- coding: utf-8 -*-
# 做什么：旧记忆件到新基座的迁移件——读旧 memory.md 与人物卡，只搬人物卡/关系基线/近期要点，真落上游库
# 入口：python migrate.py --data <旧件data> [--pulse <pulse.db>] --target <新库.db> [--apply]
# 判据：plan_total 必须等于 kept_rows(独立数一遍)，apply 后增量对账 after == before + written 且幂等
# 变更：2026-12-02(Gemini 4 Neon): 写前自动备份 .bak、按内容确定性去重实现幂等、改增量对账去 limit=1000 硬顶、复用 superseded_ids 过滤作废条、utf-8-sig 读文件/跳空行/URI 转义/自动建 --out 目录、relation.stage 落库
# 踩过：三源口径先定死——memory.md 条目/usage.jsonl 行/assertions.jsonl 行，别拿别的表当账
"""旧记忆件的迁移件.

只搬基础部分：人物卡(大人/她自己)、关系基线(pulse.db 的 stage，不搬 drives)、近期要点(近况).
其余分组只计数不搬.
"""
import argparse
import asyncio
import hashlib
import inspect
import json
import os
import re
import sqlite3
import sys
import urllib.parse
from datetime import datetime

KEEP_GROUPS = ("大人", "她自己", "近况")
PERSON_GROUPS = ("大人", "她自己")
TOMBSTONE = "ab_clear_tombstone.json"
PUB_MARK = "[[公]]"
RELATION_STAGE_ID = "mem_ab_relation_stage"
_PUNCT_RE = re.compile(r"[\s，。、；：！？,.;:!?“”\"'（）()【】\[\]…—\-]+")

# 每上一层就按这几个子目录名找上游件；空串＝就在这一层。名字是部署事实，不写绝对路径
_PLUGIN_DIR_CANDIDATES = ("", "运行插件")


def _mid(body):
    """与 astr-memory memory_const.mid 同源：原始正文去空白标点转小写后的 sha12。"""
    norm = _PUNCT_RE.sub("", str(body or "")).lower()
    return hashlib.sha1(norm.encode("utf-8", "replace")).hexdigest()[:12]


def _superseded_ids(assert_path):
    """复用 astr-memory assertions.jsonl 时序重放逻辑，返回已被取代的旧条 id 集合。"""
    ids = set()
    if not assert_path or not os.path.exists(assert_path):
        return ids
    with open(assert_path, encoding="utf-8-sig") as f:
        for line in f:
            s = line.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
            except ValueError:
                continue
            if not isinstance(rec, dict):
                continue
            ev = rec.get("ev")
            if ev == "supersede":
                if rec.get("supersedes"):
                    ids.add(str(rec["supersedes"]))
                if rec.get("id"):
                    ids.discard(str(rec["id"]))
            elif ev == "add" and rec.get("id"):
                ids.discard(str(rec["id"]))
            elif ev == "del" and rec.get("id"):
                ids.add(str(rec["id"]))
    return ids


def _pub_stripped(body):
    b = str(body or "")
    return b[len(PUB_MARK):].lstrip() if b.startswith(PUB_MARK) else b


def _read_memory(mem_path, dead_ids=None):
    """返回 (分组→有效条目列表, 分组顺序, 非空条目行数, 被作废过滤条数)"""
    groups = {}
    order = []
    cur = ""
    raw = 0
    dead = dead_ids or set()
    dropped_dead = 0
    with open(mem_path, encoding="utf-8-sig") as f:
        for line in f:
            s = line.strip()
            if s.startswith("#"):
                cur = s.lstrip("#").strip()
                if cur and cur not in groups:
                    groups[cur] = []
                    order.append(cur)
                continue
            if s.startswith("- ") and cur:
                body = s[2:].strip()
                if not body:
                    continue
                raw += 1
                if _mid(body) in dead:
                    dropped_dead += 1
                    continue
                clean = _pub_stripped(body)
                if not clean:
                    continue
                groups[cur].append(clean)
    return groups, order, raw, dropped_dead


def _count_keep_lines(mem_path, dead_ids=None):
    """独立数一遍：只认三组区间的有效非空条目行（跳过空行与已作废旧条）。"""
    kept = 0
    active = False
    dead = dead_ids or set()
    with open(mem_path, encoding="utf-8-sig") as f:
        for line in f:
            s = line.strip()
            if s.startswith("#"):
                name = s.lstrip("#").strip()
                active = name in KEEP_GROUPS
                continue
            if active and s.startswith("- "):
                body = s[2:].strip()
                if body and _mid(body) not in dead and _pub_stripped(body):
                    kept += 1
    return kept


def _count_lines(path):
    """数非空行；文件不在就回 0"""
    if not os.path.exists(path):
        return 0
    n = 0
    with open(path, encoding="utf-8-sig") as f:
        for line in f:
            if line.strip():
                n += 1
    return n


def _read_stage(pulse_db):
    """只取关系阶段；drives 一律不读，情绪不进新库"""
    if not pulse_db or not os.path.exists(pulse_db):
        return ""
    uri_path = urllib.parse.quote(os.path.abspath(pulse_db).replace("\\", "/"), safe="/:")
    con = sqlite3.connect("file:%s?mode=ro" % uri_path, uri=True, timeout=10.0)
    try:
        row = con.execute("SELECT stage FROM pulse_state WHERE id=1").fetchone()
    except sqlite3.Error:
        return ""
    finally:
        con.close()
    return str(row[0] or "") if row else ""


def collect(data_dir, pulse_db):
    mem = os.path.join(data_dir, "memory.md")
    usage = os.path.join(data_dir, "usage.jsonl")
    assert_path = os.path.join(data_dir, "assertions.jsonl")
    dead = _superseded_ids(assert_path)
    groups, order, raw, dropped_dead = _read_memory(mem, dead) if os.path.exists(mem) else ({}, [], 0, 0)
    parsed = sum(len(v) for v in groups.values())
    return {
        "groups": groups,
        "order": order,
        "kept_rows": _count_keep_lines(mem, dead) if os.path.exists(mem) else 0,
        "counts": {
            "parsed_entries": parsed,
            "raw_memory_lines": raw,
            "superseded_filtered": dropped_dead,
            "usage_lines": _count_lines(usage),
            "assertion_lines": _count_lines(assert_path),
        },
        "stage": _read_stage(pulse_db),
    }


def build_plan(src):
    """按只搬基础部分的口径切三块；其余组只记条数"""
    groups = src["groups"]
    plan = {"person_card": [], "recent": [], "relation": {"stage": src["stage"]}}
    for g in PERSON_GROUPS:
        plan["person_card"].extend({"group": g, "text": t} for t in groups.get(g, []))
    plan["recent"] = [{"group": "近况", "text": t} for t in groups.get("近况", [])]
    plan["skipped"] = {g: len(v) for g, v in groups.items() if g not in KEEP_GROUPS}
    plan["total"] = len(plan["person_card"]) + len(plan["recent"])
    return plan


def check(src, plan):
    """两条独立读数对齐才算过：现数计划列表 vs 独立数出的旧库有效条目数"""
    total = len(plan["person_card"]) + len(plan["recent"])
    ok = total == src["kept_rows"]
    if not ok:
        print("STOP 对账不平：plan=%d kept_rows=%d" % (total, src["kept_rows"]))
    return ok


def _find_plugin_root():
    """向上找 astrbot_plugin_memory_companion 所在的那一层，拼 sys.path 只认这里。"""
    cur = os.path.dirname(os.path.abspath(__file__))
    for _ in range(8):
        for sub in _PLUGIN_DIR_CANDIDATES:
            cand = os.path.join(cur, sub) if sub else cur
            if os.path.isdir(os.path.join(cand, "astrbot_plugin_memory_companion")):
                return cand
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    raise RuntimeError("向上找不到 astrbot_plugin_memory_companion：迁移件必须放在它与本件共同的上级目录之下")


def _det_record_id(group, text):
    """按组名+内容生成确定性 ID，确保多次执行 --apply 严格幂等。"""
    digest = hashlib.sha1(("%s|%s" % (group, text)).encode("utf-8", "replace")).hexdigest()[:16]
    return "mem_ab_%s" % digest


def _db_core_state(target):
    """直接读目标 SQLite 库的 core_memories 行数与已有 ID/内容集合（无 1000 条硬顶）。"""
    if not os.path.exists(target):
        return 0, set(), set(), {}
    con = sqlite3.connect(target, timeout=10.0)
    try:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        tbl = "core_memories" if "core_memories" in tables else (
            "memories" if "memories" in tables else ""
        )
        if not tbl:
            return 0, set(), set(), {}
        cols = {r[1] for r in con.execute("PRAGMA table_info(%s)" % tbl).fetchall()}
        id_col = "id" if "id" in cols else ""
        content_col = "content" if "content" in cols else ("text" if "text" in cols else "")
        total = int(con.execute("SELECT COUNT(*) FROM %s" % tbl).fetchone()[0])
        ids = set()
        contents = set()
        id_map = {}
        if id_col and content_col:
            for rid, body in con.execute("SELECT %s, %s FROM %s" % (id_col, content_col, tbl)):
                if rid is not None:
                    r_str = str(rid)
                    ids.add(r_str)
                    if body is not None:
                        id_map[r_str] = str(body).strip()
                if body is not None:
                    contents.add(str(body).strip())
        elif id_col:
            for (rid,) in con.execute("SELECT %s FROM %s" % (id_col, tbl)):
                if rid is not None:
                    ids.add(str(rid))
        return total, ids, contents, id_map
    finally:
        con.close()


def _sqlite_backup(src_path, dst_path):
    """使用 sqlite3.Connection.backup() 做在线一致性热备/恢复。"""
    src_con = sqlite3.connect(src_path)
    try:
        dst_con = sqlite3.connect(dst_path)
        try:
            src_con.backup(dst_con)
        finally:
            dst_con.close()
    finally:
        src_con.close()


async def _aclose_store(store):
    """显式释放 MemoryStore SQLite 句柄（兼容异步 close/aclose），避免 Windows 下 -wal/-shm 占用。"""
    if store is None:
        return
    for attr in ("aclose", "close"):
        fn = getattr(store, attr, None)
        if callable(fn):
            try:
                res = fn()
                if inspect.isawaitable(res):
                    await res
            except Exception:
                pass
    for attr in ("conn", "_conn", "connection", "_connection"):
        c = getattr(store, attr, None)
        if c is not None and callable(getattr(c, "close", None)):
            try:
                res = c.close()
                if inspect.isawaitable(res):
                    await res
            except Exception:
                pass


def _restore_target(backup_path, target, existed_before):
    """写入失败或对账不符时自动清理 WAL 侧车并从备份恢复目标库。"""
    for suf in ("-wal", "-shm"):
        side = target + suf
        if os.path.exists(side):
            try:
                os.remove(side)
            except OSError:
                pass
    if existed_before and backup_path and os.path.exists(backup_path):
        _sqlite_backup(backup_path, target)
    elif not existed_before and os.path.exists(target):
        try:
            os.remove(target)
        except OSError:
            pass


def _plan_records(plan):
    """展开待落库记录列表（含人物卡、近况及非空 relation.stage），剥离 [[公]] 并按内容去重。"""
    items = []
    seen = set()
    for item in plan["person_card"] + plan["recent"]:
        text = _pub_stripped(str(item["text"] or "").strip())
        group = str(item["group"] or "")
        if not text:
            continue
        rid = _det_record_id(group, text)
        if rid in seen:
            continue
        seen.add(rid)
        items.append((rid, text, {"ab_group": group, "ab_source": "astr-memory"}))
    stage = str((plan.get("relation") or {}).get("stage") or "").strip()
    if stage:
        stage_text = "关系阶段：%s" % stage
        items.append((RELATION_STAGE_ID, stage_text, {
            "ab_group": "relation",
            "ab_stage": stage,
            "ab_source": "astr-memory",
        }))
    return items


async def _write_store(target, plan):
    """写前通过 sqlite3.Connection.backup() 生成独立时间戳备份；异常或对账不符时自动回滚。"""
    root = _find_plugin_root()
    if root not in sys.path:
        sys.path.insert(0, root)
    from astrbot_plugin_memory_companion.core.store import MemoryStore
    from astrbot_plugin_memory_companion.core.models import MemoryRecord

    parent = os.path.dirname(os.path.abspath(target))
    if parent:
        os.makedirs(parent, exist_ok=True)
    existed_before = os.path.exists(target)
    backup_path = ""
    if existed_before:
        ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        backup_path = "%s.bak.%s" % (target, ts)
        _sqlite_backup(target, backup_path)

    store = None
    try:
        store = MemoryStore(target)
        store.initialize()
        before, existing_ids, existing_contents, id_map = _db_core_state(target)
        records = _plan_records(plan)
        written = 0
        updated = 0
        skipped = 0
        for rid, text, meta in records:
            if rid == RELATION_STAGE_ID and rid in existing_ids:
                if id_map.get(rid) == text:
                    skipped += 1
                    continue
                record = MemoryRecord(id=rid, content=text)
                record.metadata = meta
                await store.save_core_memory(record)
                id_map[rid] = text
                existing_contents.add(text)
                updated += 1
                continue
            if rid in existing_ids or text in existing_contents:
                skipped += 1
                continue
            record = MemoryRecord(id=rid, content=text)
            record.metadata = meta
            await store.save_core_memory(record)
            existing_ids.add(rid)
            existing_contents.add(text)
            id_map[rid] = text
            written += 1
        after, _ids_after, _cnt_after, _map_after = _db_core_state(target)
    except Exception:
        await _aclose_store(store)
        store = None
        try:
            _restore_target(backup_path, target, existed_before)
        except Exception as _re:
            print(f"ERROR 回滚目标库失败 target={target} backup={backup_path} err={type(_re).__name__}: {_re}", file=sys.stderr)
        raise
    finally:
        if store is not None:
            await _aclose_store(store)
            store = None

    reconcile_ok = (after == before + written) and ((written + updated + skipped) == len(records))
    if not reconcile_ok:
        _restore_target(backup_path, target, existed_before)
    return {
        "backup": backup_path,
        "before": before,
        "planned": len(records),
        "written": written,
        "updated": updated,
        "skipped": skipped,
        "after": after,
        "reconcile_ok": reconcile_ok,
    }


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--pulse", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--target", default="")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args(argv)
    data_dir = os.path.abspath(args.data)
    tomb_dirs = [data_dir]
    if args.out:
        tomb_dirs.append(os.path.abspath(args.out))
    if args.target:
        target_dir = os.path.dirname(os.path.abspath(args.target))
        if target_dir:
            tomb_dirs.append(target_dir)
    if any(os.path.exists(os.path.join(d, TOMBSTONE)) for d in tomb_dirs):
        print("STOP 有清空墓碑，拒绝从旧库重抽")
        return 2
    if not os.path.exists(os.path.join(data_dir, "memory.md")):
        print("STOP 源文件不在：%s" % os.path.join(data_dir, "memory.md"))
        return 2
    src = collect(data_dir, args.pulse)
    plan = build_plan(src)
    ok = check(src, plan)
    print(
        "COUNTS memory=%d parsed=%d kept_rows=%d superseded=%d usage=%d assertions=%d"
        % (
            src["counts"]["raw_memory_lines"],
            src["counts"]["parsed_entries"],
            src["kept_rows"],
            src["counts"]["superseded_filtered"],
            src["counts"]["usage_lines"],
            src["counts"]["assertion_lines"],
        )
    )
    print(
        "PLAN person=%d recent=%d stage=%s skipped=%d total=%d"
        % (
            len(plan["person_card"]),
            len(plan["recent"]),
            plan["relation"]["stage"] or "-",
            sum(plan["skipped"].values()),
            plan["total"],
        )
    )
    if not ok:
        print("STOP 未写盘")
        return 1
    if not args.apply:
        print("DRY-RUN 未写盘")
        return 0
    if not args.target:
        print("STOP 缺 --target（落库目标）")
        return 2
    stat = asyncio.run(_write_store(os.path.abspath(args.target), plan))
    print(
        "NEW_COUNT before=%d written=%d updated=%d skipped=%d after=%d planned=%d"
        % (stat["before"], stat["written"], stat["updated"], stat["skipped"], stat["after"], stat["planned"])
    )
    if not stat["reconcile_ok"]:
        print("STOP 增量对账不符（已从备份恢复）：%r" % (stat,))
        return 1
    out = os.path.abspath(args.out or data_dir)
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "migration-plan.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(plan, f, ensure_ascii=False, indent=1)
    print("APPLY 已落库 %s" % os.path.abspath(args.target))
    return 0


if __name__ == "__main__":
    sys.exit(main())
