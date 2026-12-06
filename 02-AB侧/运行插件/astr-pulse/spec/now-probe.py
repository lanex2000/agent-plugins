# now-probe.py —— N2 四份时钟对拍:text/arbiter/tick/watch 在假钟下必须同值
# 做什么:给 pulse_text._now 与 pulse_watch._NOW_OVERRIDE 都打假钟，逐个取四份 _now()，四值相等且等于假钟才 PASS
# 入口:py -3 -X utf8 astr-pulse/spec/now-probe.py
# 判据:四份全 SAME rc=0；watch 没跟假钟即 rc=1
# 不许做:不改源码、不打网络
import datetime
import importlib.util
import os
import sys
import types

PLUG = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _stub():
    ab = types.ModuleType('astrbot')
    api = types.ModuleType('astrbot.api')

    class _L:
        def __getattr__(self, n):
            return lambda *a, **k: None
    api.logger = _L()
    ab.api = api
    sys.modules.update({'astrbot': ab, 'astrbot.api': api})


def _load(pkg, name):
    full = pkg + '.' + name
    if full in sys.modules:
        return sys.modules[full]
    s = importlib.util.spec_from_file_location(full, os.path.join(PLUG, name + '.py'))
    m = importlib.util.module_from_spec(s)
    sys.modules[full] = m
    s.loader.exec_module(m)
    return m


def main():
    _stub()
    pkg = types.ModuleType('nowpkg')
    pkg.__path__ = [PLUG]
    sys.modules['nowpkg'] = pkg
    txt = _load('nowpkg', 'pulse_text')
    arb = _load('nowpkg', 'pulse_arbiter')
    tick = _load('nowpkg', 'pulse_tick')
    watch = _load('nowpkg', 'pulse_watch')
    fake = datetime.datetime(2026, 1, 1, 12, 0, 0, tzinfo=txt.TZ)
    txt._now = lambda: fake
    watch._NOW_OVERRIDE = lambda: fake
    rows = [('text', txt._now()), ('arbiter', arb._now()), ('tick', tick._now()), ('watch', watch._now())]
    ok = True
    for name, v in rows:
        same = v == fake
        ok = ok and same
        print('%-8s %s %s' % (name, v, 'SAME' if same else 'DIFF'))
    print('VERDICT', 'PASS' if ok else 'FAIL')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
