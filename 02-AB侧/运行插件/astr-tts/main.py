# -*- coding: utf-8 -*-
# main.py —— astr-tts 插件入口:注册 DeepSeek 语音合成适配器
# 做什么:给 AstrBot 装一个 DeepSeek 语音合成适配器(类型 deepseek_tts_api)，按需借用 abnet 共享连接池
# 入口:AstrTTS(加载即注册适配器)/ProviderDeepSeekTTS.get_audio(text)
# 判据:python3 -m compileall -q astr-tts 通过；重启后日志出现 deepseek_tts_api 注册成功
# 变更:2026-12-22(Gemini 4 Neon): 收紧舞台说明代码保护并保护中文注释括号; 去裸 suppress(Exception) 改记 warning; 重试加总预算 deadline 并统一 _parse_retry_after 走 _get_abnet()
# 踩过:中文间去空白用\s+会吞掉多行中文间的换行停顿，必须限定为[ \t\f\v]+
# 依赖:aiohttp(AstrBot自带)、astrbot核心provider接口、.abnet/.abshared；标准库asyncio/contextlib/math/os/re/sys/time/uuid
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

# === 常量与正则定义 ===
ADAPTER_TYPE = "deepseek_tts_api"
MAX_TEXT_CHARS = 2000      # chars:单次合成文本硬上限，超了截断
DEFAULT_API_BASE = "https://api.deepseek.com"
DEFAULT_VOICE = "stella"
MAX_AUDIO_BYTES = 8 * 1024 * 1024       # 8MB：正常整段语音远小于此；超限按失败，不落盘
MAX_ERROR_BYTES = 4 * 1024              # 4KB：错误体只留头，避免把整页 HTML/JSON 读进内存
_WAV_TYPES = ("audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave")
_STAGE_PAREN_RE = re.compile(r"[（(]([^（）()\[\]\n]*)[）)]|\[([^\[\]\n]*)\]")
# 仅保护明显代码符号、snake_case 与 >=2 小写起头的 camelCase 标识符，避免放行 iPhone/App 等品牌词
_STAGE_CODE_RE = re.compile(
    r"[{}\[\]=<>/_;\\`\"']|\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b|\b[a-z]{2,}[A-Z][A-Za-z0-9]*\b"
)
_STAGE_CN_NUM_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百千万零〇两\d]+|[一二三四五六七八九十百千万零〇两]+|\d+)$"
)
_STAGE_NOTE_RE = re.compile(
    r"^(?:(?:含|不含)(?:税|运费|早餐|配送|服务费|安装)|免税|税后|税前|包邮|见附注|附注|备注|注[:：]|详见|示例|暂定|可选|必填|选填|单位[:：]|币种[:：]|"
    r"[\u4e00-\u9fff]{1,6}(?:省|市|区|县|镇|乡|街道|路|巷|弄|号楼|栋|单元|室))$|"
    r"^(?:见第|共\d|合计|总计|小计|折后|原价|现价|均价)"
)
_FENCE_CODE_RE = re.compile(r"```[\s\S]*?```")
_BARE_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_MD_TABLE_RE = re.compile(r"(?:^|\n)\|[^\n]+\|\s*\n\|\s*[-:| ]+\|")
_LAST_WAV_CLEAN_TS = 0.0


def _get_abnet():
    """获取同进程共享 abnet 模块（优先 sys.modules，否则使用包内同源 .abnet）。"""
    mod = sys.modules.get("abnet_shared")
    if mod is not None and hasattr(mod, "get_http_session"):
        return mod
    for name, m in list(sys.modules.items()):
        if m is not None and (name == "abnet" or name.endswith(".abnet")) and hasattr(m, "get_http_session"):
            return m
    return _pkg_abnet


# === 文本清洗与截断 ===
def _strip_stage_parens(text: str) -> str:
    """剥离代码块/裸链接与动作括号旁白，放行带品牌词的中文动作描写，保留换行停顿、序号与中文注释括号。"""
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
        if _STAGE_CN_NUM_RE.match(inner) or _STAGE_NOTE_RE.search(inner):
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
    for seps in (("。", "！", "？", "…", "\n"), ("，", "、", "；")):
        cut = max((head.rfind(ch) for ch in seps), default=-1)
        if cut >= min_cut:
            out = head[:cut + 1].strip()
            if out:
                return out
    return head.strip()


# === 音频校验与清理 ===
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


def _cleanup_old_wavs(temp_dir, max_age_s=WAV_TTL_SECONDS, max_files=100):
    """清理过期的临时合成 wav 与崩溃残留 .tmp 文件，按 mtime 保留最新 max_files 个，带 10 分钟节流"""
    global _LAST_WAV_CLEAN_TS
    now_mono = time.monotonic()
    if _LAST_WAV_CLEAN_TS and (now_mono - _LAST_WAV_CLEAN_TS) < 600.0:
        return
    _LAST_WAV_CLEAN_TS = now_mono
    fail_count = 0
    try:
        cutoff = time.time() - max(60.0, float(max_age_s))
        kept = []
        for fn in os.listdir(temp_dir):
            if not fn.startswith("deepseek_tts_api_") or not fn.endswith((".wav", ".tmp")):
                continue
            fp = os.path.join(temp_dir, fn)
            try:
                if not os.path.isfile(fp):
                    continue
                mtime = os.path.getmtime(fp)
                if mtime < cutoff:
                    os.unlink(fp)
                else:
                    kept.append((mtime, fp))
            except OSError:
                fail_count += 1
        if len(kept) > max_files:
            kept.sort(key=lambda item: item[0], reverse=True)
            for _, fp in kept[max_files:]:
                try:
                    os.unlink(fp)
                except OSError:
                    fail_count += 1
    except OSError:
        fail_count += 1
    if fail_count > 0:
        logger.warning("astr-tts wav_cleanup_failed count=%d dir=%s", fail_count, temp_dir)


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
    """委托共享 abnet._parse_retry_after 解析 Retry-After。"""
    abnet = _get_abnet()
    fn = getattr(abnet, "_parse_retry_after", None)
    if callable(fn):
        return fn(raw, default=default, cap=cap)
    return _pkg_abnet._parse_retry_after(raw, default=default, cap=cap)


_ERR_AUTH_BEARER_RE = re.compile(r"(?i)((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]+")
_ERR_SECRET_KV_RE = re.compile(
    r"(?i)([\"']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|authorization|set-cookie|cookie)[\"']?\s*[:=]\s*[\"']?)([^\"'\s&,;}]+)"
)
_ERR_SK_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}")


def _redact_error_detail(raw: bytes, secret: str = "", limit: int = 200) -> str:
    """脱敏 HTTP 错误响应体中的密钥/令牌/认证字段后再截断"""
    text = bytes(raw or b"").decode("utf-8", "replace").replace("\r", " ").replace("\n", " ")
    if secret:
        text = text.replace(secret, "***")
    text = _ERR_AUTH_BEARER_RE.sub(r"\1***", text)
    text = _ERR_SECRET_KV_RE.sub(r"\1***", text)
    text = _ERR_SK_KEY_RE.sub("sk-***", text)
    return text[:limit]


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


# === TTS适配器实现 ===
class ProviderDeepSeekTTS(TTSProvider):
    """DeepSeek TTS：POST /v1/tools/tts，整段返回 audio/wav。"""

    def __init__(self, provider_config: dict, provider_settings: dict) -> None:
        super().__init__(provider_config, provider_settings)
        self.api_key = resolve_key(provider_config.get("api_key", ""))
        self.api_base = str(provider_config.get("api_base") or DEFAULT_API_BASE).rstrip("/")
        if self.api_base.lower().endswith("/v1"):
            self.api_base = self.api_base[:-3]
        if not self.api_base.lower().startswith(("http://", "https://")):
            raise ValueError("astr-tts api_base 必须以 http:// 或 https:// 开头：%r" % self.api_base)
        self.voice_id = str(provider_config.get("voice_id") or DEFAULT_VOICE)
        try:
            _raw_t = provider_config.get("timeout")
            if isinstance(_raw_t, bool):
                raise ValueError("bool timeout")
            _t = float(_raw_t if _raw_t is not None else 18)
            if not math.isfinite(_t) or _t <= 0:
                raise ValueError("non-positive timeout")
            self.timeout = min(300.0, max(1.0, _t))
        except (TypeError, ValueError):
            logger.warning("astr-tts invalid_timeout raw=%r fallback=18.0", provider_config.get("timeout"))
            self.timeout = 18.0
        try:
            _raw_mc = provider_config.get("max_tts_chars")
            if _raw_mc is None or (isinstance(_raw_mc, str) and not _raw_mc.strip()):
                _raw_mc = _PLUGIN_MAX_TTS_CHARS
            if isinstance(_raw_mc, bool):
                raise ValueError("bool max_tts_chars")
            _mc = int(_raw_mc)
            self.max_tts_chars = max(40, min(MAX_TEXT_CHARS, _mc))
        except (TypeError, ValueError):
            self.max_tts_chars = _PLUGIN_MAX_TTS_CHARS
        if not self.api_key:
            logger.warning("astr-tts ev=key_missing provider=%s hint=api_key_empty_401", ADAPTER_TYPE)

    async def get_audio(self, text: str) -> str:
        raw_text = str(text or "").strip()
        if not raw_text:
            raise ValueError("DeepSeek TTS 空文本不合成")
        if "```" in raw_text or _MD_TABLE_RE.search(raw_text):
            logger.info("astr-tts skip=code_or_table len=%d", len(raw_text))
            return ""
        spoken = _soft_truncate_tts(
            _strip_stage_parens(raw_text),
            max_chars=self.max_tts_chars,
            hard_skip=max(self.max_tts_chars, SOFT_TRUNCATE_MAX_CHARS),
        )
        if not spoken or not any(ch.isalnum() for ch in spoken):
            logger.info("astr-tts skip=empty_or_over_limit raw_len=%d", len(raw_text))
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
        timeout = aiohttp.ClientTimeout(total=self.timeout, connect=min(5.0, self.timeout))
        _deadline = 0.0
        audio = b""
        # 复用 abnet 引用计数共享连接池(无 acquire 时回退 get_http_session，独立运行时回落局部 ClientSession)
        _abnet = _get_abnet()
        _get_sem = getattr(_abnet, "_get_semaphore", None) if _abnet is not None else None
        _sem = _get_sem() if callable(_get_sem) else None
        _brk_chk = getattr(_abnet, "_breaker_check", None) if _abnet is not None else None
        _brk_ok = getattr(_abnet, "_breaker_note_ok", None) if _abnet is not None else None
        _brk_fail = getattr(_abnet, "_breaker_note_fail", None) if _abnet is not None else None
        _brk_rel = getattr(_abnet, "_breaker_release_probe", None) if _abnet is not None else None
        _is_probe = False

        def _note_fail():
            if callable(_brk_fail):
                _brk_fail("deepseek_tts")

        _shared_sess = None
        _acquired = False
        if _abnet is not None:
            try:
                _acq = getattr(_abnet, "acquire_http_session", None)
                if callable(_acq):
                    _shared_sess = _acq()
                    _acquired = True
                else:
                    _shared_sess = _abnet.get_http_session()
            except Exception as exc:  # noqa: BLE001
                logger.warning("astr-tts acquire_session_failed err=%r fallback=local_session", exc)
                _shared_sess = None
                _acquired = False
        _settled = False
        try:
            try:
                for _attempt in range(2):
                    _retry_delay = None
                    if _attempt == 0:
                        _is_probe = _brk_chk("deepseek_tts") if callable(_brk_chk) else False
                        _deadline = time.monotonic() + self.timeout
                    _remain = _deadline - time.monotonic()
                    if _remain <= 0.1:
                        _note_fail()
                        _settled = True
                        raise asyncio.TimeoutError("DeepSeek TTS 总时间预算耗尽(%.1fs)" % self.timeout)
                    async with contextlib.AsyncExitStack() as _stack:
                        if _sem is not None:
                            await _stack.enter_async_context(_sem)
                        session = (
                            _shared_sess
                            if _shared_sess is not None
                            else await _stack.enter_async_context(aiohttp.ClientSession(timeout=timeout))
                        )
                        _remain = _deadline - time.monotonic()
                        if _remain <= 0.1:
                            _note_fail()
                            _settled = True
                            raise asyncio.TimeoutError("DeepSeek TTS 总时间预算耗尽(%.1fs)" % self.timeout)
                        _req_timeout = aiohttp.ClientTimeout(total=_remain, connect=min(5.0, _remain))
                        try:
                            async with session.post(
                                self.api_base + "/v1/tools/tts",
                                headers=headers,
                                json=body,
                                timeout=_req_timeout,
                            ) as resp:
                                if resp.status != 200:
                                    raw = await _read_bounded(resp.content, MAX_ERROR_BYTES)
                                    detail = _redact_error_detail(raw, secret=self.api_key, limit=200)
                                    logger.warning("astr-tts http_error status=%s detail=%s", resp.status, detail)
                                    if _attempt == 0 and (resp.status == 429 or resp.status >= 500):
                                        delay = 0.3
                                        if resp.status == 429:
                                            delay = _parse_retry_after((resp.headers or {}).get("Retry-After"))
                                        if (_deadline - time.monotonic()) > delay + 0.2:
                                            _retry_delay = delay
                                    if _retry_delay is None:
                                        if resp.status >= 500 or (resp.status == 429 and _is_probe):
                                            _note_fail()
                                            _settled = True
                                        elif _is_probe:
                                            # 4xx（非 429）说明上游已可达并正常应答，复位半开探针闭合熔断器
                                            if callable(_brk_ok):
                                                _brk_ok("deepseek_tts")
                                            _settled = True
                                        raise RuntimeError("DeepSeek TTS 失败(%s) HTTP %s"
                                                         % (http_hint(resp.status), resp.status))
                                else:
                                    ctype = str(resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                                    if ctype not in _WAV_TYPES:
                                        _note_fail()
                                        _settled = True
                                        raise RuntimeError("DeepSeek TTS 返回类型不是 WAV：Content-Type=%r" % ctype)
                                    try:
                                        declared = int(resp.headers.get("Content-Length") or 0)
                                    except (TypeError, ValueError):
                                        declared = 0
                                    if declared > MAX_AUDIO_BYTES:
                                        _note_fail()
                                        _settled = True
                                        raise RuntimeError("DeepSeek TTS 音频过大：Content-Length=%d > %d"
                                                         % (declared, MAX_AUDIO_BYTES))
                                    audio = await _read_bounded(resp.content, MAX_AUDIO_BYTES)
                        except (getattr(aiohttp, "ClientError", OSError), OSError, asyncio.TimeoutError):
                            if _attempt == 0 and (_deadline - time.monotonic()) > 0.5:
                                _retry_delay = 0.3
                            else:
                                _note_fail()
                                _settled = True
                                raise
                    if _retry_delay is not None:
                        await asyncio.sleep(_retry_delay)
                        continue
                    break
            finally:
                if _acquired and _abnet is not None:
                    _rel = getattr(_abnet, "release_http_session", None)
                    if callable(_rel):
                        try:
                            await _rel()
                        except Exception as exc:  # noqa: BLE001
                            logger.warning("astr-tts release_session_failed err=%r", exc)
            # 先完成响应校验与熔断结算，未结算（如取消/非预期异常）才在 outer finally 释放半开探针位
            if not audio:
                _note_fail()
                _settled = True
                raise RuntimeError("DeepSeek TTS 返回空音频")
            if len(audio) > MAX_AUDIO_BYTES:
                _note_fail()
                _settled = True
                raise RuntimeError("DeepSeek TTS 音频过大：> %d bytes" % MAX_AUDIO_BYTES)
            if not _wav_ok(audio):
                _note_fail()
                _settled = True
                raise RuntimeError("DeepSeek TTS 返回的不是 RIFF/WAVE")
            if callable(_brk_ok):
                _brk_ok("deepseek_tts")
            _settled = True
        finally:
            if _is_probe and not _settled and callable(_brk_rel):
                _brk_rel("deepseek_tts")
        temp_dir = get_astrbot_temp_path()
        path = os.path.join(temp_dir, "deepseek_tts_api_%s_%s.wav"
                            % (generate_timestamp_id(), uuid.uuid4().hex))
        await asyncio.to_thread(_write_wav_atomic, audio, path)
        logger.info("astr-tts synth_ok bytes=%d path=%s", len(audio), path)
        return path


# === 注册与插件入口 ===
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


# 单实例全局默认 max_tts_chars：AstrTTS 为单实例插件，启动时同步到此供 ProviderDeepSeekTTS 未显式配置时回落
_PLUGIN_MAX_TTS_CHARS = 220


class AstrTTS(star.Star):
    def __init__(self, context, config=None):
        global _PLUGIN_MAX_TTS_CHARS
        super().__init__(context, config)
        self.config = config
        if isinstance(config, dict):
            _raw_cfg_mc = config.get("max_tts_chars")
            if (
                _raw_cfg_mc is not None
                and not isinstance(_raw_cfg_mc, bool)
                and not (isinstance(_raw_cfg_mc, str) and not _raw_cfg_mc.strip())
            ):
                try:
                    _PLUGIN_MAX_TTS_CHARS = max(40, min(MAX_TEXT_CHARS, int(_raw_cfg_mc)))
                except (TypeError, ValueError):
                    pass
        ok = register_adapter()
        if ok:
            logger.info("astr-tts adapter type=%s ok=1", ADAPTER_TYPE)
        else:
            logger.error("astr-tts adapter type=%s ok=0（注册失败/类型冲突）", ADAPTER_TYPE)

    async def terminate(self) -> None:
        if _is_our_adapter(provider_cls_map.get(ADAPTER_TYPE)):
            provider_cls_map.pop(ADAPTER_TYPE, None)
        # astr-tts 仅借用进程级共享池(回退连接由 get_audio 的 AsyncExitStack 自行回收)，
        # 单独重载/卸载时不得关闭另 4 个插件共用的 abnet ClientSession。
