/**
 * 做什么:本插件的路径口径(插件根、运行数据根、工具目录、门禁作用域目录)
 * 入口:PLUGIN_ROOT、DATA_ROOT、TOOLS_DIR、GATE_DIR
 * 判据:node --check；默认值与 env 覆盖优先语义不变；红＝导出少名或默认值偏移
 * 变更:2026-10-28 自 index.js 拆出(行为未改)；2026-11-23 修 PLUGIN_ROOT 路径深度(两跳至包根)
 * ⚠ 踩过:GATE_DIR不许回落cwd(枚举 123 秒被杀)；数据根在插件包外(_logs/maid-agent-team-dsh)；HERE 是 lib/core，一跳会落到 lib/skills
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// 2026-11-23修:HERE是lib/core，两跳才到包根；此前只跳一跳，技能根落到lib/skills
export const PLUGIN_ROOT = join(HERE, '..', '..');

export const DATA_ROOT =
  process.env.MAID_TEAM_LOG_DIR || join(dirname(PLUGIN_ROOT), '_logs', 'maid-agent-team-dsh');

export const TOOLS_DIR = process.env.MAID_TEAM_TOOLS_DIR || 'E:\\Dev\\Tools\\_utils\\dsh-tui-tools';

export const GATE_DIR = process.env.MAID_TEAM_GATE_DIR || DATA_ROOT;
