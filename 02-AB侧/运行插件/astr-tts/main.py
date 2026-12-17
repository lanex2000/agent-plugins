# -*- coding: utf-8 -*-
# main.py —— astr-tts 插件入口:注册 DeepSeek 语音合成适配器
# 做什么:给 AstrBot 装一个 DeepSeek 语音合成适配器(类型 deepseek_tts_api)，零共享依赖单文件
# 入口:AstrTTS(加载即注册适配器)/ProviderDeepSeekTTS.get_audio(text)
# 判据:python3 -m compileall -q astr-tts 通过；重启后日志出现 deepseek_tts_api 注册成功
# 变更:2026-11-22/27/29 建适配器、有界流读与原子写、terminate 撤适配器与文本硬上限
# 变更:2026-12-02(Gemini 4 Neon): 补self.config=config，修复_strip_stage_parens 4项契约(保留\n/放行中文序号/迭代剥嵌套/剥空括号)；2026-12-12: 新增 _parse_retry_after 支持 Retry-After 秒数与 HTTP-date 解析
# 踩过:中文间去空白用\s+会吞掉多行中文间的换行停顿，必须限定为[ \t\f\v]+
# 依赖:aiohttp(AstrBot自带)、astrbot核心provider接口；标准库asyncio/contextlib/datetime/email.utils/math/os/re/uuid
# 被谁用:AstrBot的provider管理(按配置type=deepseek_tts_api实例化)与provider_tts_settings选的provider_id
# 不许做:不改AstrBot内核、不写别人的目录、不碰密钥——api_key写$ENV_NAME时由本件自己解析环境变量
import asyncio
import contextlib
import math
import os
import re
import sys
import time
import uuid

import aiohttp

from astrbot.api import logger, star
from astrbot.core.provider.entities import ProviderType
from astrbot.core.provider.provider import TTSProvider
from astrbot.core.provider.register import provider_cls_map, register_provider_adapter
from astrbot.core.utils.astrbot_path import get_astrbot_temp_path
from astrbot.core.utils.datetime_utils import generate_timestamp_id

from . import abnet as _pkg_abnet
from .abshared import env_or_winreg

ADAPTER_TYPE = "deepseek_tts_api"


def _get_abnet():
    """获取同进程共享 abnet 模块（优先 sys.modules，否则使用包内同源 .abnet）。"""
    mod = sys.modules.get("abnet_shared")
    if mod is not None and hasattr(mod, "get_http_session"):
        return mod
    for name, m in list(sys.modules.items()):
        if m is not None and (name == "abnet" or name.endswith(".abnet")) and hasattr(m, "get_http_session"):
            return m
    return _pkg_abnet
MAX_TEXT_CHARS = 2000      # chars:单次合成文本硬上限，超了截断
DEFAULT_API_BASE = "https://api.deepseek.com"
DEFAULT_VOICE = "stella"
MAX_AUDIO_BYTES = 8 * 1024 * 1024       # 8MB：正常整段语音远小于此；超限按失败，不落盘
MAX_ERROR_BYTES = 4 * 1024              # 4KB：错误体只留头，避免把整页 HTML/JSON 读进内存
_WAV_TYPES = ("audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave")
_STAGE_PAREN_RE = re.compile(r"[（(]([^（）()\[\]\n]*)[）)]|\[([^\[\]\n]*)\]")
_STAGE_CODE_RE = re.compile(r"[{}\[\]=<>/_;\\`\"']|(?:\b[A-Za-z_][A-Za-z0-9_]{2,}\b)")
_STAGE_CN_NUM_RE = re.compile(r"^[一二三四五六七八九十百千万零〇两]+$")
_FENCE_CODE_RE = re.compile(r"```[\s\S]*?```")
_BARE_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_MD_TABLE_RE = re.compile(r"(?:^|\n)\|[^\n]+\|\s*\n\|\s*[-:| ]+\|")
_LAST_WAV_CLEAN_TS = 0.0


def _strip_stage_parens(text: str) -> str:
    """剥离代码块/裸链接与动作括号旁白，放行带短数字中文动作描写使其被剥除，保留换行停顿与纯中文序号。"""
    cleaned = str(text or "")
    if not cleaned:
        return ""
    cleaned = _FENCE_CODE_RE.sub(" ", cleaned)
    cleaned = re.sub(r"\[([^\[\]\n]+)\]\(https?://[^)\s]+\)", r"\1", cleaned)
    cleaned = _BARE_URL_RE.sub(" ", cleaned)
    cleaned = cleaned.replace("**", "").replace("~~", "")

    def _repl(m):
        inner = (m.group(1) if m.group(1) is not None else m.group(2)).strip()
        if not inner:
            return " "
        if _STAGE_CN_NUM_RE.match(inner):
            return m.group(0)
        if not _STAGE_CODE_RE.search(inner):
            return " "
        return m.group(0)

    while True:
        nxt = _STAGE_PAREN_RE.sub(_repl, cleaned)
        if nxt == cleaned:
            break
        cleaned = nxt

    cleaned = re.sub(r"[ \t\f\v]+", " ", cleaned)
    cleaned = re.sub(r"[ \t\f\v]*\n[ \t\f\v]*", "\n", cleaned)
    cleaned = re.sub(r"([\u4e00-\u9fff，。！？；：、])[ \t\f\v]+(?=[\u4e00-\u9fff，。！？；：、])", r"\1", cleaned)
    cleaned = re.sub(r"(?m)^[，。、；：！？,.!?;:]+", "", cleaned)
    return cleaned.strip()


SOFT_TRUNCATE_MAX_CHARS = 360


def _soft_truncate_tts(spoken: str, max_chars: int = 220, hard_skip: int = SOFT_TRUNCATE_MAX_CHARS) -> str:
    """220-360 字区间按最后句界(。！？…\n)软截断至 <=max_chars；句界过早时回退逗号/顿号/分号，仅超 hard_skip 才跳过"""
    s = str(spoken or "").strip()
    if not s:
        return ""
    if len(s) <= max_chars:
        return s
    if len(s) > hard_skip:
        return ""
    head = s[:max_chars]
    min_cut = max_chars // 3
    # 2026-12-17(Gemini 4 Neon): 补全句号句界并要求 cut>=max_chars//3，过早时回退逗号/顿号/分号再回退硬截
    cut = -1
    for ch in ("。", "！", "？", "…", "\n"):
        pos = head.rfind(ch)
        if pos > cut:
            cut = pos
    if cut >= min_cut:
        out = head[:cut + 1].strip()
        if out:
            return out
    cut2 = -1
    for ch in ("，", "、", "；"):
        pos = head.rfind(ch)
        if pos > cut2:
            cut2 = pos
    if cut2 >= min_cut:
        out = head[:cut2 + 1].strip()
        if out:
            return out
    return head.strip()


async def _read_bounded(content, limit: int, chunk_size: int = 65536) -> bytes:
    """循环分块读流至EOF或超limit+1字节，避免aiohttp.StreamReader.read单次只返一包造成静默截断。"""
    cap = max(0, int(limit)) + 1
    step = max(1, int(chunk_size))
    buf = bytearray()
    while len(buf) < cap:
        chunk = await content.read(min(step, cap - len(buf)))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def _wav_ok(data) -> bool:
    """最小 WAV 判定：RIFF 头 + WAVE 标识（不看扩展名、不信 Content-Type 单独声明）。"""
    return isinstance(data, (bytes, bytearray)) and len(data) >= 12 \
        and bytes(data[:4]) == b"RIFF" and bytes(data[8:12]) == b"WAVE"


WAV_TTL_SECONDS = 3600


def _cleanup_old_wavs(temp_dir, max_age_s=WAV_TTL_SECONDS):
    """清理过期的临时合成wav与崩溃残留.tmp文件，带 10 分钟节流避免每次写盘扫目录。"""
    global _LAST_WAV_CLEAN_TS
    now_mono = time.monotonic()
    if _LAST_WAV_CLEAN_TS and (now_mono - _LAST_WAV_CLEAN_TS) < 600.0:
        return
    _LAST_WAV_CLEAN_TS = now_mono
    try:
        cutoff = time.time() - max(60.0, float(max_age_s))
        for fn in os.listdir(temp_dir):
            if not fn.startswith("deepseek_tts_api_") or not fn.endswith((".wav", ".tmp")):
                continue
            fp = os.path.join(temp_dir, fn)
            with contextlib.suppress(OSError):
                if os.path.isfile(fp) and os.path.getmtime(fp) < cutoff:
                    os.unlink(fp)
    except OSError:
        # 可吞:临时目录清理失败不挡语音合成
        return


def _write_wav_atomic(audio, final_path):
    """唯一临时文件写完后 os.replace，并顺手清理过期 wav；失败清临时文件。"""
    tmp = "%s.%s.tmp" % (final_path, uuid.uuid4().hex)
    try:
        temp_dir = os.path.dirname(final_path)
        os.makedirs(temp_dir, exist_ok=True)
        with open(tmp, "wb") as file:
            file.write(audio)
            file.flush()
        os.replace(tmp, final_path)
        _cleanup_old_wavs(temp_dir)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _parse_retry_after(raw, default: float = 0.3, cap: float = 2.0) -> float:
    """委托同源 .abnet._parse_retry_after 解析 Retry-After。"""
    return _pkg_abnet._parse_retry_after(raw, default=default, cap=cap)


def http_hint(status) -> str:
    """错误分类短因：按状态码给一句短因，别让排障人翻整段响应。"""
    try:
        s = int(status)
    except (TypeError, ValueError):
        return "状态码读不出"
    if s in (401, 403):
        return "密钥无效或无权限"
    if s == 404:
        return "接口路径不对"
    if s == 429:
        return "被限流"
    if 500 <= s < 600:
        return "服务端故障"
    return "未知状态"


def resolve_key(raw) -> str:
    """api_key 两种写法：明文，或 $ENV_NAME（委托同源 .abshared.env_or_winreg）。"""
    text = str(raw or "").strip()
    if not text.startswith("$"):
        return text
    name = text[1:].strip()
    return env_or_winreg(name) if name else ""


class ProviderDeepSeekTTS(TTSProvider):
    """DeepSeek TTS：POST /v1/tools/tts，整段返回 audio/wav。"""

    def __init__(self, provider_config: dict, provider_settings: dict) -> None:
        super().__init__(provider_config, provider_settings)
        self.api_key = resolve_key(provider_config.get("api_key", ""))
        self.api_base = str(provider_config.get("api_base") or DEFAULT_API_BASE).rstrip("/")
        if not self.api_base.lower().startswith(("http://", "https://")):
            raise ValueError("astr-tts api_base 必须以 http:// 或 https:// 开头：%r" % self.api_base)
        self.voice_id = str(provider_config.get("voice_id") or DEFAULT_VOICE)
        try:
            _t = float(provider_config.get("timeout") if provider_config.get("timeout") is not None else 18)
            if not math.isfinite(_t) or _t <= 0:
                raise ValueError("non-positive timeout")
            self.timeout = min(300.0, max(1.0, _t))
        except (TypeError, ValueError):
            logger.warning("astr-tts invalid_timeout raw=%r fallback=18.0", provider_config.get("timeout"))
            self.timeout = 18.0
        try:
            _mc = int(provider_config.get("max_tts_chars") or 220)
            self.max_tts_chars = max(40, min(MAX_TEXT_CHARS, _mc))
        except (TypeError, ValueError):
            self.max_tts_chars = 220
        if not self.api_key:
            logger.warning("astr-tts ev=key_missing provider=%s hint=api_key_empty_401", ADAPTER_TYPE)

    async def get_audio(self, text: str) -> str:
        raw_text = str(text or "").strip()
        if not raw_text:
            raise ValueError("DeepSeek TTS 空文本不合成")
        if "```" in raw_text or _MD_TABLE_RE.search(raw_text):
            return ""
        spoken = _soft_truncate_tts(
            _strip_stage_parens(raw_text),
            max_chars=self.max_tts_chars,
            hard_skip=max(self.max_tts_chars, SOFT_TRUNCATE_MAX_CHARS),
        )
        if not spoken:
            return ""
        if not self.api_key:
            raise RuntimeError("DeepSeek TTS api_key 为空，已跳过请求")
        body = {
            "text": spoken,
            "voice_id": self.voice_id,
            "format": "wav",
            "filter_markdown": True,
        }
        headers = {
            "Authorization": "Bearer " + self.api_key,
            "Content-Type": "application/json",
        }
        timeout = aiohttp.ClientTimeout(total=self.timeout)
        audio = b""
        # 复用 abnet 引用计数共享连接池（无 acquire 时回退 get_http_session，独立运行时回落局部 ClientSession）
        _abnet = _get_abnet()
        _brk_chk = getattr(_abnet, "_breaker_check", None) if _abnet is not None else None
        _brk_ok = getattr(_abnet, "_breaker_note_ok", None) if _abnet is not None else None
        _brk_fail = getattr(_abnet, "_breaker_note_fail", None) if _abnet is not None else None
        _brk_rel = getattr(_abnet, "_breaker_release_probe", None) if _abnet is not None else None
        _is_probe = _brk_chk("deepseek_tts") if callable(_brk_chk) else False
        _shared_sess = None
        _acquired = False
        if _abnet is not None:
            with contextlib.suppress(Exception):
                _acq = getattr(_abnet, "acquire_http_session", None)
                if callable(_acq):
                    _shared_sess = _acq()
                    _acquired = True
                else:
                    _shared_sess = _abnet.get_http_session()
        try:
            async with contextlib.AsyncExitStack() as _stack:
                session = (
                    _shared_sess
                    if _shared_sess is not None
                    else await _stack.enter_async_context(aiohttp.ClientSession(timeout=timeout))
                )
                for _attempt in range(2):
                    try:
                        async with session.post(
                            self.api_base + "/v1/tools/tts",
                            headers=headers,
                            json=body,
                            timeout=timeout,
                        ) as resp:
                            if resp.status != 200:
                                raw = await _read_bounded(resp.content, MAX_ERROR_BYTES)
                                detail = bytes(raw[:MAX_ERROR_BYTES]).decode("utf-8", "replace")
                                if len(raw) > MAX_ERROR_BYTES:
                                    detail += "…（错误体已截断）"
                                if _attempt == 0 and (resp.status == 429 or resp.status >= 500):
                                    delay = 0.3
                                    if resp.status == 429:
                                        delay = _parse_retry_after((resp.headers or {}).get("Retry-After"))
                                    await asyncio.sleep(delay)
                                    continue
                                if resp.status >= 500 and callable(_brk_fail):
                                    _brk_fail("deepseek_tts")
                                raise RuntimeError("DeepSeek TTS 失败(%s) HTTP %s：%s"
                                                 % (http_hint(resp.status), resp.status, detail))
                            ctype = str(resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                            if ctype not in _WAV_TYPES:
                                raise RuntimeError("DeepSeek TTS 返回类型不是 WAV：Content-Type=%r" % ctype)
                            try:
                                declared = int(resp.headers.get("Content-Length") or 0)
                            except (TypeError, ValueError):
                                declared = 0
                            if declared > MAX_AUDIO_BYTES:
                                raise RuntimeError("DeepSeek TTS 音频过大：Content-Length=%d > %d"
                                                 % (declared, MAX_AUDIO_BYTES))
                            audio = await _read_bounded(resp.content, MAX_AUDIO_BYTES)
                            if callable(_brk_ok):
                                _brk_ok("deepseek_tts")
                            break
                    except (getattr(aiohttp, "ClientError", OSError), OSError, asyncio.TimeoutError):
                        if _attempt == 0:
                            await asyncio.sleep(0.3)
                            continue
                        if callable(_brk_fail):
                            _brk_fail("deepseek_tts")
                        raise
        finally:
            if _is_probe and callable(_brk_rel):
                _brk_rel("deepseek_tts")
            if _acquired and _abnet is not None:
                _rel = getattr(_abnet, "release_http_session", None)
                if callable(_rel):
                    with contextlib.suppress(Exception):
                        await _rel()
        if not audio:
            raise RuntimeError("DeepSeek TTS 返回空音频")
        if len(audio) > MAX_AUDIO_BYTES:
            raise RuntimeError("DeepSeek TTS 音频过大：> %d bytes" % MAX_AUDIO_BYTES)
        if not _wav_ok(audio):
            raise RuntimeError("DeepSeek TTS 返回的不是 RIFF/WAVE")
        temp_dir = get_astrbot_temp_path()
        path = os.path.join(temp_dir, "deepseek_tts_api_%s_%s.wav"
                            % (generate_timestamp_id(), uuid.uuid4().hex))
        await asyncio.to_thread(_write_wav_atomic, audio, path)
        logger.info("astr-tts synth_ok bytes=%d path=%s", len(audio), path)
        return path


def _actual_cls(existing):
    """从 provider_cls_map 的条目取实际类：框架存 ProviderMetaData，真类在 cls_type。"""
    return getattr(existing, "cls_type", existing)


def _is_our_adapter(existing) -> bool:
    """ADAPTER_TYPE 已占用时核对实际类：同类/同模块同名才算自己，别的实现一律不算。"""
    cls = _actual_cls(existing)
    if cls is ProviderDeepSeekTTS:
        return True
    return (getattr(cls, "__name__", None) == ProviderDeepSeekTTS.__name__
            and getattr(cls, "__module__", None) == ProviderDeepSeekTTS.__module__)


def register_adapter() -> bool:
    """注册适配器；热重载时覆写新类，被别的实现占用则明确失败。"""
    existing = provider_cls_map.get(ADAPTER_TYPE)
    if existing is not None:
        if _is_our_adapter(existing):
            if _actual_cls(existing) is not ProviderDeepSeekTTS:
                if hasattr(existing, "cls_type"):
                    existing.cls_type = ProviderDeepSeekTTS
                else:
                    provider_cls_map[ADAPTER_TYPE] = ProviderDeepSeekTTS
            return True
        actual = _actual_cls(existing)
        logger.error("astr-tts adapter_conflict type=%s actual=%r expected=%s",
                     ADAPTER_TYPE, getattr(actual, "__name__", actual),
                     ProviderDeepSeekTTS.__name__)
        return False
    register_provider_adapter(ADAPTER_TYPE, "DeepSeek TTS API", provider_type=ProviderType.TEXT_TO_SPEECH)(
        ProviderDeepSeekTTS
    )
    return ADAPTER_TYPE in provider_cls_map


class AstrTTS(star.Star):
    def __init__(self, context, config=None):
        super().__init__(context, config)
        self.config = config
        ok = register_adapter()
        if ok:
            logger.info("astr-tts adapter type=%s ok=1", ADAPTER_TYPE)
        else:
            logger.error("astr-tts adapter type=%s ok=0（注册失败/类型冲突）", ADAPTER_TYPE)

    async def terminate(self) -> None:
        if _is_our_adapter(provider_cls_map.get(ADAPTER_TYPE)):
            provider_cls_map.pop(ADAPTER_TYPE, None)
        # astr-tts 仅借用进程级共享池（回退连接由 get_audio 的 AsyncExitStack 自行回收），
        # 单独重载/卸载时不得关闭另 4 个插件共用的 abnet ClientSession。
