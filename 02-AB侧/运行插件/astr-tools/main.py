# main.py —— astr-tools 单类插件壳:注册 7 个暴露工具 + 1 个 S12 钩子
# 做什么:单类插件壳，收口为唯一 AstrToolsPlugin(star.Star)，方法体一律委托给职责模块
# 入口:AstrToolsPlugin(唯一 star.Star 子类，位于文件末尾)
# 判据:python3 -m compileall -q astr-tools 通过；重启后 Loading plugin astr-tools 无 ERROR
# 变更:2026-10-27 拆模块留壳；2026-11-28/29 补 terminate 与异步线程池
# 变更:2026-12-02(Gemini 4 Neon): 移除5个冗余Star混入基类收口为单类AstrToolsPlugin，补self.config=config与_gate优先读self.config，移出scene_probe与废弃count参数
# 变更:2026-12-12: AB 大优化 6a 新增 4 个高频强类型轻工具（qq_get_msg/qq_get_history/qq_list_groups/qq_react）
# 踩过:多 Star 混入会在 import 期多次触发 Star.__init_subclass__；Star.__init__ 默认不保存 self.config
# 依赖:tools_napcat/tools_search/tools_files/tools_probe/tools_gates、astrbot.api(star,filter)
# 被谁用:AstrBot 插件加载器(data.plugins.astr-tools.main)
# 不许做:不写业务计算/文案池/正则/阈值(一律在 const 或职责模块)
r"""AB 侧对外动作单类插件壳：网页搜索/抓取、QQ 撤回、OneBot 动作与轻工具、本机检索、会话探针。"""

import asyncio

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, filter

from . import tools_files as fi
from . import tools_napcat as nc
from . import tools_probe as pb
from . import tools_search as se
from .tools_gates import _gate_cfg

try:
    # 框架内部模块:插件配置挂在 StarMetadata.config 上(当 self.config 为空时回落)
    from astrbot.core.star.star import star_map as _star_map
except ImportError:
    # 可吞:框架内部模块改名只影响回落配置源，闸会继续回落到环境变量与默认值
    _star_map = None


def _meta_gate_config():
    """插件配置回落源：StarMetadata.config。"""
    meta = _star_map.get(__name__) if _star_map else None
    return getattr(meta, "config", None) if meta is not None else None


class AstrToolsPlugin(star.Star):
    """astr-tools 单一插件类：7 个暴露 llm_tool + 1 个 S12 on_llm_request 钩子。"""

    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config

    def _recall_window(self, umo: str = "") -> int:
        from .tools_const import WINDOW_SEC
        from .pluginlog import warn
        win = WINDOW_SEC
        if self._gate("recall_scope"):
            try:
                win = int(min(WINDOW_SEC, max(1.0, float(self._gate("recall_window_min"))) * 60))
            except (TypeError, ValueError):
                warn("gate", rule="config:recall_window_min", hits=0, action="bad_value", umo=umo)
                win = WINDOW_SEC
        return win

    def _gate(self, key):
        """闸开关/参数：self.config 优先 → StarMetadata.config → AB_GATE_<key> → GATE_DEFAULTS。"""
        cfg = self.config if self.config is not None else _meta_gate_config()
        return _gate_cfg(cfg, key)

    @filter.on_llm_request(priority=-5)
    async def gate_future_task(self, event: AstrMessageEvent, req) -> None:
        """S12：非私聊会话不给 future_task 工具。"""
        return await nc.gate_future_task(self, event, req)

    @filter.llm_tool(name="web_search")
    async def web_search(self, event: AstrMessageEvent, query: str,
                         num_results: int = 5, time_range: str = "all",
                         site: str = "") -> str:
        """联网搜索，返回链接与摘要。
Args:
 query(string): 搜索词
 num_results(number): 条数（默认 5）
 time_range(string): day/week/month/all
 site(string): 域名"""
        return await se.web_search(self, event, query, num_results, time_range, site)

    @filter.llm_tool(name="web_fetch")
    async def web_fetch(self, event: AstrMessageEvent, url: str,
                        max_chars: int = 2000) -> str:
        """抓取网页正文并返回紧凑 Markdown。
Args:
 url(string): http/https 链接
 max_chars(number): 正文上限，默认 2000（500~20000）"""
        return await se.web_fetch(self, event, url, max_chars)

    @filter.llm_tool(name="recall_messages")
    async def recall_messages(self, event: AstrMessageEvent,
                              group_id: str = "",
                              confirm: bool = False, by_id: str = "",
                              before_id: str = "", after_id: str = "") -> str:
        """撤本会话我方消息（私聊单条直撤，批量或群聊先 dry-run）。
Args:
 group_id(string): 当前群
 confirm(boolean): 批量确认
 by_id(string): 指定id
 before_id(string): 锚点前
 after_id(string): 锚点后"""
        return await nc.recall_messages(self, event, group_id, confirm, by_id, before_id, after_id)

    @filter.llm_tool(name="qq_get_history")
    async def qq_get_history(self, event: AstrMessageEvent, count: int = 15) -> str:
        """获取当前会话最近 count 条消息历史。
Args:
 count(number): 条数，默认 15，上限 50"""
        return await nc.qq_get_history(self, event, count)

    @filter.llm_tool(name="qq_react")
    async def qq_react(self, event: AstrMessageEvent, message_id: str, emoji_id: str) -> str:
        """给当前会话内的指定消息贴 QQ 表情回应。
Args:
 message_id(string): 消息 ID
 emoji_id(string): QQ 表情 ID 或常用中文别名"""
        return await nc.qq_react(self, event, message_id, emoji_id)

    @filter.llm_tool(name="find_files")
    async def find_files(self, event: AstrMessageEvent, query: str, path: str = "",
                         max_results: int = 10, mode: str = "name",
                         dirs: str = "no", sort: str = "path",
                         newest_first: bool = False) -> str:
        """按名字或正则在本机找文件（Everything 只读索引）。
Args:
 query(string): 搜索词（支持 Everything 语法）
 path(string): 可选根目录，留空默认搜工作根目录
 max_results(number): 返回条数，默认 10，上限 100
 mode(string): name/path/regex
 dirs(string): no/only/both
 sort(string): path/date/size
 newest_first(boolean): 倒序"""
        return await fi.find_files(self, event, query, path, max_results,
                                   mode, dirs, sort, newest_first)

    @filter.llm_tool(name="session_probe")
    async def session_probe(self, event: AstrMessageEvent, n: int = 10, minutes: int = 15) -> str:
        """合并回看本会话最近收发与窗口内事件统计，一次看全。
Args:
 n(number): 回看条数，默认 10，上限 50
 minutes(number): 统计窗口分钟数，默认 15，上限 720"""
        return await asyncio.to_thread(pb.session_probe, str(getattr(event, "unified_msg_origin", "") or ""), n, minutes)

    async def terminate(self) -> None:
        return None
