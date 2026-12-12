/**
 * 做什么:maid-flow-dsh的插件入口与工具面——把open/review/resubmit/card/status五件事注册成maid_flow工具
 * 入口:apply(ctx) 由cordis loader调；导出name/inject/apply
 * 判据:node --check lib/flow/index.js；node scripts/check-surface.mjs(核对 maid_flow 注册与导出)；红＝注册名缺失或语法失败
 * 变更:2026-11-01(12-416)新建:此前只有CLI(bin: maid-flow)，宿主侧无工具面，模型调不到
 * 变更:2026-11-25 open增inquiry必填(改功能类需求先出问询件)
 * 2026-11-28(Gemini 4 Neon): 接入resubmit重提审核动作并兼容approved枚举(判据:node --check)
 * 2026-12-01(Gemini 4 Neon): 工具描述与未知action报错补齐resubmit(判据:node --check)
 * 2026-12-01(Gemini 4 Neon): 将open的inquiry改为可选(免捏造scratch/_inquiry.md)，保留writer!==reviewer防自审底线
 * ⚠ 踩过:这里**不许**照抄cli.mjs的process.exit——工具里exit会把整条会话带走；失败一律走返回值
 */
import { load, open, resubmit, review, status } from './store.js';
import { defineTool } from '../core/define-tool.js';

export const name = 'maid-flow-dsh';
export const inject = ['tools'];

/** 与cli.mjs的 --flag解析同义，但参数从工具入参来，不读argv */
function argsOf(a) {
  const acceptance = Array.isArray(a.acceptance) ? a.acceptance : a.acceptance ? [a.acceptance] : [];
  const scopes = Array.isArray(a.scopes) ? a.scopes : a.scopes ? [a.scopes] : [];
  return { acceptance, scopes };
}

export async function registerFlowTools(ctx, logger = console) {
  if (typeof ctx?.tools?.register !== 'function') {
    logger.info?.('[maid-flow] 工具面不可用（ctx.tools.register 缺失）⇒ maid_flow 未注册');
    return 0;
  }
  const offFlow = ctx.tools.register(defineTool({
    name: 'maid_flow',
    description: '任务流：open（必填 reviewer、writer；inquiry 可选问询件路径；acceptance 验收命令、scopes 写作用域；force 显式重开并留档旧状态）／review（approve|changes_requested，退回 notes 带文件:行号）／resubmit（退回修完重提审核）／status／card。不提交、不改任务板。返回 ok+record/status/error。',
    parameters: {
      action: { type: 'string', required: true, description: 'open | review | resubmit | status | card' },
      task: { type: 'string', description: 'task-<数字>（status 可省略，默认读 current.json 当前任务）' },
      acceptance: { type: 'array', items: { type: 'string' }, description: 'open 用：验收命令清单（收单/四审的判据读数来源）' },
      inquiry: { type: 'string', description: 'open 可选：问询件路径（复杂功能改动时可附，无需强行捏造临时文件）' },
      scopes: { type: 'array', items: { type: 'string' }, description: 'open 用：写作用域前缀；派单与收单都按它核越界' },
      verdict: { type: 'string', description: 'review 用：approve | changes_requested' },
      notes: { type: 'array', items: { type: 'string' }, description: 'review / resubmit 用：裁决理由、重提说明与未验项；退回须带 文件:行号' },
      reviewer: { type: 'string', description: 'reviewer 名，默认女仆长' },
      writer: { type: 'string', description: 'open必填:写这单的人,不能与reviewer同一个' },
      force: { type: 'boolean', description: 'open用:任务已存在时显式重开;旧主状态与侧车留档,失败可恢复' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, error: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value && value.ok === false ? String(value.error ?? '失败') : JSON.stringify(value).slice(0, 4000) }],
    },
    async execute(a = {}) {
      const task = String(a.task ?? '').trim();
      if (a.action === 'status' && !task) {
        try {
          return { ok: true, status: status() };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }
      if (!/^task-\d+$/.test(task)) return { ok: false, error: 'task 必须是 task-<数字>' };
      const { acceptance, scopes } = argsOf(a);
      try {
        if (a.action === 'open') {
          // store侧硬约束:写的人不许自审 ⇒ reviewer 缺省回退「女仆长」，writer 必填
          const reviewer = String(a.reviewer ?? '').trim() || '女仆长';
          const writer = String(a.writer ?? '').trim();
          if (!writer) return { ok: false, error: 'open 必须给 writer（写这单的人）' };
          if (writer === reviewer) return { ok: false, error: 'writer 不能与 reviewer 是同一个' };
          // 2026-12-01(Gemini 4 Neon): inquiry改为可选，不再强迫捏造scratch/_inquiry.md
          const inquiry = String(a.inquiry ?? '').trim();
          return { ok: true, record: open({ task, acceptance, scopes, reviewer, inquiry, writer, force: Boolean(a.force) }) };
        }
        if (a.action === 'resubmit') {
          return { ok: true, record: resubmit({ task, note: Array.isArray(a.notes) ? a.notes.join(';') : String(a.notes ?? '') }) };
        }
        if (a.action === 'review') {
          const verdict = (a.verdict === 'approve' || a.verdict === 'approved') ? 'approve' : a.verdict === 'changes_requested' ? 'changes_requested' : a.verdict;
          if (verdict !== 'approve' && verdict !== 'changes_requested') return { ok: false, error: 'verdict 只能是 approve/approved 或 changes_requested' };
          const reviewer = String(a.reviewer ?? '').trim() || '女仆长';
          return { ok: true, record: review({ task, verdict, notes: Array.isArray(a.notes) ? a.notes : a.notes ? [a.notes] : [], reviewer }) };
        }
        if (a.action === 'status') return { ok: true, status: status(task) };
        if (a.action === 'card') {
          const rec = load(task);
          if (!rec) return { ok: false, error: '没有这条任务流：' + task };
          return { ok: true, record: rec };
        }
        return { ok: false, error: 'action 只能是 open／review／resubmit／status／card' };
      } catch (e) {
        // 工具面不抛:失败一律返回值,半条流由store自己回滚
        return { ok: false, error: String((e && e.message) || e) };
      }
    },
  }));
  if (typeof ctx.effect === 'function' && typeof offFlow === 'function') ctx.effect(() => offFlow);
  logger.info?.('[maid-flow] 工具面已注册：maid_flow（1 件）');
  return 1;
}

export async function apply(ctx) {
  await registerFlowTools(ctx, ctx.logger ?? console);
}
