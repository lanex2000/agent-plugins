# memory-log-probe.py —— A3 判据:注册失败必须留痕
# 做什么:把 abshared.get_memory_pack 换成必抛异常，跑 pulse_memory._try_lazy()，日志里必须出现 register_failed
# 入口:py -3 -X utf8 astr-pulse/spec/memory-log-probe.py [--log-root <dir>]
# 判据:日志出现 memory.pack/register_failed 才 rc=0
import argparse
import tempfile
import importlib.util
import os
import shutil
import sys
import types

PLUG = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--log-root', default='')
    a = ap.parse_args()
    _auto_tmp = not a.log_root
    if _auto_tmp:
        a.log_root = tempfile.mkdtemp(prefix='ab-memlog-probe-')
    else:
        shutil.rmtree(a.log_root, ignore_errors=True)
    os.makedirs(a.log_root, exist_ok=True)
    os.environ['AB_PLUGIN_LOG_ROOT'] = a.log_root
    ab = types.ModuleType('astrbot')
    api = types.ModuleType('astrbot.api')

    class _L:
        def __getattr__(self, n):
            return lambda *x, **k: None
    api.logger = _L()
    ab.api = api
    sys.modules.update({'astrbot': ab, 'astrbot.api': api})
    pkg = types.ModuleType('a3pkg')
    pkg.__path__ = [PLUG]
    sys.modules['a3pkg'] = pkg

    def load(name):
        full = 'a3pkg.' + name
        if full in sys.modules:
            return sys.modules[full]
        s = importlib.util.spec_from_file_location(full, os.path.join(PLUG, name + '.py'))
        m = importlib.util.module_from_spec(s)
        sys.modules[full] = m
        s.loader.exec_module(m)
        return m
    load('pulse_alert')
    sh = load('abshared')
    mem = load('pulse_memory')

    def boom():
        raise RuntimeError('A3 人为注册失败')
    sh.get_memory_pack = boom
    mem._reset_for_test()
    mem._try_lazy()
    lines = []
    for fn in os.listdir(a.log_root):
        with open(os.path.join(a.log_root, fn), encoding='utf-8') as fh:
            lines += fh.read().splitlines()
    hit = [l for l in lines if 'register_failed' in l and 'memory.pack' in l]
    for l in hit[:2]:
        print('LOG', l)
    print('VERDICT', 'PASS' if hit else 'FAIL')
    return 0 if hit else 1


if __name__ == '__main__':
    sys.exit(main())
