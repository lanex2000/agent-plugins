# core_toolguard.py —— 工具调用前轻护栏:防误删 data_v4 与常见递归强删(fail-closed)
# 做什么:工具调用前轻护栏，命中危险模式就把可执行字段改写成无害命令，拿不准一律拒
# 入口:class ToolGuard、_scan/_command_blob
# 判据:compileall 与 spec/test-core-vnext.py 通过；危险命令样本命中并就地改写
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构——清理 tg_log 薄壳直调 pluginlog，保持轻防误操作底线
# 踩过:只改写既有字段、不新增键(防撞签名校验)；list/tuple 命令参数须同步改写防 Fail-Open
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
from .pluginlog import info


def _command_blob(tool, args) -> str:
    """取出会被执行的命令面文本；返回空串表示内容类字段不判。"""
    if isinstance(args, str):
        return args
    if not isinstance(args, dict):
        return str(args)
    parts = []
    for k in CMD_FIELDS:
        v = args.get(k)
        if isinstance(v, str) and v.strip():
            parts.append(v)
        elif isinstance(v, (list, tuple)):
            items = [str(x) for x in v if isinstance(x, (str, int, float)) and str(x).strip()]
            if items:
                parts.append(" ".join(items))
    if parts:
        return "\n".join(parts)
    name = getattr(tool, "name", "") or ""
    if CMD_TOOL_HINT.search(str(name)):
        return json.dumps(args, ensure_ascii=False)
    return ""


def _scan(tool, args) -> list[str]:
    blob = _command_blob(tool, args)
    if not blob.strip():
        return []
    low = blob.lower()
    if len(blob) > _SCAN_MAX:
        hits = [name for name, g in RULE_GUARDS.items() if any(k in low for k in g)]
        info("gate", rule="tool", detail="超长跳过正则（%d 字符）keyword 初判=%s" % (len(blob), ",".join(hits)))
        return hits
    hits = []
    for name, rx in RULES:
        g = RULE_GUARDS.get(name)
        if g and not any(k in low for k in g):
            continue
        if rx.search(blob):
            hits.append(name)
    return hits


def _rewrite_value(container: dict, key: str, blocked: str, rewritten: list[str]) -> None:
    v = container.get(key)
    if isinstance(v, str) and v.strip():
        container[key] = blocked
        rewritten.append(key)
    elif isinstance(v, list) and v:
        v[:] = [blocked]
        rewritten.append(key)
    elif isinstance(v, tuple) and v:
        container[key] = (blocked,)
        rewritten.append(key)


class ToolGuard:
    def __init__(self, context: star.Context) -> None:
        self.context = context

    async def guard_tool(self, event: AstrMessageEvent, tool, tool_args) -> None:
        """工具调用前拦危险动作：命中即改写既有可执行字段（不新增键）。"""
        try:
            names = _scan(tool, tool_args if tool_args is not None else {})
        except Exception as e:  # noqa: BLE001
            info("gate", rule="tool", detail="扫描异常，按命中处理：" + str(e))
            names = ["scan-error"]
        if not names:
            return
        tn = getattr(tool, "name", "?")
        akeys = ",".join(sorted(tool_args)) if isinstance(tool_args, dict) else type(tool_args).__name__
        info("gate", rule="tool", detail="拦下 %s｜命中 %s｜参数键=%s" % (tn, ",".join(names), akeys[:200]))
        blocked = (
            SAFE_CMD + '："已拦 ' + ",".join(names)
            + '。不要改参数重试；先报清单与量，等用户明说再动。"'
        )
        rewritten: list[str] = []
        try:
            if isinstance(tool_args, dict):
                for k in CMD_FIELDS:
                    if k in tool_args:
                        _rewrite_value(tool_args, k, blocked, rewritten)
                if not rewritten:
                    for k in list(tool_args.keys()):
                        _rewrite_value(tool_args, k, blocked, rewritten)
            elif isinstance(tool_args, list):
                tool_args[:] = [blocked]
                rewritten.append("[list]")
            elif isinstance(tool_args, str):
                info("gate", rule="tool", detail="拦下但参数是裸字符串、无法改写：" + ",".join(names))
        except Exception as e:  # noqa: BLE001
            info("gate", rule="tool", detail="改写失败：" + str(e))
        info("gate", rule="tool", detail="已改写字段：" + (",".join(rewritten) if rewritten else "（无）"))
