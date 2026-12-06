/**
 * 做什么:本插件的路径口径(插件根、运行数据根、工具目录、门禁作用域目录)
 * 为什么单独成件:四个根各有一段踩坑史(数据根搬出插件包、GATE_DIR不许回落cwd否则枚举 123 秒被杀)，单列才看得见
 * 判据:node --check；index导出仍 16 名；默认值与拆分前逐字相同(env覆盖优先)；红＝导出少名或默认值有一字不同
 * ⚠ 2026-10-28 T08:自index.js原样搬出(行为未改)
 * 入口:PLUGIN_ROOT/DATA_ROOT/TOOLS_DIR/GATE_DIR
 * 变更:2026-10-30 补「入口」「变更」「⚠ 踩过」(行为未改)
 * ⚠ 踩过:GATE_DIR不许回落cwd(枚举 123 秒被杀)；数据根在插件包外(_logs/maid-agent-team-dsh)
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
