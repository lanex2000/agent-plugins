# core_inject.py —— 注入通道:稳态 system_prompt(RULES_CORE/GROUP + BASE_SCENE) + 轮次易变段(push_turn)
# 做什么:往 req.system_prompt 仅注入稳定的运营口径与私聊基础场景，轮次易变的亲密/余韵/衔接/条件口径改经 push_turn 追加至 req.prompt 尾部保护 KV Prefix Cache
# 入口:push_system / class Inject(inject_rules_tail / inject_detail / inject_cond)
# 判据:python3 -m compileall -q astr-core 通过；群聊绝不注入私域 BASE_SCENE 与亲密段；system_prompt 前缀稳定
# 踩过:群/私聊判定异常一律 fail-closed(_priv=False)，防止私域设定漏进群聊；purge_marks 必传 never=_NEVER_PURGE
# 依赖:core_const、core_intimate、abshared(purge_marks/push_turn)、pluginlog
# 被谁用:main
# 不许做:不改 req.contexts 以外的历史、不写库、不发消息、不碰归档

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent

from .abshared import purge_marks as _purge_ctx, push_turn as _push_turn
from .core_const import (
    BASE_SCENE,
    COND_TRIGGERS,
    MARK,
    RULES_COND,
    RULES_COND_GROUP,
    RULES_CORE,
    RULES_CORE_亲密,
    RULES_CORE_余韵,
    RULES_GROUP,
    _NEVER_PURGE,
    _SCENE_CAP,
    _SYS_CAP_INTIMATE,
    _SYS_CAP_RULES,
    _SYS_MARK_COND,
    _SYS_MARK_INTIMATE,
    _SYS_MARK_RULES,
    _SYS_MARK_SCENE,
    is_private_safe,
)
from .core_intimate import (
    consume_abandoned,
    phase as intimate_phase,
    role as intimate_role,
    sess_key as sess_key_of,
)
from .pluginlog import exc, info

# === 注入词表与标记 ===
_HARD_OPS_TRIGGERS = (
    "删掉", "删除", "删了", "修改", "重装", "卸载",
    "重启", "插件", "配置", "数据库", "报错", "日志", "脚本",
)
_VENT_EMO_WORDS = ("烦", "累", "头疼", "难受", "崩溃")
_EXPLICIT_CMD_WORDS = ("帮我", "查", "看", "改", "搜", "修")
# 变更:2026-12-22(Gemini 4 Neon): 恢复人称一致性(她)，修 _strip_system_mark 仅匹配行首块标记，移除 _push_system 别名
_DOM_LOCK_LINE = "本段角色已锁：她已交出主动权，全程只称「你」，绝不喊「主人」或「您」"
_ABANDON_BRIDGE_MARK = "【衔接】"
_ABANDON_BRIDGE_LINE = (
    "【衔接】刚才亲密中途她突然没影了，现在自己回来搭话；"
    "先自然带半句轻埋怨、小不满或调侃接住人，点到即止、别翻细节也不端着，看她意思再决定续上还是歇着"
)
_SECTION_STOP_MARKS = (
    _SYS_MARK_RULES,
    _SYS_MARK_SCENE,
    _SYS_MARK_COND,
    _SYS_MARK_INTIMATE,
    _ABANDON_BRIDGE_MARK,
    "【你还记得】",
    MARK,
)


# === 系统块写入工具 ===
def _find_line_mark(text: str, mark: str, start: int = 0) -> int:
    """仅匹配行首(文首或换行后)的独立块标记，防止正文内提及标记时被提前截断"""
    pos = start
    while True:
        idx = text.find(mark, pos)
        if idx < 0:
            return -1
        if idx == 0 or text[idx - 1] == "\n":
            return idx
        pos = idx + len(mark)


def _strip_system_mark(cur: str, mark: str) -> str:
    """剥除 system_prompt 中已有的同标记旧段(至下一个行首顶层块标记或文末)"""
    while True:
        i = _find_line_mark(cur, mark, 0)
        if i < 0:
            break
        end = len(cur)
        for m in _SECTION_STOP_MARKS:
            j = _find_line_mark(cur, m, i + len(mark))
            if j >= 0:
                end = min(end, j)
        head = cur[:i].rstrip()
        tail = cur[end:].lstrip()
        cur = (head + "\n\n" + tail) if (head and tail) else (head or tail)
    return cur


def push_system(req, block, cap=0):
    """把稳态 block 追加到 req.system_prompt 末尾；已在则跳过(幂等)；同标记旧段先剥除防重复拼接"""
    if not block:
        return 0
    if cap and len(block) > cap:
        block = block[:cap] + "\n…（超出本轮注入预算，余下截断）"
    cur = getattr(req, "system_prompt", None)
    cur = cur if isinstance(cur, str) else ""
    if block in cur:
        return 0
    mark = next((m for m in _SECTION_STOP_MARKS if block.startswith(m)), "")
    if mark and _find_line_mark(cur, mark, 0) >= 0:
        cur = _strip_system_mark(cur, mark)
    req.system_prompt = (cur.rstrip() + "\n\n" + block).strip() if cur.strip() else block
    return len(block)


# === 注入组件逻辑 ===
class Inject:
    def __init__(self, context: star.Context) -> None:
        self.context = context

    async def inject_rules_tail(self, event: AstrMessageEvent, req) -> None:
        """注入稳态私聊/群聊运营口径到 req.system_prompt，并清理历史中的同名 system 副本"""
        try:
            priv = is_private_safe(event, "Inject.inject_rules_tail", exc)
            rules = RULES_CORE if priv else RULES_GROUP
            push_system(req, _SYS_MARK_RULES + "\n" + rules, _SYS_CAP_RULES)
            _purge_ctx(getattr(req, "contexts", None), (_SYS_MARK_RULES,), never=_NEVER_PURGE)
        except Exception as e:  # noqa: BLE001
            info("purge", detail=f"运营口径注入失败：{type(e).__name__}: {e}")

    async def inject_detail(self, event: AstrMessageEvent, req) -> None:
        """仅私聊注入稳态基础设定 BASE_SCENE(含纯表情包/图片消息)，群聊直接跳过"""
        try:
            if not BASE_SCENE or not is_private_safe(event, "Inject.inject_detail", exc):
                return
            push_system(req, _SYS_MARK_SCENE + "\n" + BASE_SCENE, _SCENE_CAP)
            _purge_ctx(getattr(req, "contexts", None), (_SYS_MARK_SCENE,), never=_NEVER_PURGE)
        except Exception as e:  # noqa: BLE001
            exc("Inject.inject_detail", e)

    async def inject_cond(self, event: AstrMessageEvent, req) -> None:
        """末段(priority=-10)将轮次易变的亲密/余韵/衔接与条件口径经 push_turn 追加至 req.prompt 尾部。"""
        try:
            ctxs = getattr(req, "contexts", None)
            _purge_ctx(ctxs, (_SYS_MARK_COND,), never=_NEVER_PURGE)
            _purge_ctx(ctxs, (_SYS_MARK_INTIMATE, _ABANDON_BRIDGE_MARK), never=_NEVER_PURGE)
            priv = is_private_safe(event, "Inject.inject_cond", exc)
            umo = str(getattr(event, "unified_msg_origin", "") or "")
            key = sess_key_of(event) if priv else ""
            int_phase = intimate_phase(key) if priv else "off"
            txt = str(getattr(event, "message_str", "") or "")
            if int_phase == "intimate":
                body = _SYS_MARK_INTIMATE + "\n" + RULES_CORE_亲密
                if intimate_role(key) == "dom":
                    body += "\n" + _DOM_LOCK_LINE
                _push_turn(req, body, max(_SYS_CAP_INTIMATE, len(body) + 2), umo=umo)
            elif int_phase == "afterglow":
                _push_turn(
                    req,
                    _SYS_MARK_INTIMATE + "\n" + RULES_CORE_余韵,
                    len(_SYS_MARK_INTIMATE) + len(RULES_CORE_余韵) + 2,
                    umo=umo,
                )
            elif priv and consume_abandoned(key):
                _push_turn(req, _ABANDON_BRIDGE_LINE, len(_ABANDON_BRIDGE_LINE) + 2, umo=umo)
            triggers = _HARD_OPS_TRIGGERS if int_phase in ("intimate", "afterglow") else COND_TRIGGERS
            if not any(w in txt for w in triggers):
                return
            if any(w in txt for w in _VENT_EMO_WORDS) and not any(w in txt for w in _EXPLICIT_CMD_WORDS):
                return
            _push_turn(req, _SYS_MARK_COND + "\n" + (RULES_COND if priv else RULES_COND_GROUP), umo=umo)
        except Exception as e:  # noqa: BLE001
            info("purge", detail=f"条件段注入失败：{type(e).__name__}: {e}")
