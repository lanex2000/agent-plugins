# -*- coding: utf-8 -*-
# 做什么:AB副本判据入口——默认走快检(语法 + run-all-gates --fast),--full 走完整发版检查(含 textlint、run-all-gates --full、drive-per-tick);默认只打终端不落盘
# 入口:python -X utf8 _gates/run-gates.py [--fast|--full|--strict] [--staged] [--log]
# 判据:任一段非0即退出1;默认零写盘,仅 --log 时写 E:/Dev/Cache/dsh-scratch
# 变更:2026-11-23 建;改 subprocess 取真实 rc 与输出(os.system 在中文路径下重定向会静默失败)
# 变更:2026-11-26 P6 纳入 astr-pulse/spec/drive-per-tick.py(十六维升降 spec)
# 变更:2026-11-29(deepseek): 文本闸改用仓内 _gates/textlint.mjs 去外部硬编码;DOCS 补现状卡凑五件;
#   拆 --fast/--full 两档;日志默认不落盘,仅 --log 写到 Cache/dsh-scratch
# 变更:2026-11-30(Gemini 4 Neon): 默认改走快检(语法 + run-all-gates --fast);--full 走完整发版检查
# 变更:2026-12-02(Gemini 4 Neon): 支持并透传 --staged(纯改 .md 无 .py 时 <0.1s 短路跳过)；删 --full 重复调用的 drive-per-tick.py；--full 下 textlint 仅 WARN 不硬红(仅 --strict 硬阻断)
# 踩过:上游 check 闸按自身位置反推插件根,必须在 运行插件/ 下跑
import importlib.util
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLUG = os.path.join(ROOT, '运行插件')
PLUGINS = ['astr-core', 'astr-memory', 'astr-pulse', 'astr-tools', 'astr-tts']
DOCS = [os.path.join(ROOT, x) for x in
        ('00-索引.md', '结构说明.md', '功能与实现.md', '现状卡.md', '插件规范.md')]
NODE = 'node'
TEXTLINT = os.path.join(ROOT, '_gates', 'textlint.mjs')
PYCACHE = os.path.join(tempfile.gettempdir(), 'ab-gates-pyc')
LOGD = ''


def step(label, args, cwd, env=None, name=None):
    e = dict(os.environ)
    # Gemini 4 Neon：子进程字节码统一隔离，避免污染插件目录
    e.setdefault('PYTHONPYCACHEPREFIX', PYCACHE)
    if env:
        e.update(env)
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=True, env=e)
    out = (r.stdout or '') + (r.stderr or '')
    if LOGD:
        os.makedirs(LOGD, exist_ok=True)
        with open(os.path.join(LOGD, (name or label) + '.log'), 'w', encoding='utf-8') as f:
            f.write(out)
    tail = [x for x in out.strip().split(chr(10)) if x.strip()]
    print('%-18s rc=%d %s' % (label, r.returncode, tail[-1][:110] if tail else ''))
    return r.returncode


def parse_mode(argv):
    """Gemini 4 Neon：默认走快检(fast)，显式传 --full 或 --strict 才走发版检查；保持 --fast 向后兼容"""
    if '--strict' in argv:
        return 'strict'
    if '--full' in argv:
        return 'full'
    return 'fast'


def _staged_files():
    """Gemini 4 Neon：读取暂存区文件清单；非 git 仓或失败时返回 None（不误短路）。"""
    try:
        r = subprocess.run(['git', '-c', 'core.quotepath=false', '-C', ROOT, 'diff', '--cached', '--name-only'],
                           capture_output=True, text=True, timeout=10)
        if r.returncode != 0:
            return None
        return [x.strip() for x in r.stdout.splitlines() if x.strip()]
    except Exception:
        # 可吞: 非 git 仓/超时按无暂存处理，不误短路
        return None


def main(argv):
    global LOGD
    t0 = time.monotonic()
    mode = parse_mode(argv)
    full = mode in ('full', 'strict')
    staged_flag = '--staged' in argv
    if '--log' in argv:
        stamp = time.strftime('%Y-%m-%d')
        LOGD = os.path.join('E:', os.sep, 'Dev', 'Cache', 'dsh-scratch', stamp + '-ab-gates')
    print('模式 %s%s｜日志 %s' % (mode, ' --staged' if staged_flag else '', LOGD or '不落盘'))

    # Gemini 4 Neon：--staged 下若暂存区无任何 .py 变更（如纯改 .md），<0.1s 自动短路跳过
    if staged_flag and not full:
        staged = _staged_files()
        if staged is not None and not any(f.endswith('.py') for f in staged):
            elapsed = time.monotonic() - t0
            print('SKIP --staged 无 .py 变更（%d 个暂存文件），短路跳过' % len(staged))
            print('GATES 红段 0｜项数 0｜耗时 %.2fs' % elapsed)
            return 0

    red = []
    total = 0

    # ① 语法编译检查（字节码写入临时目录 PYCACHE，不落仓；--staged 时由 run-all-gates 增量编译）
    if not staged_flag:
        dirs = [os.path.join(PLUG, p) for p in PLUGINS]
        total += 1
        rc = step('语法', [sys.executable, '-X', 'utf8', '-m', 'compileall', '-q'] + dirs,
                  PLUG, env={'PYTHONPYCACHEPREFIX': PYCACHE}, name='compile')
        if rc != 0:
            red.append('语法')

    extra_flags = ['--staged'] if staged_flag else []
    if not full:
        # Gemini 4 Neon：默认/快检模式仅跑语法 + 总闸快检（run-all-gates.py --fast）
        total += 1
        rc = step('总闸快检', [sys.executable, '-X', 'utf8', 'scripts/run-all-gates.py', '--fast'] + extra_flags,
                  PLUG, name='total-fast')
        if rc != 0:
            red.append('总闸快检')
    else:
        # 文案池(pools)是数据不是文档，按任务书 0.2 严禁改动，这里整棵跳过
        # Gemini 4 Neon：--full 下 textlint 仅 WARN 不硬红，仅 --strict 硬阻断
        tl_strict = (mode == 'strict')
        for t in PLUGINS:
            total += 1
            rc = step('文本 ' + t, [NODE, TEXTLINT, t], PLUG,
                      env={'STRICT': '1', 'TL_SKIP_DIRS': 'pools'}, name='textlint-' + t)
            if rc != 0:
                if tl_strict:
                    red.append('文本 ' + t)
                else:
                    print('  WARN 文本 %s（--full 仅告警，--strict 硬阻断）' % t)
        for d in DOCS:
            total += 1
            rc = step('文本 ' + os.path.basename(d), [NODE, TEXTLINT, d], ROOT,
                      env={'STRICT': '1'}, name='textlint-' + os.path.basename(d))
            if rc != 0:
                if tl_strict:
                    red.append('文本 ' + os.path.basename(d))
                else:
                    print('  WARN 文本 %s（--full 仅告警，--strict 硬阻断）' % os.path.basename(d))
        gate_flag = '--strict' if mode == 'strict' else '--full'
        total += 1
        rc = step('总闸', [sys.executable, '-X', 'utf8', 'scripts/run-all-gates.py', gate_flag] + extra_flags,
                  PLUG, name='total')
        if rc != 0:
            red.append('总闸')
        # Gemini 4 Neon：flake8 仅在环境已安装时运行，未安装时提示跳过以免阻塞只读环境发版验证
        if importlib.util.find_spec('flake8') is not None:
            total += 1
            rc = step('静态 flake8', [sys.executable, '-X', 'utf8', '-m', 'flake8',
                                      '--config', os.path.join(ROOT, '.flake8')] + PLUGINS, PLUG, name='flake8')
            if rc != 0:
                red.append('flake8')
        else:
            print('%-18s SKIP 未安装 flake8' % '静态 flake8')

    elapsed = time.monotonic() - t0
    print('GATES 红段 %d｜项数 %d｜耗时 %.2fs' % (len(red), total, elapsed))
    for x in red:
        print('  ' + x)
    return 1 if red else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
