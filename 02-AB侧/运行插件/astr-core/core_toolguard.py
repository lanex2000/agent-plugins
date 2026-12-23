# core_toolguard.py —— 工具调用前轻护栏:防误删 data_v4 与常见递归强删(fail-closed)
# 做什么:工具调用前轻护栏，命中危险模式就把可执行字段改写成无害命令，拿不准一律拒
# 入口:class ToolGuard、_scan/_command_blob/_rewrite_value
# 判据:python3 -m compileall -q astr-core 通过；危险命令样本(含嵌套 dict/list)命中并就地改写
# 变更:2026-12-22(Gemini 4 Neon): R2 预筛改为单 token 防双空格绕过、_command_blob 兼容 dict tool、不可就地改写参数记警告、合并单一 _rewrite_node
# 踩过:只改写既有字段、不新增键(防撞签名校验)；list/tuple/嵌套 dict 命令参数须同步改写防 Fail-Open
# 依赖:core_const(RULES/RULE_GUARDS/CMD_FIELDS/CMD_TOOL_HINT/SAFE_CMD/_SCAN_MAX)、pluginlog、标准库 json
# 被谁用:main
# 不许做:不新增参数键、不发消息、不写库

import json

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent

from .core_const import (
    CMD_FIELDS,
    CMD_TOOL_HINT,
    RULE_GUARDS,
    RULES,
    SAFE_CMD,
    _SCAN_MAX,
)
from .pluginlog import info, warn

# === 配置与字段识别 ===
_MAX_DEPTH = 8
_CMD_FIELDS_LOWER = frozenset(f.lower() for f in CMD_FIELDS)
# 避免 core_const 多词子串预筛被双空格(如 rm  -rf /)绕过
_EFFECTIVE_GUARDS = dict(RULE_GUARDS)
_EFFECTIVE_GUARDS["R2-递归强删"] = ("rm", "remove-item", "rmdir", "del", "-recurse", "/s")


def _tool_name(tool) -> str:
    name = getattr(tool, "name", None)
    if name is None and isinstance(tool, dict):
        name = tool.get("name")
    return str(name or "")


def _is_cmd_field(key) -> bool:
    return isinstance(key, str) and key.lower() in _CMD_FIELDS_LOWER


# === 命令提取与扫描 ===
def _extract_leaf_strings(val, out: list[str], depth: int = 0) -> None:
    """有界递归提取字段内的非空字符串/标量文本；列表中的非空标量统一空格拼接。"""
    if depth > _MAX_DEPTH:
        return
    if isinstance(val, str):
        if val.strip():
            out.append(val)
    elif isinstance(val, (int, float)) and not isinstance(val, bool):
        out.append(str(val))
    elif isinstance(val, (list, tuple)):
        flat: list[str] = []
        for item in val:
            if isinstance(item, str):
                if item.strip():
                    flat.append(item)
            elif isinstance(item, (int, float)) and not isinstance(item, bool):
                flat.append(str(item))
            elif isinstance(item, (dict, list, tuple)):
                _extract_leaf_strings(item, out, depth + 1)
        if flat:
            out.append(" ".join(flat))
    elif isinstance(val, dict):
        for v in val.values():
            _extract_leaf_strings(v, out, depth + 1)


def _collect_cmd_parts(obj, parts: list[str], depth: int = 0) -> None:
    """有界递归扫描嵌套 dict/list 中的 CMD_FIELDS 命令面文本（大小写不敏感）。"""
    if depth > _MAX_DEPTH:
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            if _is_cmd_field(k):
                _extract_leaf_strings(v, parts, depth + 1)
            elif isinstance(v, (dict, list, tuple)):
                _collect_cmd_parts(v, parts, depth + 1)
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            if isinstance(item, (dict, list, tuple)):
                _collect_cmd_parts(item, parts, depth + 1)


def _command_blob(tool, args) -> str:
    """取出会被执行的命令面文本；返回空串表示内容类字段不判。"""
    if isinstance(args, str):
        return args
    if not isinstance(args, (dict, list, tuple)):
        return str(args)
    parts: list[str] = []
    _collect_cmd_parts(args, parts, 0)
    if parts:
        return "\n".join(parts)
    name = _tool_name(tool)
    if CMD_TOOL_HINT.search(name):
        all_parts: list[str] = []
        _extract_leaf_strings(args, all_parts, 0)
        return "\n".join(all_parts) if all_parts else json.dumps(args, ensure_ascii=False, default=str)
    return ""


def _scan(tool, args) -> list[str]:
    blob = _command_blob(tool, args)
    if not blob.strip():
        return []
    low = blob.lower()
    if len(blob) > _SCAN_MAX:
        hits = [name for name, g in _EFFECTIVE_GUARDS.items() if any(k in low for k in g)]
        info("gate", rule="tool", detail="超长跳过正则（%d 字符）keyword 初判=%s" % (len(blob), ",".join(hits)))
        return hits
    hits = []
    for name, rx in RULES:
        g = _EFFECTIVE_GUARDS.get(name)
        if g and not any(k in low for k in g):
            continue
        if rx.search(blob):
            hits.append(name)
    return hits


# === 参数改写工具 ===
def _rewrite_node(
    node,
    blocked: str,
    rewritten: list[str],
    depth: int = 0,
    prefix: str = "",
    only_cmd: bool = False,
):
    """单一有界递归改写器（不新增键），返回改写后的节点（容器尽量就地修改）"""
    if depth > _MAX_DEPTH:
        return node
    if isinstance(node, str):
        if node.strip():
            rewritten.append(prefix or "<str>")
            return blocked
        return node
    if isinstance(node, dict):
        if only_cmd:
            for k in list(node.keys()):
                v = node.get(k)
                tag = f"{prefix}.{k}" if prefix else str(k)
                if _is_cmd_field(k):
                    nv = _rewrite_node(v, blocked, rewritten, depth + 1, tag, only_cmd=False)
                    if nv is not v:
                        node[k] = nv
                elif isinstance(v, (dict, list, tuple)):
                    nv = _rewrite_node(v, blocked, rewritten, depth + 1, tag, only_cmd=True)
                    if nv is not v:
                        node[k] = nv
            return node
        before = len(rewritten)
        for k in list(node.keys()):
            if _is_cmd_field(k):
                v = node.get(k)
                tag = f"{prefix}.{k}" if prefix else str(k)
                nv = _rewrite_node(v, blocked, rewritten, depth + 1, tag, only_cmd=False)
                if nv is not v:
                    node[k] = nv
        if len(rewritten) == before:
            for k in list(node.keys()):
                v = node.get(k)
                tag = f"{prefix}.{k}" if prefix else str(k)
                nv = _rewrite_node(v, blocked, rewritten, depth + 1, tag, only_cmd=False)
                if nv is not v:
                    node[k] = nv
        return node
    if isinstance(node, list):
        if not node:
            return node
        if not only_cmd and (depth >= _MAX_DEPTH or not any(isinstance(x, (dict, list, tuple)) for x in node)):
            node[:] = [blocked]
            rewritten.append(prefix or "[list]")
            return node
        for i, item in enumerate(node):
            tag = f"{prefix}[{i}]" if prefix else f"[{i}]"
            if only_cmd and not isinstance(item, (dict, list, tuple)):
                continue
            nv = _rewrite_node(item, blocked, rewritten, depth + 1, tag, only_cmd=only_cmd)
            if nv is not item:
                node[i] = nv
        return node
    if isinstance(node, tuple):
        if not node:
            return node
        tmp = list(node)
        _rewrite_node(tmp, blocked, rewritten, depth, prefix, only_cmd=only_cmd)
        return tuple(tmp)
    return node


def _rewrite_value(
    container: dict,
    key: str,
    blocked: str,
    rewritten: list[str],
    depth: int = 0,
    prefix: str = "",
) -> None:
    """兼容入口: 转调 _rewrite_node 就地改写 container[key]"""
    tag = f"{prefix}.{key}" if prefix else str(key)
    v = container.get(key)
    nv = _rewrite_node(v, blocked, rewritten, depth + 1, tag, only_cmd=False)
    if nv is not v:
        container[key] = nv


# === 工具守卫入口 ===
class ToolGuard:
    def __init__(self, context: star.Context) -> None:
        self.context = context

    async def guard_tool(self, event: AstrMessageEvent, tool, tool_args) -> None:
        """工具调用前拦危险动作：命中即有界递归改写既有可执行字段（不新增键）。"""
        try:
            names = _scan(tool, tool_args if tool_args is not None else {})
        except Exception as e:  # noqa: BLE001
            info("gate", rule="tool", detail="扫描异常，按命中处理：" + str(e))
            names = ["scan-error"]
        if not names:
            return
        tn = _tool_name(tool) or "?"
        akeys = ",".join(sorted(tool_args)) if isinstance(tool_args, dict) else type(tool_args).__name__
        info("gate", rule="tool", detail="拦下 %s｜命中 %s｜参数键=%s" % (tn, ",".join(names), akeys[:200]))
        blocked = (
            SAFE_CMD + '："已拦 ' + ",".join(names)
            + '。不要改参数重试；先报清单与量，等用户明说再动。"'
        )
        rewritten: list[str] = []
        try:
            if isinstance(tool_args, dict):
                _rewrite_node(tool_args, blocked, rewritten, 0, "", only_cmd=True)
                if not rewritten:
                    _rewrite_node(tool_args, blocked, rewritten, 0, "", only_cmd=False)
            elif isinstance(tool_args, list):
                _rewrite_node(tool_args, blocked, rewritten, 0, "[list]", only_cmd=False)
            else:
                atype = type(tool_args).__name__
                warn(
                    "toolguard",
                    where="guard_tool",
                    tool=tn,
                    rules=",".join(names),
                    arg_type=atype,
                    reason="unrewritable_arg_type",
                )
                info("gate", rule="tool", detail="拦下但参数类型不可就地改写(%s)：%s" % (atype, ",".join(names)))
        except Exception as e:  # noqa: BLE001
            info("gate", rule="tool", detail="改写失败：" + str(e))
        info("gate", rule="tool", detail="已改写字段：" + (",".join(rewritten) if rewritten else "（无）"))
