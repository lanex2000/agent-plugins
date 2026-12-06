/**
 * 做什么:宿主判定与分工载体选择(桌面端单档:只有智能体团队一条路)
 * 入口:NAME、detect、recommend、describe
 * 判据:node --check；recommend在solo/判据未过时都回solo(why说明为什么不开团)，判据过了回teammate
 * 变更:2026-11-04大人令「长不执行」:solo/判据未过的why改hold口径；2026-11-23大人令「默认自己动手」:why删只读档与「长不许动盘」，改为自己动手、开团须点名
 * 变更:2026-11-03桌面优先重构:删TUI(开窗格)分支与pane判定，宿主恒为dsh
 * 变更:2026-12-03profile未上报时按现役desktop档兜底(桌面宿主不注入DSH_PROFILE)
 * ⚠ 踩过:载体判定原先散在提示词里，两套写法迟早记混 ⇒ 收敛到这一处，工具与注入段都读它
 */
export const NAME = 'host';

/** 判定宿主(只读环境变量，不探测进程):TUI已退役，其余档一律按桌面处理 */
export function detect(env = process.env) {
  const profile = String(env.DSH_PROFILE || '').toLowerCase();
  let host = 'dsh';
  if (profile.includes('headless')) host = 'headless';
  else if (profile.includes('web')) host = 'web';
  return {
    host,
    // 2026-12-03:桌面宿主不注入DSH_PROFILE,未上报时按现役desktop档兜底;web/headless仍由env显式给
    profile: profile || 'desktop',
    caps: { agentTeams: host === 'dsh' || host === 'web' },
  };
}

/**
 * 分工载体:先看模式，再看判据，最后按宿主选载体
 * @param {{mode?:string, canSplit?:boolean}} p
 */
export function recommend(p = {}, env = process.env) {
  const d = detect(env);
  const mode = String(p.mode || 'solo');
  if (mode === 'solo') {
    return { ...d, channel: 'solo', why: '模式 solo：单格；默认自己动手，唯一例外是大人点名开团。' };
  }
  if (!p.canSplit) {
    return { ...d, channel: 'solo', why: '分工判据未过（三条不同时成立）：自己动手；齐了也只报可以叫，开团须大人点名。' };
  }
  if (d.caps.agentTeams) {
    return { ...d, channel: 'teammate', why: '用智能体团队（team_task_create → spawn_teammate → send_message），最多 5 位女仆、全体≤6 人。' };
  }
  return { ...d, channel: 'solo', why: '宿主没有团队工具：自己动手。' };
}

/** 注入段用的一行摘要 */
export function describe(env = process.env) {
  const d = detect(env);
  const channel = d.caps.agentTeams ? '智能体团队' : '单格';
  return '宿主=' + d.host + '（profile=' + d.profile + '）｜分工载体=' + channel;
}
