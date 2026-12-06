# check-usage-keys.py —— 记忆计数键判据(G-126/G-127)
# 做什么：usage_counts.json 的键必须是 sha12、必须能在 memory.md 现存条目里找到落点，
#         且 usage_keys.json 要能把这些键对回正文前 60 字；孤儿键留在表里即判红
# 入口：py -3 -X utf8 scripts/check-usage-keys.py [--selftest]
# 判据：正常扫末行 USAGE_KEYS: OK 且退出 0；--selftest 造假键必须判红退出 1
# 变更：2026-12-02(Gemini 4 Neon) 校验前剥 [[公]] 前缀防误报红，缺 usage_counts.json 时优雅 SKIP 退出 0
# 踩过：归一化必须与 memory_store._squeeze_punct 逐字同源——本件会把那段正则读出来比对，
#       改了 store 没改这里会直接判红，别用「差不多」的字符集
import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
MEM = os.path.join(PLUG, "astr-memory", "data", "memory.md")
COUNTS = os.path.join(PLUG, "astr-memory", "data", "usage_counts.json")
KEYS = os.path.join(PLUG, "astr-memory", "data", "usage_keys.json")
STORE = os.path.join(PLUG, "astr-memory", "memory_const.py")
STORE_FALLBACK = os.path.join(PLUG, "astr-memory", "memory_store.py")

# 与 memory_store._squeeze_punct 同源；下方 source_pattern() 会比对，写歪会红
PATTERN = r"[\s，。、；：！？,.;:!?“”\"'（）()【】\[\]…—\-]+"
KEY_RE = re.compile(r"^[0-9a-f]{12}$")
root_override = None


def squeeze(s):
    return re.sub(PATTERN, "", str(s or "")).lower()


def key_of(body):
    import hashlib
    return hashlib.sha1(squeeze(body).encode("utf-8", "replace")).hexdigest()[:12]


def entry_map():
    out = {}
    if not os.path.exists(MEM):
        print('USEAGE_KEYS_SKIP 缺 %s(运行期数据不入副本)' % MEM)
        return out
    for line in io.open(MEM, encoding="utf-8").read().splitlines():
        s = line.strip()
        if s.startswith("- "):
            body = s[2:].strip()
            if body.startswith("[[公]]"):
                body = body[len("[[公]]"):].lstrip()
            if body:
                out[key_of(body)] = body
    return out


def source_pattern():
    """从 memory_const.py(Layer 0) 抠出 _PUNCT_RE 归一化正则，与本件 PATTERN 比对（单一真源防漂）"""
    if os.path.exists(STORE):
        src = io.open(STORE, encoding="utf-8").read()
        m = re.search(r'_PUNCT_RE\s*=\s*re\.compile\(r"((?:[^"\\]|\\.)*)"', src, re.S)
        if m:
            return m.group(1)
    src = io.open(STORE_FALLBACK, encoding="utf-8").read()
    m = re.search(r're\.sub\(r"((?:[^"\\]|\\.)*)"', src, re.S)
    return m.group(1) if m else None


def check(mem, counts, keys, pat_src):
    fails = []
    if pat_src != PATTERN:
        fails.append("归一化正则与 memory_store 不同源: %r != %r" % (pat_src, PATTERN))
    if not mem:
        fails.append("memory.md 条目为空，判据无从落点")
    for k in counts:
        if not KEY_RE.match(k):
            fails.append("键不是 sha12: %r" % k)
        elif k not in mem:
            fails.append("孤儿键（现存条目里找不到）: %s" % k)
        elif k not in keys:
            fails.append("usage_keys.json 缺映射: %s" % k)
    return fails


def main():
    if "--selftest" in sys.argv:
        mem = {key_of("大人叫十纱"): "大人叫十纱"}
        bad = {"喜欢下雨天待在家": 3}          # 旧长句键
        f = check(mem, bad, {}, PATTERN)
        print("SELFTEST_FAILS:", len(f))
        print("\n".join(f))
        print("USAGE_KEYS: %s" % ("OK" if not f else "RED"))
        return 1 if f else 0
    if not os.path.exists(MEM):
        print('USAGE_KEYS: SKIP 缺 %s(运行期数据不入副本)' % MEM)
        return 0
    if not os.path.exists(COUNTS):
        print('USAGE_KEYS: SKIP 缺 %s(运行期数据不入副本)' % COUNTS)
        return 0
    mem = entry_map()
    counts = json.loads(io.open(COUNTS, encoding="utf-8").read() or "{}")
    keys = json.loads(io.open(KEYS, encoding="utf-8").read() or "{}") if os.path.exists(KEYS) else {}
    fails = check(mem, counts, keys, source_pattern())
    print("条目 %d｜计数键 %d｜映射 %d" % (len(mem), len(counts), len(keys)))
    print("\n".join(fails) if fails else "无问题")
    print("USAGE_KEYS: %s" % ("OK" if not fails else "RED"))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())