# test-f-send.py —— F组 tools 发送出口判据(2026-11-27)
# 做什么:离线验证 onebot_action 的私聊直发走共享 napcat_send、其他直发走 outgoing_text、
#   成功后用共享 archive_direct 补档；补档失败不改判发送；跨会话仍拒发。
# 入口:py -3 -X utf8 astr-tools/spec/test-f-send.py
# 判据:退出 0；任何一条 FAIL 退出 1。
# 不许做:不发真实网络、不读现网归档库、不写插件 data；日志根指向临时目录。
import asyncio
import importlib
import os
import sys
import tempfile
import types

HERE = os.path.dirname(os.path.abspath(__file__))
PLUG = os.path.dirname(HERE)
TMP = tempfile.mkdtemp(prefix="tools-f-")
os.environ["AB_PLUGIN_LOG_ROOT"] = os.path.join(TMP, "logs")

FAILS = []


def check(name, ok, detail=""):
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name, ("：" + detail) if detail else ""))
    if not ok:
        FAILS.append(name)


def _stub_astrbot():
    ast = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    ev = types.ModuleType("astrbot.api.event")

    class AstrMessageEvent:
        pass

    ev.AstrMessageEvent = AstrMessageEvent
    api.event = ev
    ast.api = api
    sys.modules.update({"astrbot": ast, "astrbot.api": api, "astrbot.api.event": ev})


def load():
    _stub_astrbot()
    pkg = "tools_f_pkg"
    if pkg not in sys.modules:
        m = types.ModuleType(pkg)
        m.__path__ = [PLUG]
        sys.modules[pkg] = m
    return importlib.import_module(pkg + ".tools_napcat")


class Ev:
    def __init__(self, umo, gid=""):
        self.unified_msg_origin = umo
        self._gid = gid

    def get_group_id(self):
        return self._gid

    def get_sender_id(self):
        return self.unified_msg_origin.rsplit(":", 1)[-1]

    def is_private_chat(self):
        return not self._gid


class Host:
    def _gate(self, key):
        return True


def main():
    nc = load()
    print("[CASE] 私聊直发：napcat_send + archive_direct，不重复预闸")
    sent = []
    sent_umo = []
    archived = []

    def _send(uid, text, umo=""):
        sent.append((str(uid), text))
        sent_umo.append(umo)
        return 777

    def _no_guard(*a, **k):
        raise AssertionError("私聊直发不应在 tools 侧再调 outgoing_text")

    old_send, old_arc, old_guard, old_call, old_last = (
        nc.napcat_send, nc.archive_direct, nc.outgoing_text, nc._call, nc.last_napcat_sent_text)
    try:
        nc.napcat_send = _send
        nc.last_napcat_sent_text = lambda mid=None: "过闸正文" if str(mid) == "777" else ""
        nc.archive_direct = lambda *a, **k: archived.append((a, k)) or "mid-arch"
        nc.outgoing_text = _no_guard
        out = asyncio.run(nc.onebot_action(
            Host(), Ev("aiocqhttp:FriendMessage:1"),
            "send_private_msg", '{"user_id":1,"message":"正文"}'))
        print("  out=%r sent=%s sent_umo=%s archived=%s" % (out, sent, sent_umo, archived))
        check("私聊已走共享 napcat_send", sent == [("1", "正文")], str(sent))
        check("私聊把 umo 透传给 napcat_send", sent_umo == ["aiocqhttp:FriendMessage:1"], str(sent_umo))
        check("私聊成功用 last_napcat_sent_text 与 archive_direct 补档（receipt=回执）",
              archived == [(("aiocqhttp:FriendMessage:1", "assistant", "过闸正文"),
                            {"receipt": "777", "src": "ab-tools-direct"})], str(archived))
        check("私聊直发没有 tools 侧重复预闸", out.startswith("已发送") and "message_id=777" in out)

        archived.clear()
        sent.clear()

        def _arc_boom(*a, **k):
            raise RuntimeError("archive down")

        nc.archive_direct = _arc_boom
        out2 = asyncio.run(nc.onebot_action(
            Host(), Ev("aiocqhttp:FriendMessage:1"),
            "send_private_msg", '{"user_id":1,"message":"正文2"}'))
        check("补档失败不反判发送失败", out2.startswith("已发送") and sent == [("1", "正文2")], out2)

        print("[CASE] 跨会话拒发")
        sent.clear()
        out3 = asyncio.run(nc.onebot_action(
            Host(), Ev("aiocqhttp:FriendMessage:1"),
            "send_private_msg", '{"user_id":2,"message":"正文"}'))
        check("跨会话在发送前拒绝", out3.startswith("已拒绝（S4 D1 跨会话）") and sent == [], out3)

        print("[CASE] 其他 OneBot 直发：shared outgoing_text + archive_direct")
        called = []
        guarded = []
        seen_umo = []

        # 2026-12-01(修):出口闸新增 umo 形参(亲密/余韵三态要按会话取),桩跟着放宽并记下收到的值
        def _guard(text, umo_kind="friend", recent=(), umo=""):
            guarded.append((text, umo_kind))
            seen_umo.append(umo)
            return "G:" + text

        def _call(ep, payload, timeout=8):
            called.append((ep, dict(payload)))
            return {"status": "ok", "data": {"message_id": 888}}

        nc.outgoing_text = _guard
        nc._call = _call
        nc.archive_direct = lambda *a, **k: archived.append((a, k)) or "mid"
        archived.clear()
        out4 = asyncio.run(nc.onebot_action(
            Host(), Ev("aiocqhttp:GroupMessage:555", "555"),
            "send_group_msg", '{"group_id":555,"message":"群正文"}'))
        print("  out=%r guarded=%s called=%s archived=%s" % (out4, guarded, called, archived))
        check("群发正文走 outgoing_text（群口径）", guarded == [("群正文", "group")], str(guarded))
        check("群发把 umo 透传给出口闸", seen_umo == ["aiocqhttp:GroupMessage:555"], str(seen_umo))
        check("群发实际发的是过闸后文本", called and called[0][1].get("message") == "G:群正文",
              str(called))
        check("群发成功用 archive_direct 补档",
              archived == [(("aiocqhttp:GroupMessage:555", "assistant", "G:群正文"),
                            {"receipt": "888", "src": "ab-tools-onebot"})], str(archived))

        print("[CASE] outgoing_text 异常：发送前拒掉")
        called.clear()
        archived.clear()

        def _guard_boom(*a, **k):
            raise ValueError("outgoing_text: 删空")

        nc.outgoing_text = _guard_boom
        out5 = asyncio.run(nc.onebot_action(
            Host(), Ev("aiocqhttp:GroupMessage:555", "555"),
            "send_group_msg", '{"group_id":555,"message":"群正文"}'))
        check("出口异常不发、不归档", out5.startswith("已拒发（统一出口）")
              and called == [] and archived == [], out5)

        print("[CASE] 无会话只读动作不因 _ctx 崩")
        called.clear()

        class BadCtxEv:
            unified_msg_origin = "aiocqhttp:GroupMessage:bad"

            def get_group_id(self):
                return ""

            def is_private_chat(self):
                return False

        out6 = asyncio.run(nc.onebot_action(Host(), BadCtxEv(), "get_login_info", "{}"))
        check("get_login_info 无会话正常执行", '"status": "ok"' in out6 and called and called[0][0] == "/get_login_info",
              out6)
        out7 = asyncio.run(nc.onebot_action(Host(), BadCtxEv(), "get_msg", '{"message_id": 123}'))
        check("get_msg 无法识别会话时可读拒绝", out7.startswith("已拒绝（S4 读接口绑会话）：无法识别当前会话"), out7)
    finally:
        nc.napcat_send, nc.archive_direct, nc.outgoing_text, nc._call, nc.last_napcat_sent_text = (
            old_send, old_arc, old_guard, old_call, old_last)

    if FAILS:
        print("[FAIL] %d 项：%s" % (len(FAILS), "、".join(FAILS)))
        return 1
    print("[OK] tools 发送出口判据全过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
