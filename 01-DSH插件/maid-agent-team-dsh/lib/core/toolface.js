/**
 * 做什么:工具面注册——maid_git、maid_team(board|split)、maid_ask
 * 入口:registerToolFace(ctx, { LOGGER, DATA_ROOT, config })
 * 判据:桩ctx抓注册名单与check-surface.mjs输出一致；红＝注册名单漂移
 * 变更:2026-11-25 加 maid_ask；2026-12-01~03(Gemini 4 Neon): staleMinutes 对齐 24 分钟、移除旧 collab 工具与 maid_target/maid_assign、优化 maid_ask 描述
 * 2026-12-12(Gemini 4 Neon): 合并 maid_split 与 maid_board 为 maid_team(action=board|split)；maid_ask 统一出参(approval/teamApproved/dedupeKey)并透传 sessionId+turnSeq
 * 2026-12-17(Gemini 4 Neon): v10 maid_team(board) 透出 danglingCount 与 danglingIds
 * ⚠ 踩过:工具注册必须经由ctx.tools.register，否则调用不进calls日志(本仓早期漏包过，审计面整段空)
 */
import * as gitx from '../modules/gitx.js';
import * as deskassist from '../modules/deskassist.js';
import * as division from '../modules/division.js';
import * as ask from '../modules/ask.js';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import { AUQ_WORK_L2_RE, AUQ_HOLD_L1_RE } from '../../../_shared/core/auq-match.mjs';
import { toolSpec } from './tool-spec.js';
import { defineTool } from './define-tool.js';

// === 工具面注册入口 ===
export async function registerToolFace(ctx, { LOGGER, DATA_ROOT, config }) {
  // === Git受控提交工具 ===
  try {
    if (typeof ctx.tools?.register === 'function') {
      const offGit = ctx.tools.register(defineTool(toolSpec(
        'maid_git',
        'git 闸：status（默认）读分支/HEAD/脏项与未跟踪；classify 按仓内六类判路径归属；commit 仅在非 main 提交（allowMain 只给大人明示时），message 写产物与判据;返回 ok/action/text',
        {
          action: { type: 'string', description: 'status（默认）| classify | commit' },
          path: { type: 'string', description: '目标路径或目录（默认当前工作目录）；classify/commit 都按它定仓' },
          message: { type: 'string', description: 'commit 时的提交信息：写清产物与判据读数' },
          allowMain: { type: 'boolean', description: '允许在 main 上提交（仅大人明示时用）' },
        },
        [['ok', 'boolean'], ['action', 'string'], ['text', 'string']],
        (_a, v) => [{ type: 'text', text: 'maid_git｜' + v.action + '｜' + v.text }],
        function (args = {}) {
          const rawAction = String(args?.action ?? '').trim().toLowerCase();
          const action = rawAction || 'status';
          const target = args?.path || process.cwd();
          if (action === 'classify') {
            const c = gitx.classifyPath(target);
            return Promise.resolve({ ok: true, action, text: c.class + ' ' + c.label + '（git：' + c.git + '）｜' + c.rule });
          }
          if (action === 'commit') {
            const r = gitx.commitAll(target, args?.message, { allowMain: Boolean(args?.allowMain) });
            const _txt = r.ok ? ('已提交 ' + r.sha + ' @' + r.branch) : (r.noChanges ? String(r.error) : String(r.error || '提交失败'));
            return Promise.resolve({ ok: Boolean(r.ok), action, text: _txt });
          }
          if (action === 'status') {
            const st = gitx.statusOf(target);
            const text = st.repo
              ? (st.repo + '｜' + st.branch + ' @' + st.head + '｜改动 ' + st.dirty + ' 项，未跟踪 ' + st.untracked + ' 项')
              : ('不在 git 仓库：' + target);
            return Promise.resolve({ ok: true, action: 'status', text });
          }
          return Promise.resolve({ ok: false, action, text: '未知 action：' + action + '（仅支持 status／classify／commit）' });
        },
        undefined
      )));
      if (typeof ctx.effect === 'function' && typeof offGit === 'function') ctx.effect(() => offGit);
      LOGGER.info('git 闸：maid_git 工具已注册（status／classify／commit）');
    }
  } catch (e) { LOGGER.warn('maid_git 注册失败：' + String((e && e.message) || e)); }

  // === 团队分工与看板 ===
  try {
    if (typeof ctx.tools?.register === 'function') {
      const offTeam = ctx.tools.register(defineTool({
        name: 'maid_team',
        description: '团队只读辅助统一入口(不改盘):action=board 汇总 team_task_list 任务板(待办/在办/已完成/超时催办/悬空未结,staleMinutes 默认 24);action=split 跑分工四判据闸(块数>=2/每块改盘/串行更慢/写域不重叠,块>=3 或现役>=4 走 team 其余 duo,判据齐仍须大人点名)',
        parameters: {
          action: { type: 'string', required: true, description: 'board | split' },
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'board 用:team_task_list 返回的 tasks 原样传入' },
          staleMinutes: { type: 'integer', description: 'board 用:停滞阈值(分钟),默认 24' },
          blocks: { type: 'integer', description: 'split 用:能切出的互不依赖的块数' },
          allWrite: { type: 'boolean', description: 'split 用:每块都要动手改盘吗' },
          serialSlower: { type: 'boolean', description: 'split 用:一个人串行做是否明显更慢' },
          sameFile: { type: 'boolean', description: 'split 用:是否有两块要写同一个文件(仅未给 scopesA/B 时兼容兜底)' },
          scopesA: { type: 'array', items: { type: 'string' }, description: 'split 用:A 块写作用域前缀列表' },
          scopesB: { type: 'array', items: { type: 'string' }, description: 'split 用:B 块写作用域前缀列表' },
          members: { type: 'integer', description: 'split 用:现役人数(含长):块数>=3 或现役>=4 走 team,其余 duo' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean', required: true },
              action: { type: 'string', required: true },
              text: { type: 'string', required: true },
              total: { type: 'integer' },
              nudgeCount: { type: 'integer' },
              danglingCount: { type: 'integer' },
              danglingIds: { type: 'array', items: { type: 'string' } },
              verdict: { type: 'string' },
              mode: { type: 'string' },
              fails: { type: 'array', items: { type: 'string' } },
              note: { type: 'string' },
            },
          },
          render: (_a, v) => [{ type: 'text', text: 'maid_team｜' + String(v?.action ?? '') + '｜' + String(v?.text ?? '') }],
        },
        execute(args = {}) {
          const action = String(args?.action || '').trim().toLowerCase();
          try {
            if (action === 'board') {
              const s = deskassist.summarize(args.tasks, { staleMinutes: args.staleMinutes });
              return Promise.resolve({
                ok: true,
                action: 'board',
                total: s.total,
                text: s.text,
                nudgeCount: s.nudge.length,
                danglingCount: s.danglingCount,
                danglingIds: s.danglingIds,
              });
            }
            if (action === 'split') {
              const scopes = (Array.isArray(args.scopesA) || Array.isArray(args.scopesB))
                ? { a: Array.isArray(args.scopesA) ? args.scopesA : [], b: Array.isArray(args.scopesB) ? args.scopesB : [] }
                : null;
              const r = division.judge({ ...args, scopes, members: args.members });
              const note = r.fails.length ? 'hold：判据不齐，先自己动手（违 ' + r.fails.length + ' 条）' : '三条判据齐，仍须大人点名才开团';
              const text = r.verdict + ' → ' + r.mode + (r.fails.length ? '｜' + r.fails.join('；') : '');
              return Promise.resolve({ ok: true, action: 'split', verdict: r.verdict, mode: r.mode, fails: r.fails, note, text });
            }
            return Promise.resolve({ ok: false, action: action || '(空)', text: '未知 action（仅支持 board／split）' });
          } catch (e) {
            return Promise.resolve({ ok: false, action: action || '(空)', text: 'maid_team 出错：' + String((e && e.message) || e) });
          }
        },
      }));
      if (typeof ctx.effect === 'function' && typeof offTeam === 'function') ctx.effect(() => offTeam);
      LOGGER.info('团队辅助：maid_team 已注册（board／split，只读不改盘）');
    }
  } catch (e) { LOGGER.warn('团队辅助工具注册失败：' + String((e && e.message) || e)); }

  // === 选项题面板工具 ===
  try {
    if (typeof ctx.tools?.register === 'function') {
      const askReply = (ok, action, id, text, state = null) => {
        const approval = state ? ask.summarizeApproval(state) : 'none';
        const teamApproved = Boolean(state && approval === 'approve' && ask.isTeamPanel(state));
        return Promise.resolve({
          ok,
          action,
          id: String(state?.id ?? id ?? ''),
          text,
          approval,
          teamApproved,
          dedupeKey: String(state?.dedupeKey || ''),
        });
      };
      const offAsk = ctx.tools.register(defineTool(toolSpec(
        'maid_ask',
        '纯文本落盘问答台账(无Web GUI弹窗/按钮):单题快捷审批优先用宿主ask_user_question;多题或需大人慢慢看的确认再用maid_ask(无120s超时、逐题落盘不丢已答项),open后必须把返回题面与Y/N/D选项原样贴进本轮对话正文给大人看;open开卡,answer回填,skip标记跳过,status查进度,close收口;五题型kind=approval/single/multi/fill/choice_extra,其中approval默认带Y/N/D快捷选项并支持Y/N/D快捷确认,返回ok/action/id/text/approval/teamApproved/dedupeKey',
        {
          action: { type: 'string', description: 'open | answer | skip | status | close' },
          id: { type: 'string', description: 'answer/skip/status/close 时的面板号' },
          questions: { type: 'string', description: 'open 用:原生数组或 JSON 数组字符串,每题 {id,kind,title,options[{value,label,desc}],maxSelect,minLen,maxLen,extraRequiredWhen,optional,scope{kind,target,detail},reversible,blocker}' },
          answers: { type: 'string', description: 'answer 用:原生对象或 JSON 对象字符串,{题目id:{choice:[],text:"",verdict:"approve|deny|defer"}}(approval亦支持直接传"Y"/"N"/"D"快捷确认)' },
          items: { type: 'string', description: 'skip 用:原生数组或 JSON 数组字符串,要跳过的题号;省略表示全部可选题' },
          dedupeKey: { type: 'string', description: 'open 用:同类动作同一目标的去重键,同键仍待答时复用旧卡' },
          author: { type: 'string', description: 'open 用:出题者名,缺省女仆长' },
        },
        [['ok', 'boolean'], ['action', 'string'], ['id', 'string'], ['text', 'string'], ['approval', 'string'], ['teamApproved', 'boolean'], ['dedupeKey', 'string']],
        (_a, v) => [{ type: 'text', text: 'maid_ask｜' + v.action + '｜' + v.text }],
        function (rawArgs, execCtx) {
          const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};
          const action = String(args.action || 'open').toLowerCase();
          const sid = resolveSessionId(execCtx, { fallback: 'global' });
          const turnOpts = { sessionId: sid, turnSeq: division.getUserTurnSeq(sid) };
          try {
            if (action === 'open') {
              const rawQs = typeof args.questions === 'string' ? JSON.parse(args.questions) : args.questions;
              const qs = (rawQs && !Array.isArray(rawQs) && typeof rawQs === 'object') ? [rawQs] : rawQs;
              const st = ask.openAsk(qs, {
                dedupeKey: String(args.dedupeKey || ''),
                author: { kind: 'maid', name: String(args.author || '女仆长') },
                ...turnOpts,
              });
              const openText = ask.renderAsk(st) + '\n[纯文本台账·无GUI弹窗] 宿主界面不会渲染此卡片,你必须把上面题面与 Y/N/D 选项原样贴进本轮对话正文给大人看,停步等大人文字回复后再跨轮调 action=answer(严禁让大人点不存在的弹窗,严禁同轮自答或继续开团/派活)';
              return askReply(true, action, st.id, openText, st);
            }
            if (action === 'answer') {
              const ans = typeof args.answers === 'string' ? JSON.parse(args.answers) : args.answers;
              const st = ask.answerAsk(args.id, ans, undefined, turnOpts);
              if (st && st.newlyTeamApproved === true) {
                const items = Array.isArray(st.items) ? st.items : [];
                const metaText = [st.dedupeKey, ...items.flatMap((q) => [q?.id, q?.title])].filter(Boolean).join(' ');
                const ansText = items.flatMap((q) => {
                  const a = st.answers?.[q?.id];
                  if (!a || a.skipped) return [];
                  return [a.text, ...(Array.isArray(a.choice) ? a.choice : [])].filter(Boolean);
                }).join(' ');
                const rawHold = AUQ_HOLD_L1_RE.test(ansText);
                const rawWork = AUQ_WORK_L2_RE.test(ansText);
                const metaHold = AUQ_HOLD_L1_RE.test(metaText);
                const metaWork = AUQ_WORK_L2_RE.test(metaText);
                const grantLv = rawHold ? 1 : (rawWork ? 2 : (!metaHold && metaWork ? 2 : 1));
                division.noteStructuredGrant(sid, grantLv);
              }
              return askReply(true, action, st.id, ask.renderAsk(st), st);
            }
            if (action === 'skip') {
              const items = typeof args.items === 'string' ? (args.items.trim() ? JSON.parse(args.items) : []) : (args.items || []);
              const st = ask.skipAsk(args.id, items, undefined, turnOpts);
              return askReply(true, action, st.id, ask.renderAsk(st), st);
            }
            if (action === 'status') {
              const s = ask.statusAsk(args.id);
              return askReply(true, action, s.state.id, ask.renderAsk(s.state) + '\n未答:' + (s.remaining.join(',') || '无'), s.state);
            }
            if (action === 'close') {
              const st = ask.closeAsk(args.id, turnOpts);
              return askReply(true, action, st.id, ask.renderAsk(st), st);
            }
            return askReply(false, action, args.id, '未知 action');
          } catch (e) {
            return askReply(false, action, args.id, '面板出错:' + String((e && e.message) || e));
          }
        }
      )));
      if (typeof ctx.effect === 'function' && typeof offAsk === 'function') ctx.effect(() => offAsk);
    }
  } catch (e) {
    LOGGER?.warn?.('maid_ask 注册失败（不影响其余工具）:' + String(e && e.message || e));
  }
}
