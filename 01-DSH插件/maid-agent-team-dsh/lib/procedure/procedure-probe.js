/**
 * 做什么:procedure的探测面(写盘前后行尾profile探测)
 * 入口:probeLineEnding
 * 判据:node --check；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 T08自procedure.js搬出;2026-12-02(Gemini 4 Neon)vNext第2剪移除已退役的P6启发式锚探测死码,仅保留probeLineEnding
 * ⚠ 踩过:countReparsePoints零调用却内含spawn pwsh递归枚举,已删;文件不存在时返回absent而非抛错
 */
import { readFileSync } from 'node:fs';
import { profileFromText } from './procedure-rules.js';

/** 读文件并探行尾profile(供写盘前后比对) */
export function probeLineEnding(filePath) {
  try {
    return profileFromText(readFileSync(filePath, 'utf8'));
  } catch (e) {
    // 可吞:文件不存在＝没有行尾档(absent就是它的语义)；其余留痕
    if (e && e.code !== 'ENOENT') console.warn('[procedure] probeLineEnding 读取失败：', e.message);
    return 'absent';
  }
}
