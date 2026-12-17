/**
 * 做什么:deskassist.js —— 桌面端的「助理」职责(2026-10-23 大人令:把TUI那套分工搬到没有窗格的一侧)
 * 入口:NAME、STALE_MINUTES、shapeCheck、scopeHeaderCheck、summarize
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-10-28 样式梳理(task-28):补五段头与「可吞:」注释；行为未改
 * ⚠ 踩过:(暂无)
 *
 * TUI侧助理靠格位:催办走maid_report/maid_ack的回件线，汇总靠读台账
 * 桌面侧没有格、没有台账回件线 ⇒ 换成**团队任务板**当底座:
 * · 汇总 ＝ 读任务板(状态/归属/阻塞/更新时间)；
 * · 催办 ＝ 找出久未更新的在办项(只报不改盘)；
 * · 派单 ＝ 校验任务形状(写作用域/分支/验收标准齐不齐)再让人去建
 * 本件只做判据与汇总，**不代替模型调宿主工具**——插件拿不到team_task_* 的调用权
 */
export const NAME = 'deskassist';

/** 停滞阈值:在办项超过这个分钟数没更新就算该催(2026-10-31 大人令 30 → 16 → 24 分钟)。 */
export const STALE_MINUTES = 24;

/** 任务形状:写作用域、分支、验收标准三样，缺一不许派 */
export function shapeCheck(t = {}) {
  const subject = String(t.subject || '').trim();
  const desc = String(t.description || '');
  const scopes = Array.isArray(t.writeScopes) ? t.writeScopes.filter(Boolean) : [];
  const fails = [];
  if (!subject) fails.push('缺任务标题');
  if (desc.length < 40) fails.push('描述太短（背景/目标/验收写不开）');
  if (!/(验收|判据|怎么验)/.test(desc)) fails.push('缺验收标准');
  if (!scopes.length) fails.push('缺写作用域（write_scopes）');
  if (!/(分支|branch|worktree|工作树)/i.test(desc)) fails.push('缺分支/worktree 口径');
  return { ok: fails.length === 0, fails, why: fails.join('；') };
}

/** 进门 3 行口径结构校验:范围上限 / 明确不动区 / 完工判据 */
export function scopeHeaderCheck(text = '') {
  const s = String(text || '');
  const fails = [];
  if (!/(范围上限|范围)/.test(s)) fails.push('缺「范围上限」行');
  if (!/(明确不动区|不动区|禁碰|不动)/.test(s)) fails.push('缺「明确不动区」行');
  if (!/(完工判据|验收判据|验收标准)/.test(s)) fails.push('缺「完工判据」行');
  return { ok: fails.length === 0, fails, why: fails.join('；') };
}

function computeAgeMinutes(iso, now) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((now - t) / 60000));
}

function buildText(rows, byStatus, nudge) {
  if (!rows.length) return '任务板是空的';
  let s = '共 ' + rows.length + ' 条：待办 ' + byStatus.pending + '／在办 ' + byStatus.in_progress + '／已完成 ' + byStatus.completed;
  if (!nudge.length) return s + '｜无停滞项';
  const items = nudge.map((r) => r.owner + '「' + r.subject + '」' + r.age + ' 分钟未动');
  return s + '｜该催 ' + nudge.length + ' 条：' + items.join('、');
}

/**
 * 汇总任务板:分组、谁在做什么、哪些该催。纯函数
 * @param {Array} tasks宿主任务板条目(id/subject/status/ownerName/writeScopes/blockedBy)
 * @param {{now?:number, staleMinutes?:number}} opt
 */
export function summarize(tasks = [], opt = {}) {
  const now = Number(opt.now || Date.now());
  const rawStale = opt.staleMinutes == null || opt.staleMinutes === '' ? NaN : Number(opt.staleMinutes);
  const stale = Number.isFinite(rawStale) ? Math.max(1, Math.trunc(rawStale)) : STALE_MINUTES;
  const rows = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && typeof t === 'object' && !Array.isArray(t))
    .map((t) => {
    const mins = computeAgeMinutes(t.updatedAt || t.createdAt, now);
    return {
      id: t.id || '?',
      subject: String(t.subject || '(无标题)').slice(0, 60),
      status: String(t.status || 'pending'),
      owner: t.owner || t.ownerName || '未指派',
      blocked: Array.isArray(t.blockedBy) ? t.blockedBy.length : 0,
      scopes: Array.isArray(t.writeScopes) ? t.writeScopes.length : 0,
      age: mins,
      stale: t.status === 'in_progress' && mins !== null && mins >= stale,
    };
  });
  const byStatus = { pending: 0, in_progress: 0, completed: 0 };
  for (const r of rows) if (r.status in byStatus) byStatus[r.status] += 1;
  const nudge = rows.filter((r) => r.stale);
  const dangling = rows.filter((r) => r.status !== 'completed' && r.status !== 'closed' && r.status !== 'cancelled');
  return {
    total: rows.length,
    byStatus,
    rows,
    nudge: nudge.map((r) => ({ id: r.id, subject: r.subject, owner: r.owner, age: r.age })),
    danglingCount: dangling.length,
    danglingIds: dangling.map((r) => r.id),
    text: buildText(rows, byStatus, nudge) + (dangling.length ? '｜悬空未结 ' + dangling.length + ' 条' : ''),
  };
}

