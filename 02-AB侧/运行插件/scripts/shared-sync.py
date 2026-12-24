# shared-sync.py —— 五插件共享件的唯一同步入口(以 astr-core 为真源)
# 做什么：abshared.py/pluginlog.py/abnet.py 五件各存一份，本脚本只做一件事——比 sha256，或把 astr-core 的版本覆盖另四份
# 入口：py -3 -X utf8 scripts/shared-sync.py [--check|--write|--selftest]；默认 --check
# 判据：--check 五份 sha 全等 exit 0，不等打印差异表 exit 1；--write 后 --check 必须 exit 0；--selftest 造一对不等必须报红
# 踩过：五份各改一份是静默分叉——线上只加载一件，另四份的错要等切件才现形；故只许本脚本写，不许手改副本
import argparse
import hashlib
import os
import shutil
import sys
import tempfile
import time

# === 路径与摘要计算 ===
PLUGINS = ('astr-core', 'astr-memory', 'astr-pulse', 'astr-tools', 'astr-tts')
SHARED = ('abshared.py', 'pluginlog.py', 'abnet.py')
SOURCE = 'astr-core'


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fp:
        for chunk in iter(lambda: fp.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def collect(root):
    rows = []
    for name in SHARED:
        vals = {}
        for d in PLUGINS:
            p = os.path.join(root, d, name)
            vals[d] = sha256_of(p) if os.path.exists(p) else '(缺)'
        # 五份全缺(均 '(缺)')不得误判同源
        same = len(set(vals.values())) == 1 and '(缺)' not in vals.values()
        rows.append((name, vals, same))
    return rows


# === 校验与同步写入 ===
def do_check(root):
    rows = collect(root)
    bad = 0
    for name, vals, same in rows:
        print('%-14s %s  %s' % (name, ' '.join('%s=%s' % (k, v[:16]) for k, v in vals.items()), '同源' if same else '分叉'))
        bad += 0 if same else 1
    print('SHARED_SYNC: %d/%d 同源' % (len(rows) - bad, len(rows)))
    return 0 if bad == 0 else 1


def do_write(root):
    rows = collect(root)
    bad = 0
    for name, vals, same in rows:
        src = os.path.join(root, SOURCE, name)
        if not os.path.exists(src):
            print('MISSING 真源 %s' % src)
            bad += 1
            continue
        want = vals[SOURCE]
        for d in PLUGINS:
            if d == SOURCE:
                continue
            dst = os.path.join(root, d, name)
            if vals[d] == want:
                print('  %-12s %-16s SKIP 已相同' % (d, name))
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(prefix='.' + name + '.', suffix='.tmp', dir=os.path.dirname(dst))
            try:
                with os.fdopen(fd, 'wb') as wf:
                    with open(src, 'rb') as rf:
                        shutil.copyfileobj(rf, wf)
                    wf.flush()
                    os.fsync(wf.fileno())
                shutil.copymode(src, tmp_path)
                for _i in range(3):
                    try:
                        os.replace(tmp_path, dst)
                        break
                    except PermissionError:
                        if _i + 1 >= 3:
                            raise
                        time.sleep(0.05 * (_i + 1))
            except Exception:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
                raise
            print('  %-12s %-16s COPIED -> %s' % (d, name, sha256_of(dst)[:16]))
    return do_check(root) if bad == 0 else 1


# === 自检用例 ===
def do_selftest():
    tmp = tempfile.mkdtemp()
    src = os.path.join(tmp, SOURCE)
    os.makedirs(src)
    good = b'# shared\nVALUE = 1\n'
    for d in PLUGINS:
        p = os.path.join(tmp, d)
        os.makedirs(p, exist_ok=True)
        for name in SHARED:
            with open(os.path.join(p, name), 'wb') as fp:
                fp.write(good)
    # 造一对不等：让 astr-pulse 的 abshared 独一份
    with open(os.path.join(tmp, 'astr-pulse', 'abshared.py'), 'wb') as fp:
        fp.write(b'# shared\nVALUE = 2\n')
    red = do_check(tmp)
    fixed = do_write(tmp)
    after = do_check(tmp)
    tmp_empty = tempfile.mkdtemp()
    missing_red = do_check(tmp_empty)
    shutil.rmtree(tmp_empty, ignore_errors=True)
    ok = red == 1 and fixed == 0 and after == 0 and missing_red == 1
    print('SELFTEST: %s red=%d write=%d after=%d missing=%d' % (
        'RED_OK' if ok else 'SELFTEST_FAIL', red, fixed, after, missing_red))
    shutil.rmtree(tmp, ignore_errors=True)
    return 0 if ok else 1


# === 命令行入口 ===
def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    g = ap.add_mutually_exclusive_group()
    g.add_argument('--check', action='store_true')
    g.add_argument('--write', action='store_true')
    g.add_argument('--selftest', action='store_true')
    a = ap.parse_args(argv)
    if a.selftest:
        return do_selftest()
    if a.write:
        return do_write(a.root)
    return do_check(a.root)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
