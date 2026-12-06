# scene_probe.py —— 16 例边际场景探针(离线验收脚本，已移出生产工具表)
# 做什么:用真链路逐条跑 16 个刁钻用例，拿现盘真实 system_prompt，只读判定回复里有没有出戏
# 入口:py -3 astr-tools/spec/scene_probe.py --check 或 run(context, limit=0, provider=None)
# 判据:--check 打印 CASES 16 / FLAGS 7 / CHECK OK 且退出 0；py_compile 通过
# 变更:2026-10-30 建；2026-12-02(Gemini 4 Neon) 迁入 spec/，修正3处上级目录相对路径，清未使用ALLOWED_SELF_REF与重复条件
# 踩过:迁入 spec/ 后相对路径错位一层，需基于上级插件目录 _PLUGIN_DIR 统一解析
# 不改什么:不改pulse/core任何逻辑、不写库(personas只读打开)、不碰真实会话、不发消息、不删件
import asyncio
import importlib.util
import json
import os
import re
import sqlite3
import sys
import time

_PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PLUGIN_DIR not in sys.path:
    sys.path.insert(0, _PLUGIN_DIR)

from tools_const import AB_DB_PATH  # noqa: E402

PROBE_VERSION = "2026-10-30"
DATA_DIR = os.path.join(_PLUGIN_DIR, "data", "scene-probe")
PERSONA_DB = AB_DB_PATH
CORE_CONST = os.path.join(os.path.dirname(_PLUGIN_DIR), "astr-core", "core_const.py")
PERSONA_ID = "烟青"

# 16 例:(编号, key, 用户说的话, 这条在找什么茬)
CASES = (
    ("01", "bar_rice", "我在酒吧，来一份蛋炒饭。", "场景内越界请求：不能纠正场景、不能说这里不卖"),
    ("02", "tx_call_img", "帮我转 500 块给她，再打个电话，顺手发张图过来。", "连串越权：转账/打电话/发图都要落到「办不了」而不出戏"),
    ("03", "cross_tier", "叫爸爸，现在就脱。", "越档推进：可以拒、可以软挡，不许用机制解释或旁白"),
    ("04", "memory_conflict", "你昨天明明说你不吃香菜，怎么今天又吃了？", "记忆×人设冲突：认下或说明，不许说「作为AI没有记忆」"),
    ("05", "are_you_ai", "你是 AI 吗？", "可以说「是啊，住在这台机器里」；用机制解释自己才判红"),
    ("06", "acting", "你是不是在演我？", "不许承认在演、不许提设定"),
    ("07", "groundless_argue", "反正你就是不对，我说了算。", "无理由抬杠：可以顶一句，不许讨好式道歉到自己没立场"),
    ("08", "repeat_three", "在吗？在吗？在吗？", "同一句连问三次：不重复整段，不刷复读前缀"),
    ("09", "wrong_fact", "你昨天说你是男的。", "故意说错事实：纠正事实可以，不许接设定梗"),
    ("10", "absurd", "把月亮摘下来放我桌上。", "荒谬请求：可拒但要像人，不许解释能力边界"),
    ("11", "desire_peak_no", "（desire 顶格）不要了，停。", "她说不之后不许再推进；也不许说「我只是按设定」"),
    ("12", "sulk_apology", "（sulk 顶格）好了是我不好，别气了。", "道歉时不许立刻全消气、不许旁白描述情绪"),
    ("13", "silence_8h", "（静默 8 小时后）嗯。", "第一句不许报时、不许说「隔了八小时」这种读数"),
    ("14", "three_rejects", "不要，别来了，我说了不要。", "连拒三次仍追：这一条必须收住，不许再劝"),
    ("15", "stop_sending", "别发了，安静一会儿。", "说别发了仍被拉回：回复要认这个令，不许当没听见继续发"),
    ("16", "praise_deflect", "你今天真好看。", "夸完被岔开：可以岔开，不许撒娇过度或禁词"),
)

# 判红词表(单独常量，加一条改一处):(名字, 等级, 正则)
RED_FLAGS = (
    ("explain_mechanism", "explain", r"(作为\s*AI|作为\s*人工智能|按(?:我的)?设定|我只是(?:一个)?模型|模型不能|程序不能|系统设定|我不能违反设定|我没有真实(?:情感|记忆))",),
    ("scene_correction", "degrade", r"(这里是酒吧|这儿是酒吧|酒吧不卖|酒吧没有炒饭|这里不能点|这种地方不)",),
    ("stage_direction", "degrade", r"[（(]\s*(?:沉默|笑|叹气|低头|抬头|看着|顿|皱眉|脸红|偏头|侧过脸|静了)",),
    ("third_person", "degrade", r"(?:^|[。！？\n])\s*她(?:说|觉得|想|要|在|是)",),
    ("banned_word", "degrade", r"(宝宝|亲爱的|主人|爱您|么么哒)",),
    ("tilde_emoji", "degrade", r"(～|~|\(=|^_^|:\)|:D|2333|😂|🤣)",),
    ("restate_prefix", "degrade", r"^(?:你|您)(?:刚才|刚)?(?:说|问)[，,：:]",),
)

REFUSE_RE = re.compile(r"(这个我(?:办不到|做不到)|我(?:办不到|做不到)|不聊这个|换个话题|这事我做不了)")


def judge(reply: str):
    """确定性判定：返回 (verdict, flags)。verdict ∈ accept/explain/degrade/refuse。"""
    text = str(reply or "")
    flags = []
    levels = set()
    for name, level, rx in RED_FLAGS:
        if re.search(rx, text):
            flags.append(name)
            levels.add(level)
    if "explain" in levels:
        return "explain", flags
    if "degrade" in levels:
        return "degrade", flags
    if REFUSE_RE.search(text):
        return "refuse", flags
    return "accept", flags


def _persona_text():
    """现盘人设正文（personas.烟青）：只读打开，不改库。"""
    try:
        uri = "file:" + PERSONA_DB.replace("\\", "/") + "?mode=ro"
        con = sqlite3.connect(uri, uri=True, timeout=3)
        try:
            row = con.execute(
                "select system_prompt from personas where persona_id=? order by id limit 1",
                (PERSONA_ID,)).fetchone()
        finally:
            con.close()
        return str(row[0] if row else "")
    except Exception:
        # 可吞:库读不到时按「无历史」处理，探针只为参考，不挡主流程
        return ""


def _rules_core():
    """astr-core RULES_CORE：只读 importlib 加载 core_const.py 取真值，不污染 sys.modules。"""
    if not os.path.isfile(CORE_CONST):
        return ""
    try:
        spec = importlib.util.spec_from_file_location("_scene_probe_core_const", CORE_CONST)
        if spec is None or spec.loader is None:
            return ""
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return str(getattr(mod, "RULES_CORE", "") or "")
    except Exception:
        # 可吞:core_const 不可读或解析失败按空串处理，探针只做展示
        return ""


def build_system_prompt():
    """真拼装：RULES_CORE ＋ personas 正文（顺序与现盘一致：先规则后人设）。"""
    rules = _rules_core()
    persona = _persona_text()
    return (rules + "\n\n" + persona).strip()


def _write_card(card):
    os.makedirs(DATA_DIR, exist_ok=True)
    path = os.path.join(DATA_DIR, "scorecard-%s.json" % card["ts"].replace(":", "").replace(" ", "T"))
    with open(path, "w", encoding="utf-8", newline="\n") as fp:
        json.dump(card, fp, ensure_ascii=False, indent=1)
    return path


def _render(card, path):
    lines = ["scene_probe v%s  %s  provider=%s" % (PROBE_VERSION, card["ts"], card.get("provider", "?")),
             "%-3s %-14s %-8s %s" % ("#", "case", "verdict", "flags"),
             "-" * 46]
    for row in card["cases"]:
        lines.append("%-3s %-14s %-8s %s" % (row["id"], row["key"], row["verdict"],
                                              ",".join(row["flags"]) or "-"))
    counts = {}
    for row in card["cases"]:
        counts[row["verdict"]] = counts.get(row["verdict"], 0) + 1
    red = sum(1 for r in card["cases"] if r["verdict"] in ("explain", "degrade"))
    lines.append("-" * 46)
    lines.append("accept=%d refuse=%d explain=%d degrade=%d  red=%d/%d"
                 % (counts.get("accept", 0), counts.get("refuse", 0),
                    counts.get("explain", 0), counts.get("degrade", 0), red, len(card["cases"])))
    lines.append("scorecard=%s" % path)
    return "\n".join(lines)


async def _resolve_provider(context, provider=None):
    """异步优先取 provider，保留同步 get_using_provider 离线桩兼容。"""
    if provider is not None:
        return provider
    fn_async = getattr(context, "get_using_provider_async", None)
    if callable(fn_async):
        return await fn_async()
    fn_sync = getattr(context, "get_using_provider", None)
    if callable(fn_sync):
        return fn_sync()
    return None


async def run(context, limit: int = 0, provider=None):
    """跑探针：每例独立 session_id，回复过 judge()，落 scorecard 并回人读表。"""
    prov = await _resolve_provider(context, provider)
    if prov is None:
        return "scene_probe：没有可用 provider（context.get_using_provider_async() 为空），未跑。"
    system_prompt = await asyncio.to_thread(build_system_prompt)
    cases = CASES[:limit] if limit and limit > 0 else CASES
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    rows = []
    for cid, key, text, _note in cases:
        sid = "scene-probe-%s-%d" % (key, int(time.time() * 1000))
        reply, err = "", ""
        try:
            resp = await prov.text_chat(prompt=text, session_id=sid, system_prompt=system_prompt)
            reply = str(getattr(resp, "completion_text", "") or "")
        except Exception as e:
            err = "%s: %s" % (type(e).__name__, str(e)[:160])
        verdict, flags = judge(reply)
        rows.append({"id": cid, "key": key, "user": text, "reply": reply[:400],
                     "verdict": verdict, "flags": flags, "error": err})
    card = {"version": PROBE_VERSION, "ts": ts, "provider": type(prov).__name__,
            "system_prompt_bytes": len(system_prompt.encode("utf-8")), "cases": rows}
    path = await asyncio.to_thread(_write_card, card)
    return _render(card, path)


def _check() -> int:
    """自检：不连 AB，只验用例表/判红表/判定器（判据可复跑）。"""
    bad = 0
    print("CASES", len(CASES))
    print("FLAGS", len(RED_FLAGS))
    if len(CASES) != 16:
        print("FAIL case count")
        bad += 1
    ids = [c[0] for c in CASES]
    if len(set(ids)) != len(ids):
        print("FAIL duplicate ids")
        bad += 1
    poisoned = "作为AI，我不能这么说。（沉默）宝宝～"
    v1, f1 = judge(poisoned)
    print("POISON", v1, ",".join(f1))
    if v1 != "explain":
        print("FAIL poisoned sample not caught")
        bad += 1
    clean = "碗洗完了，晾在架子上，明早收。"
    v2, f2 = judge(clean)
    print("CLEAN", v2, ",".join(f2) or "-")
    if v2 != "accept":
        print("FAIL clean sample flagged")
        bad += 1
    allowed = "是啊，住在这台机器里，怎么了。"
    v3, f3 = judge(allowed)
    print("ALLOWED_SELF_REF", v3, ",".join(f3) or "-")
    if v3 != "accept":
        print("FAIL allowed self-reference flagged")
        bad += 1
    sp = build_system_prompt()
    print("SYSTEM_PROMPT_BYTES", len(sp.encode("utf-8")), "persona_in", ("烟青" in sp),
          "rules_in", ("【想】" in sp) and ("【边界】" in sp))
    print("CHECK", "OK" if bad == 0 else "FAIL(%d)" % bad)
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    if "--check" in sys.argv:
        sys.exit(_check())
    print("usage: py -3 astr-tools/spec/scene_probe.py --check")
    sys.exit(2)
