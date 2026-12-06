#!/usr/bin/env python3
# spec/drive-per-tick.py -- P6 十六维升降速率 spec(只读；不改任何参数)
#
# 做什么:从现盘 pulse_tick.DRIVE_TABLE 逐维导出「事件→每基准拍(300秒)升降量」;
#         回落列按 DEFAULTS.base/decay 与 INERTIA_KEEP 算「从100分起第一拍回归量」。
# 入口:python -X utf8 spec/drive-per-tick.py            # 对照 spec/drive-per-tick.cases.json,一致rc=0
#       python -X utf8 spec/drive-per-tick.py --emit   # 打印当前读数JSON(不写盘)
#       python -X utf8 spec/drive-per-tick.py --update # 显式刷新用例表(只在口径有意变更时用)
#       P6_DRIVE_CASES=<path> 可换成另一份用例表(红态演示用)
# 判据:rc=0 且输出16行;任一行与用例表不等 rc=1;用例表由本脚本 compute() 同源生成
# 边界:只读现盘表与常量,不写库、不联网、不调参;astrbot 依赖一律stub
import argparse
import importlib
import json
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
DEFAULT_CASES = os.path.join(HERE, 'drive-per-tick.cases.json')
TICK_SECONDS = 300.0


def _stub_astrbot():
    noop = lambda *a, **k: None
    ast = types.ModuleType('astrbot')
    api = types.ModuleType('astrbot.api')
    api.logger = types.SimpleNamespace(info=noop, warning=noop, error=noop, debug=noop)
    ev = types.ModuleType('astrbot.api.event')

    class MessageChain:
        def __init__(self, chain=None):
            self.chain = list(chain or [])

    ev.MessageChain = MessageChain
    comp = types.ModuleType('astrbot.api.message_components')

    class Plain:
        type = 'plain'

        def __init__(self, text=''):
            self.text = text

    comp.Plain = Plain
    ast.api = api
    api.event = ev
    api.message_components = comp
    sys.modules.update({'astrbot': ast, 'astrbot.api': api,
                        'astrbot.api.event': ev, 'astrbot.api.message_components': comp})


def load_tick():
    _stub_astrbot()
    pkg = types.ModuleType('p6_drive_pkg')
    pkg.__path__ = [PLUG]
    sys.modules['p6_drive_pkg'] = pkg
    plog = types.ModuleType('p6_drive_pkg.pluginlog')
    noop = lambda *a, **k: None
    plog.exc = plog.info = plog.warn = plog.error = noop
    sys.modules['p6_drive_pkg.pluginlog'] = plog
    return importlib.import_module('p6_drive_pkg.pulse_tick')


def _ctx(when, quiet):
    return {'units_eff': 1.0, 'dt': 1.0 / 12.0, 'dt_eff': 1.0 / 12.0,
            'tide': 1.0, 'boost_mul': 1.0, 'quiet': quiet, 'q_fat': quiet,
            'night': True, 'gave': True, 'hour': 22, 'slot': 0, 'sub': 1}


def _snap(when, defaults):
    snap = {k: float(v['base']) for k, v in defaults.items()}
    if when == 'attach_gt94':
        snap['attachment'] = 95.0
    elif when == 'missing_gt94':
        snap['missing'] = 95.0
    elif when == 'stress_ge55':
        snap['stress'] = 55.0
    elif when == 'joy_pen':
        snap['stress'] = 60.0
        snap['joy'] = snap['joy'] + 1.0
    elif when == 'joy_ge75':
        snap['joy'] = 75.0
    elif when == 'glow_ge40':
        snap['afterglow'] = 40.0
    elif when == 'attach_ge65_night':
        snap['attachment'] = 65.0
    elif when == 'close_ge55':
        snap['closeness'] = 55.0
    elif when == 'fatigue_ge50_here':
        snap['fatigue'] = 45.0
    elif when == 'fatigue_ge60':
        snap['fatigue'] = 60.0
    elif when == 'boredom_ge88':
        snap['boredom'] = 88.0
    elif when == 'boredom_lt88':
        snap['boredom'] = 50.0
    elif when == 'boredom_ge70':
        snap['boredom'] = 75.0
    elif when == 'boredom_gt40':
        snap['boredom'] = 41.0
    return snap


def _quiet_for(when):
    if when == 'quiet_ge2':
        return 2.0
    if when == 'quiet_ge3':
        return 3.0
    if when == 'quiet_ge6':
        return 6.0
    if when == 'fatigue_ge50_here':
        return 3.0
    return 6.0


def compute():
    tick = load_tick()
    defaults = tick.DEFAULTS
    keep = float(tick.INERTIA_KEEP)
    rows = {}
    for dim, row in tick.DRIVE_TABLE.items():
        base = float(row['base'])
        decay = row['decay']
        drop = 0.0
        if decay is not None:
            drop = (base - 100.0) * (1.0 - (1.0 - float(decay)) ** 1.0) * (1.0 - keep)
        events = []
        for src in row['sources']:
            when = src['when']
            quiet = _quiet_for(when)
            snap = _snap(when, defaults)
            ctx = _ctx(when, quiet)
            delta = tick._src_delta(src, snap, ctx)
            events.append({'when': when, 'scale': src['scale'],
                           'unit': src['unit'], 'per_tick': round(delta, 4)})
        rows[dim] = {'base': round(base, 4),
                     'decay_drop_per_tick': round(drop, 4),
                     'events': events}
    return {'tick_seconds': 300.0,
            'ref': 'quiet阈值事件取触发值;always取quiet=6h;q_fat=quiet;tide=1(22点);night=True;gave=True;boost=0;其余维度取DEFAULTS基线',
            'rows': rows}


def render(table):
    print('十六维升降表(每拍=%d秒;参考态见spec)' % int(table['tick_seconds']))
    for dim in sorted(table['rows']):
        row = table['rows'][dim]
        parts = []
        for ev in row['events']:
            scale = ('×' + ev['scale']) if ev['scale'] else ''
            parts.append('%s%s:%+.4f' % (ev['when'], scale, ev['per_tick']))
        if not parts:
            parts.append('无tick源(靠touch/beat/aftermath)')
        print('%-12s base=%-8.4f 回落(100起)=%+.4f 事件: %s'
              % (dim, row['base'], row['decay_drop_per_tick'], '；'.join(parts)))


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument('--emit', action='store_true')
    ap.add_argument('--update', action='store_true')
    a = ap.parse_args(argv)
    got = compute()
    if a.emit:
        print(json.dumps(got, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    path = os.environ.get('P6_DRIVE_CASES') or DEFAULT_CASES
    if a.update:
        with open(DEFAULT_CASES, 'w', encoding='utf-8') as f:
            f.write(json.dumps(got, ensure_ascii=False, indent=2, sort_keys=True) + '\n')
        print('已写用例表：' + DEFAULT_CASES)
        return 0
    try:
        with open(path, 'r', encoding='utf-8') as f:
            want = json.load(f)
    except OSError as e:
        print('读不到用例表：%s（%s）' % (path, e))
        return 1
    if got != want:
        print('用例表不一致(红)：%s' % path)
        for dim in sorted(set(got['rows']) | set(want.get('rows') or {})):
            if got['rows'].get(dim) != (want.get('rows') or {}).get(dim):
                print('  差异维度：%s' % dim)
        return 1
    render(got)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
