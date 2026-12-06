# core_merge.py —— 同会话连发防抖合并(窗口内只放行最后一条，前几条正文并入 prompt 前缀)
# 做什么:同会话连发防抖，窗口内只放行最后一条，前面几条正文并进 prompt 前缀并支持孤儿池接回
# 入口:class MsgMerge(on_msg / inject / _flush_into / _sync_merged_text)
# 判据:compileall 与 spec/test-core-vnext.py 通过；群昵称前缀下不重复拼接 abmerge_pre
# 变更:2026-12-02(Gemini 4 Neon):vNext 重构——inject 判重在 abmerge_synced 已置位或 pre in cur_prompt 时跳过，防群昵称前缀导致重复拼接
# 踩过:满桶与 GC 散桶必须转孤儿池由放行事件接回；abmerge_synced 标记防止重复叠加
# 依赖:core_const(DEFAULTS/STALE)、pluginlog、标准库 asyncio/time
# 被谁用:main
# 不许做:不改 system_prompt、不写库、不碰归档、不发消息

import asyncio
import time

from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent

from .core_const import DEFAULTS, STALE
from .pluginlog import exc


class MsgMerge:
    def __init__(self, context, config=None):
        self.context = context
        self._st = {}
        self._orphans = {}
        self._cfg = dict(DEFAULTS)
        try:
            cfg = config if isinstance(config, dict) else getattr(self, "config", None)
            if isinstance(cfg, dict):
                for k in DEFAULTS:
                    if k in cfg and cfg[k] is not None:
                        self._cfg[k] = cfg[k]
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge.__init__", e)

    @staticmethod
    def _safe(fn, default=None):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._safe", e)
            return default

    def _key(self, event: AstrMessageEvent) -> str:
        """分桶键＝会话来源 + 发送者（群里各人独立，私聊等价于会话级）。"""
        origin = self._safe(lambda: event.unified_msg_origin, "") or ""
        sender = self._safe(lambda: str(event.get_sender_id()), "") or ""
        return "%s|%s" % (origin, sender)

    @staticmethod
    def _is_command(text: str) -> bool:
        return text.startswith("/") or text.startswith("／")

    def _components(self, event: AstrMessageEvent):
        return self._safe(lambda: event.message_obj.message, None) or []

    def _has_nontext(self, event: AstrMessageEvent) -> bool:
        try:
            from astrbot.api.message_components import Plain
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._has_nontext", e)
            return False
        return any(not isinstance(comp, Plain) for comp in self._components(event))

    def _placeholder(self, event: AstrMessageEvent) -> str:
        try:
            from astrbot.api.message_components import Face, File, Image, Record, Video
            mapping = (
                (Image, "[图片]"),
                (Face, "[表情]"),
                (Record, "[语音]"),
                (Video, "[视频]"),
                (File, "[文件]"),
            )
            out = []
            for comp in self._components(event):
                for cls, tag in mapping:
                    if isinstance(comp, cls):
                        out.append(tag)
                        break
            return "".join(out)
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._placeholder", e)
            return "[非文本]"

    def _has_at(self, event: AstrMessageEvent) -> bool:
        try:
            from astrbot.api.message_components import At
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._has_at", e)
            return False
        return any(isinstance(c, At) for c in self._components(event))

    def _is_private(self, event: AstrMessageEvent) -> bool:
        mo = self._safe(lambda: event.message_obj, None)
        t = self._safe(lambda: getattr(mo, "type", None), None)
        if t is None:
            return False
        s = str(t).lower()
        return ("private" in s) or ("friend" in s) or (s == "1")

    def _is_admin(self, event: AstrMessageEvent) -> bool:
        fn = getattr(event, "is_admin", None)
        if callable(fn):
            return bool(self._safe(fn, False))
        role = self._safe(lambda: getattr(event, "role", ""), "")
        return str(role).lower() in ("admin", "owner")

    def _should_skip(self, event: AstrMessageEvent) -> bool:
        if self._cfg.get("only_private") and not self._is_private(event):
            return True
        if self._cfg.get("skip_at") and self._has_at(event):
            return True
        if self._cfg.get("skip_admin") and self._is_admin(event):
            return True
        return False

    @staticmethod
    def _kill(st: dict) -> None:
        st["ver"] = int(st.get("ver") or 0) + 1
        st["dead"] = True
        # 2026-12-06(Neon V8): 杀掉时也唤醒等待者, 别让它们靠超时兜底才退
        _ev = st.get("ev")
        if _ev is not None and not _ev.is_set():
            _ev.set()

    _ORPHAN_PER_KEY = 20
    _ORPHAN_TOTAL = 256

    def _add_orphan(self, key: str, heads) -> None:
        rows = list(self._orphans.get(key) or []) + [t for t in (heads or []) if t]
        if len(rows) > self._ORPHAN_PER_KEY:
            dropped = len(rows) - self._ORPHAN_PER_KEY
            rows = rows[-self._ORPHAN_PER_KEY:]
            logger.warning("[astr-msg-merge] orphan_drop key=%s n=%d 单键超限" % (key[-24:], dropped))
        self._orphans.pop(key, None)
        self._orphans[key] = rows
        total = sum(len(v) for v in self._orphans.values())
        while total > self._ORPHAN_TOTAL and self._orphans:
            k0 = next(iter(self._orphans))
            gone = len(self._orphans.pop(k0))
            total -= gone
            logger.warning("[astr-msg-merge] orphan_drop key=%s n=%d 总量超限" % (k0[-24:], gone))

    def _flush_into(self, event: AstrMessageEvent, drop_last: bool = False) -> int:
        try:
            key = self._key(event)
            st = self._st.pop(key, None)
            if not st:
                return 0
            self._kill(st)
            texts = list(st.get("texts") or [])
            if drop_last:
                texts = texts[:-1]
            heads = [t for t in texts if t]
            if not heads:
                return 0
            merged = "\n".join(heads)
            try:
                prev = self._safe(lambda: event.get_extra("abmerge_pre"), "") or ""
                event.set_extra("abmerge_pre", (prev + "\n" + merged).strip() if prev else merged)
            except Exception as e:  # noqa: BLE001
                self._add_orphan(key, heads)
                exc("MsgMerge._flush_into.deliver", e)
                return 0
            logger.info("[astr-msg-merge] flush %d 条并入前缀（非文本/命令/异常放行）" % len(heads))
            return len(heads)
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._flush_into", e)
            return 0

    def _gc(self) -> None:
        now = time.monotonic()
        for k in list(self._st.keys()):
            st = self._st[k]
            if now - st["last"] > STALE:
                heads = [t for t in (st.get("texts") or []) if t]
                if heads:
                    self._add_orphan(k, heads)
                self._kill(st)
                self._st.pop(k, None)

    async def on_msg(self, event: AstrMessageEvent):
        mine_buffered = False
        try:
            if not self._cfg["enabled"]:
                return
            text = (event.message_str or "").strip()
            nontext = self._has_nontext(event)

            if self._is_command(text) or nontext or self._should_skip(event):
                if nontext:
                    ph = self._placeholder(event)
                    if ph and not text:
                        text = ph
                        try:
                            event.message_str = ph
                            logger.info("[astr-core] 非文本消息补占位：%s" % ph)
                        except Exception as e:  # noqa: BLE001
                            exc("MsgMerge.on_msg", e)
                if self._is_command(text):
                    kc = self._key(event)
                    oldc = self._st.pop(kc, None)
                    if oldc is not None:
                        headsc = [x for x in (oldc.get("texts") or []) if x]
                        self._kill(oldc)
                        if headsc:
                            self._add_orphan(kc, headsc)
                else:
                    self._adopt_orphans(event, self._key(event))
                    self._flush_into(event)
                    self._sync_merged_text(event)
                return

            if not text:
                return

            key = self._key(event)
            self._gc()
            st = self._st.get(key)
            if st is not None and st["ver"] >= int(self._cfg["max_merge"]):
                old = [t for t in (st.get("texts") or []) if t]
                self._kill(st)
                self._st.pop(key, None)
                if old:
                    self._add_orphan(key, old)
                st = None
            if st is None:
                st = {"ver": 0, "dead": False, "first": time.monotonic(),
                      "last": time.monotonic(), "texts": [], "ev": None}
                self._st[key] = st
            st["ver"] += 1
            # 2026-12-06(Neon V8): 先 set 旧事件唤醒在等的协程, 再换新实例——
            # 复用同一个 Event 会在本协程自己进入等待时被立刻返回并 clear, 抢走别人的信号
            _ev = st.get("ev")
            if _ev is not None and not _ev.is_set():
                _ev.set()
            st["ev"] = asyncio.Event()
            my = st["ver"]
            st["last"] = time.monotonic()
            st["texts"].append(text)
            mine_buffered = True

            win_min = float(self._cfg["win_min"])
            win_max = float(self._cfg["win_max"])
            quiet = float(self._cfg["quiet"])
            while True:
                if st.get("dead") or st.get("ver") != my:
                    event.stop_event()
                    return
                now = time.monotonic()
                elapsed = now - st["first"]
                # 2026-12-06(Neon V8): 超时不用 tick 空醒, 直接睡到「下一个可能成立的时刻」
                _ev = st.get("ev")
                if _ev is None or _ev.is_set():
                    _ev = asyncio.Event()
                    st["ev"] = _ev
                remain_max = win_max - elapsed
                wait_quiet = max(0.0, quiet - (now - st["last"]))
                wait_min = max(0.0, win_min - elapsed)
                wait_s = max(0.05, min(remain_max if remain_max > 0 else 0.05, max(wait_quiet, wait_min), 5.0))
                try:
                    await asyncio.wait_for(_ev.wait(), timeout=wait_s)
                except asyncio.TimeoutError:
                    pass
                # 2026-12-06(Neon V9): 醒来先复核 dead/ver 并刷新 now——
                # 用睡前的 now 判 break 会永远不成立, 白绕一圈; 被顶掉时也要及时 stop_event
                if st.get("dead") or st.get("ver") != my:
                    event.stop_event()
                    return
                now = time.monotonic()
                if ((now - st["first"] >= win_min and now - st["last"] >= quiet)
                        or (now - st["first"] >= win_max)):
                    break

            if st.get("dead") or st.get("ver") != my:
                event.stop_event()
                return
            self._adopt_orphans(event, key)
            heads = st["texts"][:-1]
            if heads:
                try:
                    prev = self._safe(lambda: event.get_extra("abmerge_pre"), "") or ""
                    merged = "\n".join(heads)
                    event.set_extra("abmerge_pre", (prev + "\n" + merged).strip() if prev else merged)
                    logger.info("[astr-msg-merge] 合并 %d 条消息" % (len(heads) + 1))
                except Exception as e:  # noqa: BLE001
                    self._add_orphan(key, heads)
                    exc("MsgMerge.on_msg.deliver", e)
            self._sync_merged_text(event)
            self._kill(st)
            self._st.pop(key, None)
        except Exception as e:  # noqa: BLE001
            try:
                logger.error("[astr-msg-merge] 出错（已放行本条）：%s" % e)
                self._flush_into(event, drop_last=mine_buffered)
            except Exception as e2:  # noqa: BLE001
                exc("MsgMerge.on_msg", e2)

    def _adopt_orphans(self, event: AstrMessageEvent, key: str) -> None:
        heads = self._orphans.pop(key, None)
        if not heads:
            return
        merged = "\n".join([t for t in heads if t])
        if not merged:
            return
        try:
            prev = self._safe(lambda: event.get_extra("abmerge_pre"), "") or ""
            event.set_extra("abmerge_pre", (prev + "\n" + merged).strip() if prev else merged)
            logger.info("[astr-msg-merge] 接回散桶正文 %d 条" % len(heads))
        except Exception as e:  # noqa: BLE001
            self._add_orphan(key, heads)
            exc("MsgMerge._adopt_orphans", e)

    def _sync_merged_text(self, event: AstrMessageEvent) -> None:
        """将合并前缀同步透传到 event.message_str，并置 abmerge_synced 防下游重复拼接。"""
        try:
            if self._safe(lambda: event.get_extra("abmerge_synced"), False):
                return
            pre = self._safe(lambda: event.get_extra("abmerge_pre"), "") or ""
            if not pre:
                return
            cur = str(getattr(event, "message_str", "") or "").strip()
            event.message_str = ("%s\n%s" % (pre, cur)) if cur else pre
            event.set_extra("abmerge_synced", True)
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge._sync_merged_text", e)

    async def inject(self, event: AstrMessageEvent, req):
        """未同步过且 cur_prompt 不含 pre 时才补拼前缀，避免群昵称前缀导致重复拼接。"""
        try:
            if self._safe(lambda: event.get_extra("abmerge_synced"), False):
                return
            pre = event.get_extra("abmerge_pre")
            if pre:
                cur_prompt = str(getattr(req, "prompt", "") or "")
                if pre not in cur_prompt:
                    req.prompt = ("%s\n%s" % (pre, cur_prompt)) if cur_prompt else pre
        except Exception as e:  # noqa: BLE001
            exc("MsgMerge.inject", e)
