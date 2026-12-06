# test-f-tts.py —— F组 TTS 边界判据(2026-11-27)
# 做什么:离线验证空文本拒绝、Content-Type/RIFF 双核、超大音频/错误体限长、
#   唯一临时文件+os.replace、写盘失败不留成功 WAV、ADAPTER_TYPE 冲突核实际类、
#   以及 _strip_stage_parens 4项契约(保留换行/放行中文序号/迭代剥嵌套/剥空括号)。
# 入口:py -3 -X utf8 astr-tts/spec/test-f-tts.py
# 判据:退出 0；任一 FAIL 退出 1。无真实 DeepSeek TTS 入口，故不冒充真机。
# 变更:2026-12-02(Gemini 4 Neon): 补全 _strip_stage_parens 4项契约与 AstrTTS.config 用例
# 不许做:不发真实网络、不写现网目录；所有文件落 temp。
import asyncio
import glob
import importlib
import os
import sys
import tempfile
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
TMP = tempfile.mkdtemp(prefix="tts-f-")
AUDIO_DIR = os.path.join(TMP, "audio")
LOGS = []

FAILS = []


def check(name, ok, detail=""):
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name, ("：" + detail) if detail else ""))
    if not ok:
        FAILS.append(name)


class FakeContent:
    def __init__(self, data, chunk_limit=None):
        self.data = data
        self.pos = 0
        self.chunk_limit = chunk_limit

    async def read(self, n=-1):
        if n is None or n < 0:
            take = len(self.data) - self.pos
        else:
            take = n
        if self.chunk_limit is not None and self.chunk_limit > 0:
            take = min(take, self.chunk_limit)
        out = self.data[self.pos:self.pos + take]
        self.pos += len(out)
        return out


class FakeResp:
    def __init__(self, status, body=b"", headers=None, chunk_limit=None):
        self.status = status
        self.headers = dict(headers or {})
        self.content = FakeContent(body, chunk_limit=chunk_limit)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False


class FakePost:
    def __init__(self, resp):
        self.resp = resp

    async def __aenter__(self):
        return self.resp

    async def __aexit__(self, *a):
        return False


class FakeSession:
    def __init__(self, resp, posted=None):
        self.resp = resp
        self.posted = posted

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    def post(self, *a, **k):
        if self.posted is not None:
            self.posted.append((a, k))
        return FakePost(self.resp)


def _stub():
    aio = types.ModuleType("aiohttp")

    class ClientTimeout:
        def __init__(self, total=None):
            self.total = total

    aio.ClientTimeout = ClientTimeout
    sys.modules["aiohttp"] = aio

    ast = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    log = types.SimpleNamespace(
        info=lambda *a, **k: LOGS.append(("info", a)),
        warning=lambda *a, **k: LOGS.append(("warning", a)),
        error=lambda *a, **k: LOGS.append(("error", a)))
    api.logger = log
    star = types.ModuleType("astrbot.api.star")

    class Star:
        def __init__(self, *a, **k):
            pass

    star.Star = Star
    api.star = star
    ast.api = api

    core = types.ModuleType("astrbot.core")
    prov = types.ModuleType("astrbot.core.provider")
    ent = types.ModuleType("astrbot.core.provider.entities")

    class ProviderType:
        TEXT_TO_SPEECH = "tts"

    ent.ProviderType = ProviderType
    pr = types.ModuleType("astrbot.core.provider.provider")

    class TTSProvider:
        def __init__(self, provider_config, provider_settings):
            self.provider_config = provider_config
            self.provider_settings = provider_settings

    pr.TTSProvider = TTSProvider
    reg = types.ModuleType("astrbot.core.provider.register")
    provider_cls_map = {}

    def register_provider_adapter(type_, desc, provider_type=None):
        def deco(cls):
            provider_cls_map[type_] = cls
            return cls
        return deco

    reg.provider_cls_map = provider_cls_map
    reg.register_provider_adapter = register_provider_adapter
    utils = types.ModuleType("astrbot.core.utils")
    ap = types.ModuleType("astrbot.core.utils.astrbot_path")
    ap.get_astrbot_temp_path = lambda: AUDIO_DIR
    du = types.ModuleType("astrbot.core.utils.datetime_utils")
    _n = {"i": 0}

    def _ts():
        _n["i"] += 1
        return "T%d" % _n["i"]

    du.generate_timestamp_id = _ts
    sys.modules.update({
        "astrbot": ast, "astrbot.api": api, "astrbot.api.star": star,
        "astrbot.core": core, "astrbot.core.provider": prov,
        "astrbot.core.provider.entities": ent, "astrbot.core.provider.provider": pr,
        "astrbot.core.provider.register": reg,
        "astrbot.core.utils": utils, "astrbot.core.utils.astrbot_path": ap,
        "astrbot.core.utils.datetime_utils": du,
    })
    return aio, provider_cls_map


def load():
    aio, regmap = _stub()
    pkg = "tts_f_pkg"
    if pkg not in sys.modules:
        m = types.ModuleType(pkg)
        m.__path__ = [PLUG]
        sys.modules[pkg] = m
    tts = importlib.import_module(pkg + ".main")
    tts.aiohttp = aio
    return tts, regmap


def _wav(n=0):
    body = (b"\x00" * 32) + (b"Z" * n)
    return b"RIFF" + (36 + n).to_bytes(4, "little") + b"WAVE" + body


def _provider(tts):
    return tts.ProviderDeepSeekTTS(
        {"api_key": "test-key", "api_base": "http://stub", "timeout": 5}, {})


def _run(tts, body, status=200, headers=None, text="测试", chunk_limit=None, posted=None):
    resp = FakeResp(status, body, headers or {"Content-Type": "audio/wav"}, chunk_limit=chunk_limit)
    tts.aiohttp.ClientSession = lambda timeout=None: FakeSession(resp, posted=posted)
    return asyncio.run(_provider(tts).get_audio(text))


def main():
    os.makedirs(AUDIO_DIR, exist_ok=True)
    tts, regmap = load()
    print("[CASE] 空文本 / 类型 / WAV 头")
    before = set(glob.glob(os.path.join(AUDIO_DIR, "*.wav")))
    try:
        _run(tts, _wav(), text="   ")
        empty_ok = False
    except ValueError:
        empty_ok = True
    check("空文本拒绝且不落盘", empty_ok
          and set(glob.glob(os.path.join(AUDIO_DIR, "*.wav"))) == before)
    for name, body, headers, want in (
        ("非 WAV 体即使 Content-Type 正确也拒", b"not-a-wave", {"Content-Type": "audio/wav"},
         "RIFF/WAVE"),
        ("WAV 体但 Content-Type 不是音频也拒", _wav(), {"Content-Type": "application/json"},
         "Content-Type"),
    ):
        try:
            _run(tts, body, headers=headers)
            ok = False
            msg = ""
        except RuntimeError as e:
            ok = True
            msg = str(e)
        check(name, ok and want in msg, msg[:100])

    print("[CASE] 超大响应 / 错误体限长")
    old_a, old_e = tts.MAX_AUDIO_BYTES, tts.MAX_ERROR_BYTES
    try:
        tts.MAX_AUDIO_BYTES = 16
        try:
            _run(tts, _wav(10), headers={"Content-Type": "audio/wav"})
            big_ok = False
            big_msg = ""
        except RuntimeError as e:
            big_ok = True
            big_msg = str(e)
        check("音频超上限拒绝", big_ok and "音频过大" in big_msg, big_msg[:100])
        tts.MAX_ERROR_BYTES = 16
        try:
            _run(tts, b"E" * 200, status=500, headers={"Content-Type": "text/html"})
            err_ok = False
            err_msg = ""
        except RuntimeError as e:
            err_ok = True
            err_msg = str(e)
        check("错误体只读有界并标注截断",
              err_ok and "错误体已截断" in err_msg and len(err_msg) < 300, err_msg[:120])
    finally:
        tts.MAX_AUDIO_BYTES, tts.MAX_ERROR_BYTES = old_a, old_e

    print("[CASE] 成功写入：唯一临时文件 + os.replace")
    path = _run(tts, _wav(64), headers={"Content-Type": "audio/wav"})
    check("成功返回已存在 WAV", os.path.isfile(path) and open(path, "rb").read() == _wav(64))
    check("成功后不留 .tmp", glob.glob(path + ".*.tmp") == [] and
          glob.glob(os.path.join(AUDIO_DIR, "*.tmp")) == [])

    print("[CASE] 多 chunk 流式读取完整 WAV 与错误体截断")
    chunk_wav = _wav(257)
    path_c = _run(tts, chunk_wav, headers={"Content-Type": "audio/wav"}, chunk_limit=13)
    check("多 chunk 分片流式拼出完整 WAV",
          os.path.isfile(path_c) and open(path_c, "rb").read() == chunk_wav)

    print("[CASE] 动作括号剥离与 4 项契约（保留换行 / 中文序号 / 嵌套 / 空括号）")
    posted = []
    _run(tts, _wav(16), text="(轻声)主人，慢点[笑]", posted=posted)
    check("动作括号剥离后发纯台词",
          len(posted) == 1 and posted[0][1]["json"]["text"] == "主人，慢点", str(posted))
    posted.clear()
    empty_res = _run(tts, _wav(16), text="(只是笑)", posted=posted)
    check("纯动作括号剥完平滑返回空串且不发请求",
          empty_res == "" and posted == [], repr((empty_res, posted)))
    posted.clear()
    _run(tts, _wav(16), text="API(v2)正常", posted=posted)
    check("ASCII 代码特征括号原样保留",
          len(posted) == 1 and posted[0][1]["json"]["text"] == "API(v2)正常", str(posted))

    # 契约 1：保留多行中文间的 \n 停顿
    got_nl = tts._strip_stage_parens("第一行，别急。\n第二行，慢慢来。")
    check("契约1：保留多行中文间的换行符", got_nl == "第一行，别急。\n第二行，慢慢来。", repr(got_nl))
    got_nl2 = tts._strip_stage_parens("(轻声)第一行\n(低头)第二行")
    check("契约1：剥动作后仍保留行间换行符", got_nl2 == "第一行\n第二行", repr(got_nl2))

    # 契约 2：放行纯中文序号
    got_num = tts._strip_stage_parens("(一)先看这里\n（二）再看那里，(三)收尾")
    check("契约2：放行纯中文序号 (一)/（二）/(三)",
          got_num == "(一)先看这里\n（二）再看那里，(三)收尾", repr(got_num))

    # 契约 3：迭代剥除嵌套动作括号
    got_nest = tts._strip_stage_parens("(轻声(低头))你好")
    check("契约3：迭代剥除嵌套动作括号", got_nest == "你好", repr(got_nest))
    got_nest_only = tts._strip_stage_parens("(轻声(低头))")
    check("契约3：纯嵌套动作剥空返回空串", got_nest_only == "", repr(got_nest_only))

    # 契约 4：剥离空括号 () / （） / [] / (  )
    got_empty_b = tts._strip_stage_parens("你好()（）[](  )世界")
    check("契约4：剥离正文中各类空括号", got_empty_b == "你好世界", repr(got_empty_b))
    posted.clear()
    res_empty_b = _run(tts, _wav(16), text="()（）[](  )", posted=posted)
    check("契约4：纯空括号剥空返回空串且不发请求",
          res_empty_b == "" and posted == [], repr((res_empty_b, posted)))

    print("[CASE] 过期 .wav 与崩溃残留 .tmp 一并清理")
    old_wav = os.path.join(AUDIO_DIR, "deepseek_tts_api_old_1.wav")
    old_tmp = os.path.join(AUDIO_DIR, "deepseek_tts_api_old_2.wav.dead.tmp")
    for fp in (old_wav, old_tmp):
        with open(fp, "wb") as f:
            f.write(b"x")
        os.utime(fp, (1000, 1000))
    tts._cleanup_old_wavs(AUDIO_DIR, max_age_s=60)
    check("清理过期 .wav 与残留 .tmp",
          not os.path.exists(old_wav) and not os.path.exists(old_tmp))

    print("[CASE] 写盘中断：失败不留成功 WAV")
    final = os.path.join(AUDIO_DIR, "interrupted.wav")
    old_replace = tts.os.replace

    def _boom(src, dst):
        raise OSError("disk full")

    try:
        tts.os.replace = _boom
        try:
            tts._write_wav_atomic(_wav(), final)
            write_ok = False
            write_msg = ""
        except OSError as e:
            write_ok = True
            write_msg = str(e)
    finally:
        tts.os.replace = old_replace
    check("os.replace 失败抛错", write_ok and "disk full" in write_msg, write_msg)
    check("失败后无成功 WAV、无残留 .tmp",
          not os.path.exists(final) and glob.glob(os.path.join(AUDIO_DIR, "*.tmp")) == [])

    print("[CASE] ADAPTER_TYPE 冲突核实际类 & AstrTTS.config")
    regmap.clear()
    cfg_sentinel = {"k": 1}
    plugin = tts.AstrTTS(object(), config=cfg_sentinel)
    check("AstrTTS.__init__ 显式保存 self.config", plugin.config is cfg_sentinel)
    check("空表注册成功且映射到本类", regmap.get(tts.ADAPTER_TYPE) is tts.ProviderDeepSeekTTS)
    check("重复注册同类别判成功", tts.register_adapter() is True)
    regmap[tts.ADAPTER_TYPE] = types.SimpleNamespace(cls_type=tts.ProviderDeepSeekTTS)
    check("框架 ProviderMetaData(cls_type) 形态也认自己", tts.register_adapter() is True)

    class OtherTTS:
        pass

    regmap[tts.ADAPTER_TYPE] = OtherTTS
    LOGS.clear()
    ok2 = tts.register_adapter()
    check("被别的类占用 → 明确 False 且落 error 日志",
          ok2 is False and any(x[0] == "error" for x in LOGS), str(LOGS[-1:]))

    if FAILS:
        print("[FAIL] %d 项：%s" % (len(FAILS), "、".join(FAILS)))
        return 1
    print("[OK] TTS 边界判据全过（真机 DeepSeek TTS 未验）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
