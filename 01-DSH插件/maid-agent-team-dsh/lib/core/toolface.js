/**
 * 做什么:工具面注册——maid_git/maid_board/maid_ask(vNext剪枝后精简为3件,总工具面10件)
 * 入口:registerToolFace(ctx, { LOGGER, DATA_ROOT, config })
 * 判据:桩ctx抓注册名单与check-surface.mjs输出一致;红=注册名单漂移
 * 变更:2026-11-25加maid_ask(不阻塞选项题面板,替代宿主ask_user_question)
 * 变更:2026-11-04大人令「长不执行」:2026-11-03桌面优先重构:删maid_probe;defineTool改静态import
 * 2026-12-01(Gemini 4 Neon): maid_board描述staleMinutes默认值对齐deskassist的24分钟(判据:check-surface.mjs)
 * 2026-12-02(Gemini 4 Neon): vNext第1剪——移除toolface-collab(8件)、maid_target、maid_assign,保留maid_board共10件工具面
 * 2026-12-03(Gemini 4 Neon): 优化maid_ask工具描述,明确多题/慢看优先用maid_ask与approval快捷Y/N/D确认
 * ⚠ 踩过:工具注册必须经由ctx.tools.register，否则调用不进calls日志(本仓早期漏包过，审计面整段空)
 */
import * as gitx from '../modules/gitx.js';
import * as deskassist from '../modules/deskassist.js';
import * as ask from '../modules/ask.js';
import { toolSpec } from './tool-spec.js';
import { defineTool } from './define-tool.js';

export async function registerToolFace(ctx, { LOGGER, DATA_ROOT, config }) {
 // ── git嵌入:把「读数/分类/受控提交」收成一个工具 ──
  try {
    if (typeof ctx.tools?.register === 'function') {
      ctx.tools.register(defineTool(toolSpec(
        'maid_git',
        'git 闸：status（默认）读分支/HEAD/脏项与未跟踪；classify 按仓内六类判路径归属；commit 仅在非 main 提交（allowMain 只给大人明示时），message 写产物与判据。返回 ok/action/text。',
        {
          action: { type: 'string', description: 'status（默认）| classify | commit' },
          path: { type: 'string', description: '目标路径或目录（默认当前工作目录）；classify/commit 都按它定仓' },
          message: { type: 'string', description: 'commit 时的提交信息：写清产物与判据读数' },
          allowMain: { type: 'boolean', description: '允许在 main 上提交（仅大人明示时用）' },
        },
        [['ok', 'boolean'], ['action', 'string'], ['text', 'string']],
        (_a, v) => [{ type: 'text', text: 'maid_git｜' + v.action + '｜' + v.text }],
        function (args) {
          const action = String(args.action || 'status').toLowerCase();
          const target = args.path || process.cwd();
          if (action === 'classify') {
            const c = gitx.classifyPath(target);
            return Promise.resolve({ ok: true, action, text: c.class + ' ' + c.label + '（git：' + c.git + '）｜' + c.rule });
          }
          if (action === 'commit') {
            const r = gitx.commitAll(target, args.message, { allowMain: Boolean(args.allowMain) });
            const _txt = r.ok ? ('已提交 ' + r.sha + ' @' + r.branch) : (r.noChanges ? String(r.error) : String(r.error || '提交失败'));
            return Promise.resolve({ ok: Boolean(r.ok), action, text: _txt });
          }
          const st = gitx.statusOf(target);
          const text = st.repo
            ? (st.repo + '｜' + st.branch + ' @' + st.head + '｜改动 ' + st.dirty + ' 项，未跟踪 ' + st.untracked + ' 项')
            : ('不在 git 仓库：' + target);
          return Promise.resolve({ ok: true, action: 'status', text });
        },
        undefined
      )));
      LOGGER.info('git 闸：maid_git 工具已注册（status／classify／commit）');
    }
  } catch (e) { LOGGER.warn('maid_git 注册失败：' + String((e && e.message) || e)); }

 // ── 桌面端助理职责:没有窗格、没有回件线 ⇒ 用任务板当底座 ──
  try {
    if (typeof ctx.tools?.register === 'function') {
      ctx.tools.register(defineTool(toolSpec(
        'maid_board',
        '看板汇总（只读）：把 team_task_list 的 tasks 压成待办/在办/已完成、谁在做什么、停滞超时该催；staleMinutes 默认 24。返回 total/text/nudgeCount。',
        {
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'team_task_list 返回的 tasks 原样传入（只读汇总）' },
          staleMinutes: { type: 'integer', description: '停滞阈值（分钟），默认 24。' },
        },
        [['total', 'integer'], ['text', 'string'], ['nudgeCount', 'integer']],
        (_a, v) => [{ type: 'text', text: 'maid_board｜' + v.text }],
        function (args) {
          const s = deskassist.summarize(args.tasks, { staleMinutes: args.staleMinutes });
          return Promise.resolve({ total: s.total, text: s.text, nudgeCount: s.nudge.length });
        },
        undefined
      )));
      LOGGER.info('桌面端助理：maid_board 已注册（只读；不改盘）');
    }
  } catch (e) { LOGGER.warn('助理工具注册失败：' + String((e && e.message) || e)); }

  // ── 选项题面板:不阻塞,开完就走,答案随时回填,不会因超时丢已答项 ──
  try {
    if (typeof ctx.tools?.register === 'function') {
      ctx.tools.register(defineTool(toolSpec(
        'maid_ask',
        '选项题面板(不阻塞):多题或需大人慢慢看的确认优先用maid_ask(无120s超时、逐题落盘不丢已答项);open开面板,answer回填,skip标记跳过,status查进度,close收口;五题型kind=approval/single/multi/fill/choice_extra,其中approval默认带Y/N/D快捷选项并支持Y/N/D快捷确认,返回ok/action/id/text',
        {
          action: { type: 'string', description: 'open | answer | skip | status | close' },
          id: { type: 'string', description: 'answer/skip/status/close 时的面板号' },
          questions: { type: 'string', description: 'open 用:JSON 数组字符串,每题 {id,kind,title,options[{value,label,desc}],maxSelect,minLen,maxLen,extraRequiredWhen,optional,scope{kind,target,detail},reversible,blocker}' },
          answers: { type: 'string', description: 'answer用:JSON对象字符串,{题目id:{choice:[],text:"",verdict:"approve|deny|defer"}}(approval亦支持直接传"Y"/"N"/"D"快捷确认)' },
          items: { type: 'string', description: 'skip 用:JSON 数组字符串,要跳过的题号;省略表示全部可选题' },
          dedupeKey: { type: 'string', description: 'open 用:同类动作同一目标的去重键,同键仍待答时复用旧卡' },
          author: { type: 'string', description: 'open 用:出题者名,缺省女仆长' },
        },
        [['ok', 'boolean'], ['action', 'string'], ['id', 'string'], ['text', 'string'], ['approval', 'string']],
        (_a, v) => [{ type: 'text', text: 'maid_ask｜' + v.action + '｜' + v.text }],
        function (args) {
          const action = String(args.action || 'open').toLowerCase();
          try {
            if (action === 'open') {
              const qs = typeof args.questions === 'string' ? JSON.parse(args.questions) : args.questions;
              const st = ask.openAsk(qs, {
                dedupeKey: String(args.dedupeKey || ''),
                author: { kind: 'maid', name: String(args.author || '女仆长') },
              });
              return Promise.resolve({ ok: true, action, id: st.id, text: ask.renderAsk(st), approval: 'none' });
            }
            if (action === 'answer') {
              const ans = typeof args.answers === 'string' ? JSON.parse(args.answers) : args.answers;
              const st = ask.answerAsk(args.id, ans);
              // 2026-12-06: 带出结构化审批结论, 门禁据此判票, 不再正则猜 answers 形态
              const approval = ask.summarizeApproval(st);
              return Promise.resolve({ ok: true, action, id: st.id, approval, text: ask.renderAsk(st) });
            }
            if (action === 'skip') {
              const items = typeof args.items === 'string' ? (args.items.trim() ? JSON.parse(args.items) : []) : (args.items || []);
              const st = ask.skipAsk(args.id, items);
              return Promise.resolve({ ok: true, action, id: st.id, text: ask.renderAsk(st), approval: 'none' });
            }
            if (action === 'status') {
              const s = ask.statusAsk(args.id);
              return Promise.resolve({ ok: true, action, id: s.state.id, text: ask.renderAsk(s.state) + '\n未答:' + (s.remaining.join(',') || '无'), approval: 'none' });
            }
            if (action === 'close') {
              const st = ask.closeAsk(args.id);
              return Promise.resolve({ ok: true, action, id: st.id, text: ask.renderAsk(st), approval: 'none' });
            }
            return Promise.resolve({ ok: false, action, id: String(args.id || ''), text: '未知 action', approval: 'none' });
          } catch (e) {
            return Promise.resolve({ ok: false, action, id: String(args.id || ''), text: '面板出错:' + String((e && e.message) || e), approval: 'none' });
          }
        }
      )));
    }
  } catch (e) {
    LOGGER?.warn?.('maid_ask 注册失败（不影响其余工具）:' + String(e && e.message || e));
  }
}
