# beat-cases.py —— _beat 端到端用例(vNext 适配版)
# 做什么:在 _beat_stub 桩里跑基础拍、boost 衰减、顶格路径、自抑档选档与括号守卫、grateful 阈值校验
# 入口:python3 spec/beat-cases.py [--case <前缀>]
# 判据:退出码 0；每条用例 beats>0，末行 [OK]
# 变更:2026-12-02(Gemini 4 Neon): 移除对已删 pulse_const 与旧池子 _check_mix 的依赖，改测 taste_peak_act 与轻量括号守卫
# 踩过:离线夹具顶格路径受决策节流/在场闸约束，需用 force=True 推拍到仲裁
import sys
import traceback

import _beat_stub as bs

FAILS = []


def check(name, cond, detail=""):
    print("  [%s] %s%s" % ("PASS" if cond else "FAIL", name, ("：" + detail) if detail else ""))
    if not cond:
        FAILS.append(name)


def _saves_with(stub, key):
    return [f for f in stub.saves if key in f]


def case_quiet():
    """基础拍：_beat 跑一拍、至少一条落库。"""
    with bs.BeatStub(bs.make_state()) as stub:
        stub.run_beats(1)
        check("_beat 被调用 >0", stub.beats > 0, "beats=%d" % stub.beats)
        check("有 _save 记录", len(stub.saves) > 0, "saves=%d" % len(stub.saves))
        check("落库带 last_tick", any("last_tick" in f for f in stub.saves))
        return stub


def case_boost():
    """boost 每拍衰减且落库。"""
    st = bs.make_state(boost=0.42, boost_at=bs.fake_now().strftime("%Y-%m-%d %H:%M:%S"))
    with bs.BeatStub(st) as stub:
        stub.run_beats(3)
        vals = [f["boost"] for f in _saves_with(stub, "boost")]
        check("_beat 被调用 3 次", stub.beats == 3, "beats=%d" % stub.beats)
        check("每拍都落 boost（>=3 条）", len(vals) >= 3, "n=%d" % len(vals))
        check("boost 单调下降", all(b < a for a, b in zip(vals, vals[1:])), str(vals))
        check("末值仍 >0", bool(vals and vals[-1] > 0))
        return stub


def _over_state(**drives):
    d = {"desire": 95, "closeness": 65, "trust": 70, "fatigue": 10, "stress": 12}
    d.update(drives)
    return bs.make_state(drives=d, over_n=0)


def case_taste():
    """顶格路径端到端：act 选中、over_* 落库、_send 拿到话。"""
    with bs.BeatStub(_over_state(), next_text="过来，坐我边上。") as stub:
        stub.run_beats(2, force=True)
        acts = [a for a in stub.overs if a]
        over_saves = [f for f in stub.saves if "over_key" in f or "over_n" in f]
        check("_beat 被调用 >0", stub.beats > 0, "beats=%d" % stub.beats)
        check("选中了顶格动作（act 非空）", bool(acts), "acts=%s" % stub.overs)
        check("over 记账落库", len(over_saves) > 0, "n=%d" % len(over_saves))
        check("顶格这句真的交给 _send", len(stub.sends) > 0, "sends=%d" % len(stub.sends))
        return stub


def case_swallow():
    """顶格三档选档（自抑向不计日上限）与发前轻量括号守卫。"""
    pt = bs.MODS.pulse_text
    guards = bs.MODS.pulse_text_guards
    act_sw = pt.taste_peak_act({"desire": 98, "closeness": 20, "trust": 20, "fatigue": 45, "stress": 40})
    act_ask = pt.taste_peak_act({"desire": 98, "closeness": 40, "trust": 30, "fatigue": 10, "stress": 10})
    check("累到阈值选中自抑向 swallow_it", act_sw == "swallow_it", str(act_sw))
    check("自抑向不计入日上限", pt.taste_peak_counts(act_sw) is False)
    check("亲近信任达标选中索取向 ask_for_it", act_ask == "ask_for_it", str(act_ask))
    fixed, ch = guards._scene_only_guard("(靠着椅背歇了口气。", "daily")
    check("未闭合括号自动补齐且删右括号前句号", fixed == "(靠着椅背歇了口气)" and ch, repr(fixed))
    with bs.BeatStub(bs.make_state(drives={"desire": 98, "closeness": 30, "trust": 60, "fatigue": 45, "stress": 40},
                                   over_n=0), next_text="算了，您忙您的。") as stub:
        stub.run_beats(2)
        check("_beat 仍能跑", stub.beats > 0, "beats=%d" % stub.beats)
        return stub


def case_grateful():
    """grateful 阈值不在离散尖峰区间 19.6–20.3 内。"""
    th = float(bs.drives_mod.THRESHOLDS["grateful"]["value"])
    band = (19.6, 20.3)
    gate = lambda v: not (band[0] <= v <= band[1])
    check("grateful 阈值不在 19.6–20.3 尖峰区间内", gate(th), "th=%.2f" % th)
    check("对照：阈值挪到 20.0 时闸门判假", gate(20.0) is False)
    with bs.BeatStub(bs.make_state()) as stub:
        stub.run_beats(1)
        check("_beat 仍能跑", stub.beats > 0, "beats=%d" % stub.beats)
        return stub


CASES = [
    ("quiet", case_quiet),
    ("boost", case_boost),
    ("taste", case_taste),
    ("swallow", case_swallow),
    ("grateful", case_grateful),
]


def main(argv):
    pick = ""
    if "--case" in argv:
        i = argv.index("--case")
        pick = (argv[i + 1] if i + 1 < len(argv) else "").strip()
    total_beats = 0
    ran = 0
    for name, fn in CASES:
        if pick and not name.startswith(pick):
            continue
        ran += 1
        print("[CASE] %s —— %s" % (name, (fn.__doc__ or "").strip().splitlines()[0]))
        try:
            stub = fn()
            total_beats += stub.beats
        except Exception:  # noqa: BLE001
            print("  [FAIL] 用例抛错：")
            traceback.print_exc()
            FAILS.append(name + ":exception")
        print("")
    if not ran:
        print("[FAIL] 没有匹配的用例：%s" % pick)
        return 1
    print("[%s] 跑完 %d 条用例，_beat 共被调用 %d 次"
          % ("OK" if not FAILS else "FAIL", ran, total_beats))
    if FAILS:
        print("失败项：%s" % FAILS)
        return 1
    return 0 if total_beats > 0 else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
