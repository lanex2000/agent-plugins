# pluginlog.py —— AB 插件统一日志(四件共用同一份实现，副本各自同目录)
# 做什么:四件统一的插件日志——时间/件名/级别/事件＋k=v，线程安全只 append；失败不挡业务
# 入口:log/debug/info/warn/error/exc(常量 LOG_ROOT/KEEP_DAYS/MAX_BYTES)
# 判据:py -3 -m compileall -q <件目录>；四份 sha256 相同
# 变更:2026-10-28 补五段头(内容未改，四份同步；task-31)
# 变更:2026-11-28(Gemini 4 Neon): 给 _write 与 20MB 轮转加 threading.Lock，支持 env 动态覆盖路径并去除硬编码用户名
# 踩过:_cleanup 里删过期日志失败不能再打日志(会递归回 _cleanup)⇒ 只静默跳过(2026-10-27)
import os
import sys
import threading
import time
from datetime import datetime, timedelta, timezone

TZ = timezone(timedelta(hours=8))
_DEFAULT_LOG_ROOT = os.path.join(os.path.expanduser('~'), '.astrbot', 'data', 'logs', 'plugins')
LOG_ROOT = (os.environ.get('AB_PLUGIN_LOG_ROOT') or os.environ.get('PLUGIN_LOG_ROOT') or _DEFAULT_LOG_ROOT).strip()
KEEP_DAYS = 14
MAX_BYTES = 20 * 1024 * 1024
_LOG_LOCK = threading.Lock()
_last_cleanup_day = ''
_warned = False


def _resolve_root():
    env_r = (os.environ.get('AB_PLUGIN_LOG_ROOT') or os.environ.get('PLUGIN_LOG_ROOT') or '').strip()
    if LOG_ROOT and LOG_ROOT != _DEFAULT_LOG_ROOT:
        return LOG_ROOT
    return env_r or LOG_ROOT or _DEFAULT_LOG_ROOT


def _plugin_name():
    pkg = __package__ or ''
    name = pkg.rsplit('.', 1)[-1] if pkg else os.path.basename(os.path.dirname(os.path.abspath(__file__)))
    name = (name or 'plugin').strip()
    return name if name.startswith('astr-') else 'astr-' + name


def _cleanup(root, today):
    global _last_cleanup_day
    if _last_cleanup_day == today:
        return
    _last_cleanup_day = today
    try:
        cutoff = time.time() - KEEP_DAYS * 86400
        for fn in os.listdir(root):
            # LOG_ROOT 是四件共用的，只清自己命名空间下的日志
            if not fn.startswith(_plugin_name() + '-') or not fn.endswith(('.log', '.log.1')):
                continue
            p = os.path.join(root, fn)
            try:
                if os.path.isfile(p) and os.path.getmtime(p) < cutoff:
                    os.remove(p)
            except OSError:
                # 可吞:删单个过期日志失败不影响写日志；此处不能再打日志(会递归回 _cleanup)
                continue
    except OSError:
        # 可吞:列目录失败(不存在/无权限)不影响写日志；此处不能再打日志(递归风险)
        return


def _write(line):
    global _warned
    root = _resolve_root()
    with _LOG_LOCK:
        try:
            os.makedirs(root, exist_ok=True)
            day = datetime.now(TZ).strftime('%Y-%m-%d')
            _cleanup(root, day)
            p = os.path.join(root, _plugin_name() + '-' + day + '.log')
            if os.path.exists(p) and os.path.getsize(p) > MAX_BYTES:
                os.replace(p, p + '.1')
            with open(p, 'a', encoding='utf-8') as fh:
                fh.write(line + '\n')
        except OSError as e:
            # 可吞:写日志失败只提醒一次，不抛(日志不能挡住业务)；此处直接 stderr，不走本模块
            if not _warned:
                _warned = True
                sys.stderr.write('[pluginlog] 写日志失败（只提醒一次）：%s\n' % e)


def log(event, level='INFO', **kv):
    ts = datetime.now(TZ).isoformat(timespec='seconds')
    parts = [ts, _plugin_name(), level, str(event)]
    for k, v in kv.items():
        s = str(v).replace('\t', ' ').replace('\n', ' ')
        parts.append('%s=%s' % (k, s))
    _write('\t'.join(parts))


def info(event, **kv):
    log(event, 'INFO', **kv)


def debug(event, **kv):
    log(event, 'DEBUG', **kv)


def warn(event, **kv):
    log(event, 'WARN', **kv)


def error(event, **kv):
    log(event, 'ERROR', **kv)


def exc(where, err, msg=None, **kv):
    """记一次异常：where=出事的函数/步骤，附异常类型与首行。"""
    log('exc', 'ERROR', where=where, etype=type(err).__name__,
        msg=(msg if msg else str(err).replace('\n', ' '))[:300], **kv)
