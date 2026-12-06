/**
 * 做什么：define-tool.js —— 宿主工具工厂`defineTool`的解析(包名 → 已知绝对路径)
 * 入口:defineTool(解析后的实例;TLA在模块加载时执行);来源只有日志,不再导出
 * 判据:node --check本件;工具面由scripts/check-surface.mjs核;红＝解析失败或工具面缺席
 * 变更:2026-10-28自assemble.js纯搬移;2026-11-27删identity与本地schema编译兜底——
 *       本地工厂不等价于宿主(没有参数校验包装/presenter守卫/raw schema断言),
 *       按「无法证明即禁用」改成解析失败就抛,不再假可用
 * ⚠ 踩过:兜底直接返回options会让工具看着注册了、模型却拿到没有校验的入口;宁可明确失败
 * ⚠ 运行期代价:本件是静态导入,顶层await抛错等于整个maid entry加载失败(不是只禁工具面);要改请移进apply
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod.defineTool === 'function') return mod.defineTool;
  } catch { /* 可吞:包名解析失败是常态,继续绝对路径 */ }
  const candidates = [
    join(homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
    join(homedir(), '.dsh', 'profiles', 'lane-tui', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const mod = await import(pathToFileURL(candidate).href);
      if (typeof mod.defineTool === 'function') return mod.defineTool;
    } catch { /* 可吞:试下一个 */ }
  }
  throw new Error('[maid-agent-team-dsh] 找不到宿主 defineTool(@deepseek-ai/dsh-tools);'
    + '整个插件入口不加载(不是只禁工具面),也不给本地等价物');
}

export const defineTool = await loadDefineTool();
