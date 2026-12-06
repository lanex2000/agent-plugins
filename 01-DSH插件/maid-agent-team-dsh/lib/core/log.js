/**
 * 做什么:载入与运行日志(组件化v0.3.0):载入日志与调用日志共用同一套落盘与时间戳。
 * 入口:stampDay、stampTime、logFileFor、makeLogger、makeCallLogger
 * 判据:node --check本文件；红＝语法错或logger探针不符；跨本机日写第二条必落新日片
 * 变更:2026-11-23 两种日志共用一个openLog，时间戳抽成stampTime(此前四件各写一份)
 * 2026-11-27(C组):落盘路径每次写入现算本机日，进程跨日不再续写前一天的分片
 * ⚠ 踩过:档期与时间戳一律本机(北京)时间——toISOString是UTC日，跨日检索差一天
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** 档期键＝本机日YYYYMMDD(与台账同口径) */
export function stampDay(d = new Date()) {
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

/** 时间戳＝本机(北京)时间YYYY-MM-DD HH:mm:ss */
export function stampTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 当前日片路径(纯函数);每次写入都重算，供跨日换片与判据探针共用 */
export function logFileFor(pluginRoot, prefix, d = new Date()) {
  return join(pluginRoot, 'logs', prefix + '-' + stampDay(d) + '.log');
}

/** 建 <root>/logs/<prefix>-<本机日>.log，返回文件路径与写入口 */
function openLog(pluginRoot, prefix, tag) {
  const dir = join(pluginRoot, 'logs');
  try { mkdirSync(dir, { recursive: true }); } catch (e) { console.error('[maid-log] 建目录失败：' + (e?.message ?? e)); }
  const write = (level, msg) => {
    // 2026-11-27(C组):路径按写入时刻现算——logger在apply时建一次、进程活过零点时仍会写错日片
    const file = logFileFor(pluginRoot, prefix);
    const line = '[' + stampTime() + '] [' + level + '] [' + tag + '] ' + msg + '\n';
    // 写不进不静默:改走stderr(挂log文件本身是最后手段)
    try { appendFileSync(file, line, 'utf8'); } catch (e) { console.error('[maid-log] 写失败：' + (e?.message ?? e)); }
    return line.trim();
  };
  return {
    get file() { return logFileFor(pluginRoot, prefix); },
    write,
  };
}

export function makeLogger(pluginRoot, tag = 'maid-agent-team') {
  const log = openLog(pluginRoot, 'load', tag);
  return { get file() { return log.file; }, info: (m) => log.write('INFO', m), warn: (m) => log.write('WARN', m), error: (m) => log.write('ERROR', m) };
}

/** 调用日志:工具与技能每次被调用/注册写一行，供哨与外部分析(只记不报) */
export function makeCallLogger(pluginRoot, tag = 'maid-agent-team') {
  const log = openLog(pluginRoot, 'calls', tag);
  return {
    get file() { return log.file; },
    tool: (name, when, extra = '') => log.write(when, ('tool ' + name + ' ' + extra).trim()),
    skill: (name, when) => log.write(when, 'skill ' + name),
    mcp: (name, when, extra = '') => log.write(when, ('mcp ' + name + ' ' + extra).trim()),
  };
}
