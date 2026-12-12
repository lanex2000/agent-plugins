# pulse_memory.py —— MemoryPack 适配层(A-P2 + lazy 绑定，2026-10-30)
# 做什么:pulse 原来直接读 astr-memory/data/memory.md。改成只通过 MemoryPack 接口取数:
#   ①显式 bind；②未 bind 时**惰性试一次** `.abshared.get_memory_pack()`(注册表)，拿到就自动 bind；
#   用 _TRIED 标记保证只试一次(不每拍打注册表)；都拿不到就降级跳过，不再硬读文件
# 入口:bind(seed=…, near=…, write=…)/available()/seed_text()/near_lines()/write(group,
#   text)/_reset_for_test()
# 判据:桩一个带注册表的 abshared → available()=True、seed_text 取到值、注册表只被调 1 次；
#       注册表返回 None → available()=False、seed_text=""、near_lines=[]、不报错
# 变更:2026-10-30 新建(task-70 A-P2)；同日 task-76 补惰性自动 bind(get_memory_pack，_TRIED 只试一次)
# 踩过:_TRIED 只在未 bind 时置位，bind 过一次就不再打注册表；pack 方法缺失要当「不可用」返回空，不能抛
# 依赖:同包 abshared(只取 get_memory_pack，缺则视为无注册表)；不 import astr-memory(跨插件不互相 import)
# 被谁用:pulse_compose._memory_seed/._prior_corpus、pulse_store._write_memory
# 不许做:不自己拼 memory.md 路径、不写别插件目录；接口缺失不抛错
import threading

from .pulse_alert import note

_LOCK = threading.Lock()
_PACK = None
_TRIED = False
_SRC = None      # 取值来源：bind / abshared / None(T4：只认这两处，别处塞的包不认)
_GEN = None      # 取包时的注册表代际；代际变了就丢掉重取
_KEYS = ("seed", "near", "write")


def _from_obj(pack):
    """把注册表返回值规整成 {seed,near,write}：dict 或带同名属性的对象都收。"""
    src = pack if isinstance(pack, dict) else {k: getattr(pack, k, None) for k in _KEYS}
    return {k: v for k, v in src.items() if k in _KEYS and callable(v)}


def bind(**kw):
    """显式注入三个可选可调用：seed()->str、near()->list[str]、write(group,text)->bool。"""
    global _PACK, _SRC
    with _LOCK:
        _PACK = {k: v for k, v in (kw or {}).items() if k in _KEYS and callable(v)} or None
        _SRC = "bind" if _PACK else None
        return bool(_PACK)


def _gen():
    """注册表代际（abshared 每次 set/clear 都 +1）；没有该接口时返回 None。"""
    from . import abshared
    fn = getattr(abshared, "pack_generation", None)
    return int(fn()) if callable(fn) else None


def _try_lazy():
    """未 bind 时惰性试一次注册表；拿不到就记 _TRIED，之后不再试。"""
    global _PACK, _TRIED, _SRC, _GEN
    with _LOCK:
        if _SRC == "bind":
            return _PACK
        gen = _gen()
        if gen is not None and _GEN is not None and gen != _GEN:
            # 2026-11-27(MEMPACK2):注册表换过代——旧包作废;没包时也要允许重试,
            #   否则 memory 后加载/重载之后 pulse 永远拿不到新包
            _PACK = None
            _TRIED = False
            _SRC = None
        if _PACK or _TRIED:
            return _PACK
        _TRIED = True
        _GEN = gen
        try:
            from . import abshared  # 同包副本；memory 侧把注册表加进 abshared 后这里才能取到
            getter = getattr(abshared, "get_memory_pack", None)
            if not callable(getter):
                # A3(task-72):注册表接口缺失不再静默——留一条，便于判断"没包"还是"没接口"
                note("memory.pack", "registry_missing", err="get_memory_pack 不存在")
            else:
                pack = getter()
                if pack:
                    got = _from_obj(pack)
                    if got:
                        _PACK = got
                        _SRC = "abshared"
                        _GEN = gen
                    else:
                        note("memory.pack", "pack_empty", err="注册表返回的包无可用键")
                else:
                    note("memory.pack", "pack_none", err="注册表返回 None")
        except Exception as e:  # noqa: BLE001  # 注册表异常一律按"没有"，但必须留痕
            note("memory.pack", "register_failed", err="%s: %s" % (type(e).__name__, str(e)[:100]))
            _PACK = None
        return _PACK


def source():
    """取值来源断言（T4）：返回 bind／abshared／None，别处塞进来的包一律不认。"""
    _try_lazy()
    return _SRC


def _reset_for_test():
    """测试用：清掉缓存，让下一次调用重新试注册表。"""
    global _PACK, _TRIED, _SRC, _GEN
    with _LOCK:
        _PACK = None
        _TRIED = False
        _SRC = None
        _GEN = None


def available():
    return bool(_try_lazy())


def seed_text():
    pack = _try_lazy()
    if not pack or not pack.get("seed"):
        return ""
    try:
        return str(pack["seed"]() or "")
    except Exception as e:  # noqa: BLE001
        note("memory.seed", "pack_call_failed", err=str(e)[:80])
        return ""


def near_lines():
    pack = _try_lazy()
    if not pack or not pack.get("near"):
        return []
    try:
        return [str(x) for x in (pack["near"]() or []) if str(x).strip()]
    except Exception as e:  # noqa: BLE001
        note("memory.near", "pack_call_failed", err=str(e)[:80])
        return []


def write(group, text):
    pack = _try_lazy()
    if not pack or not pack.get("write"):
        return False
    try:
        return bool(pack["write"](str(group or ""), str(text or "")))
    except Exception as e:  # noqa: BLE001
        note("memory.write", "pack_call_failed", err=str(e)[:80])
        return False
