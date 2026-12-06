/**
 * 做什么:模块procedure —— **工序闸**(开发流程的可机检不变量)
 * 入口:NAME、clipCommand、evaluateCommand、compareProfiles、probeLineEnding
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * 变更:2026-12-02(Gemini 4 Neon):vNext第2剪——移除零调用的P6/P7/P8/P9/P11/P12死码及无用readFileSync,保留P1-P5与行尾探测
 * ⚠ 踩过:见文内带 ⚠ 的段落(逐条都在注释里)
 */
/**
 * 模块procedure —— **工序闸**(开发流程的可机检不变量)
 *
 * 分档(2026-10-03 大人令:**危险动作拦、纪律动作报**):
 * - `block` —— 已实际造成损失、且**改盘前就能判出来**的动作；
 * - `report` —— 纪律类，只记一笔(audit日志)，不拦
 *
 * 规则来源(每条都有真实事故):
 * P1边枚举边改盘 —— 枚举器被自身的移动/删除打乱。实测:一次少搬 5,174 件
 * P2顺junction递归搬运 —— 递归会跟到真实目标，误搬真实文件。实测:误搬 1,098 件
 * P3永久删除(非回收站) —— 纪律类:只记一笔，不拦(正常清理也要用)
 * P4大范围递归命令 —— 纪律类:提醒先想清范围
 */

export const NAME = 'procedure';

import { clipCommand, evaluateCommand, compareProfiles } from './procedure-rules.js';
import { probeLineEnding } from './procedure-probe.js';

export { clipCommand, evaluateCommand, compareProfiles, probeLineEnding };
