# -*- coding: utf-8 -*-
# main.py —— astr-memory 插件壳与生命周期管理（Layer 4）
# 做什么:薄壳装配与宿主钩子注册（inject/after_response/mem_cmd/terminate），无 bind() 注入
# 入口:AstrMemory(on_llm_request / on_llm_response / /mem / terminate)
# 判据:python3 -m compileall -q astr-memory
# 变更:2026-12-02(Gemini 4 Neon): 彻底移除 bind()；__init__ 显式赋 self.config 与 self._extract_tasks；
#   run_extract 显式传入 chat_fn=self._chat；terminate 拆分 _flush_counts 与 _stale_flush 独立 try 块
# 踩过:Star.__init_subclass__ 要求唯一 Star 子类位于文件末尾，terminate 必须为类体直接方法
# 依赖:标准库 + astrbot.api + .pluginlog + .abshared + .memory_const/.memory_store/.memory_select/.memory_extract/.memory_pack

"""astr-memory —— AB 侧轻量长期记忆（vNext 5 层无环 DAG 架构）"""

import asyncio

from astrbot.api import star
from astrbot.api.event import AstrMessageEvent, MessageChain, filter

from .pluginlog import exc, info as _info, warn
from .memory_const import EXTRACT_EVERY, MEM_MARK, WRITE_OFF, _PAIR_TEXT_MAX, umo_hash
from .abshared import (
    intimate_phase,
    purge_injected_turns as _purge_turns,
    purge_marks,
    unload_memory_pack,
)
from .memory_store import (
    MemoryReadError, _ensure, _flush_counts, _load_sections, _stale_flush, mem_cmd_text,
)
from .memory_select import apply_inject
from .memory_extract import run_extract
from .memory_pack import register as _register_pack

_NO_PROVIDER_WARNED = False
_OFF_HOOK_LOGGED = {"done": False}


def _hook_off(where: str) -> None:
    """停写期间钩子跳过的留痕：只喊一次，免得每轮刷屏。"""
    if _OFF_HOOK_LOGGED["done"]:
        return
    _OFF_HOOK_LOGGED["done"] = True
    _info("skip", gate="write_off", where=where)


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


class AstrMemory(star.Star):
    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config
        self._extract_tasks = set()
        _ensure()
        self._turns = {}
        self._pairs = {}
        if WRITE_OFF:
            _hook_off("register_pack")
        else:
            try:
                _ok = _register_pack()
                _info("memory_pack", op="register", ok=int(bool(_ok)))
            except Exception as e:  # noqa: BLE001
                warn("skip", gate="memory_pack", reason="register_raise", err=str(e)[:80])

    async def terminate(self) -> None:
        """卸载清理：取消并 await 后台抽取任务 → 独立强刷计数与降权侧车 → 注销 MemoryPack。"""
        tasks = list(self._extract_tasks)
        for _t in tasks:
            _t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            _flush_counts(force=True)
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.terminate.flush_counts", e)
        try:
            _stale_flush(force=True)
        except Exception as e:  # noqa: BLE001
            exc("AstrMemory.terminate.stale_flush", e)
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

    @filter.on_llm_response(priority=-20)
    async def after_response(self, event: AstrMessageEvent, resp) -> None:
        """每 EXTRACT_EVERY(9) 轮后台抽一次事实写进 memory.md。"""
        if WRITE_OFF:
            _hook_off("after_response")
            return
        try:
            try:
                if not event.is_private_chat():
                    return
            except Exception as e:  # noqa: BLE001
                exc("AstrMemory.after_response", e)
                return
            um = str(getattr(event, "message_str", "") or "")[:_PAIR_TEXT_MAX]
            am = ""
            for attr in ("completion_text", "text", "message_str"):
                v = getattr(resp, attr, None)
                if isinstance(v, str) and v.strip():
                    am = v.strip()[:_PAIR_TEXT_MAX]
                    break
            _umo_key = str(getattr(event, "unified_msg_origin", "") or "")
            self._turns[_umo_key] = self._turns.get(_umo_key, 0) + 1
            if intimate_phase(_umo_key) != "off":
                if self._pairs.get(_umo_key) or self._turns[_umo_key] % EXTRACT_EVERY == 0:
                    _info("skip", reason="intimate_active", where="memory.extract")
                self._pairs[_umo_key] = []
                return
            _bucket = self._pairs.setdefault(_umo_key, [])
            if um:
                _bucket.append((um, am))
                self._pairs[_umo_key] = _bucket[-8:]
            if self._turns[_umo_key] % EXTRACT_EVERY or not self._pairs[_umo_key]:
                return
            _snap_pairs = list(self._pairs[_umo_key])

            async def _run_bg(pairs, umo_k):
                try:
                    await run_extract(pairs, umo_k, chat_fn=self._chat)
                except Exception as _be:  # noqa: BLE001
                    exc("AstrMemory.run_extract_bg", _be)

            _t = asyncio.create_task(_run_bg(_snap_pairs, _umo_key))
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
        resp = await provider.text_chat(prompt=user_prompt, system_prompt=system_prompt, contexts=[])
        return (resp.completion_text or "").strip()

    @filter.on_llm_request(priority=-30)
    async def inject(self, event: AstrMessageEvent, req) -> None:
        """每轮注入记忆块（方法体在 memory_select.apply_inject）。"""
        if WRITE_OFF:
            _hook_off("inject")
            _purge_only(req, umo=str(getattr(event, "unified_msg_origin", "") or ""))
            return
        await apply_inject(event, req)

    @filter.command("mem")
    async def mem_cmd(self, event: AstrMessageEvent, arg: str = ""):
        """记忆管理：/mem 查看 | /mem add 正文 | /mem del 序号。"""
        try:
            _priv = bool(event.is_private_chat())
        except Exception:  # noqa: BLE001
            _priv = False
        if not _priv:
            return
        try:
            text = mem_cmd_text(arg or "")
        except MemoryReadError as e:
            await event.send(MessageChain().message("记忆文件读不出来，这次没动盘：%s" % str(e)[:80]))
            return
        await event.send(MessageChain().message(text))
