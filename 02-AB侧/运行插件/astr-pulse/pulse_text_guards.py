# pulse_text_guards.py —— pulse 文本层的判据闸门件:前情出处、亲近识别与括号收尾
# 做什么:前情核验(prior_markers_in/prior_corpus_set/prior_unsourced)、_is_warm、括号闭合与动作剥离
# 入口:prior_markers_in/prior_corpus_set/prior_unsourced/_is_warm/_scene_only_guard/_strip_lead_action
# 判据:python3 -m compileall -q astr-pulse 通过；前情核验与括号闭合守卫一致
# 变更:2026-12-02(Gemini 4 Neon): 彻底移除旧语料池/跨档混排词表依赖，切换导入至 pulse_rules，保留前情核验与括号闭合守卫
import re
from .pulse_gates import _debt_step  # noqa: F401
from .abshared import bigrams as _bigrams
from .pulse_rules import (
    PRIOR_EVIDENCE_BIGRAMS,
    PRIOR_MARKERS,
    PRIOR_STOP_BIGRAMS,
    _WARM_RE,
)

# === 动作与标点常量 ===
_ACT_PAIRS = {"(": ")", "（": "）", "[": "]", "【": "】"}
_ACT_CLOSERS = frozenset(_ACT_PAIRS.values())
_BRACKET_PERIOD_RE = re.compile(r"。\s*(?=[）)\]】」])")


# === 先验引用校验 ===
def _norm_prior_pronoun(text):
    """前情匹配前将「您」「主人」归一化为「你」。"""
    return str(text or "").replace("您", "你").replace("主人", "你")


def prior_markers_in(text):
    """这句命中了哪些前情词（保序去重）；空列表＝不指向前事，调用方据此不查语料。"""
    t = _norm_prior_pronoun(text)
    return [m for m in PRIOR_MARKERS if m in t]


def prior_corpus_set(text):
    """把 24h 语料折成二元组集合（与命中判定同一套 bigrams）。"""
    return set(_bigrams(str(text or "")))


def prior_unsourced(text, corpus_grams, need=None):
    """返回「带了前情词、但语料里找不到出处」的分句（空列表＝全都有出处）。"""
    t = _norm_prior_pronoun(text)
    if not prior_markers_in(t):
        return []
    need = PRIOR_EVIDENCE_BIGRAMS if need is None else int(need)
    out = []
    for clause in re.split(r"[。！？；.!?\n]+", t):
        clause = clause.strip()
        if not clause or not prior_markers_in(clause):
            continue
        body = clause
        for m in PRIOR_MARKERS:
            body = body.replace(m, " ")
        grams = [g for g in _bigrams(body) if len(g) == 2 and g not in PRIOR_STOP_BIGRAMS]
        got = sum(1 for g in grams if g in corpus_grams)
        if got < need:
            out.append(clause)
    return out


# === 暖意与括号整理 ===
def _is_warm(text: str) -> bool:
    """这条消息算不算「靠得近」——只认亲近字面。"""
    return bool(_WARM_RE.search(str(text or "")))


def _tidy_bracket_period(text):
    """紧贴任一右括号的「。」直接删去。"""
    return _BRACKET_PERIOD_RE.sub("", str(text or ""))


# === 场景与前置动作守卫 ===
def _scene_only_guard(text, kind="daily", act=None):
    """发前轻量守卫：整理右括号前句号并按栈式 LIFO 补全未闭合括号。返回 (新文本, 是否改写)。"""
    s0 = str(text or "").strip()
    if not s0:
        return s0, False
    s = _tidy_bracket_period(s0)
    stack = []
    for ch in s:
        if ch in _ACT_PAIRS:
            stack.append(_ACT_PAIRS[ch])
        elif ch in _ACT_CLOSERS:
            if stack and stack[-1] == ch:
                stack.pop()
            elif ch in stack:
                idx = len(stack) - 1 - stack[::-1].index(ch)
                del stack[idx:]
    if stack:
        s = s.rstrip("。") + "".join(reversed(stack))
    return s, (s != s0)


def _strip_lead_action(text):
    """剥掉开头的括号动作（按同种括号深度配对）。"""
    t = str(text or "").strip()
    while t and t[0] in _ACT_PAIRS:
        _op, _cl = t[0], _ACT_PAIRS[t[0]]
        _depth, _cut = 0, -1
        for _i, _ch in enumerate(t):
            if _ch == _op:
                _depth += 1
            elif _ch == _cl:
                _depth -= 1
                if _depth == 0:
                    _cut = _i
                    break
        if _cut < 0:
            break
        t = t[_cut + 1:].strip()
    return t
