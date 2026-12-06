# run-all-gates.py —— 仓内判据总闸：分层门禁（默认/fast 日常 3 秒快检，full 发版完整检，strict 含历史风格创可贴）
# 做什么：按分层串跑语法编译、shared-sync --check 与对应层级判据，逐行打 rc 与末行摘要；任一红 exit 1
# 入口：py -3 -X utf8 scripts/run-all-gates.py [--fast|--full|--strict] [--staged]；默认 --fast
# 判据：末行 GATES: red=N skip=K total=M ...；red=0 exit 0，否则 exit 1；新增闸必须登记进对应层级元组
# 变更：2026-11-04 task-32 建；2026-11-05 task-55/58 纳入文案池与探针；2026-11-30(Gemini 4 Neon) 分层瘦身为 fast/full/strict 三档并内置隔离目录 py_compile；2026-12-02(Gemini 4 Neon) vNext 退役旧语料池闸与 check-bind-names，接入三件 vNext 单测并显式统计 skip
# 踩过：不许为了让总表变绿去改各闸阈值——红项如实列出，总表只做汇总；py_compile 必须写进临时目录，严禁在仓内留 .pyc
import argparse
import os
import py_compile
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PY = sys.executable
TIMEOUT = 180

# Gemini 4 Neon：五包目录与语法编译跳过清单
PLUGINS = ('astr-core', 'astr-memory', 'astr-pulse', 'astr-tools', 'astr-tts')
PYCOMPILE_SKIP = {'__pycache__', '.git', 'data', 'node_modules', '_tmp'}

# Gemini 4 Neon：第一层（默认 / --fast）—— 日常快检：盯住五包核心行为与 vNext 回归
FAST_CHECKS = (
    '../astr-core/spec/test-core-vnext.py',
    '../astr-pulse/spec/test-pulse-vnext.py',
    '../astr-memory/spec/test-memory-vnext.py',
    '../astr-pulse/spec/test-s3.py',
    '../astr-pulse/spec/test-push-turn.py',
    '../astr-pulse/spec/test-send-bookkeeping.py',
    '../astr-tools/spec/test-f-send.py',
    '../astr-tts/spec/test-f-tts.py',
    'check-recall-id-parse.py',
    'check-memory-filters.py',
)

# Gemini 4 Neon：第二层（--full 追加）—— 驱动节拍核对 + 运行探针（旧语料池三闸已随 vNext 退役）
FULL_EXTRA_CHECKS = (
    '../astr-pulse/spec/drive-per-tick.py',
    '../astr-pulse/spec/beat-cases.py',
    '../astr-pulse/spec/memory-log-probe.py',
    '../astr-pulse/spec/now-probe.py',
)

# Gemini 4 Neon：第三层（--strict 追加）—— 风格/规范/防错检（check-bind-names 已随 astr-memory 消灭 bind() 退役）
STRICT_EXTRA_CHECKS = (
    'check-doc-header.py',
    'check-drive-dim.py',
    'check-empty-except.py',
    'check-defensive.py',
    'check-persona-lines.py',
    'check-usage-keys.py',
)

# 保留 CHECK_NAMES 总表供外部只读引用与兼容性检查
CHECK_NAMES = FAST_CHECKS + FULL_EXTRA_CHECKS + STRICT_EXTRA_CHECKS

# --staged 的粗映射：闸名 → 暂存路径里应出现的前缀(空元组＝任意 .py 都跑)
STAGED_MAP = {
    'check-empty-except.py': (),
    'check-doc-header.py': (),
    'check-usage-keys.py': ('astr-memory/',),
    'check-memory-filters.py': ('astr-memory/',),
    'check-drive-dim.py': ('astr-pulse/', 'astr-tools/'),
    'check-recall-id-parse.py': ('astr-tools/',),
    'check-persona-lines.py': ('astr-core/', 'astr-pulse/'),
    'check-defensive.py': (),
    '../astr-core/spec/test-core-vnext.py': ('astr-core/',),
    '../astr-pulse/spec/test-pulse-vnext.py': ('astr-pulse/',),
    '../astr-memory/spec/test-memory-vnext.py': ('astr-memory/',),
    '../astr-pulse/spec/test-push-turn.py': ('astr-core/', 'astr-pulse/', 'astr-memory/'),
    '../astr-pulse/spec/test-s3.py': ('astr-pulse/',),
    '../astr-pulse/spec/test-send-bookkeeping.py': ('astr-pulse/',),
    '../astr-pulse/spec/drive-per-tick.py': ('astr-pulse/',),
    '../astr-pulse/spec/beat-cases.py': ('astr-pulse/',),
    '../astr-pulse/spec/memory-log-probe.py': ('astr-pulse/', 'astr-memory/'),
    '../astr-pulse/spec/now-probe.py': ('astr-pulse/',),
    '../astr-tools/spec/test-f-send.py': ('astr-tools/', 'astr-core/'),
    '../astr-tts/spec/test-f-tts.py': ('astr-tts/',),
}


def staged_files():
    try:
        out = subprocess.run(['git', '-c', 'core.quotepath=false', '-C', ROOT, 'diff', '--cached', '--name-only'],
                             capture_output=True, text=True, timeout=30)
        return [x.strip() for x in out.stdout.splitlines() if x.strip()]
    except Exception as e:
        print('STAGED 读取失败：%s' % e)
        return []


def collect_plugin_py_files(staged=None):
    """Gemini 4 Neon：收集业务插件目录下的 .py 文件（支持 --staged 过滤）"""
    if staged is not None:
        files = []
        for s in staged:
            norm = s.replace('\\', '/')
            if norm.endswith('.py') and norm.startswith(tuple(p + '/' for p in PLUGINS)):
                full = os.path.join(ROOT, norm)
                if os.path.isfile(full):
                    files.append(full)
        return sorted(files)
    files = []
    for plug in PLUGINS:
        base = os.path.join(ROOT, plug)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in PYCOMPILE_SKIP)
            for fn in sorted(filenames):
                if fn.endswith('.py'):
                    files.append(os.path.join(dirpath, fn))
    return files


def run_py_compile(staged=None):
    """Gemini 4 Neon：使用 py_compile 将字节码输出到隔离临时目录，仓内零 .pyc 残留"""
    files = collect_plugin_py_files(staged=staged)
    if not files:
        return 0, 'OK 0 files'
    errors = []
    with tempfile.TemporaryDirectory(prefix='ab-pycompile-') as tmpdir:
        for idx, path in enumerate(files):
            cfile = os.path.join(tmpdir, '%04d.pyc' % idx)
            try:
                py_compile.compile(path, cfile=cfile, doraise=True)
            except py_compile.PyCompileError as e:
                rel = os.path.relpath(path, ROOT).replace('\\', '/')
                errors.append('%s: %s' % (rel, e.msg.splitlines()[0] if e.msg else str(e)))
    if errors:
        return 1, 'FAIL %d/%d (%s)' % (len(errors), len(files), errors[0])
    return 0, 'OK %d files (isolated)' % len(files)


def run(cmd):
    try:
        # Gemini 4 Neon：子进程关闭字节码落盘，避免测试脚本在仓内生成 __pycache__
        env = dict(os.environ)
        env['PYTHONDONTWRITEBYTECODE'] = '1'
        r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=TIMEOUT, env=env)
        tail = [x for x in (r.stdout or '').strip().splitlines() if x.strip()]
        if not tail and r.stderr:
            tail = [x for x in r.stderr.strip().splitlines() if x.strip()]
        return r.returncode, (tail[-1] if tail else '')
    except subprocess.TimeoutExpired:
        return 124, 'TIMEOUT %ds' % TIMEOUT
    except Exception as e:
        # 错误已并入返回值：总表该行会显示「启动失败：原因」，没有静默
        return 1, '启动失败：%s' % e


def select_checks(mode):
    """Gemini 4 Neon：按门禁层级返回应执行的 check 列表（fast ⊂ full ⊂ strict）"""
    if mode == 'strict':
        return FAST_CHECKS + FULL_EXTRA_CHECKS + STRICT_EXTRA_CHECKS
    if mode == 'full':
        return FAST_CHECKS + FULL_EXTRA_CHECKS
    return FAST_CHECKS


def main(argv):
    t0 = time.monotonic()
    ap = argparse.ArgumentParser(description='AB 插件仓内分层门禁总闸')
    tier = ap.add_mutually_exclusive_group()
    tier.add_argument('--fast', action='store_true', help='日常快检（默认）')
    tier.add_argument('--full', action='store_true', help='快检 + 节拍核对 + 探针')
    tier.add_argument('--strict', action='store_true', help='完整发版 + 风格/规范检')
    ap.add_argument('--staged', action='store_true', help='仅跑与 git 暂存区相关的闸')
    a = ap.parse_args(argv)

    mode = 'strict' if a.strict else ('full' if a.full else 'fast')
    staged = staged_files() if a.staged else None
    rows = []

    # ① 业务 .py 语法编译检查（py_compile 隔离目录不留 .pyc）
    rc, tail = run_py_compile(staged=staged)
    rows.append(('py_compile (isolated)', rc, tail))

    # ② shared-sync.py --check
    if not a.staged or any(s.endswith(('abshared.py', 'pluginlog.py')) for s in staged):
        rc, tail = run([PY, '-X', 'utf8', os.path.join(HERE, 'shared-sync.py'), '--check'])
        rows.append(('shared-sync.py --check', rc, tail))

    # ③ 按层级执行对应判据
    for name in select_checks(mode):
        if a.staged:
            need = STAGED_MAP.get(name, ())
            if need and not any(s.startswith(need) for s in staged):
                continue
        rc, tail = run([PY, '-X', 'utf8', os.path.join(HERE, name)])
        rows.append((name, rc, tail))

    elapsed = time.monotonic() - t0
    red = 0
    skipped = 0
    print('%-44s %-4s %s' % ('闸 [%s]' % mode, 'rc', '末行'))
    print('-' * 90)
    for name, rc, tail in rows:
        print('%-44s %-4d %s' % (name, rc, tail[:60]))
        if rc != 0:
            red += 1
        elif 'SKIP' in tail:
            skipped += 1
    print('-' * 90)
    print('GATES: red=%d skip=%d total=%d mode=%s elapsed=%.2fs' % (red, skipped, len(rows), mode, elapsed))
    return 1 if red else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))