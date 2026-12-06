# tools_const.py —— 常量/阈值/词表/环境路径(纯数据，单一真源)
# 做什么:工具层纯数据——搜索/撤回/闸阈值、私域词表、环境只读路径
# 入口:BASE_URL/SEARCH_URL/FETCH_URL/HTTP_TIMEOUT/NUM_*/CHARS_*/OUT_MAX/ERROR_HINTS/GATE_DEFAULTS/ARTWORKS_ROOT/AB_*
# 判据:py -3 -m compileall -q astr-tools && py -3 astr-tools/spec/test-f-send.py
# 变更:2026-10-27 搬出常量；2026-11-28(Gemini 4 Neon) 去硬编码 QQ 号
# 变更:2026-12-02(Gemini 4 Neon): 删STATE_NUM_PATTERN与PEP562垫片，合入tools_paths只读路径，ARTWORKS_ROOT支持环境变量
# ⚠ 踩过:2026-10-27 群里发私域话与误撤正经回复 ⇒ 闸一律放在调 NapCat 之前，不靠提示词自律
# 依赖:os(仅读环境变量与拼路径)
# 被谁用:tools_gates.py/tools_napcat.py/tools_recall.py/tools_search.py/tools_probe.py/spec/scene_probe.py
# 不许做:不写业务函数、不碰 IO、不写文件
"""astr-tools 的常量与只读环境路径层。"""

import os

BASE_URL = "https://api.deepseek.com"
SEARCH_URL = BASE_URL + "/v1/tools/search"
FETCH_URL = BASE_URL + "/v1/tools/fetch"
HTTP_TIMEOUT = 25          # seconds：单次 HTTP 请求超时

NUM_DEFAULT, NUM_MIN, NUM_MAX = 20, 1, 50   # count：搜索结果条数默认/下限/上限
CHARS_DEFAULT, CHARS_MIN, CHARS_MAX = 4000, 500, 20000   # chars：抓正文长度默认/下限/上限
OUT_MAX = 7000             # chars：单次工具输出上限(超了截断)

ERROR_HINTS = {
    400: "请求不合法（query/count/url 取值或格式有误）",
    401: "API Key 缺失或无效",
    402: "账号余额不足",
    403: "该请求被安全策略拒绝",
    404: "未能取得可用网页内容（URL 不可用或无可提取正文）",
    408: "读取请求体超时",
    413: "请求体超过大小限制",
    429: "超过 QPS 限制（Search/Fetch 各 5 QPS）",
    500: "服务端内部错误",
    504: "下游请求超时",
}

WINDOW_SEC = 118           # seconds：撤回窗口 = 120 − 2(网络余量)
HIST_COUNT = 120           # count：一次拉多少条历史
BATCH = 6                  # count：并发批大小
DEL_TIMEOUT = 4            # seconds：单条撤回超时
DEL_BUDGET = 25            # seconds：整批总预算

ONEBOT_CALL_TIMEOUT = 15   # seconds：onebot_action 单次调用超时
SEND_RETRY_MAX = 3         # count：撤回单条最多试几次
SEND_RETRY_SLEEP = 0.35    # seconds：撤回单条失败后的重试间隔
TOOL_OUT_MSG_MAX = 4000    # chars：onebot_action 回给模型的原样 JSON 上限
ID_MAX = 10 ** 18          # count：message_id 解析上限
JUDGE_TIMEOUT_S = 6.0      # seconds：模型判读撤回目标的超时
DUP_SIM_THR = 0.85         # ratio：判「同一批重复」的相似度阈值
DUP_MIN_N = 2              # count：重复块至少几条
SEARCH_QUERY_MAX = 128     # chars：web_search 的 query 上限
SEARCH_URL_MAX = 8192      # chars：web_fetch 的 url 上限
GATE_MAX_CAND = 8000       # chars：S8 正文候选单串上限

RECALL_JUDGE_SYS = (
    "你是撤回目标的判读器。只按大人的原话判断候选里哪些是该撤的重复/无用消息。"
    "硬规矩：只能从给定候选里挑；判不出、拿不准、或大人那句话跟候选对不上，就输出空（宁可不撤）。"
    "只输出 id，逗号分隔，不要解释。"
)
RECALL_CAND_MAX = 12       # count：交给模型判读的候选上限(越近越先)
RECALL_BOOT_MARKS = ("刚上线", "上线了", "重启完成", "我回来了", "开机了")
RECALL_CONCL_MARKS = ("结论", "综上", "总结", "以下三点", "如下：")

# ======================================================================
# 输出侧硬闸 S8–S12 词表与默认值
# ======================================================================
ARTWORKS_ROOT = os.environ.get("AB_ARTWORKS_ROOT", r"E:\Dev\AI\作品")

GATE_DEFAULTS = {
    "group_text": True,          # S8：发群正文过私域词表
    "image_dir": True,           # S10：发图只许作品目录
    "recall_scope": True,        # S11：只撤本会话 + 窗口内 + dry-run
    "future_task": True,         # S12：非私聊会话不给 future_task
    "recall_window_min": 2.0,    # S11：撤回窗口(分钟)，不超过 QQ 硬限
}

PRIVATE_ADDR = ("大人",)

BODY_PRIVATE_ASK = (
    "几点睡", "睡了没", "想我没", "想不想我", "累不累",
)

BODY_INTIMATE = (
    "抱抱", "抱着", "抱我", "抱你", "要抱", "想抱", "搂", "亲一下", "亲我", "亲你",
    "亲吻", "吻", "腰肢", "腰上", "腿根", "胸前", "肌肤", "皮肤", "身体", "脖子", "耳根",
    "耳语", "贴身", "摸着", "摸摸", "床上",
)

STATE_DIM = ("依恋", "欲望", "亲近", "亲密", "余韵", "委屈", "压力", "疲惫", "愉悦",
             "好奇", "得意", "害羞", "信任", "想念", "无聊", "驱动条", "状态条")

ENV_PREFIX = "AB_GATE_"

# ======================================================================
# 环境只读路径（原 tools_paths.py 合并入此）
# ======================================================================
AB_DATA_ROOT = os.environ.get("AB_DATA_DIR") or os.path.join(os.path.expanduser("~"), ".astrbot", "data")
AB_DB_PATH = os.path.join(AB_DATA_ROOT, "data_v4.db")
AB_LOG_ROOT = os.path.join(AB_DATA_ROOT, "logs")
AB_PLUGIN_LOG_ROOT = os.path.join(AB_LOG_ROOT, "plugins")
AB_ARCHIVE_DIR = os.environ.get("AB_ARCHIVE_DIR") or os.path.join(
    os.path.expanduser("~"), "Documents", "AB存档")
