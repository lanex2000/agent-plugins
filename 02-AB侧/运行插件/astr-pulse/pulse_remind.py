# pulse_remind.py —— pulse 的提醒解析与状态机(RemindMixin)
# 做什么:自然语言提醒 deepseek-chat JSON 抽取(extract_reminder/parse_reminder_time)与 pulse_reminders 四态流转(RemindMixin)
# 入口:class RemindMixin、extract_reminder、parse_reminder_time、_REMINDER_OPS
# 判据:python3 -m compileall -q astr-pulse/pulse_remind.py 与离线校验提醒解析/取消防重发
# 变更:2026-12-22(Gemini 4 Neon): 移除 8 条脆性提醒语义正则及死辅助逻辑，改用轻量 deepseek-chat JSON 抽取，fail-closed 不崩主链路
# 变更:2026-12-12(Gemini 4 Neon): 从 pulse_store.py 拆出提醒解析与 RemindMixin，保持单向无环依赖
# 踩过:claim_token 缺失时不许改状态；取消发送时必须先标 uncertain 防 600s stale 重发；正则无法处理否定语境/上午下午上下文/汉字钟点
# 依赖:abnet(ahttp_post)、abshared(env_or_winreg/swallow)、pluginlog、pulse_text(_now/_parse)、标准库 datetime/json/uuid
# 被谁用:main(AstrPulse Mixin，await self._scan_reminder)
from datetime import datetime, timedelta
import json
import re
import uuid

from .abnet import ahttp_post
from .abshared import env_or_winreg, swallow
from .pluginlog import exc, info, warn
from .pulse_text import _now, _parse

# === 模型与提醒常量 ===
_DS_URL = "https://api.deepseek.com/chat/completions"
_DS_MODEL = "deepseek-chat"
_TIMEOUT_S = 4.0
_INPUT_CLIP = 300
_TEXT_CLIP = 120
_WEEKDAYS_ZH = ("星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日")
_NON_TEXT_PLACEHOLDERS = ("[图片]", "[表情]", "[语音]", "[视频]", "[文件]", "[非文本]")

_REMINDER_FAIL_MAX = 3
_REMINDER_BACKOFF_BASE_S = 60
_REMINDER_BACKOFF_MAX_S = 900

_REMINDER_OPS = {
    "release": ("sending=0, claimed_at='', claim_token=''", "done=0", False),
    "done": ("done=1, sending=0, claimed_at='', claim_token=''", "done=0", False),
    "suppress": ("suppressed=1, suppressed_at=?, sending=0, claimed_at='', claim_token=''", "done=0 AND suppressed=0", True),
    "unknown": ("uncertain=1, uncertain_at=?, sending=0, claimed_at='', claim_token=''", "done=0 AND uncertain=0", True),
}


# === 提醒意图与时间抽取（deepseek-chat JSON） ===
def _is_group_umo(umo_s: str) -> bool:
    parts = str(umo_s or "").split(":")
    kind = parts[1] if len(parts) >= 3 else ""
    return "group" in kind.lower() or "temp" in kind.lower()


def _build_remind_prompt(now: datetime) -> str:
    """构造注入当前本地时间（含星期几）的提醒抽取系统提示词，不含全角句号"""
    wk = _WEEKDAYS_ZH[now.weekday()]
    now_s = now.strftime("%Y-%m-%d %H:%M")
    return (
        f"当前本地时间：{now_s} {wk}\n"
        "你是私聊提醒抽取器，只输出严格 JSON：\n"
        '{"is_remind": bool, "at": "YYYY-MM-DD HH:MM"|null, "text": string}\n'
        "规则：\n"
        "1. 只有当用户明确希望你在未来某个可确定时刻提醒/叫醒/通知/定闹钟或记住待办时，is_remind 才为 true\n"
        "2. 否定语境（如「别提醒我」「不用叫我」「不要定闹钟」「不用管了」）、过去时、假设、转述他人话语、问句（如「你什么时候提醒我」「几点了？」）一律 is_remind=false\n"
        "3. 结合完整上下文理解上午/下午/晚上/凌晨/今天/明天/后天/大后天/下周/星期几、相对时间（如「半小时后」「20分钟后」）及汉字钟点（例如「明天下午我有会，记得 3 点叫我」→ 次日 15:00）\n"
        "4. at 必须是严格的 \"YYYY-MM-DD HH:MM\"（24小时制）且晚于当前本地时间；无法确定具体时间或 is_remind=false 时 at 为 null\n"
        "5. text 提取简短清晰的提醒事项；is_remind=false 时置为空串 \"\""
    )


def _parse_remind_json(raw_text: str, now: datetime):
    """宽容解析模型 JSON 输出并做严格校验；非法或时间已过去均 fail-closed 返回 None"""
    txt = str(raw_text or "").strip()
    if not txt:
        return None
    if txt.startswith("```"):
        txt = txt.strip("`").strip()
        if txt.lower().startswith("json"):
            txt = txt[4:].strip()
    try:
        obj = json.loads(txt)
    except ValueError:
        l = txt.find("{")
        r = txt.rfind("}")
        if l < 0 or r <= l:
            return None
        try:
            obj = json.loads(txt[l : r + 1])
        except ValueError:
            return None
    if not isinstance(obj, dict):
        return None
    if obj.get("is_remind") is not True:
        return None
    at_raw = obj.get("at")
    if not isinstance(at_raw, str):
        return None
    at_s = at_raw.strip()
    try:
        due = datetime.strptime(at_s, "%Y-%m-%d %H:%M")
    except ValueError:
        return None
    if now.tzinfo is not None and due.tzinfo is None:
        due = due.replace(tzinfo=now.tzinfo)
    if due <= now:
        return None
    rem_text = str(obj.get("text") or "").strip()[:_TEXT_CLIP]
    return due.replace(second=0, microsecond=0), rem_text


_TIME_OR_DIGIT_RE = re.compile(
    r"(?:\d|[零一二两三四五六七八九十百]+[点分秒时天周月年刻半]"
    r"|今[天日早晚夜]|明[天日早晚夜]|后天|大后天|早上|上午|中午|下午|傍晚|晚上|夜里|凌晨|半夜"
    r"|稍后|待会|等[会下]|一会儿?|过会儿?|回头|晚点|早点|周末|下周|下个?月"
    r"|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]"
    r"|月底|月初|年底|年初|点钟|分钟|小时|下班|下课|放学|睡前|饭[前后]|出门前|开会前|到家|醒了?|起床)"
)


async def extract_reminder(text: str, now: datetime | None = None):
    """异步调用 deepseek-chat 抽取提醒意图/时刻/事项；无时间/数字先本地跳过，异常或无有效提醒均 fail-closed 返回 None"""
    s = str(text or "").strip()
    if not s or s.startswith("/") or s in _NON_TEXT_PLACEHOLDERS:
        return None
    if not _TIME_OR_DIGIT_RE.search(s):
        return None
    api_key = (env_or_winreg("DEEPSEEK_API_KEY", "DS_API_KEY") or "").strip()
    if not api_key:
        warn("pulse_remind", why="missing DEEPSEEK_API_KEY")
        return None
    ref_now = now if isinstance(now, datetime) else _now()
    payload = {
        "model": _DS_MODEL,
        "temperature": 0,
        "max_tokens": 96,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": _build_remind_prompt(ref_now)},
            {"role": "user", "content": s[:_INPUT_CLIP]},
        ],
    }
    headers = {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + api_key,
    }
    try:
        status, body, _ = await ahttp_post(
            _DS_URL,
            json_body=payload,
            headers=headers,
            timeout=_TIMEOUT_S,
            retry_read=False,
            breaker_key="pulse_remind",
        )
    except Exception as e:  # noqa: BLE001
        warn("pulse_remind", where="http", err=type(e).__name__)
        return None
    if status < 200 or status >= 300 or not body:
        warn("pulse_remind", where="status", code=status)
        return None
    try:
        data = json.loads(body.decode("utf-8", "replace"))
        content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    except (ValueError, KeyError, IndexError, TypeError) as e:
        warn("pulse_remind", where="decode", err=type(e).__name__)
        return None
    return _parse_remind_json(content, ref_now)


async def parse_reminder_time(text: str, now: datetime):
    """兼容导出：异步抽取提醒时刻，仅返回 datetime 或 None"""
    res = await extract_reminder(text, now)
    return res[0] if res is not None else None


class RemindMixin:
    # === 提醒入库与到期查询 ===
    def _add_reminder(self, due, text, umo=""):
        try:
            with self._conn() as c:
                source = str(umo or self._umo_private or "")
                c.execute("INSERT INTO pulse_reminders (due, text, umo) VALUES (?,?,?)",
                          (due.isoformat(timespec="seconds"), str(text)[:200], source))
        except Exception as e:  # noqa: BLE001
            exc("_add_reminder", e)

    def _remind_backoff_map(self):
        m = getattr(self, "_remind_fail_map", None)
        if not isinstance(m, dict):
            m = {}
            self._remind_fail_map = m
        return m

    def _due_reminders(self):
        try:
            with self._conn(immediate=True) as c:
                now = _now()
                now_iso = now.isoformat(timespec="seconds")
                stale = (now - timedelta(seconds=600)).isoformat(timespec="seconds")
                c.execute("UPDATE pulse_reminders SET sending=0, claimed_at='', claim_token='' "
                          "WHERE done=0 AND sending=1 AND uncertain=0 AND suppressed=0 "
                          "AND (claimed_at IS NULL OR claimed_at='' OR claimed_at<?)",
                          (stale,))
                rows = c.execute("SELECT id, due, text, umo FROM pulse_reminders "
                                 "WHERE done=0 AND sending=0 AND uncertain=0 AND suppressed=0 "
                                 "ORDER BY due").fetchall()
                backoff = self._remind_backoff_map()
                out = []
                for rid, due, text, umo in rows:
                    dt = _parse(due)
                    if dt is None:
                        c.execute(
                            "UPDATE pulse_reminders SET suppressed=1, suppressed_at=?, sending=0, "
                            "claimed_at='', claim_token='' WHERE id=? AND done=0 AND suppressed=0",
                            (now_iso, rid),
                        )
                        backoff.pop(int(rid), None)
                        warn("reminder", action="suppress", rid=rid,
                             why="invalid_due", due=str(due or "")[:40])
                        continue
                    if dt > now + timedelta(seconds=30):
                        continue
                    if (now - dt) > timedelta(hours=6):
                        c.execute(
                            "UPDATE pulse_reminders SET suppressed=1, suppressed_at=?, sending=0, "
                            "claimed_at='', claim_token='' WHERE id=? AND done=0 AND suppressed=0",
                            (now_iso, rid),
                        )
                        backoff.pop(int(rid), None)
                        warn("reminder", action="suppress", rid=rid,
                             why="expired_stale", due=str(due or "")[:40])
                        continue
                    eff_umo = str(umo or getattr(self, "_umo_private", "") or "").strip()
                    if not eff_umo:
                        # Gemini 4 Neon: 刚重启尚未拿到 _umo 时延后重试, 不永久压制有效提醒
                        warn("reminder", action="defer", rid=rid, why="empty_umo_wait_private")
                        continue
                    if _is_group_umo(eff_umo):
                        c.execute(
                            "UPDATE pulse_reminders SET suppressed=1, suppressed_at=?, sending=0, "
                            "claimed_at='', claim_token='' WHERE id=? AND done=0 AND suppressed=0",
                            (now_iso, rid),
                        )
                        backoff.pop(int(rid), None)
                        warn("reminder", action="suppress", rid=rid, why="group_blocked")
                        continue
                    rec = backoff.get(int(rid))
                    if rec and rec[1] > now:
                        continue
                    token = uuid.uuid4().hex
                    cur = c.execute("UPDATE pulse_reminders SET sending=1, claimed_at=?, claim_token=? "
                                    "WHERE id=? AND done=0 AND sending=0 AND uncertain=0 AND suppressed=0",
                                    (now_iso, token, rid))
                    if cur.rowcount:
                        out.append((rid, text, eff_umo, token))
                        if len(out) >= 1:
                            break
                return out
        except Exception:  # noqa: BLE001
            swallow("pulse_remind._due_reminders")
            return []

    @staticmethod
    # === 提醒状态流转 ===
    def _claim_ok(token) -> bool:
        return isinstance(token, str) and bool(token.strip())

    def _set_reminder_state(self, rid, token, op):
        """提醒 4 态统一更新：release / done / suppress / unknown。"""
        spec = _REMINDER_OPS.get(op)
        if not spec:
            return False
        if not self._claim_ok(token):
            warn("store.claim_token", op=op, why="missing")
            return False
        set_sql, where_sql, need_ts = spec
        args = ((_now().isoformat(timespec="seconds"), int(rid), token)
                if need_ts else (int(rid), token))
        try:
            with self._conn() as c:
                cur = c.execute(
                    "UPDATE pulse_reminders SET %s WHERE id=? AND %s AND claim_token=?" % (set_sql, where_sql),
                    args,
                )
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_set_reminder_state.%s" % op, e)
            return False

    def _release_reminder(self, rid, token):
        backoff = self._remind_backoff_map()
        now = _now()
        key = int(rid)
        fails = int((backoff.get(key) or (0, now))[0]) + 1
        if fails >= _REMINDER_FAIL_MAX:
            backoff.pop(key, None)
            warn("reminder", action="suppress", rid=key, fails=fails, why="retry_exhausted")
            return self._set_reminder_state(rid, token, "suppress")
        delay = min(_REMINDER_BACKOFF_MAX_S, _REMINDER_BACKOFF_BASE_S * (2 ** (fails - 1)))
        backoff[key] = (fails, now + timedelta(seconds=delay))
        return self._set_reminder_state(rid, token, "release")

    def _done_reminder(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "done")

    def _suppress_reminder(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "suppress")

    def _mark_reminder_unknown(self, rid, token):
        self._remind_backoff_map().pop(int(rid), None)
        return self._set_reminder_state(rid, token, "unknown")

    def _list_reminder_unknown(self, limit=20):
        try:
            with self._conn() as c:
                rows = c.execute("SELECT id, due, text, uncertain_at FROM pulse_reminders "
                                 "WHERE done=0 AND uncertain=1 ORDER BY id LIMIT ?",
                                 (int(limit),)).fetchall()
                return [(int(r[0]), str(r[1] or ""), str(r[2] or ""), str(r[3] or "")) for r in rows]
        except Exception as e:  # noqa: BLE001
            exc("_list_reminder_unknown", e)
            return []

    def _resolve_reminder(self, rid, arrived):
        try:
            with self._conn() as c:
                if arrived:
                    cur = c.execute("UPDATE pulse_reminders SET done=1, sending=0, claimed_at='', "
                                    "claim_token='', uncertain=0, uncertain_at='' "
                                    "WHERE id=? AND done=0 AND uncertain=1", (int(rid),))
                else:
                    cur = c.execute("UPDATE pulse_reminders SET uncertain=0, uncertain_at='', "
                                    "sending=0, claimed_at='', claim_token='' "
                                    "WHERE id=? AND done=0 AND uncertain=1", (int(rid),))
                if cur.rowcount == 1:
                    self._remind_backoff_map().pop(int(rid), None)
                return cur.rowcount == 1
        except Exception as e:  # noqa: BLE001
            exc("_resolve_reminder", e)
            return False

    # === 到期提醒扫描 ===
    async def _scan_reminder(self, text, umo=""):
        """从入站私聊异步抽取提醒（deepseek-chat JSON）并经单线程 DB 落库"""
        try:
            s = str(text or "")
            res = await extract_reminder(s, _now())
            if res is None:
                return
            due, rem_text = res
            content = (rem_text or s)[:_TEXT_CLIP]
            await self._run_db(self._add_reminder, due, content, umo=umo)
            info("mem", op="write", group="reminder", n=1, why=content[:20])
        except Exception as e:  # noqa: BLE001
            exc("_scan_reminder", e)
