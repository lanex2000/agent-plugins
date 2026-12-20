/**
 * 做什么:模块 procedure —— 工序闸(危险动作 block、纪律动作 report；P1 边枚举边改盘 block / P2 顺 junction 递归搬运 block / P3 永久删除非回收站 report / P4 大范围递归 report)
 * 入口:NAME、clipCommand、evaluateCommand、compareProfiles、probeLineEnding
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 补五段头；2026-12-02(Gemini 4 Neon): vNext 第 2 剪移除零调用的 P6~P9/P11/P12 死码，保留 P1-P4 与行尾探测
 * ⚠ 踩过:P1(实测一次少搬 5,174 件)与 P2(实测误搬 1,098 件)必须在改盘前拦截；P3/P4 仅记 audit 日志不拦，以免阻断正常清理
 */

export const NAME = 'procedure';

import { clipCommand, evaluateCommand, compareProfiles } from './procedure-rules.js';
import { probeLineEnding } from './procedure-probe.js';

export { clipCommand, evaluateCommand, compareProfiles, probeLineEnding };
