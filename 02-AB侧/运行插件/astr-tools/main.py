# main.py —— astr-tools 单类插件壳:注册 11 个生产工具 + 1 个 S12 钩子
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
    """astr-tools 单一插件类：11 个生产 llm_tool + 1 个 S12 on_llm_request 钩子。"""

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
                         num_results: int = 20, time_range: str = "all",
                         site: str = "") -> str:
        """联网搜索，返回链接与摘要
Args:
 query(string): 关键词
 num_results(number): 20
 time_range(string): day/week/month/all
 site(string): 域名"""
        return await se.web_search(self, event, query, num_results, time_range, site)

    @filter.llm_tool(name="web_fetch")
    async def web_fetch(self, event: AstrMessageEvent, url: str,
                        max_chars: int = 4000) -> str:
        """抓取网页正文，返回 Markdown（按次计费）。
Args:
 url(string): http/https 完整链接≤8192字
 max_chars(number): 正文上限，默认4000，500~20000"""
        return await se.web_fetch(self, event, url, max_chars)

    @filter.llm_tool(name="recall_messages")
    async def recall_messages(self, event: AstrMessageEvent,
                              group_id: str = "",
                              confirm: bool = False, by_id: str = "",
                              before_id: str = "", after_id: str = "") -> str:
        """撤本会话我发的消息，默认 dry-run。

Args:
 group_id(string): 当前群
 confirm(bool): true才撤
 by_id(string): 指定id
 before_id(string): 比它旧
 after_id(string): 比它新"""
        return await nc.recall_messages(self, event, group_id, confirm, by_id, before_id, after_id)

    @filter.llm_tool(name="onebot_action")
    async def onebot_action(self, event: AstrMessageEvent,
                            action: str, params: str = "{}") -> str:
        """直调 NapCat 的 OneBot 动作（白名单内），返回 JSON。
Args:
 action(string): 动作名，不带斜杠，如 get_group_list
 params(string): 参数 JSON 串，默认 {}"""
        return await nc.onebot_action(self, event, action, params)

    @filter.llm_tool(name="qq_get_msg")
    async def qq_get_msg(self, event: AstrMessageEvent, message_id: str) -> str:
        """查询当前会话内的单条 QQ 消息摘要
Args:
 message_id(string): 整数消息 ID"""
        return await nc.qq_get_msg(self, event, message_id)

    @filter.llm_tool(name="qq_get_history")
    async def qq_get_history(self, event: AstrMessageEvent, count: int = 15) -> str:
        """获取当前会话最近 count 条消息历史（自动绑定当前会话，防跨群越权）
Args:
 count(number): 拉取条数，默认 15，上限 50"""
        return await nc.qq_get_history(self, event, count)

    @filter.llm_tool(name="qq_list_groups")
    async def qq_list_groups(self, event: AstrMessageEvent) -> str:
        """列出当前 QQ 号已加入的群摘要（id/name/count）"""
        return await nc.qq_list_groups(self, event)

    @filter.llm_tool(name="qq_react")
    async def qq_react(self, event: AstrMessageEvent, message_id: str, emoji_id: str) -> str:
        """给当前会话内的指定消息贴表情回应
Args:
 message_id(string): 整数消息 ID
 emoji_id(string): QQ 表情 ID"""
        return await nc.qq_react(self, event, message_id, emoji_id)

    @filter.llm_tool(name="find_files")
    async def find_files(self, event: AstrMessageEvent, query: str, path: str = "",
                         max_results: int = 20, mode: str = "name",
                         dirs: str = "no", sort: str = "path",
                         newest_first: bool = False) -> str:
        """按名字或正则在本机找文件（Everything 索引，只读）。
不在索引里的盘查不到；查不到就回「没找到」，别反复换词重试。
Args:
 query(string): 搜索词，支持 Everything 语法（ext:py、空格=与、| = 或、! = 非、path:）
 path(string): 必填，限定在白名单根目录内（例如 E:/Dev），不许留空
 max_results(number): 返回条数，默认 20，上限 100
 mode(string): name=按名字（默认）／path=匹配全路径／regex=正则
 dirs(string): no=只要文件（默认）／only=只要文件夹／both=都要
 sort(string): path=按路径（默认）／date=按修改时间／size=按大小
 newest_first(boolean): sort 用 date 或 size 时是否倒序"""
        return await fi.find_files(self, event, query, path, max_results,
                                   mode, dirs, sort, newest_first)

    @filter.llm_tool(name="session_tail")
    async def session_tail(self, event: AstrMessageEvent, n: int = 10) -> str:
        """本会话最近 n 条收发（时间｜谁｜前 80 字），一次看全。
Args:
 n(number): 回看条数，默认 10，上限 50"""
        return await asyncio.to_thread(pb.session_tail, str(getattr(event, "unified_msg_origin", "") or ""), n)

    @filter.llm_tool(name="event_probe")
    async def event_probe(self, event: AstrMessageEvent, minutes: int = 15) -> str:
        """统计最近 minutes 分钟的收发条数与重复发送拦截次数。
Args:
 minutes(number): 窗口分钟数，默认 15，上限 720"""
        return await asyncio.to_thread(pb.event_probe, str(getattr(event, "unified_msg_origin", "") or ""), minutes)

    async def terminate(self) -> None:
        return None
