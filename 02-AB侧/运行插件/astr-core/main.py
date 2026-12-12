# main.py —— astr-core 插件入口:只放合成类与钩子注册，业务、文案、正则、阈值全在职责模块
# 做什么:插件入口薄壳，只做合成类的多重继承与钩子注册
# 入口:class AstrCorePlugin(本模块唯一的 star.Star 子类，必须最后定义)
# 判据:python3 -m compileall -q astr-core 通过；重启后 Loading plugin astr-core 无 ImportError
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构；2026-12-12:terminate() 统一调用 MsgMerge/Hygiene/ChatArchive.close() 异步回收资源与 _media_tasks；注册/注销 reply_guard 槽位
# 踩过:本模块只能有一个 star.Star 子类且必须定义在末尾；terminate 必须写在类体中不挂装饰器
# 依赖:core_hygiene / core_inject / core_merge / core_guard / core_reply_guard / core_archive / core_toolguard / core_intimate / abshared
# 被谁用:AstrBot 插件加载器(模块路径 data.plugins.astr-core.main)
# 不许做:不写业务计算、不写字面量文案、不写 SQL/正则/裸阈值；方法体只做转发

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.event.filter import EventMessageType

from . import abnet
from .abshared import (
    register_intimate_abandon_consumer,
    register_intimate_phase_checker,
    register_outgoing_normalizer,
    register_reply_guard,
)
from .core_archive import ChatArchive
from .core_guard import OutputGuard, normalize
from .core_hygiene import Hygiene
from .core_inject import Inject
from .core_intimate import (
    consume_abandoned as intimate_consume_abandoned,
    mark as mark_intimate,
    phase as intimate_phase,
)
from .core_merge import MsgMerge
from .core_reply_guard import reply_guard
from .core_toolguard import ToolGuard


class AstrCorePlugin(Hygiene, Inject, OutputGuard, ToolGuard, MsgMerge, ChatArchive, star.Star):
    """⚠ 必须最后定义：Star.__init_subclass__ 每个子类都会覆写本模块的 star_cls_type。"""

    def __init__(self, context, config=None):
        star.Star.__init__(self, context)
        self.config = config
        Hygiene.__init__(self, context)
        Inject.__init__(self, context)
        OutputGuard.__init__(self, context)
        ToolGuard.__init__(self, context)
        MsgMerge.__init__(self, context, config)
        ChatArchive.__init__(self, context, config)
        register_outgoing_normalizer(normalize)
        register_reply_guard(reply_guard)
        register_intimate_phase_checker(intimate_phase)
        register_intimate_abandon_consumer(intimate_consume_abandoned)

    @filter.on_astrbot_loaded()
    async def _start_sweeper(self, *args, **kwargs) -> None:
        await Hygiene._start_sweeper(self, *args, **kwargs)

    async def terminate(self) -> None:
        register_outgoing_normalizer(None)
        register_reply_guard(None)
        register_intimate_phase_checker(None)
        register_intimate_abandon_consumer(None)
        await MsgMerge.close(self)
        await Hygiene.close(self)
        await ChatArchive.close(self)
        await abnet.close_http_session()

    @filter.event_message_type(EventMessageType.ALL, priority=10)
    async def on_msg(self, event: AstrMessageEvent):
        await MsgMerge.on_msg(self, event)
        _stopped = getattr(event, "is_stopped", None)
        if callable(_stopped) and _stopped():
            return
        if getattr(event, "_is_stopped", False) or getattr(event, "stopped", False):
            return
        mark_intimate(event)

    @filter.event_message_type(EventMessageType.ALL)
    async def archive_in(self, event: AstrMessageEvent) -> None:
        await ChatArchive.archive_in(self, event)

    @filter.on_llm_request()
    async def inject_chain(self, event: AstrMessageEvent, req) -> None:
        await Inject.inject_rules_tail(self, event, req)
        await Hygiene.hygiene(self, event, req)
        await Inject.inject_detail(self, event, req)
        await MsgMerge.inject(self, event, req)

    @filter.on_llm_request(priority=-10)
    async def inject_cond(self, event: AstrMessageEvent, req) -> None:
        await Inject.inject_cond(self, event, req)

    @filter.on_llm_request(priority=-50)
    async def budget_warn(self, event: AstrMessageEvent, req) -> None:
        Hygiene._warn_inject_budget(self, req)

    @filter.on_using_llm_tool()
    async def remember_send(self, event: AstrMessageEvent, tool, tool_args) -> None:
        await OutputGuard.remember_send(self, event, tool, tool_args)

    @filter.on_using_llm_tool()
    async def guard_tool(self, event: AstrMessageEvent, tool, tool_args) -> None:
        await ToolGuard.guard_tool(self, event, tool, tool_args)

    @filter.on_llm_tool_respond()
    async def tool_respond(self, event: AstrMessageEvent, tool, tool_args, tool_result) -> None:
        await OutputGuard.tool_respond(self, event, tool, tool_args, tool_result)

    @filter.on_llm_response(priority=20)
    async def capture_reasoning(self, event, response) -> None:
        await Hygiene.capture_reasoning(self, event, response)

    @filter.on_llm_response(priority=10)
    async def empty_reply_fallback(self, event, response) -> None:
        await OutputGuard.empty_reply_fallback(self, event, response)

    @filter.on_llm_response(priority=0)
    async def polish_response(self, event, response) -> None:
        await OutputGuard.polish_response(self, event, response)

    @filter.on_decorating_result()
    async def guard(self, event: AstrMessageEvent) -> None:
        await OutputGuard.guard(self, event)

    @filter.on_decorating_result()
    async def archive_out(self, event: AstrMessageEvent) -> None:
        await ChatArchive.archive_out(self, event)
