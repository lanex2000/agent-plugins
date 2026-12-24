# tools_files.py —— 本机文件检索(Everything ES 命令行，只读)
# 做什么:本机文件检索，走 Everything 命令行只读查询，私聊门禁+白名单根+敏感段过滤
# 入口:_es_path _run _filetime_to_dt _fmt_size find_files
# 判据:py -3 -m compileall -q astr-tools + 私聊可检索白名单目录
# 踩过:先按条数截断再过滤黑名单会把正常结果挤掉，需放大取回条数后再过滤截断
# 依赖:abshared(BJ_TZ)、tools_gates(safe_int)、pluginlog、asyncio/os/shutil/subprocess/json/datetime
# 被谁用:main.py(AstrToolsPlugin.find_files 委托到这里)
# 不许做:不删文件、不打开文件、不起 GUI、不改索引、不写库；只读查询
r"""本机文件检索：把 Everything 的 es.exe 包成一个只读工具。"""

import asyncio
import datetime
import json
import os
import re
import shutil
import subprocess

from astrbot.api.event import AstrMessageEvent

from .abshared import BJ_TZ
from .pluginlog import exc, warn
from .tools_gates import _is_master, _is_private, safe_int

# === 常量与路径候选 ===
ES_CANDIDATES = (
    r"D:\Everything\Everything ES.exe",
    r"C:\Program Files\Everything\es.exe",
    r"C:\Program Files (x86)\Everything\es.exe",
)

NUM_DEFAULT = 10
NUM_MAX = 100
TIMEOUT = 8.0
OUT_MAX = 6000
FILETIME_EPOCH = 116444736000000000


# === ES调用与格式转换 ===
def _es_path() -> str:
    """找 es.exe：环境变量 → 常见位置 → PATH。"""
    env = (os.environ.get("EVERYTHING_ES") or "").strip()
    if env and os.path.isfile(env):
        return env
    for p in ES_CANDIDATES:
        if os.path.isfile(p):
            return p
    return shutil.which("es.exe") or shutil.which("es") or ""


def _run(args, timeout: float = TIMEOUT) -> str:
    """跑一次 es，返回解码后的文本。不经 shell，参数走列表，避免注入。"""
    es = _es_path()
    if not es:
        raise FileNotFoundError("没找到 es.exe（Everything 命令行版）；可用 EVERYTHING_ES 指定路径")
    cp = subprocess.run(
        [es] + args,
        capture_output=True,
        timeout=timeout,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if cp.returncode != 0:
        err_raw = cp.stderr or b""
        err_txt = err_raw.decode("utf-8", "replace")[:200]
        raise RuntimeError("es.exe 退出码 %d：%s" % (cp.returncode, err_txt))
    raw = cp.stdout or b""
    # 优先识别 BOM(UTF-16LE/BE 与 UTF-8-SIG)，无 BOM 再按 utf-8/gbk 试
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16").lstrip("\ufeff")
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig")
    if len(raw) >= 4 and raw.count(b"\x00") >= max(2, len(raw) // 4):
        even0 = raw[0::2].count(0)
        odd0 = raw[1::2].count(0)
        enc16 = "utf-16-le" if odd0 >= even0 else "utf-16-be"
        try:
            return raw.decode(enc16).lstrip("\ufeff")
        except UnicodeDecodeError:
            pass
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            # 可吞:换下一个编码再试(es 在不同系统区域设置下输出编码不同)
            continue
    raise ValueError("es 输出既不是 UTF-8 也不是 GBK（%d 字节，前 32 字节=%r）；"
                     "请用 chcp 65001 起 Everything 或改本件解码顺序" % (len(raw), raw[:32]))


def _filetime_to_dt(v) -> str:
    """Everything 的 date_modified 是 FILETIME（1601 起的 100ns 计数）。"""
    try:
        n = int(v)
    except (TypeError, ValueError):
        # 可吞:Everything 缺时间字段就留空，不挡其它列
        return ""
    ts = (n - FILETIME_EPOCH) / 1e7
    try:
        # 显式传入 UTC+8 时区 BJ_TZ
        return datetime.datetime.fromtimestamp(ts, tz=BJ_TZ).strftime("%Y-%m-%d %H:%M")
    except (OverflowError, OSError, ValueError):
        # 可吞:时间戳超出可表示范围，列留空
        return ""


def _fmt_size(n) -> str:
    try:
        v = float(n)
    except (TypeError, ValueError):
        # 可吞:大小字段不是数就留空，不挡其它列
        return ""
    for unit in ("B", "KB", "MB", "GB"):
        if v < 1024 or unit == "GB":
            return f"{v:.0f} {unit}" if unit == "B" else f"{v:.1f} {unit}"
        v /= 1024
    return ""


# === 路径安全过滤 ===
_DENY_PARTS = frozenset({".ssh", ".gnupg", ".aws", "appdata", ".astrbot", ".dsh", "napcatqq", "snowluma", ".git"})


def _hits_deny(fp: str) -> bool:
    """结果级黑名单:路径任一段(含末级目录)命中敏感段，或文件名是.env/onebot11_/onebot_配置文件及其备份。"""
    parts = [seg.lower() for seg in os.path.normpath(fp).split(os.sep) if seg]
    if any(seg in _DENY_PARTS for seg in parts):
        return True
    name = parts[-1] if parts else ""
    return name == ".env" or (
        name.startswith(("onebot11_", "onebot_"))
        and (".json" in name or name.endswith((".yaml", ".yml", ".toml", ".conf", ".bak", ".old")))
    )


def _under(real_fp: str, real_root: str) -> bool:
    """realpath 之后再核一次包含关系;跨盘等 ValueError 一律当越界。"""
    try:
        return (os.path.commonpath([os.path.normcase(real_fp), os.path.normcase(real_root)])
                == os.path.normcase(real_root))
    except ValueError:
        return False


def _filter_rows(rows: list, real_p: str, fetch: int, limit: int):
    """在线程内先做纯内存黑名单过滤，再按需 realpath 越界校验，避免无谓 stat 阻塞。"""
    lines = []
    dropped = 0
    for r in rows[:fetch]:
        fp = r.get("filename") or ""
        if not fp or _hits_deny(os.path.normcase(os.path.abspath(fp))):
            dropped += 1
            continue
        real_fp = os.path.realpath(fp)
        if not _under(real_fp, real_p) or _hits_deny(real_fp):
            dropped += 1
            continue
        size = _fmt_size(r.get("size"))
        dt = _filetime_to_dt(r.get("date_modified"))
        tail = " · ".join(x for x in (size, dt) if x)
        lines.append(f"{fp}" + (f"  ({tail})" if tail else ""))
        if len(lines) >= limit:
            break
    return lines, dropped


# === 文件检索入口 ===
async def find_files(self, event: AstrMessageEvent, query: str, path: str = "",
                     max_results: int = NUM_DEFAULT, mode: str = "name",
                     dirs: str = "no", sort: str = "path",
                     newest_first: bool = False) -> str:
    """按名字或正则在本机找文件（Everything 索引，仅私聊、限白名单根）。"""
    if not _is_private(event):
        return "本机文件检索只在私聊里用"
    if (os.environ.get("AB_MASTER_ID") or "").strip() and not _is_master(event):
        return "本机文件检索仅限主人私聊使用"
    q = (query or "").strip()
    if not q:
        return "搜索词为空"

    n = safe_int(max_results, NUM_DEFAULT, lo=1, hi=NUM_MAX)
    _fetch = min(max(n * 2, 30), 100)
    args = ["-json", "-n", str(_fetch), "-size", "-dm"]

    m = (mode or "name").strip().lower()
    if m == "regex":
        # es.exe 只认紧跟 -regex 后的那个参数为表达式；必须先挂 -regex 与 q，之后再挂 /a-d、-path、-sort
        if q.startswith(("-", "/")):
            return "搜索词不能以 - 或 / 开头（防止命令行选项注入）"
        args += ["-regex", q]
    elif m == "path":
        args += ["-match-path"]

    d = (dirs or "no").strip().lower()
    if d == "only":
        args += ["/ad"]
    elif d == "both":
        args += []
    else:
        args += ["/a-d"]

    _raw_roots = (os.environ.get("AB_FIND_FILES_ROOTS") or "").strip()
    if _raw_roots:
        _roots = [r.strip() for r in _raw_roots.split(os.pathsep) if r.strip()]
    else:
        _roots = [r"E:\Dev", os.path.expanduser("~")]
    p = (path or "").strip() or _roots[0]
    if p.startswith(("-", "/")):
        return "检索路径不能以 - 或 / 开头"
    def _resolve_and_check():
        rp = os.path.realpath(p)
        allowed = any(_under(rp, os.path.realpath(_r)) for _r in _roots)
        return rp, allowed, _hits_deny(rp)

    _real_p, _allowed, _denied = await asyncio.to_thread(_resolve_and_check)
    if not _allowed:
        return "检索路径不在允许的根目录白名单内（可通过 AB_FIND_FILES_ROOTS 配置）"
    if _denied:
        return "检索路径命中敏感目录，已拒绝"
    args += ["-path", _real_p]

    s = (sort or "path").strip().lower()
    if s == "date":
        args += ["-sort", "date-modified-descending" if newest_first else "date-modified"]
    elif s == "size":
        args += ["-sort", "size-descending" if newest_first else "size"]
    else:
        args += ["-sort", "path"]

    if m != "regex":
        # 非正则按引号感知切词后逐 token 传 argv，空格=与才生效；逐 token 拦 - / 防注入
        tokens = [(x[1:-1] if len(x) >= 2 and x[0] == x[-1] and x[0] in "\"'" else x)
                  for x in re.findall(r'(?:[^\s"\']|"[^"]*"|\'[^\']*\')+', q)]
        tokens = [t for t in tokens if t]
        if not tokens:
            return "搜索词为空"
        if any(t.startswith(("-", "/")) for t in tokens):
            return "搜索词不能以 - 或 / 开头（防止命令行选项注入；排除词请用 !词）"
        args += tokens

    try:
        out = await asyncio.to_thread(_run, args)
    except FileNotFoundError as e:
        return str(e)
    except subprocess.TimeoutExpired:
        warn("tool", name="find_files", ok=0, err="timeout")
        return "检索超时，换个更具体的词再试"
    except Exception as e:  # noqa: BLE001
        exc("find_files", e)
        msg = re.sub(r"(?i)(api[_-]?key|token|secret|password)\s*[=:]\s*\S+", r"\1=***", str(e))
        return f"检索失败：{type(e).__name__}: {msg[:200]}"

    text = (out or "").strip()
    if not text:
        return "没找到"
    try:
        rows = json.loads(text)
    except json.JSONDecodeError:
        return text[:OUT_MAX] or "没找到"
    if not isinstance(rows, list):
        return text[:OUT_MAX] or "没找到"
    if not rows:
        return "没找到"

    lines, _dropped = await asyncio.to_thread(_filter_rows, rows, _real_p, _fetch, n)
    if not lines:
        if _dropped:
            # 用实际白名单首根 _roots[0] 动态生成提示(Gemini 4 Neon)
            return ("没找到可返回的条目：%d 条命中敏感或越界目录已丢弃；"
                    "换更具体的目录再试，例如 %s 下的子目录" % (_dropped, _roots[0]))
        return "没找到"
    body = "\n".join(lines)
    if len(body) > OUT_MAX:
        body = body[:OUT_MAX] + "\n……（截断）"
    _note = ("（另有 %d 条越界或命中敏感段已丢弃）" % _dropped) if _dropped else ""
    return f"共 {len(lines)} 条：{_note}\n{body}"
