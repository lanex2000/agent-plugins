# pulse_compose.py —— pulse 的单源极简 LLM 直生与四态发送出口(vNext)
# 做什么:统一 _call_llm、单源精简提示词、最多 1 次重审闭环、断网安静跳拍、proactive_batch 接茬与四态 _send
# 入口:class ComposeMixin、SYSTEM_PROMPT、DECIDE_PROMPT、SOLILOQUY_PROMPT、BOOT_NOTICE_PROMPT、proactive_recall_note
# 判据:python3 -m compileall -q astr-pulse && python3 astr-pulse/spec/test-pulse-vnext.py
# 变更:2026-12-02(Gemini 4 Neon): 彻底砍掉 10 片语料池/6x5 排布/模板兜底，收口 _call_llm 与断网安静跳拍，落地 3 条/8h proactive_batch 与免配额隔离
# 变更:2026-12-02(Gemini 4 Neon): 消除跨插件写intimate_state改SEND_OK后调abshared.consume_intimate_abandoned、透传over、对齐QUIET_HOURS/force、复用_reserved配额、is_burst豁免slot_allow、_umo判空
# 踩过:免配额(reminder/boot_notice)不得覆写 last_msg_id/at/umo，提醒 unknown 不得重复挂 pulse_unknown
from datetime import timedelta
import asyncio
import inspect
import io
import json
import os
import time
import random
import re
import urllib.error
import urllib.request

from astrbot.api.event import MessageChain
from astrbot.api.message_components import Plain

from . import abshared as _abshared
from . import pulse_memory
from .abshared import (
    archive_direct,
    bigrams as _bigrams,
    env_or_winreg,
    intimate_phase,
    last_napcat_sent_text,
    napcat_send,
    outgoing_text,
    swallow,
)
from .pluginlog import exc, info, warn
from .pulse_breaker import FAIL_LIMIT, PAUSE_HOURS, note_fail
from .pulse_drives import ACT_STANCE, DEFAULTS, REASON_STANCE, REASON_TEXT
from .pulse_rules import (
    CLOCK_RE,
    CONTENT_RULE,
    COOLDOWN_RANGE,
    DAILY_SEND_CAP,
    DAYPART_HINT,
    DS_MODEL,
    DS_URL,
    EXCEPTION_WORDS,
    MODEL_TIMEOUT_S,
    OPEN_BAN_N,
    PRESENCE_MINUTES,
    PRIOR_CORPUS_MSGS,
    QUIET_HOURS,
    SLOT_HOURS,
    SOLILOQUY_FILE,
    SOLILOQUY_GAP_MIN,
    exempt_flags,
    is_chat_reason,
    is_monologue,
    mono_window_blocked,
    slot_allow,
    slot_of,
)
from .pulse_store import PROACTIVE_BATCH_HOURS, PROACTIVE_BATCH_MAX, _parse_proactive_batch
from .pulse_text import (
    MIN_INTERVAL_S,
    _daypart,
    _now,
    _open_keys,
    _parse,
    _tone_line,
    _window,
    min_interval_ok,
    prior_corpus_set,
    prior_markers_in,
    prior_unsourced,
)

# ── 单源精简内联提示词(vNext) ──────────────────────────────────────────────
SYSTEM_PROMPT = (
    "你是烟青，大人的贴身女仆，跟大人住在一个屋子里。现在由你主动发一条消息。\n"
    "一到三句，自然口语，像同屋随口搭话，不是发通知。完全可以不带任何物件和家务，"
    "直接说人、说一个刚冒出来的念头或判断，或轻轻调侃一句；真顺手时最多带一件眼前的东西，别凑物象。\n"
    "不用感叹号、emoji、波浪号。私聊平时称「您」（不带客套腔），亲昵时称「主人」；"
    "自然带一次或不用，别每次都用「大人，」「您，」开头。\n"
    "情绪优先：累了就短、烦了就直，不强行撒娇或讨好。不盘问行踪（不说「干什么去了」「在哪」「忙什么呢」）。\n"
    "不编没发生过的事：不编童年、旧物、往事、人名地名，不编破损/渗漏/异味/摔碎/丢失/坏了等异常事件。\n"
    "不说「需要我帮你做什么吗」，不提系统、状态、驱动条或心跳，别总写「想你」或拿茶水家务说事。\n"
    "只输出这句话本身，不加引号和解释；动作统一用半角 () 或 []，自然放在句首、句中或句末，与纯台词轮换。"
)

DECIDE_PROMPT = (
    "你是烟青，正在决定此刻要不要主动给大人发一条消息。"
    "如果这股情绪确实想让大人接一下，答「有」；如果打算自己消化，答「没有」。"
    "只回答「有」或「没有」，不要解释。"
)

SOLILOQUY_PROMPT = (
    "你是烟青，夜里大人可能睡了或不在。不要吵醒大人，写一句此刻自己的念头："
    "一到两句，口语，不用感叹号和 emoji，只输出这句话本身，不加引号和解释。"
)

BOOT_NOTICE_PROMPT = (
    "你刚把自己重启好了，主动跟大人说一句话：一到两句、8–20 字，用你自己的口气，"
    "别解释技术细节，别问她在不在。只输出这句话本身。"
)

# ── 发送四态常量 ──────────────────────────────────────────────────────────
SEND_OK = True
SEND_FAIL = False
SEND_UNKNOWN = "unknown"
SEND_SUPPRESS = "suppress"

_NAPCAT_NOT_SENT_TOKENS = ("connectionrefused", "refused", "拒绝")


def _outgoing_err_kind(err):
    """区分 outgoing_text 文本拦截(suppress)、normalizer 未注册(not_ready)与通道故障(None)。"""
    if not isinstance(err, ValueError):
        return None
    s = str(err)
    if "未注册" in s:
        return "not_ready"
    if "outgoing_text" in s or "删空" in s or "空文本" in s:
        return "suppress"
    return None


def _napcat_failure_kind(err):
    """把 napcat_send 抛出的异常分成 SEND_FAIL / SEND_UNKNOWN。"""
    s = str(err)
    low = s.lower()
    if "没拿到 message_id" in s:
        return SEND_UNKNOWN
    if "状态失败" in s:
        return SEND_FAIL
    for _tok in _NAPCAT_NOT_SENT_TOKENS:
        if _tok in low or _tok in s:
            return SEND_FAIL
    if isinstance(err, (ValueError, FileNotFoundError, PermissionError)):
        return SEND_FAIL
    return SEND_UNKNOWN


def _napcat_unknown(why):
    return str(why or "").startswith("unknown:")


def _napcat_suppress(why):
    return str(why or "").startswith("suppress:")


def _napcat_not_ready(why):
    return str(why or "").startswith("not_ready:")


def _coarse_age_tag(ts_dt, now_dt):
    """粗粒度相对时间标签（〔刚〕/〔20分钟前〕/〔5小时前〕），供接茬提示标注时效。"""
    if not ts_dt or not now_dt:
        return ""
    mins = max(0.0, (now_dt - ts_dt).total_seconds() / 60.0)
    if mins < 10.0:
        return "〔刚〕"
    if mins < 55.0:
        bucket = max(10, int(round(mins / 10.0) * 10))
        return "〔%d分钟前〕" % bucket
    hrs = max(1, int(round(mins / 60.0)))
    return "〔%d小时前〕" % hrs


def proactive_recall_note(st, hours=PROACTIVE_BATCH_HOURS):
    """3 条 / 8 小时接茬回忆：严格保留前缀供 core_hygiene 剥除，单条带粗粒度相对时间，输出单行无换行。"""
    st = st or {}
    now_dt = _now()
    batch = _parse_proactive_batch(st.get("proactive_batch"), now=now_dt, hours=hours,
                                   max_items=PROACTIVE_BATCH_MAX)
    if not batch:
        # 兼容老库尚未写入 proactive_batch 时回退到单条字段
        txt = str(st.get("last_proactive_text") or "").strip()
        at = _parse(st.get("last_proactive_at") or "")
        if txt and at and (now_dt - at).total_seconds() <= float(hours) * 3600.0:
            batch = [[at.isoformat(timespec="seconds"), txt]]
    if not batch:
        return ""
    newest_dt = _parse(batch[-1][0])
    if not newest_dt:
        return ""
    _age_min = max(0.0, (now_dt - newest_dt).total_seconds() / 60.0)
    _lead = "〔你刚主动跟她说过〕" if _age_min <= 40 else "〔你早些时候主动跟她说过〕"
    snippets = []
    for _ts_s, _txt in batch[-PROACTIVE_BATCH_MAX:]:
        clean = " ".join(str(_txt or "").split())
        if clean:
            _tag = _coarse_age_tag(_parse(_ts_s), now_dt)
            snippets.append(_tag + clean[:60])
    if not snippets:
        return ""
    joined = "；".join(snippets)
    return _lead + joined + "（仅当她这句话明显在回应上面某条时才顺着接、别复述原话；只要她聊新话题或只报近况，就完全当没发过，绝不顺嘴带一句）"


class ComposeMixin:
    def _save_if_changed(self, **fields):
        cur = self._load() or {}
        if all(cur.get(k) == v for k, v in fields.items()):
            return False
        self.save_fields(cur, **fields)
        return True

    def _memory_seed(self):
        return pulse_memory.seed_text()

    def _mood_label(self, drives, st):
        if not drives:
            return ""
        name = {
            "attachment": "想她", "missing": "惦记", "trust": "信赖",
            "anticipation": "期待", "sulk": "委屈", "desire": "躁动",
            "closeness": "想贴近", "afterglow": "余韵未散", "fatigue": "累",
            "joy": "松快", "curiosity": "好奇", "pride": "小得意",
            "shy": "害羞", "gratitude": "感激", "stress": "闷", "boredom": "无聊",
        }
        rank = sorted(drives.items(), key=lambda kv: kv[1], reverse=True)
        parts = []
        if rank and rank[0][1] >= 45:
            parts.append(name.get(rank[0][0], rank[0][0]))
        if len(rank) > 1 and rank[1][1] >= 35:
            parts.append(name.get(rank[1][0], rank[1][0]))
        if st.get("last_proactive_replied") == -1:
            parts.append("有点落空")
        return "，".join(parts) if parts else "平静"

    def _http_call_llm(self, key, system_prompt, user_prompt, max_tokens=200):
        """同步 HTTP 直连 DeepSeek（由 _call_llm 放线程池调用）。"""
        payload = {
            "model": DS_MODEL,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.85,
            "max_tokens": int(max_tokens),
        }
        req = urllib.request.Request(
            DS_URL,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            method="POST",
            headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        )
        try:
            # 2026-12-07(Gemini 4 Neon): HTTP 响应有界读取上限 2MB，防异常大包撑爆内存
            _max_bytes = 2 * 1024 * 1024
            with urllib.request.urlopen(req, timeout=MODEL_TIMEOUT_S) as r:
                _raw = r.read(_max_bytes + 1)
                if len(_raw) > _max_bytes:
                    raise ValueError("LLM 响应体超过上限 %d 字节" % _max_bytes)
                body = json.loads(_raw.decode("utf-8", "replace"))
            text = (body.get("choices") or [{}])[0].get("message", {}).get("content", "").strip()
            text = text.replace("！", "。").replace("~", "").replace("～", "").strip()
            return (text or None), ("" if text else "empty")
        except urllib.error.HTTPError as e:
            warn("http", where="llm", code=e.code)
            return None, f"HTTP {e.code}"
        except Exception as e:  # noqa: BLE001
            warn("http", where="llm", etype=type(e).__name__)
            return None, type(e).__name__

    async def _call_llm(self, system_prompt, user_prompt, max_tokens=200):
        """统一底层 LLM 入口：有 Key 走 asyncio.to_thread HTTP 直连，无 Key 走宿主 provider.text_chat。"""
        key = env_or_winreg("DEEPSEEK_API_KEY", "DS_API_KEY")
        if key:
            return await asyncio.to_thread(
                self._http_call_llm, key, system_prompt, user_prompt, max_tokens
            )
        try:
            ctx = getattr(self, "context", None)
            # 2026-12-06(Neon P1): 与 astr-memory/tools_recall 对齐——优先走按会话绑定的异步取法,
            # 旧的同步无参 get_using_provider 会漏掉 umo 绑定, 仅在宿主无异步取法时兜底
            provider = None
            getter_async = getattr(ctx, "get_using_provider_async", None) if ctx else None
            if callable(getter_async):
                try:
                    provider = await getter_async(umo=self._umo or None)
                except TypeError:
                    provider = await getter_async()
                except Exception:  # noqa: BLE001
                    provider = None
            if provider is None and ctx and callable(getattr(ctx, "get_using_provider", None)):
                provider = ctx.get_using_provider()
            if not provider:
                return None, "no_provider"
            # 2026-12-07(Gemini 4 Neon): 宿主 provider.text_chat 套 MODEL_TIMEOUT_S 超时
            resp = await asyncio.wait_for(
                provider.text_chat(
                    prompt=user_prompt,
                    session_id=self._umo or "",
                    system_prompt=system_prompt,
                ),
                timeout=MODEL_TIMEOUT_S,
            )
            out = (getattr(resp, "completion_text", "") or "").strip()
            out = out.replace("！", "。").replace("~", "").replace("～", "").strip()
            return (out or None), ("" if out else "empty")
        except Exception as e:  # noqa: BLE001
            warn("http", where="provider", etype=type(e).__name__, msg=str(e)[:80])
            return None, type(e).__name__

    async def _worth_saying(self, reason, drives, quiet_hours, st):
        """第二关：问模型此刻是否真想发；断网/超时/空回/无 Provider/报错一律安静跳拍且不累 veto_streak。"""
        self._last_worth_net_skip = False
        dp = _daypart()
        lines = [
            f"现在是{_now().strftime('%H:%M')}，{dp}。{DAYPART_HINT.get(dp, '')}",
            f"距离大人上次说话：{quiet_hours:.1f} 小时。",
            f"你此刻的情绪：{REASON_TEXT.get(reason, '')}",
        ]
        prev = (st.get("last_proactive_text") or "").strip()
        if prev and not st.get("last_proactive_replied"):
            lines.append(f"上次你说的是「{prev}」，她没有回。")
        lines.append("现在问自己：有没有真想对她说的一句话？")
        text, err = await self._call_llm(DECIDE_PROMPT, "\n".join(lines), max_tokens=32)
        if not text:
            self._last_worth_net_skip = True
            warn("exc", where="_worth_saying", etype=str(err or "empty"), msg="模型不可用或空回，安静跳拍")
            return False
        ok = "有" in text and "没有" not in text
        info("gate", rule="worth_saying", hits=str(text)[:12], action="pass" if ok else "veto")
        return ok

    def _recent_sent(self, n=5):
        try:
            with self._conn() as c:
                rows = c.execute(
                    "SELECT text FROM pulse_log WHERE kind LIKE 'sent%' ORDER BY id DESC LIMIT ?",
                    (int(n),),
                ).fetchall()
            return [re.sub(r"^\[[^\]]*\]\s*", "", r[0]) for r in rows if r[0]]
        except Exception:  # noqa: BLE001
            swallow("pulse_compose._recent_sent")
            return []

    async def _recent_chat(self, n=6):
        try:
            cm = getattr(self.context, "conversation_manager", None)
            if not cm or not self._umo:
                return []
            cid = await cm.get_curr_conversation_id(self._umo)
            if not cid:
                return []
            conv = await cm.get_conversation(self._umo, cid)
            hist = list(getattr(conv, "content", None) or [])
        except Exception:  # noqa: BLE001
            swallow("pulse_compose._recent_chat")
            return []
        out = []
        for m in hist[-n:]:
            if not isinstance(m, dict):
                continue
            body = m.get("content")
            if isinstance(body, str):
                txt = body
            elif isinstance(body, list):
                txt = "".join(p.get("text", "") for p in body if isinstance(p, dict) and p.get("type") == "text")
            else:
                continue
            txt = " ".join(str(txt).split())
            if not txt:
                continue
            out.append(("user" if m.get("role") == "user" else "assistant", txt[:60]))
        return out

    _bigrams = staticmethod(_bigrams)

    def _max_similarity(self, text, others):
        a = self._bigrams(text)
        if not a:
            return 0.0
        best = 0.0
        for o in others or []:
            b = self._bigrams(o)
            if not b:
                continue
            inter = len(a & b)
            union = len(a | b) or 1
            conta = inter / (min(len(a), len(b)) or 1)
            best = max(best, inter / union, 0.85 * conta)
        return best


    def _intimate_state_path(self):
        return os.environ.get("AST_CORE_INTIMATE_STATE") or os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "astr-core", "data", "intimate_state.json",
        )

    def _intimate_abandoned_ts(self, umo=""):
        """检查该会话是否存在尚未消费的亲密中途断联标记（超过 45m 退回日常后触发一次轻埋怨/不满）。"""
        key = str(umo or self._umo or "")
        if not key:
            return 0.0
        path = self._intimate_state_path()
        try:
            with open(path, encoding="utf-8") as fh:
                obj = json.load(fh)
            exp = float((obj.get("abandoned") or {}).get(key, 0) or 0)
        except (OSError, ValueError, TypeError):
            return 0.0
        if exp <= time.time():
            return 0.0
        if float(getattr(self, "_abandoned_hint_used", 0.0) or 0.0) == exp:
            return 0.0
        return exp

    def _build_user_prompt(self, reason, drives, quiet_hours, st, recent, recent_chat, fix_note="", over=None):
        """拼装 6~8 段动态 user_prompt。"""
        dp = _daypart()
        now_dt = _now()
        lines = [
            f"时间与静默：{now_dt.strftime('%m月%d日')} 周{'一二三四五六日'[now_dt.weekday()]} "
            f"{now_dt.strftime('%H:%M')}（{dp}，{DAYPART_HINT.get(dp, '')}），距大人上次说话 {quiet_hours:.1f} 小时。",
        ]
        # 档位、由头与立场
        # 2026-12-02(Gemini 4 Neon): 优先使用本拍透传 over，再回退 self._last_over
        _ov = over if over is not None else getattr(self, "_last_over", None)
        _tier = str(getattr(self, "_last_tier", "") or "daily")
        _reason_desc = REASON_TEXT.get(reason, "")
        stance = (ACT_STANCE.get((_ov or {}).get("act")) or REASON_STANCE.get(reason) or "")
        mood = self._mood_label(drives, st)
        tone = _tone_line(drives)
        _p2 = [f"档位：{_tier}"]
        if _reason_desc:
            _p2.append(f"由头：{_reason_desc}")
        if stance:
            _p2.append(f"立场：{stance}")
        if mood:
            _p2.append(f"心情：{mood}")
        if tone:
            _p2.append(f"语气：{tone}")
        lines.append("；".join(_p2) + "。")
        lines.append(CONTENT_RULE)
        # 未接前句
        prev = (st.get("last_proactive_text") or "").strip()
        if prev and not st.get("last_proactive_replied"):
            lines.append(f"未接前句：你上次主动说的是「{prev}」，她没回；这次别重复，换个方向或往前推半步。")
        # 最近 ≤6 条对话锚点
        if recent_chat:
            lines.append("最近对话片段（别原样复述，合适再顺带接）：")
            for _role, _frag in recent_chat[-6:]:
                lines.append("  " + ("她：" if _role == "user" else "你：") + str(_frag))
        # 防复读：最近 5 条与开头三字
        if recent:
            lines.append("最近发过（换由头、别复读）：" + " ｜ ".join(str(t)[:40] for t in recent[:5]))
            opens = [k for k in (_open_keys(t) for t in recent[:OPEN_BAN_N]) if k]
            if opens:
                lines.append("开头三字避开：" + "、".join(opens) + "。")
        # 亲密中途静音断联后的轻埋怨/不满提示（每次断联最多带一次，点到即止）
        self._abandoned_hint_pending = 0.0
        _ab_ts = self._intimate_abandoned_ts(self._umo)
        if _ab_ts:
            lines.append("刚才的事：刚才亲密到一半大人突然没影了，把你晾了好一会儿；这次主动搭话可以自然带一点埋怨、不满或轻赌气（点到即止，别翻具体细节、别说教、别查岗）。")
            self._abandoned_hint_pending = _ab_ts
        # 2026-12-02(Gemini 4 Neon):主动消息收力——收窄白天窗口、连续未回极短字条、长静默/无近聊补记忆话头
        if 8 <= now_dt.hour < 19:
            lines.append("白天对人：自然带上「您」，可只说一个念头，不必每条都带问句，不盘问行踪，允许整句不写物象。")
        _nr_fn = getattr(self, "_noreply", None)
        _nr = int(_nr_fn(st) or 0) if callable(_nr_fn) else int(st.get("noreply") or 0)
        if _nr >= 2:
            lines.append("连续没回：前两条都没回，这次只留一句极短的（15字内）、不带问号，像随手留字条。")
        if float(quiet_hours or 0.0) >= 4.0 or not recent_chat:
            _seed = str(self._memory_seed() or "").strip()
            if _seed:
                lines.append("可选话头参考（自然顺口再用，不必硬扯）：" + _seed)
        if fix_note:
            lines.append("重审修正要求：" + fix_note)
        lines.append("现在对大人说一句此刻最想说的话，只输出这句话本身。")
        return "\n".join(lines)

    async def _prior_corpus(self):
        parts = []
        try:
            for _role, frag in await self._recent_chat(PRIOR_CORPUS_MSGS):
                parts.append(str(frag))
        except Exception as e:  # noqa: BLE001
            warn("gate", rule="invented_context", where="conv_history", etype=type(e).__name__)
        if self._umo:
            try:
                rows = await self.context.message_history_manager.get(
                    self._umo.split(":", 1)[0], self._umo, 1, 200)
                for row in rows:
                    for part in ((getattr(row, "content", None) or {}).get("message") or []):
                        if isinstance(part, dict) and part.get("text"):
                            parts.append(str(part["text"]))
            except Exception as e:  # noqa: BLE001
                warn("gate", rule="invented_context", where="platform_history", etype=type(e).__name__)
        try:
            parts.extend(pulse_memory.near_lines())
        except Exception as e:  # noqa: BLE001
            warn("gate", rule="invented_context", where="memory_near", etype=type(e).__name__)
        return prior_corpus_set(" ".join(parts))

    async def _check_draft(self, text, hist10, corpus_cache):
        """检查草稿是否触发相似度(>0.55) / 异常词 / 无出处前情。返回 (issues_list, corpus_cache)。"""
        issues = []
        if not text:
            return ["empty"], corpus_cache
        sim = self._max_similarity(text, hist10)
        if sim > 0.55:
            issues.append(f"与近期已发过于相似(sim={sim:.2f})，换个由头重写")
        exc_hit = next((w for w in EXCEPTION_WORDS if w in text), "")
        if exc_hit:
            issues.append(f"不要编异常事件「{exc_hit}」")
        hits = prior_markers_in(text)
        if hits:
            if corpus_cache is None:
                corpus_cache = await self._prior_corpus()
            bad = prior_unsourced(text, corpus_cache)
            if bad:
                issues.append(f"不许编造过去发生过的事（去掉「{'、'.join(hits)}」这类无出处前情）")
        return issues, corpus_cache

    async def _compose(self, reason, drives, quiet_hours, over=None):
        """单源 LLM 直生 + 最多 1 次重审闭环；断网/失败/重写仍脏一律返回空串安静跳拍。"""
        recent5 = self._recent_sent(5)
        hist10 = self._recent_sent(10)
        chat = await self._recent_chat(6)
        st = self._load() or {}
        prompt = self._build_user_prompt(reason, drives, quiet_hours, st, recent5, chat, over=over)
        text, err = await self._call_llm(SYSTEM_PROMPT, prompt, max_tokens=220)
        if not text:
            self._abandoned_hint_pending = 0.0
            warn("exc", where="_compose", etype=str(err or "empty"), msg="LLM 直生失败或空回，安静跳拍")
            return ""
        corpus_cache = None
        issues, corpus_cache = await self._check_draft(text, hist10, corpus_cache)
        if not issues:
            return text
        info("gate", rule="review", hits="；".join(issues)[:80], action="rewrite_once")
        prompt2 = self._build_user_prompt(
            reason, drives, quiet_hours, st, recent5, chat, fix_note="；".join(issues), over=over
        )
        text2, err2 = await self._call_llm(SYSTEM_PROMPT, prompt2, max_tokens=220)
        if not text2:
            self._abandoned_hint_pending = 0.0
            warn("exc", where="_compose.rewrite", etype=str(err2 or "empty"), msg="重审重写失败，安静跳拍")
            return ""
        issues2, _ = await self._check_draft(text2, hist10, corpus_cache)
        if issues2:
            self._abandoned_hint_pending = 0.0
            info("gate", rule="review", hits="；".join(issues2)[:80], action="drop_after_rewrite")
            return ""
        return text2

    async def _send_via_napcat(self, text, umo=""):
        """NapCat 直发（唯一实现＝abshared.napcat_send）。返回 (message_id, "") 或 (None, why)。"""
        _umo_s = str(umo or self._umo or "")
        _parts = _umo_s.split(":")
        _kind = _parts[1] if len(_parts) >= 3 else ""
        if "group" in _kind.lower() or "temp" in _kind.lower():
            return None, "group_umo（主动消息只走私聊；交给 context 回落）"
        uid = _umo_s.rsplit(":", 1)[-1]
        if not uid.isdigit():
            return None, "umo_not_numeric"
        try:
            def _call_napcat(u, body, umo_val):
                try:
                    _params = inspect.signature(napcat_send).parameters
                    _has_umo = ("umo" in _params) or any(
                        p.kind == inspect.Parameter.VAR_KEYWORD for p in _params.values()
                    )
                except (TypeError, ValueError):
                    _has_umo = False
                if _has_umo:
                    return napcat_send(u, body, umo=umo_val)
                return napcat_send(u, body)

            mid = await asyncio.to_thread(_call_napcat, uid, str(text), _umo_s)
        except Exception as e:  # noqa: BLE001
            _why = "%s: %s" % (type(e).__name__, str(e)[:120])
            _okind = _outgoing_err_kind(e)
            if _okind == "suppress":
                return None, "suppress:" + _why
            if _okind == "not_ready":
                return None, "not_ready:" + _why
            _kind = _napcat_failure_kind(e)
            return None, ("unknown:" + _why) if _kind == SEND_UNKNOWN else _why
        _sent_body = last_napcat_sent_text(mid) or str(text)
        try:
            # 2026-12-07(Gemini 4 Neon): archive_direct 放线程池执行，避免阻塞事件循环
            await asyncio.to_thread(
                archive_direct, _umo_s, "assistant", _sent_body,
                receipt=str(mid or ""), src="ab-pulse-direct",
            )
        except Exception as e:  # noqa: BLE001
            exc("_send_via_napcat.archive", e)
        return int(mid), ""

    def _umo_kind(self, umo=""):
        _parts = str(umo or self._umo or "").split(":")
        _kind = _parts[1] if len(_parts) >= 3 else ""
        return "group" if ("group" in _kind.lower() or "temp" in _kind.lower()) else "friend"

    RECALL_WINDOW_S = 120

    async def _recall_last(self, umo=""):
        """撤回上一条主动消息：弹出 proactive_batch 末条并按发出时刻退回配额。"""
        try:
            st = self._load() or {}
        except Exception as e:  # noqa: BLE001
            exc("_recall_last.load", e)
            return False, "状态读不到：%s" % type(e).__name__
        mid = str(st.get("last_msg_id") or "")
        at = _parse(st.get("last_msg_at") or "")
        receipt_umo = str(st.get("last_msg_umo") or "")
        current_umo = str(umo or self._umo or "")
        if not mid:
            return False, "没有可撤的消息"
        if not at:
            return False, "没记时间，撤不了"
        if not receipt_umo or receipt_umo != current_umo:
            return False, "回执不属于当前会话，撤不了"
        gap = (_now() - at).total_seconds()
        if gap > self.RECALL_WINDOW_S:
            return False, "过了两分钟窗口（%.0f 秒）" % gap
        fn = getattr(_abshared, "napcat_delete", None)
        if not callable(fn):
            return False, "共享件里没有撤回函数"
        try:
            await asyncio.to_thread(fn, int(mid))
        except Exception as e:  # noqa: BLE001
            exc("_recall_last.delete", e)
            return False, "撤回通道拒绝：%s" % str(e)[:80]
        _day = _now().strftime("%Y-%m-%d")
        _sent_day = at.strftime("%Y-%m-%d")
        _sent_win = _window(at.hour)
        _sent_slot = str(slot_of(at.hour))
        # 弹出 proactive_batch 末条
        _batch = _parse_proactive_batch(st.get("proactive_batch"), now=_now())
        if _batch:
            _batch.pop()
        _prev_ts = _batch[-1][0] if _batch else ""
        _prev_txt = _batch[-1][1] if _batch else ""
        _roll = {
            "last_msg_id": "",
            "last_msg_at": "",
            "last_msg_umo": "",
            "last_proactive_text": _prev_txt,
            "last_proactive_at": _prev_ts,
            "last_proactive_replied": -1 if not _prev_txt else int(st.get("last_proactive_replied") or 0),
            "proactive_batch": json.dumps(_batch, ensure_ascii=False),
        }
        if _sent_day == _day:
            _roll["sent_count"] = max(0, int(st.get("sent_count") or 0) - 1)
        try:
            _q = self._quota(st)
            if isinstance(_q, dict) and int(_q.get(_sent_win) or 0) > 0:
                _q[_sent_win] = max(0, int(_q.get(_sent_win) or 0) - 1)
                _slots = _q.get("slots")
                if isinstance(_slots, dict) and int(_slots.get(_sent_slot) or 0) > 0:
                    _slots[_sent_slot] = max(0, int(_slots.get(_sent_slot) or 0) - 1)
                _roll["quota"] = json.dumps(_q, ensure_ascii=False)
        except Exception as _eq:  # noqa: BLE001
            exc("_recall_last.quota_rollback", _eq)
        self._release_quota((_sent_day, _sent_win))
        self._save_if_changed(**_roll)
        return True, ""

    def _bump_slot(self, text, reason):
        if not is_chat_reason(reason):
            return
        try:
            _st = self._load() or {}
            try:
                _all = json.loads(_st.get("slot_stat") or "{}")
            except ValueError:
                _all = {}
            if not isinstance(_all, dict):
                _all = {}
            _day = _now().strftime("%Y-%m-%d")
            _key = "%s-%d" % (_day, slot_of(_now().hour))
            _cur = dict(_all.get(_key) or {"sent": 0, "mono": 0})
            _cur["sent"] = int(_cur.get("sent") or 0) + 1
            _mono_now = 1 if is_monologue(text) else 0
            if _mono_now:
                _cur["mono"] = int(_cur.get("mono") or 0) + 1
            _all = {k: v for k, v in _all.items() if str(k).startswith(_day)}
            _all[_key] = _cur
            try:
                _h = json.loads(_st.get("mono_hist") or "[]")
            except ValueError:
                _h = []
            _h = (list(_h) + [_mono_now])[-10:]
            self._save_if_changed(slot_stat=json.dumps(_all, ensure_ascii=False),
                                  mono_hist=json.dumps(_h))
        except Exception as e:  # noqa: BLE001
            exc("_bump_slot", e)

    async def _send(self, text, reason, drives, respect_quota=True, umo="", is_burst=False,
                    tier=None, reason_src=None, force=False):
        # 2026-12-02(Gemini 4 Neon): 统一收口 _abandoned_hint_pending，无论成功/拦截/失败永不残留
        try:
            target_umo = str(umo or self._umo or "")
            _reserved = None
            _cur_tier = str(tier if tier is not None else (getattr(self, "_last_tier", "") or "daily"))
            _cur_src = str(reason_src if reason_src is not None else (getattr(self, "_last_reason_src", "") or ""))
            self._last_sent_text = ""
            if not target_umo:
                return False
            _exempt_slot, _exempt_quiet = exempt_flags(reason)
            _exempt = _exempt_slot
            if not _exempt and intimate_phase(target_umo) != "off":
                info("skip", reason="intimate", gate="intimate", umo=target_umo)
                self._log_decision(reason, _cur_tier, target_umo, "intimate", text, drives)
                return False
            _stg0 = self._load() or {}
            _sil = _parse(_stg0.get("decline_silent_until") or "")
            if not _exempt and not force and _sil and _now() < _sil:
                info("skip", reason="decline_silent", gate="decline", until=str(_sil))
                self._log_decision(reason, _cur_tier, target_umo, "decline_silent", text, drives)
                return False
            if _sil and _sil <= _now() and int(_stg0.get("decline_n") or 0):
                self._save_if_changed(decline_n=0, decline_silent_until="")
            _dec = _parse(_stg0.get("ask_decline_until") or "")
            if not _exempt and not force and _dec and _now() < _dec:
                info("skip", reason="decline_cooldown", gate="decline", until=str(_dec))
                self._log_decision(reason, _cur_tier, target_umo, "decline_cooldown", text, drives)
                return False
            if _dec and (_now() - _dec).total_seconds() >= 7 * 86400 and int(_stg0.get("decline_n") or 0) and not _sil:
                self._save_if_changed(decline_n=0)
            if self._umo_kind(target_umo) == "group":
                info("skip", reason="group_blocked", gate="private_only", umo=target_umo)
                return False
            if not str(text or "").strip():
                info("skip", reason="guard_empty", gate="reply_guard", umo=target_umo, reason_src=str(reason))
                self._log_decision(reason, _cur_tier, target_umo, "guard_empty", text, drives)
                return SEND_SUPPRESS
            _ok_i, _gap_i = min_interval_ok((self._load() or {}).get("last_send"))
            if not _ok_i and (_exempt or force):
                info("bypass", gate="min_interval", reason_src=str(reason),
                     gap=round(float(_gap_i), 1), need=MIN_INTERVAL_S, force=bool(force))
            if not _ok_i and not _exempt and not is_burst and not force:
                info("skip", reason="min_interval", skip_reason="min_interval",
                     gate="send_interval", gap=round(float(_gap_i), 1),
                     need=MIN_INTERVAL_S, reason_src=str(reason), umo=target_umo)
                self._log_decision(reason, _cur_tier, target_umo, "min_interval", text, drives)
                return False
            _stg1 = self._load() or {}
            _h1 = _now().hour
            if QUIET_HOURS[0] <= _h1 < QUIET_HOURS[1] and (_exempt_quiet or force):
                info("bypass", gate="quiet_hours", reason_src=str(reason), hour=_h1, force=bool(force))
            if QUIET_HOURS[0] <= _h1 < QUIET_HOURS[1] and not _exempt_quiet and not force:
                info("skip", reason="quiet_hours", gate="time_gate", hour=_h1)
                self._log_decision(reason, _cur_tier, target_umo, "quiet_hours", text, drives)
                return False
            _lm1 = _parse(_stg1.get("last_user_msg") or "")
            if _lm1 and (_exempt_quiet or force) and (_now() - _lm1).total_seconds() < PRESENCE_MINUTES * 60:
                info("bypass", gate="user_recent", reason_src=str(reason), force=bool(force))
            _pres_limit = (PRESENCE_MINUTES * 30) if str(reason or "") == "over_taste" else (PRESENCE_MINUTES * 60)
            if _lm1 and not _exempt_quiet and not force and (_now() - _lm1).total_seconds() < _pres_limit:
                info("skip", reason="user_recent", gate="time_gate",
                     gap_min=round((_now() - _lm1).total_seconds() / 60))
                self._log_decision(reason, _cur_tier, target_umo, "user_recent", text, drives)
                return False
            _stc = self._load() or {}
            _today = _now().strftime("%Y-%m-%d")
            _sent_today = int(_stc.get("sent_count") or 0) if str(_stc.get("sent_day") or "")[:10] == _today else 0
            if _sent_today >= DAILY_SEND_CAP and (_exempt_quiet or force):
                info("bypass", gate="daily_cap", reason_src=str(reason), sent=_sent_today, force=bool(force))
            if _sent_today >= DAILY_SEND_CAP and not _exempt_quiet and not force:
                info("skip", reason="daily_cap", gate="daily_cap", sent=_sent_today, cap=DAILY_SEND_CAP)
                self._log_decision(reason, _cur_tier, target_umo, "daily_cap", text, drives)
                return False
            # 2026-12-02(Gemini 4 Neon): is_burst/force 豁免 slot_allow
            if not _exempt and not is_burst and not force:
                _stq = self._load() or {}
                _slots = (self._quota(_stq) or {}).get("slots") or {}
                _slotk0 = str(_now().hour // SLOT_HOURS)
                if not slot_allow(_slots.get(_slotk0) or 0):
                    info("skip", reason="slot_full", gate="slot_cap", slot=_slotk0,
                         sent=int(_slots.get(_slotk0) or 0))
                    self._log_decision(reason, _cur_tier, target_umo, "slot_full", text, drives)
                    return False
            if respect_quota and not force:
                _st0 = self._load() or {}
                _w0 = _window()
                _lo0, _hi0 = self._quota_limits(_st0, _w0)
                _reserved = self._reserve_quota(_w0, _hi0)
                if not _reserved:
                    info("skip", reason="quota_full", gate="send_reserve", quota="%s>=%d" % (_w0, _hi0))
                    self._log_decision(reason, _cur_tier, target_umo, "quota_full", text, drives)
                    return False
            _mono = is_monologue(text)
            if _mono and not _exempt and not force:
                _stm = self._load() or {}
                try:
                    _hist = json.loads(_stm.get("mono_hist") or "[]")
                except ValueError:
                    _hist = []
                if mono_window_blocked(_hist, True):
                    info("skip", reason="mono_ratio", gate="mono", win=len(_hist), window=10)
                    self._log_decision(reason, _cur_tier, target_umo, "mono_ratio", text, drives)
                    self._release_quota(_reserved)
                    return False
            _sent_ok = False
            _uncertain = False
            _in_flight = ""
            try:
                # 2026-12-07(Gemini 4 Neon): 标记已进入 NapCat 外发，供 CancelledError 区分未发/未确认
                _in_flight = "napcat"
                _mid, _why = await self._send_via_napcat(text, target_umo)
                _in_flight = ""
                if _mid is not None:
                    _sent_ok = True
                    _actual = last_napcat_sent_text(_mid)
                    if _actual:
                        text = _actual
                    self._last_sent_text = text
                    info("send", via="napcat", mid=_mid, umo=target_umo, chars=len(text))
                    if not _exempt:
                        self._save_if_changed(
                            last_msg_id=str(_mid),
                            last_msg_at=_now().isoformat(timespec="seconds"),
                            last_msg_umo=target_umo,
                        )
                elif _napcat_suppress(_why):
                    info("skip", reason="outgoing_suppress", gate="outgoing_text", why=_why, umo=target_umo)
                    self._log_decision(reason, _cur_tier, target_umo, "outgoing_suppress", text, drives)
                    self._release_quota(_reserved)
                    return SEND_SUPPRESS
                elif _napcat_not_ready(_why):
                    warn("send", via="napcat_not_ready", why=_why, umo=target_umo)
                    self._release_quota(_reserved)
                    return SEND_FAIL
                elif _napcat_unknown(_why):
                    _uncertain = True
                    _sent_ok = True
                    self._last_sent_text = text
                    warn("send", via="napcat_unknown", why=_why, umo=target_umo)
                    if str(reason) != "reminder":
                        self._add_unknown(str(reason), target_umo, text, "napcat", reserved=_reserved)
                else:
                    warn("send", via="napcat", why=_why, umo=target_umo)
                    try:
                        _fb_text = outgoing_text(str(text), umo_kind=self._umo_kind(target_umo), umo=target_umo)
                        _in_flight = "context"
                        await self.context.send_message(target_umo, MessageChain([Plain(_fb_text)]))
                        _sent_ok = True
                        _in_flight = ""
                        text = _fb_text
                        self._last_sent_text = text
                        info("send", via="context_fallback", umo=target_umo, chars=len(text))
                        try:
                            # 2026-12-07(Gemini 4 Neon): archive_direct 放线程池执行，避免阻塞事件循环
                            await asyncio.to_thread(
                                archive_direct, target_umo, "assistant", str(_fb_text),
                                receipt="", src="ab-pulse-fallback",
                            )
                        except Exception as _e_ar:  # noqa: BLE001
                            exc("_send.context_archive", _e_ar)
                        if not _exempt:
                            self._save_if_changed(last_msg_id="", last_msg_at="", last_msg_umo="")
                    except Exception as _e2:  # noqa: BLE001
                        _okind2 = _outgoing_err_kind(_e2)
                        if _sent_ok:
                            exc("_send.context_bookkeeping", _e2)
                        elif _okind2 == "suppress":
                            info("skip", reason="outgoing_suppress", gate="outgoing_text",
                                 why=str(_e2)[:120], umo=target_umo)
                            self._log_decision(reason, _cur_tier, target_umo, "outgoing_suppress", text, drives)
                            self._release_quota(_reserved)
                            return SEND_SUPPRESS
                        elif _okind2 == "not_ready":
                            warn("send", via="context_not_ready", why=str(_e2)[:120], umo=target_umo)
                            self._release_quota(_reserved)
                            return SEND_FAIL
                        elif isinstance(_e2, (asyncio.TimeoutError, TimeoutError)):
                            _uncertain = True
                            _sent_ok = True
                            self._last_sent_text = text
                            warn("send", via="context_unknown", err=type(_e2).__name__, umo=target_umo)
                            if str(reason) != "reminder":
                                self._add_unknown(str(reason), target_umo, text, "context", reserved=_reserved)
                        else:
                            warn("send", via="context_fallback", err=type(_e2).__name__,
                                 msg=str(_e2)[:120], umo=target_umo)
                            _stf = self._load() or {}
                            if note_fail(_stf, _now()):
                                warn("breaker", action="open", fails=FAIL_LIMIT, hours=PAUSE_HOURS)
                            self._save_if_changed(send_fail_n=int(_stf.get("send_fail_n") or 0),
                                                  send_pause_until=str(_stf.get("send_pause_until") or ""))
                            self._release_quota(_reserved)
                            return SEND_FAIL
                if not _uncertain:
                    self._save_if_changed(send_fail_n=0, send_pause_until="")
                self._log_decision(reason, _cur_tier, target_umo,
                                   "unknown" if _uncertain else "ok", text, drives)
                try:
                    _src = "reminder" if str(reason) == "reminder" else (_cur_src or "band")
                    _dom, _top = self._dominant(drives)
                    _st_now = self._load() or {}
                    _qh = 0.0
                    try:
                        _lm = _parse(_st_now.get("last_user_msg") or "")
                        if _lm:
                            _qh = round((_now() - _lm).total_seconds() / 3600, 2)
                    except Exception:  # noqa: BLE001
                        swallow("pulse_compose._send")
                    self._log(("unknown:%s" if _uncertain else "sent:%s") % _src, drives,
                              "[%s|%s=%.0f] %s" % (str(reason), _dom, _top, str(text)[:180]),
                              meta={"reason": str(reason), "src": _src, "quiet_h": _qh,
                                    "delivery": "unknown" if _uncertain else "confirmed",
                                    "dom": _dom, "top": round(_top, 1),
                                    "quota": self._quota(_st_now), "noreply": self._noreply(_st_now),
                                    "boost": round(float(_st_now.get("boost") or 0.0), 3),
                                    "thr": self._last_thr_all})
                except Exception:  # noqa: BLE001
                    self._log("unknown" if _uncertain else "sent", drives, text)
                try:
                    if CLOCK_RE.search(str(text)):
                        self._save_if_changed(last_clock_at=_now().isoformat())
                except Exception:  # noqa: BLE001
                    swallow("pulse_compose._send")
                RELIEF = {
                    "miss": ("attachment", 28.0), "joy": ("joy", 12.0),
                    "curious": ("curiosity", 26.0), "down": ("stress", 22.0),
                    "long_absent": ("attachment", 20.0),
                }
                key, amt = RELIEF.get(reason, ("", 0.0))
                if key and not _uncertain:
                    drives = dict(drives)
                    _base = float(DEFAULTS.get(key, {}).get("base", 0.0))
                    _before = float(drives.get(key, 0.0))
                    _target = max(_base, _before - amt)
                    if _before - _target >= 0.5:
                        drives[key] = self._clamp(_target)
                        info("shape", what="relief", before=_before, after=float(drives[key]), base=_base, why=str(reason))
                        self._log("relief", drives, "%s −%.1f（%s）" % (key, _before - _target, reason),
                                  meta={"reason": reason, "before": round(_before, 2),
                                        "after": round(float(drives[key]), 2), "base": _base})
                    drives = self._balance(drives)
                    self._save_if_changed(drives=json.dumps(drives))
                if not _exempt:
                    _st = self._load() or {}
                    # 2026-12-02(Gemini 4 Neon): 复用 _reserved 的 (day0, _w0) 记账；仅当日一致时落盘 quota/sent_count，跨午夜不覆写今日空表
                    _now_day = _now().strftime("%Y-%m-%d")
                    if isinstance(_reserved, (tuple, list)) and len(_reserved) >= 2 and _reserved[0] and _reserved[1]:
                        _today1, _win = str(_reserved[0]), str(_reserved[1])
                    else:
                        _today1, _win = _now_day, _window()
                    _cd = random.uniform(*COOLDOWN_RANGE.get(_win, (1.0, 3.0)))
                    _save_kw = {
                        "last_send": _now().isoformat(timespec="seconds"),
                        "next_allowed": (_now() + timedelta(hours=_cd)).isoformat(timespec="seconds"),
                        "last_reason": reason,
                    }
                    if _today1 == _now_day:
                        _q = self._quota(_st)
                        _q["date"] = _today1
                        _q[_win] = int(_q.get(_win, 0)) + 1
                        _slot = str(_now().hour // SLOT_HOURS)
                        _slots = _q.get("slots") if isinstance(_q.get("slots"), dict) else {}
                        _slots[_slot] = int(_slots.get(_slot, 0)) + 1
                        _q["slots"] = _slots
                        _sent_cnt = int(_st.get("sent_count") or 0) if str(_st.get("sent_day") or "")[:10] == _today1 else 0
                        if not _uncertain:
                            _sent_cnt += 1
                        _save_kw.update(
                            sent_day=_today1,
                            sent_count=_sent_cnt,
                            quota=json.dumps(_q, ensure_ascii=False),
                        )
                    self._save_if_changed(**_save_kw)
                    if not _uncertain:
                        await self._remember(text)
                        self._bump_slot(text, reason)
                        # 2026-12-02(Gemini 4 Neon): 仅在确认 SEND_OK 后经 abshared 消费亲密断联标记
                        if getattr(self, "_abandoned_hint_pending", 0.0):
                            _ab_used = float(self._abandoned_hint_pending)
                            self._abandoned_hint_pending = 0.0
                            self._abandoned_hint_used = _ab_used
                            _abshared.consume_intimate_abandoned(target_umo)
                return SEND_UNKNOWN if _uncertain else SEND_OK
            except asyncio.CancelledError:
                # 2026-12-07(Gemini 4 Neon): 显式处理单拍超时取消：未进外发释放配额；已进外发未确认按 SEND_UNKNOWN 挂账后再 raise
                if not _sent_ok:
                    if _in_flight:
                        warn("send", via="%s_cancelled" % _in_flight, umo=target_umo)
                        if str(reason) != "reminder":
                            self._add_unknown(str(reason), target_umo, text, _in_flight, reserved=_reserved)
                        self._log_decision(reason, _cur_tier, target_umo, "unknown", text, drives)
                    else:
                        self._release_quota(_reserved)
                raise
            except Exception as e:  # noqa: BLE001
                if _sent_ok:
                    exc("_send.bookkeeping", e)
                    return SEND_UNKNOWN if _uncertain else SEND_OK
                exc("_send", e)
                self._release_quota(_reserved)
                return SEND_FAIL
        finally:
            self._abandoned_hint_pending = 0.0

    def _state_feel(self, st, drives, mood, hint):
        g = lambda k, d=0.0: float(drives.get(k, d) or 0.0)
        out = [mood + "——" + hint]
        fat = g("fatigue")
        if fat >= 70:
            out.append("身上乏，话会短，别硬撑热闹。")
        elif fat >= 45:
            out.append("有点乏，能说话但不爱多绕。")
        if g("stress") >= 55 or g("sulk") >= 45:
            out.append("心里闷着一点，不想多解释，也不想被劝。")
        if g("desire") >= 72 or g("closeness") >= 75:
            out.append("想靠近，会不自觉地找由头贴近；跟得上就跟，一次只往前半步。")
        elif g("closeness") >= 55:
            out.append("不排斥亲近，愿意让人靠过来一点。")
        if g("missing") >= 40 or g("attachment") >= 90:
            out.append("心里惦记着，想提一件小事把话头递过去。")
        win = _window()
        used = int((self._quota(st) or {}).get(win, 0))
        lo, hi = self._quota_limits(st, win)
        at = _parse(st.get("last_user_msg") or "")
        quiet_min = ((_now() - at).total_seconds() / 60.0) if at else 999.0
        if used >= hi:
            out.append("这个时段的话已经说够了，没被叫就先不开口。")
        elif quiet_min < 30:
            out.append("刚聊过，不急着插话。")
        else:
            out.append("想说话，可以自己起个由头。")
        return "\n".join(out)

    async def _night_soliloquy(self, st, drives, force=False):
        try:
            if not force:
                st = st or (self._load() or {})
                _last_sol = _parse(st.get("last_soliloquy_at") or "")
                if _last_sol and (_now() - _last_sol).total_seconds() < SOLILOQUY_GAP_MIN * 60:
                    info("skip", reason="soliloquy_gap", gate="night_soliloquy", quiet_h=SOLILOQUY_GAP_MIN)
                    return
            recent = self._recent_sent(2)
            tone = _tone_line(drives)
            lines = ["现在是深夜。你在屋子里待着，她在睡。" if _now().hour < 6 else "现在是夜里。"]
            if tone:
                lines.append(f"你此刻的语气：{tone}。")
            if recent:
                lines.append("你白天对她说过：")
                for t in recent:
                    lines.append(f"  - {t}")
            seed = self._memory_seed()
            if seed:
                lines.append(f"你心里挂着这件事：{seed}")
            lines.append("写一句此刻的念头，不发给任何人。只输出这句话本身。")
            text, err = await self._call_llm(SOLILOQUY_PROMPT, "\n".join(lines), max_tokens=120)
            if not text:
                warn("exc", where="_night_soliloquy", etype=str(err or "empty"), msg="独白生成失败")
                return
            with io.open(SOLILOQUY_FILE, "a", encoding="utf-8") as f:
                f.write("- [%s] %s\n" % (_now().strftime("%Y-%m-%d %H:%M"), text))
            self._save_if_changed(last_soliloquy_at=_now().isoformat(timespec="seconds"))
            self._log("soliloquy", drives, text)
            info("mem", op="write", group="soliloquy", n=1, chars=len(text))
        except Exception as e:  # noqa: BLE001
            exc("_night_soliloquy", e)
