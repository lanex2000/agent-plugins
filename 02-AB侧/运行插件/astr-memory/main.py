# -*- coding: utf-8 -*-
# main.py —— astr-memory 插件壳与生命周期管理(Layer 4)
# 做什么:薄壳装配与宿主钩子注册(inject/after_response/mem_cmd/terminate)，无 bind() 注入
# 入口:AstrMemory(on_llm_request / on_llm_response / /mem / terminate)
# 判据:python3 -m compileall -q astr-memory
# 踩过:Star.__init_subclass__ 要求唯一 Star 子类位于文件末尾，terminate 必须为类体直接方法
# 依赖:标准库 + astrbot.api + .pluginlog + .abshared + .memory_const/.memory_store/.memory_select/.memory_extract/.memory_pack

"""astr-memory —— AB 侧轻量长期记忆(5 层无环 DAG 架构)"""

import asyncio
from collections import OrderedDict

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, MessageChain, filter

from .pluginlog import exc, info as _info, warn
from .memory_const import EXTRACT_EVERY, MEM_MARK, WRITE_OFF, _PAIR_TEXT_MAX, is_private_event, umo_hash
from .abshared import (
    intimate_phase,
    purge_marks,
    unload_memory_pack,
)
from .memory_store import (
    MemoryReadError, _ensure, _flush_counts, _load_sections, _stale_flush, _write_off_skip, mem_cmd_text,
)
from .memory_select import apply_inject, purge_injected_turns as _purge_turns
from .memory_extract import run_extract
from .memory_pack import register as _register_pack

# === 常量与清理工具 ===
_NO_PROVIDER_WARNED = False
_MAX_SESSIONS = 128
_CHAT_TIMEOUT_S = 30.0


def _set_bounded(od: OrderedDict, key: str, value) -> None:
    od[key] = value
    od.move_to_end(key)
    while len(od) > _MAX_SESSIONS:
        od.popitem(last=False)


def _purge_only(req, umo: str = "") -> None:
    """停写时只清历史里已存在的记忆块，不动 memory.md 的事实条目。"""
    ctx = getattr(req, "contexts", None) or []
    before = sum(
        1 for m in ctx
        if isinstance(m, dict) and str(m.get("content") or "").lstrip().startswith(MEM_MARK)
    )
    removed = purge_marks(ctx, (MEM_MARK,))
    user_cut = _purge_turns(ctx, umo=umo)
    after = sum(
        1 for m in ctx
        if isinstance(m, dict) and str(m.get("content") or "").lstrip().startswith(MEM_MARK)
    )
    try:
        entries = sum(len(v) for v in _load_sections().values())
    except MemoryReadError as e:
        entries = -1
        warn("skip", gate="write_off", reason="memory_read_error", err=str(e)[:80])
    _info(
        "purge", gate="write_off", blocks_before=before, blocks_removed=removed,
        user_tails_cut=user_cut, blocks_after=after, entries=entries,
    )


# === 记忆插件主体 ===
class AstrMemory(star.Star):
    # === 初始化与生命周期 ===
    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config
        self._extract_tasks = set()
        # 每会话后台抽取 inflight 守卫，防止同会话并发重复触发(Gemini 4 Neon)
        self._extract_running: set[str] = set()
        _ensure()
        self._turns = OrderedDict()
        self._pairs = OrderedDict()
        # 单调序号防并发滑窗丢裁剪 + 失败单次重试状态
        self._pair_seq = 0
        self._extract_retry_pending = OrderedDict()
        self._extract_retry_count = OrderedDict()
        self._extract_gen = OrderedDict()
        if WRITE_OFF:
            _write_off_skip("register_pack")
        else:
            try:
                _ok = _register_pack()
                _info("memory_pack", op="register", ok=int(bool(_ok)))
            except Exception as e:  # noqa: BLE001
                warn("skip", gate="memory_pack", reason="register_raise", err=str(e)[:80])

    async def terminate(self) -> None:
        """卸载清理：取消后台抽取 → 注销并排空 MemoryPack → 强刷计数与降权侧车。"""
        tasks = list(self._extract_tasks)
        for _t in tasks:
            _t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            res = await asyncio.to_thread(unload_memory_pack, 5.0)
            _info(
                "memory_pack", op="unregister",
                had=int(bool(res.get("had"))),
                cleared=int(bool(res.get("cleared"))),
                inflight=res.get("inflight"),
                timed_out=int(bool(res.get("timed_out"))),
            )
        except Exception as e:  # noqa: BLE001
            warn("skip", gate="memory_pack", reason="unregister_raise", err=str(e)[:80])
        try:
            await asyncio.to_thread(_flush_counts, True)
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.terminate.flush_counts", e)
        try:
            await asyncio.to_thread(_stale_flush, True)
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.terminate.stale_flush", e)

    @filter.on_llm_response(priority=-20)
    # === 提取与注入入口 ===
    async def after_response(self, event: AstrMessageEvent, resp) -> None:
        """每 EXTRACT_EVERY(9) 轮后台抽一次事实写进 memory.md。"""
        if WRITE_OFF:
            _write_off_skip("after_response")
            return
        try:
            if not is_private_event(event, on_err=lambda e: exc("AstrMemory.after_response", e)):
                return
            um = str(getattr(event, "message_str", "") or "")[:_PAIR_TEXT_MAX]
            am = ""
            for attr in ("completion_text", "text", "message_str"):
                v = getattr(resp, attr, None)
                if isinstance(v, str) and v.strip():
                    am = v.strip()[:_PAIR_TEXT_MAX]
                    break
            _umo_key = str(getattr(event, "unified_msg_origin", "") or "")
            if intimate_phase(_umo_key) != "off":
                if self._pairs.get(_umo_key):
                    _info("skip", reason="intimate_active", where="memory.extract")
                return
            _turn = self._turns.get(_umo_key, 0) + 1
            _set_bounded(self._turns, _umo_key, _turn)
            _bucket = list(self._pairs.get(_umo_key) or ())
            if um:
                self._pair_seq += 1
                _bucket.append((self._pair_seq, um, am))
                _set_bounded(self._pairs, _umo_key, _bucket[-EXTRACT_EVERY:])
            _retry_due = bool(self._extract_retry_pending.get(_umo_key))
            _regular_due = (self._turns[_umo_key] % EXTRACT_EVERY == 0)
            if not (_regular_due or _retry_due) or not self._pairs.get(_umo_key):
                return
            if _umo_key in self._extract_running:
                _info("skip", reason="extract_inflight", where="memory.extract", umo_h=umo_hash(_umo_key))
                return
            if _retry_due:
                _set_bounded(self._extract_retry_pending, _umo_key, False)
            else:
                _set_bounded(self._extract_retry_count, _umo_key, 0)
            _snap_entries = list(self._pairs[_umo_key])
            _snap_last_seq = _snap_entries[-1][0]
            _snap_pairs = [(u, a) for _, u, a in _snap_entries]

            _gen = int(self._extract_gen.get(_umo_key, 0)) + 1
            _set_bounded(self._extract_gen, _umo_key, _gen)

            # 按单调 seq 精确裁剪已抽对话，失败仅挂单次重试；代次保护防旧任务覆盖新重试标记
            async def _run_bg(pairs, snap_last_seq, umo_k, gen):
                try:
                    try:
                        await run_extract(pairs, umo_k, chat_fn=self._chat)
                    except Exception as _be:  # noqa: BLE001
                        exc("AstrMemory.run_extract_bg", _be)
                        if self._extract_gen.get(umo_k) == gen:
                            cnt = int(self._extract_retry_count.get(umo_k, 0))
                            if cnt < 1:
                                _set_bounded(self._extract_retry_count, umo_k, cnt + 1)
                                _set_bounded(self._extract_retry_pending, umo_k, True)
                        return
                    if self._extract_gen.get(umo_k) == gen:
                        _set_bounded(self._extract_retry_pending, umo_k, False)
                        _set_bounded(self._extract_retry_count, umo_k, 0)
                    cur = list(self._pairs.get(umo_k) or ())
                    tail = [item for item in cur if item[0] > snap_last_seq]
                    _set_bounded(self._pairs, umo_k, tail[-EXTRACT_EVERY:])
                finally:
                    self._extract_running.discard(umo_k)

            self._extract_running.add(_umo_key)
            try:
                _t = asyncio.create_task(_run_bg(_snap_pairs, _snap_last_seq, _umo_key, _gen))
            except Exception:
                self._extract_running.discard(_umo_key)
                raise
            self._extract_tasks.add(_t)
            _t.add_done_callback(self._extract_tasks.discard)
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.after_response", e)

    async def _chat(self, umo, system_prompt, user_prompt):
        """一次性文本补全：走框架 provider，拿不到 provider 时打一次 WARN 并返回空串。"""
        provider = await self.context.get_using_provider_async(umo=umo or None)
        if provider is None:
            global _NO_PROVIDER_WARNED
            if not _NO_PROVIDER_WARNED:
                _NO_PROVIDER_WARNED = True
                warn("skip", gate="extract", reason="no_provider", umo_h=umo_hash(umo))
            return ""
        try:
            resp = await asyncio.wait_for(
                provider.text_chat(prompt=user_prompt, system_prompt=system_prompt, contexts=[]),
                timeout=_CHAT_TIMEOUT_S,
            )
        except asyncio.TimeoutError:
            warn("skip", gate="extract", reason="chat_timeout", umo_h=umo_hash(umo), timeout_s=_CHAT_TIMEOUT_S)
            raise
        return (getattr(resp, "completion_text", "") or "").strip()

    @filter.on_llm_request(priority=-30)
    async def inject(self, event: AstrMessageEvent, req) -> None:
        """每轮注入记忆块（方法体在 memory_select.apply_inject）。"""
        if WRITE_OFF:
            _write_off_skip("inject")
            await asyncio.to_thread(_purge_only, req, str(getattr(event, "unified_msg_origin", "") or ""))
            return
        await apply_inject(event, req)

    @filter.command("mem")
    async def mem_cmd(self, event: AstrMessageEvent, arg: str = ""):
        """记忆管理：/mem 查看 | /mem add 正文 | /mem del 序号。"""
        if not is_private_event(event, on_err=lambda e: exc("AstrMemory.mem_cmd.is_private_chat", e)):
            return
        try:
            text = await asyncio.to_thread(mem_cmd_text, arg or "")
        except MemoryReadError as e:
            await event.send(MessageChain().message("记忆文件读不出来，这次没动盘：%s" % str(e)[:80]))
            return
        await event.send(MessageChain().message(text))
