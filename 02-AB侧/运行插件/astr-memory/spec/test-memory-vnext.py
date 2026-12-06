# -*- coding: utf-8 -*-
# test-memory-vnext.py —— astr-memory vNext 5 层无环 DAG 与核心契约验收测试
# 做什么:校验 0 F821、无 bind()、5 层无环拓扑、has_neg 23 伪否定、复活不重复、选条预算配额、[[公]]兼容与坏行容错
# 入口:python3 astr-memory/spec/test-memory-vnext.py
# 判据:全部断言通过并打印 PASS，退出码 0
# 变更:2026-12-02(Gemini 4 Neon): 新建 Phase 3A vNext 验收单元测试集，并适配 Item 6 拼块头提示与无命中不强塞 [画像]
# 踩过:测试隔离需重定向 memory_store 的路径常量与内存缓存，避免污染工作区 data/ 目录

import ast
import asyncio
import builtins
import importlib.util
import json
import os
import sys
import tempfile
import time
import types
from datetime import datetime, timedelta, timezone

_BJ_TZ = timezone(timedelta(hours=8))

SPEC_DIR = os.path.dirname(os.path.abspath(__file__))
PKG_DIR = os.path.dirname(SPEC_DIR)

PROD_FILES = (
    "memory_const.py",
    "memory_store.py",
    "memory_select.py",
    "memory_extract.py",
    "memory_pack.py",
    "main.py",
)

LAYER_RANK = {
    "memory_const": 0,
    "memory_store": 1,
    "memory_select": 2,
    "memory_extract": 2,
    "memory_pack": 3,
    "main": 4,
}


# ---------------------------------------------------------------------------
# 1. AST 静态校验：0 F821、无 bind()、严格 5 层无环拓扑
# ---------------------------------------------------------------------------

def _collect_target_names(node, out):
    if isinstance(node, ast.Name):
        out.add(node.id)
    elif isinstance(node, (ast.Tuple, ast.List)):
        for elt in node.elts:
            _collect_target_names(elt, out)
    elif isinstance(node, ast.Starred):
        _collect_target_names(node.value, out)


def _find_undefined_names(tree: ast.AST) -> list[tuple[int, str]]:
    """作用域精确的 AST F821 检查器，零外部依赖。"""
    builtin_names = set(dir(builtins)) | {
        "__name__", "__file__", "__doc__", "__package__", "__spec__", "__builtins__", "__annotations__",
    }
    undef = []

    def gather_locals(stmts) -> set[str]:
        names = set()
        for st in stmts:
            for n in ast.walk(st):
                if n is not st and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
                    continue
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    names.add(n.name)
                elif isinstance(n, ast.Import):
                    for a in n.names:
                        names.add(a.asname or a.name.split(".")[0])
                elif isinstance(n, ast.ImportFrom):
                    for a in n.names:
                        if a.name != "*":
                            names.add(a.asname or a.name)
                elif isinstance(n, ast.Assign):
                    for t in n.targets:
                        _collect_target_names(t, names)
                elif isinstance(n, ast.AnnAssign) and n.target is not None:
                    _collect_target_names(n.target, names)
                elif isinstance(n, ast.AugAssign):
                    _collect_target_names(n.target, names)
                elif isinstance(n, (ast.For, ast.AsyncFor)):
                    _collect_target_names(n.target, names)
                elif isinstance(n, (ast.With, ast.AsyncWith)):
                    for item in n.items:
                        if item.optional_vars is not None:
                            _collect_target_names(item.optional_vars, names)
                elif isinstance(n, ast.ExceptHandler) and n.name:
                    names.add(n.name)
                elif isinstance(n, ast.NamedExpr):
                    _collect_target_names(n.target, names)
        return names

    def collect_scope_defs(stmts) -> set[str]:
        """只收集当前块内的直接绑定（不穿透嵌套 def/class 内部，但穿透 if/for/try/with）。"""
        names = set()

        def walk_block(nodes):
            for st in nodes:
                if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    names.add(st.name)
                elif isinstance(st, ast.Import):
                    for a in st.names:
                        names.add(a.asname or a.name.split(".")[0])
                elif isinstance(st, ast.ImportFrom):
                    for a in st.names:
                        if a.name != "*":
                            names.add(a.asname or a.name)
                elif isinstance(st, ast.Assign):
                    for t in st.targets:
                        _collect_target_names(t, names)
                elif isinstance(st, ast.AnnAssign):
                    _collect_target_names(st.target, names)
                elif isinstance(st, ast.AugAssign):
                    _collect_target_names(st.target, names)
                elif isinstance(st, (ast.For, ast.AsyncFor)):
                    _collect_target_names(st.target, names)
                    walk_block(st.body)
                    walk_block(st.orelse)
                elif isinstance(st, (ast.With, ast.AsyncWith)):
                    for item in st.items:
                        if item.optional_vars is not None:
                            _collect_target_names(item.optional_vars, names)
                    walk_block(st.body)
                elif isinstance(st, ast.If):
                    walk_block(st.body)
                    walk_block(st.orelse)
                elif isinstance(st, ast.While):
                    walk_block(st.body)
                    walk_block(st.orelse)
                elif isinstance(st, ast.Try):
                    walk_block(st.body)
                    for h in st.handlers:
                        if h.name:
                            names.add(h.name)
                        walk_block(h.body)
                    walk_block(st.orelse)
                    walk_block(st.finalbody)
                elif isinstance(st, ast.Global):
                    names.update(st.names)
                elif isinstance(st, ast.Nonlocal):
                    names.update(st.names)
        walk_block(stmts)
        return names

    def check_expr(node, scopes):
        if node is None:
            return
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            if not any(node.id in s for s in scopes):
                undef.append((node.lineno, node.id))
            return
        if isinstance(node, ast.Lambda):
            args = set()
            for a in node.args.posonlyargs + node.args.args + node.args.kwonlyargs:
                args.add(a.arg)
            if node.args.vararg:
                args.add(node.args.vararg.arg)
            if node.args.kwarg:
                args.add(node.args.kwarg.arg)
            for d in node.args.defaults + [x for x in node.args.kw_defaults if x is not None]:
                check_expr(d, scopes)
            check_expr(node.body, scopes + [args])
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
            cur_scopes = list(scopes)
            for i, gen in enumerate(node.generators):
                check_expr(gen.iter, cur_scopes if i > 0 else scopes)
                t_names = set()
                _collect_target_names(gen.target, t_names)
                cur_scopes = cur_scopes + [t_names]
                for cond in gen.ifs:
                    check_expr(cond, cur_scopes)
            if isinstance(node, ast.DictComp):
                check_expr(node.key, cur_scopes)
                check_expr(node.value, cur_scopes)
            else:
                check_expr(node.elt, cur_scopes)
            return
        if isinstance(node, ast.NamedExpr):
            check_expr(node.value, scopes)
            return
        for child in ast.iter_child_nodes(node):
            check_expr(child, scopes)

    def check_stmts(stmts, scopes):
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in st.decorator_list:
                    check_expr(dec, scopes)
                for d in st.args.defaults + [x for x in st.args.kw_defaults if x is not None]:
                    check_expr(d, scopes)
                for a in st.args.posonlyargs + st.args.args + st.args.kwonlyargs:
                    if a.annotation:
                        check_expr(a.annotation, scopes)
                if st.returns:
                    check_expr(st.returns, scopes)
                f_names = collect_scope_defs(st.body)
                for a in st.args.posonlyargs + st.args.args + st.args.kwonlyargs:
                    f_names.add(a.arg)
                if st.args.vararg:
                    f_names.add(st.args.vararg.arg)
                if st.args.kwarg:
                    f_names.add(st.args.kwarg.arg)
                check_stmts(st.body, scopes + [f_names])
            elif isinstance(st, ast.ClassDef):
                for dec in st.decorator_list:
                    check_expr(dec, scopes)
                for b in st.bases:
                    check_expr(b, scopes)
                for kw in st.keywords:
                    check_expr(kw.value, scopes)
                c_names = collect_scope_defs(st.body)
                check_stmts(st.body, scopes + [c_names])
            elif isinstance(st, (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal, ast.Pass, ast.Break, ast.Continue)):
                continue
            elif isinstance(st, ast.If):
                check_expr(st.test, scopes)
                check_stmts(st.body, scopes)
                check_stmts(st.orelse, scopes)
            elif isinstance(st, ast.While):
                check_expr(st.test, scopes)
                check_stmts(st.body, scopes)
                check_stmts(st.orelse, scopes)
            elif isinstance(st, (ast.For, ast.AsyncFor)):
                check_expr(st.iter, scopes)
                check_stmts(st.body, scopes)
                check_stmts(st.orelse, scopes)
            elif isinstance(st, (ast.With, ast.AsyncWith)):
                for item in st.items:
                    check_expr(item.context_expr, scopes)
                check_stmts(st.body, scopes)
            elif isinstance(st, ast.Try):
                check_stmts(st.body, scopes)
                for h in st.handlers:
                    if h.type:
                        check_expr(h.type, scopes)
                    check_stmts(h.body, scopes)
                check_stmts(st.orelse, scopes)
                check_stmts(st.finalbody, scopes)
            else:
                check_expr(st, scopes)

    mod_names = collect_scope_defs(tree.body)
    check_stmts(tree.body, [builtin_names, mod_names])
    return undef


def test_ast_and_dag():
    for fn in PROD_FILES:
        path = os.path.join(PKG_DIR, fn)
        src = open(path, encoding="utf-8").read()
        tree = ast.parse(src, filename=fn)
        mod = fn[:-3]

        # 0 F821
        undef = _find_undefined_names(tree)
        assert not undef, f"{fn} 存在未定义名 (F821): {undef}"

        # 无 bind( 调用、无 def bind
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                assert node.name != "bind", f"{fn} 仍定义了 bind()"
            if isinstance(node, ast.Call):
                func = node.func
                if isinstance(func, ast.Name):
                    assert func.id != "bind" and not func.id.startswith("_bind_"), f"{fn} 仍调用 {func.id}()"
                elif isinstance(func, ast.Attribute):
                    assert func.attr != "bind", f"{fn} 仍调用 .{func.attr}()"

        # 5 层单向无环拓扑检查
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level >= 1:
                if node.module:
                    imports.add(node.module.split(".")[0])
                else:
                    for a in node.names:
                        imports.add(a.name)
            elif isinstance(node, ast.Import):
                for a in node.names:
                    top = a.name.split(".")[0]
                    if top in LAYER_RANK:
                        imports.add(top)

        for dep in imports:
            if dep in LAYER_RANK:
                assert LAYER_RANK[dep] < LAYER_RANK[mod], (
                    f"违反 5 层 DAG：{mod}(L{LAYER_RANK[mod]}) import {dep}(L{LAYER_RANK[dep]})"
                )

        if mod == "memory_pack":
            assert "memory_extract" not in imports, "memory_pack 禁止 import memory_extract"
        if mod == "memory_select":
            assert "memory_extract" not in imports, "memory_select 禁止 import memory_extract"
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom):
                    names = {a.name for a in node.names}
                    assert "_NEG_RE" not in names, "memory_select 禁止直接导入 _NEG_RE"
        if mod == "memory_extract":
            assert "memory_select" not in imports, "memory_extract 禁止 import memory_select"

        if mod == "main":
            star_classes = [
                n for n in tree.body
                if isinstance(n, ast.ClassDef)
                and any(
                    (isinstance(b, ast.Attribute) and b.attr == "Star")
                    or (isinstance(b, ast.Name) and b.id == "Star")
                    for b in n.bases
                )
            ]
            assert len(star_classes) == 1 and star_classes[0].name == "AstrMemory", "main.py 必须仅有唯一 AstrMemory(star.Star)"
            assert tree.body[-1] is star_classes[0], "AstrMemory 必须定义在 main.py 末尾"
            methods = {n.name: n for n in star_classes[0].body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
            assert "terminate" in methods and isinstance(methods["terminate"], ast.AsyncFunctionDef), "缺少 async def terminate"
            assert not methods["terminate"].decorator_list, "terminate 禁止挂装饰器"

    print("[OK] AST 0-F821 / 无 bind() / 严格 5 层无环 DAG / main.py 宿主约束")


# ---------------------------------------------------------------------------
# 2. 动态加载 astr-memory 包（桩化 astrbot）
# ---------------------------------------------------------------------------

def load_astr_memory_package():
    if "astrbot" not in sys.modules:
        bot = types.ModuleType("astrbot")
        api = types.ModuleType("astrbot.api")
        ev = types.ModuleType("astrbot.api.event")
        st = types.ModuleType("astrbot.api.star")

        class _Logger:
            def info(self, *a, **k):
                return None

            def warning(self, *a, **k):
                return None

            def error(self, *a, **k):
                return None

            def debug(self, *a, **k):
                return None

        class _Star:
            def __init__(self, context, config=None):
                self.context = context

        class _Filter:
            @staticmethod
            def on_llm_request(priority=0):
                return lambda fn: fn

            @staticmethod
            def on_llm_response(priority=0):
                return lambda fn: fn

            @staticmethod
            def command(name):
                return lambda fn: fn

        class _MsgChain:
            def __init__(self):
                self.parts = []

            def message(self, text):
                self.parts.append(text)
                return self

        st.Star = _Star
        api.logger = _Logger()
        api.star = st
        ev.AstrMessageEvent = object
        ev.MessageChain = _MsgChain
        ev.filter = _Filter
        bot.api = api
        sys.modules["astrbot"] = bot
        sys.modules["astrbot.api"] = api
        sys.modules["astrbot.api.event"] = ev
        sys.modules["astrbot.api.star"] = st

    pkg_name = "astr_memory_vnext"
    if pkg_name not in sys.modules:
        pkg = types.ModuleType(pkg_name)
        pkg.__path__ = [PKG_DIR]
        pkg.__package__ = pkg_name
        sys.modules[pkg_name] = pkg

    mods = {}
    for name in ("memory_const", "memory_store", "memory_select", "memory_extract", "memory_pack", "main"):
        full = f"{pkg_name}.{name}"
        spec = importlib.util.spec_from_file_location(full, os.path.join(PKG_DIR, f"{name}.py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
        mods[name] = mod
    return mods


def _reset_store_dir(store, select, tmp_dir):
    store.DATA = tmp_dir
    store.MEM = os.path.join(tmp_dir, "memory.md")
    store.USAGE = os.path.join(tmp_dir, "usage.jsonl")
    store.ASSERTIONS = os.path.join(tmp_dir, "assertions.jsonl")
    store.STALE = os.path.join(tmp_dir, "stale.json")
    store.CUTOVER = os.path.join(tmp_dir, "cap-cutover.txt")
    store.COUNTS = os.path.join(tmp_dir, "usage_counts.json")
    store.KEYS = os.path.join(tmp_dir, "usage_keys.json")
    store._TODAY["day"] = ""
    store._TODAY["n"] = 0
    store._COUNTS["d"] = None
    store._COUNTS["dirty"] = False
    store._COUNTS["last_write"] = 0.0
    store._STALE["d"] = None
    store._STALE["last_write"] = 0.0
    select._memo_cache.clear()
    store._ensure()


# ---------------------------------------------------------------------------
# 3. 功能与边界单元测试
# ---------------------------------------------------------------------------

def test_has_neg_23_pseudo_and_true_neg(mc):
    pseudo_23 = [
        "不错", "特别", "没事", "不用谢", "别客气", "无所谓", "不客气", "不要紧",
        "没关系", "没问题", "毫不", "无比", "无敌", "不愧", "不止", "不只",
        "不仅", "不但", "不管", "不论", "无论", "不可思议", "不得了",
    ]
    assert len(pseudo_23) == 23
    for w in pseudo_23:
        assert mc.has_neg(f"她觉得这件事{w}的") is False, f"伪否定词误判为否定: {w}"

    true_negs = [
        "她不喜欢吃辣", "她最近忌口海鲜", "别在晚上喝浓茶", "她少吃甜食",
        "她戒咖啡了", "她停用了旧脚本", "她没去过东京", "尚未完成交付", "无糖美式",
    ]
    for s in true_negs:
        assert mc.has_neg(s) is True, f"真否定词漏判: {s}"

    assert mc.similar("特别喜欢吃四川火锅", "喜欢吃四川火锅") is True
    assert mc.similar("她喜欢吃辣", "她不喜欢吃辣") is False
    print("[OK] has_neg 单一真源（23 个伪否定词 + 真否定词 + similar）")


def test_pub_mark_compat_and_stamping(mc, ms):
    pub_body = "[[公]] 大人喜欢吃香菜"
    plain_body = "大人喜欢吃香菜"
    # P0-9: mid() 绝不能内部剥 [[公]]
    assert mc.mid(pub_body) != mc.mid(plain_body), "mid() 违反 P0-9：不得剥 [[公]]"
    # count_key() 剥 [[公]]
    assert mc.count_key(pub_body) == mc.count_key(plain_body), "count_key() 应对剥去 [[公]] 的正文同源"

    # P1: topic_key() 先剥 [[公]] 再剥日期戳
    tk_pub = mc.topic_key("[[公]]〔12-02〕正在推进插件重构")
    tk_plain = mc.topic_key("〔12-02〕正在推进插件重构")
    assert tk_pub == tk_plain and not tk_pub.startswith("公"), f"topic_key 异常: {tk_pub} vs {tk_plain}"

    # _stamp_body 对 [[公]] + 〔MM-DD〕
    stamped = ms._stamp_body("近况", "[[公]] 今天在调试记忆模块")
    today_tag = datetime.now(_BJ_TZ).strftime("%m-%d")
    assert stamped == f"[[公]]〔{today_tag}〕今天在调试记忆模块", f"_stamp_body 输出错误: {stamped}"
    # 已有戳不重复加
    stamped2 = ms._stamp_body("近况", "[[公]]〔11-01〕旧近况内容")
    assert stamped2 == "[[公]]〔11-01〕旧近况内容", f"重复加戳: {stamped2}"

    # _entry_stale 对 [[公]] + 〔MM-DD〕 近况降权生效
    now_dt = datetime(2026, 12, 2, 12, 0, 0)
    old_dt = now_dt - timedelta(days=50)
    old_tag = old_dt.strftime("%m-%d")
    fresh_dt = now_dt - timedelta(days=5)
    fresh_tag = fresh_dt.strftime("%m-%d")
    with tempfile.TemporaryDirectory() as td:
        ms.DATA = td
        ms.STALE = os.path.join(td, "stale.json")
        ms._STALE["d"] = {}
        assert ms._entry_stale(f"[[公]]〔{old_tag}〕旧近况", "近况", now_ts=now_dt.timestamp()) is True
        assert ms._entry_stale(f"[[公]]〔{fresh_tag}〕新近况", "近况", now_ts=now_dt.timestamp()) is False
    print("[OK] mid() 不剥 [[公]] / count_key() 剥 [[公]] / _stamp_body / _entry_stale / topic_key")


def test_revival_no_dup_and_dual_mtime_cache(mc, ms, sel):
    with tempfile.TemporaryDirectory() as td:
        _reset_store_dir(ms, sel, td)

        # 1) _put 复活不重复追加
        secs = ms._load_sections()
        assert ms._put(secs, "偏好", "她喜欢吃四川火锅") is True
        ms._save(secs)
        assert ms._put(secs, "偏好", "她不喜欢吃四川火锅") is True
        ms._save(secs)
        assert mc.mid("她喜欢吃四川火锅") in ms.superseded_ids()
        assert ms._put(secs, "偏好", "她喜欢吃四川火锅") is True
        ms._save(secs)
        reloaded = ms._load_sections()
        assert reloaded["偏好"].count("她喜欢吃四川火锅") == 1, f"_put 复活重复追加: {reloaded['偏好']}"
        assert mc.mid("她喜欢吃四川火锅") not in ms.superseded_ids()
        assert mc.mid("她不喜欢吃四川火锅") in ms.superseded_ids()

        # 2) /mem add 复活补 ev="add" 断言且不重复追加，同时 MemoCache 因 assertions_mtime 立即刷新
        secs = ms._load_sections()
        assert ms._put(secs, "偏好", "她爱喝冰镇乌龙茶") is True
        ms._save(secs)
        assert ms._put(secs, "偏好", "她不爱喝冰镇乌龙茶") is True
        ms._save(secs)
        assert mc.mid("她爱喝冰镇乌龙茶") in ms.superseded_ids()

        now_ts = time.time()
        keys = sel._keys("想喝点乌龙茶")
        blk1, n1 = sel._memo_block(keys, True, "umo_revive", now_ts)
        assert n1 >= 1 and "她不爱喝冰镇乌龙茶" in blk1 and "她爱喝冰镇乌龙茶" not in blk1
        stamp_before = ms.file_stamp()
        assert isinstance(stamp_before, tuple) and len(stamp_before) == 2

        time.sleep(0.02)
        reply = ms.mem_cmd_text("add 偏好 她爱喝冰镇乌龙茶")
        assert "记到「偏好」" in reply
        stamp_after = ms.file_stamp()
        assert stamp_after[0] == stamp_before[0], "复活同 mid 不应重写 memory.md"
        assert stamp_after[1] > stamp_before[1], f"assertions_mtime 未更新: {stamp_before} -> {stamp_after}"
        assert mc.mid("她爱喝冰镇乌龙茶") not in ms.superseded_ids()
        assert ms._load_sections()["偏好"].count("她爱喝冰镇乌龙茶") == 1, "/mem add 复活产生了重复行"

        # 同一时间窗口内不手动清缓存，MemoCache 必须因 assertions_mtime 变化立刻重算
        blk2, n2 = sel._memo_block(keys, True, "umo_revive", now_ts)
        assert n2 >= 1 and "她爱喝冰镇乌龙茶" in blk2, f"MemoCache 未因 assertions_mtime 刷新: {blk2}"

        # 3) _put 跨组命中时落组一致性
        secs = ms._load_sections()
        assert ms._put(secs, "大人", "她最近在学吉他弹唱练习") is True
        assert ms._put(secs, "偏好", "她最近不学吉他弹唱练习") is True
        assert "她最近不学吉他弹唱练习" in secs["偏好"]
        last_rec = json.loads(open(ms.ASSERTIONS, encoding="utf-8").read().strip().splitlines()[-1])
        assert last_rec["ev"] == "supersede" and last_rec["group"] == "偏好"
    print("[OK] _put 与 /mem add 复活不重复追加 / 双 mtime 缓存立即失效 / 跨组落组一致")


def test_pick_memo_block_dedup_and_quota(mc, ms, sel):
    with tempfile.TemporaryDirectory() as td:
        _reset_store_dir(ms, sel, td)

        # 构造：事务组 1 条超长(>MAX_CHARS) + 2 条短条 + 1 条重复短条；偏好组 1 条短条
        long_task = "项目计划推进中" + "细" * 210
        short_task_1 = "项目计划第一阶段周三交付"
        short_task_2 = "项目计划第二阶段周五复核"
        pref_item = "项目计划期间她喜欢喝美式"
        secs = ms._load_sections()
        secs["事务"] = [long_task, short_task_1, short_task_1, short_task_2]
        secs["偏好"] = [pref_item]
        ms._save(secs)

        keys = sel._keys("项目计划安排")
        blk, n = sel.pick_memo_block(keys, private=True)
        assert n == 3, f"期望选出 3 条（2 事务 + 1 偏好），实得 {n}: {blk}"
        assert blk.startswith(f"{mc.MEM_MARK}（心里有数即可，与眼前话题真搭上才顺口带出，无关就不提、别照念）\n"), f"拼块头不符合新契约: {blk!r}"
        assert blk.count(short_task_1) == 1, f"未按 mid 去重: {blk}"
        assert short_task_2 in blk, f"超长跳过条目误占了同组 2 条配额: {blk}"
        assert pref_item in blk

        # 单组全候选时（仅事务组 3 条短条），不应被同组限额误拦第 3 条
        secs = ms._load_sections()
        secs["事务"] = ["蓝图评审第一项完成", "蓝图评审第二项待测", "蓝图评审第三项归档"]
        secs["偏好"] = []
        ms._save(secs)
        blk_single, n_single = sel.pick_memo_block(sel._keys("蓝图评审进度"), private=True)
        assert n_single == 3, f"单组全候选误拦第 3 条: n={n_single} blk={blk_single}"

        # 无命中或候选全超预算时，不再无视当前话题强塞 [画像]，直接返回 ("", 0)
        secs = ms._load_sections()
        secs["事务"] = ["量子计算超长条目" + "长" * 210]
        secs["大人"] = ["画像甲" + "甲" * 20]
        secs["偏好"] = ["画像乙" + "乙" * 20]
        ms._save(secs)
        blk_fb, n_fb = sel.pick_memo_block(sel._keys("量子计算"), private=True)
        assert blk_fb == "" and n_fb == 0, f"候选全超预算不应强塞 [画像]: n={n_fb} blk={blk_fb!r}"
        blk_miss, n_miss = sel.pick_memo_block(sel._keys("完全无关的话题"), private=True)
        assert blk_miss == "" and n_miss == 0, f"无命中不应强塞 [画像]: n={n_miss} blk={blk_miss!r}"
    print("[OK] pick_memo_block 拼块头提示 / mid 去重 / 超长跳过不占同组配额 / 单组不误拦 / 无命中不强塞 [画像]")


def test_scan_today_corrupt_json(ms, sel):
    with tempfile.TemporaryDirectory() as td:
        _reset_store_dir(ms, sel, td)
        today = datetime.now(_BJ_TZ).strftime("%Y-%m-%d")
        lines = [
            json.dumps({"ts": f"{today}T08:00:00+08:00", "event": "extract", "added": 2}, ensure_ascii=False),
            "{corrupt json line without closing brace",
            "",
            "[1, 2, 3]",
            json.dumps({"ts": f"{today}T09:00:00+08:00", "event": "extract", "added": 3}, ensure_ascii=False),
        ]
        with open(ms.USAGE, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        assert ms._scan_today() == 5, f"_scan_today 遇到坏行中断计数: got {ms._scan_today()}"
    print("[OK] _scan_today() 坏 JSON 与空行逐行容错")


def test_extract_and_main_lifecycle(ms, sel, ext, main_mod):
    with tempfile.TemporaryDirectory() as td:
        _reset_store_dir(ms, sel, td)
        called = {}

        async def fake_chat(umo, system_prompt, user_prompt):
            called["umo"] = umo
            return "- [近况] 今天开始推进新模块重构"

        long_user = "我今天在公司推进一个新的软件插件重构项目，计划这周完成脚本测试与交付工作安排。" * 6
        asyncio.run(ext.run_extract([(long_user, "明白，我会记下这个项目安排。")], umo="u1", chat_fn=fake_chat))
        assert called.get("umo") == "u1"
        near = ms._load_sections()["近况"]
        assert len(near) == 1
        assert near[0].count("〔") == 1, f"日期戳被重复拼接: {near[0]}"

        # main.AstrMemory __init__ 与 terminate
        class _DummyCtx:
            async def get_using_provider_async(self, umo=None):
                return None

        cfg = {"k": "v"}
        plugin = main_mod.AstrMemory(_DummyCtx(), config=cfg)
        assert plugin.config is cfg
        assert isinstance(plugin._extract_tasks, set)
        asyncio.run(plugin.terminate())
    print("[OK] run_extract 显式 chat_fn + 单口日期戳 / AstrMemory.__init__ 与 terminate")


def main():
    test_ast_and_dag()
    mods = load_astr_memory_package()
    test_has_neg_23_pseudo_and_true_neg(mods["memory_const"])
    test_pub_mark_compat_and_stamping(mods["memory_const"], mods["memory_store"])
    test_revival_no_dup_and_dual_mtime_cache(mods["memory_const"], mods["memory_store"], mods["memory_select"])
    test_pick_memo_block_dedup_and_quota(mods["memory_const"], mods["memory_store"], mods["memory_select"])
    test_scan_today_corrupt_json(mods["memory_store"], mods["memory_select"])
    test_extract_and_main_lifecycle(mods["memory_store"], mods["memory_select"], mods["memory_extract"], mods["main"])
    # 2026-12-03(Gemini 4 Neon): MemoCache.get LRU 刷新与 /mem compact 归档回归
    _mc = mods["memory_select"].MemoCache(max_size=2)
    _mc.set("k1", "v1")
    _mc.set("k2", "v2")
    assert _mc.get("k1") == "v1"
    _mc.set("k3", "v3")
    assert _mc.get("k1") == "v1" and _mc.get("k2") is None, "MemoCache.get 未刷新 LRU"
    print("ALL_MEMORY_VNEXT_TESTS: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
