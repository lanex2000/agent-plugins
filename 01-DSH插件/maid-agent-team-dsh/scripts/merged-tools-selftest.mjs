#!/usr/bin/env node
/**
 * 做什么:merged-tools-selftest.mjs —— 新合并工具离线自检(maid_session/maid_team/skill/maid_review + 多会话 spawnGate 并发隔离)
 * 入口:node scripts/merged-tools-selftest.mjs
 * 判据:纯离线跨平台运行(不依赖宿主 @deepseek-ai/dsh-tools 与本机 dsh-inbox 服务),末行打印 MERGED TOOLS SELFTEST PASS;任一断言失败非零退出
 * 变更:2026-12-12 新建——覆盖 maid_session(参数校验/list/send/read/waitMs 钳制)、maid_team(board/split + spawnGate 多会话并发隔离)、skill(list/load)、maid_review(scope 分支)与 ctx.effect 清理链
 * ⚠ 踩过:离线环境无宿主 defineTool 且本机 8799 端口可能被真实服务占用,通过 node:module.register 拦截 define-tool.js 与 node:http 实现零端口零外部依赖单测
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const tempRoot = mkdtempSync(join(tmpdir(), 'maid-merged-selftest-'));
const tempRepo = join(tempRoot, 'git-repo');

// 离线重定向数据根,绝不触碰真实 _logs 或 ~/.dsh
process.env.MAID_TEAM_LOG_DIR = tempRoot;
process.env.MAID_TEAM_GATE_DIR = tempRoot;

// 注册离线 ESM 加载钩子:桩化 define-tool.js 与 node:http(仅用于 maid_session 离线 RPC 桩)
const loaderCode = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'node:http' && context.parentURL && context.parentURL.includes('session-bridge.js')) {
    return { url: 'mock://node-http', shortCircuit: true };
  }
  const resolved = await nextResolve(specifier, context);
  if (resolved.url.endsWith('/lib/core/define-tool.js')) {
    return { url: 'mock://define-tool', shortCircuit: true };
  }
  return resolved;
}

export async function load(url, context, nextLoad) {
  if (url === 'mock://define-tool') {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export const defineTool = (spec) => spec;',
    };
  }
  if (url === 'mock://node-http') {
    return {
      format: 'module',
      shortCircuit: true,
      source: \`
        import { EventEmitter } from 'node:events';
        export function request(opts, onRes) {
          const req = new EventEmitter();
          let body = '';
          req.write = (chunk) => { body += String(chunk); };
          req.destroy = (err) => { if (err) queueMicrotask(() => req.emit('error', err)); };
          req.end = () => {
            queueMicrotask(() => {
              const handler = globalThis.__MAID_MOCK_HTTP__;
              if (typeof handler !== 'function') {
                req.emit('error', new Error('mock http handler missing'));
                return;
              }
              const parsed = JSON.parse(body || '{}');
              let reply;
              try {
                reply = handler(parsed, opts) || { statusCode: 200, body: '{}' };
              } catch (err) {
                req.emit('error', err);
                return;
              }
              if (reply && reply.error) {
                req.emit('error', reply.error);
                return;
              }
              const res = new EventEmitter();
              res.statusCode = reply.statusCode ?? 200;
              onRes(res);
              const payload = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
              res.emit('data', Buffer.from(payload, 'utf8'));
              res.emit('end');
            });
          };
          return req;
        }
      \`,
    };
  }
  return nextLoad(url, context);
}
`;

register('data:text/javascript;base64,' + Buffer.from(loaderCode, 'utf8').toString('base64'));

function createMockCtx() {
  const tools = new Map();
  const hooks = new Map();
  const sections = [];
  const effects = [];
  const disposedTools = [];
  const skills = [];
  const toolsSvc = {
    register(tool) {
      tools.set(tool.name, tool);
      return () => {
        disposedTools.push(tool.name);
        tools.delete(tool.name);
      };
    },
    definitions: () => [...tools.values()],
    restrict: () => () => {},
  };
  const skillsSvc = { register: (s) => skills.push(s) };
  const services = { tools: toolsSvc, skills: skillsSvc };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: toolsSvc,
    systemPrompt: { section: (s) => sections.push(s) },
    get: (k) => services[k] ?? null,
    provide: (k, v) => { services[k] = v; },
    emit() {},
    on(ev, fn) {
      if (!hooks.has(ev)) hooks.set(ev, []);
      hooks.get(ev).push(fn);
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
  };
  return { ctx, tools, hooks, effects, disposedTools };
}

const keepAlive = setInterval(() => {}, 1000);
try {
  // ── 0. 静态与全量装配检查(index.js apply) ──
  const indexCode = readFileSync(join(__dir, '../lib/index.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.ok(!indexCode.includes('spawnGate.sessionId'), 'lib/index.js 不得残留 spawnGate.sessionId 全局单槽');
  assert.ok(!indexCode.includes('noteSession('), 'lib/index.js 不得残留 spawnGate.noteSession 全局写槽');

  const plugin = await import('../lib/index.js');
  const division = await import('../lib/modules/division.js');
  const { ctx, tools, hooks, effects, disposedTools } = createMockCtx();
  await plugin.apply(ctx, {});

  for (const name of ['maid_session', 'maid_team', 'skill', 'maid_review', 'maid_mode']) {
    assert.ok(tools.has(name), '装配后必须注册工具: ' + name);
  }

  // ── 1. maid_session: 参数校验、list/send/read 分派与 waitMs 边界钳制 ──
  const maidSession = tools.get('maid_session');
  const rpcCalls = [];
  let readPollCount = 0;
  let mockMode = 'normal';
  globalThis.__MAID_MOCK_HTTP__ = (payload, opts) => {
    const name = payload?.params?.name;
    const args = payload?.params?.arguments || {};
    rpcCalls.push({ name, args, opts });
    if (mockMode === 'inbox-down') {
      const e = new AggregateError([Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8799'), { code: 'ECONNREFUSED' })], '');
      return { error: e };
    }
    if (name === 'inbox_list') {
      if (mockMode === 'list-error') return { statusCode: 500, body: { error: { code: -32000, message: 'inbox down' } } };
      if (mockMode === 'list-empty') return { statusCode: 200, body: { result: { content: [{ text: '当前没有会话' }] } } };
      return { statusCode: 200, body: { result: { content: [{ text: 'session-alpha (active)' }] } } };
    }
    if (name === 'inbox_send') {
      return { statusCode: 200, body: { result: { content: [{ text: '已投进会话 session-target(queue·requestId=fa912cf8-1234-5678)' }] } } };
    }
    if (name === 'inbox_read') {
      readPollCount += 1;
      if (mockMode === 'read-fail') return { statusCode: 200, body: { result: { isError: true, content: [{ text: 'read failed' }] } } };
      if (mockMode === 'read-receipt') return { statusCode: 200, body: { result: { content: [{ text: '收到回执 OK' }] } } };
      return { statusCode: 200, body: { result: { content: [{ text: '历史回复内容' }] } } };
    }
    return { statusCode: 400, body: { error: 'unknown tool' } };
  };

  // 1a. 参数校验:未知/空 action 与 send 缺正文
  const sBadAction = await maidSession.execute({ action: 'delete' }, {});
  assert.equal(sBadAction.ok, false);
  assert.ok(sBadAction.detail.includes('未知 action'));

  const sBlankText = await maidSession.execute({ action: 'send', text: '   ' }, {});
  assert.equal(sBlankText.ok, false);
  assert.equal(sBlankText.detail, 'send 缺少 text 正文');

  // 1b. list 分派:正常列表、空列表提示与错误透传
  const sList = await maidSession.execute({ action: 'list' }, { agent: { session: { id: 'sess-self-1' } } });
  assert.equal(sList.ok, true);
  assert.ok(sList.detail.includes('session-alpha') && sList.detail.includes('sess-self-1'));

  mockMode = 'list-empty';
  const sListEmpty = await maidSession.execute({ action: 'list' }, { agent: { session: { id: 'sess-self-1' } } });
  assert.equal(sListEmpty.ok, true);
  assert.ok(sListEmpty.detail.includes('宿主行为，非故障'));

  mockMode = 'list-error';
  const sListErr = await maidSession.execute({ action: 'list' }, { agent: { session: { id: 'sess-self-1' } } });
  assert.equal(sListErr.ok, false);
  assert.ok(sListErr.detail.includes('inbox down'));

  // 1c. send 分派 + waitMs 负值/非数钳制为 0(不触发 inbox_read 轮询)
  mockMode = 'normal';
  readPollCount = 0;
  const sSendZero = await maidSession.execute(
    { action: 'send', text: '你好', to: 'session-target', mode: 'steer', waitMs: -500 },
    { agent: { session: { id: 'sess-self-1' } } }
  );
  assert.equal(sSendZero.ok, true);
  assert.equal(readPollCount, 0, 'waitMs<=0 钳制为 0,不得触发 inbox_read 轮询');
  const lastSend = rpcCalls.filter((c) => c.name === 'inbox_send').at(-1);
  assert.equal(lastSend.args.sessionId, 'session-target');
  assert.equal(lastSend.args.mode, 'steer');
  assert.ok(lastSend.args.text.includes('[from sess-self-1]'));

  // 1d. send + waitMs > 0 轮询即时回执
  mockMode = 'read-receipt';
  readPollCount = 0;
  const sSendWait = await maidSession.execute(
    { action: 'send', text: 'ping', waitMs: 600 },
    { agent: { session: { id: 'sess-self-1' } } }
  );
  assert.equal(sSendWait.ok, true);
  assert.ok(readPollCount >= 1, 'waitMs>0 必须轮询 inbox_read');
  assert.ok(sSendWait.detail.includes('[即时回执] 收到回执 OK'));

  // 1e. waitMs 超上限钳制到 8000(利用 read-fail 提前结束轮询,避免实等 8 秒)
  mockMode = 'read-fail';
  readPollCount = 0;
  const sSendClamp = await maidSession.execute(
    { action: 'send', text: 'clamp-test', waitMs: 999999 },
    { agent: { session: { id: 'sess-self-1' } } }
  );
  assert.equal(sSendClamp.ok, true);
  assert.ok(sSendClamp.detail.includes('[短等 8000ms 暂未收到回执'), 'waitMs 必须钳制到 8000ms 上限');

  // 1f. read 分派 + INBOX_TOKEN 鉴权头 + AggregateError 降级提示 + pollReceipt 超时限制
  mockMode = 'normal';
  process.env.INBOX_TOKEN = 'test-env-token-xyz';
  const sRead = await maidSession.execute({ action: 'read', to: 'session-target', requestId: 'fa912cf8-1234-5678', limit: 2 }, {});
  delete process.env.INBOX_TOKEN;
  assert.equal(sRead.ok, true);
  assert.equal(sRead.detail, '历史回复内容');
  const lastRead = rpcCalls.filter((c) => c.name === 'inbox_read').at(-1);
  assert.equal(lastRead.args.sessionId, 'session-target');
  assert.equal(lastRead.args.requestId, 'fa912cf8-1234-5678');
  assert.equal(lastRead.args.limit, 2);
  assert.equal(lastRead.opts?.headers?.Authorization, 'Bearer test-env-token-xyz', '设置 INBOX_TOKEN 必须自动携带鉴权头');

  const pollCall = rpcCalls.find((c) => c.name === 'inbox_read' && c.opts && c.opts.timeout < 20000);
  assert.ok(pollCall && pollCall.opts.timeout <= 8000, 'pollReceipt 单次 RPC timeout 必须受剩余 waitMs 限制');

  mockMode = 'inbox-down';
  const sDown = await maidSession.execute({ action: 'list' }, {});
  assert.equal(sDown.ok, false);
  assert.ok(sDown.detail.includes('未启动或不可达'), 'AggregateError/ECONNREFUSED 必须给出明确降级提示');
  mockMode = 'normal';

  // ── 2. maid_team: 合并动作分派 + 多会话并发 spawnGate.reserve(toolName, sidA/sidB) 隔离验证 ──
  const maidTeam = tools.get('maid_team');
  const tBoard = await maidTeam.execute({
    action: 'board',
    tasks: [
      { id: '1', subject: '修 P0', status: 'in_progress', owner: 'maid1', updatedAt: new Date(Date.now() - 3600_000).toISOString() },
      { id: '2', subject: '补单测', status: 'pending' },
    ],
    staleMinutes: 24,
  });
  assert.equal(tBoard.ok, true);
  assert.equal(tBoard.action, 'board');
  assert.equal(tBoard.total, 2);
  assert.equal(tBoard.nudgeCount, 1);

  const tSplitGo = await maidTeam.execute({
    action: 'split',
    blocks: 3,
    allWrite: true,
    serialSlower: true,
    scopesA: ['lib/a.js'],
    scopesB: ['lib/b.js'],
    members: 2,
  });
  assert.equal(tSplitGo.ok, true);
  assert.equal(tSplitGo.action, 'split');
  assert.equal(tSplitGo.mode, 'team');
  assert.equal(tSplitGo.fails.length, 0);

  const tSplitHold = await maidTeam.execute({
    action: 'split',
    blocks: 1,
    allWrite: false,
    serialSlower: false,
    sameFile: true,
  });
  assert.equal(tSplitHold.ok, true);
  assert.equal(tSplitHold.mode, 'hold');
  assert.ok(tSplitHold.note.startsWith('hold'));
  assert.ok(tSplitHold.fails.length > 0);

  const tUnknown = await maidTeam.execute({ action: 'invalid' });
  assert.equal(tUnknown.ok, false);

  // 2a-extra: deskassist 过滤 null/非对象与 staleMinutes 钳制;division 仓根通配 "."/"/"
  const tBoardDirty = await maidTeam.execute({
    action: 'board',
    tasks: [null, 'bad', 123, [], { id: '3', subject: '合法项', status: 'in_progress', updatedAt: new Date(Date.now() - 120_000).toISOString() }],
    staleMinutes: -5,
  });
  assert.equal(tBoardDirty.ok, true);
  assert.equal(tBoardDirty.total, 1, 'board 应过滤 null 与非对象元素');
  assert.equal(tBoardDirty.nudgeCount, 1, 'staleMinutes<=0 应钳制为 1 分钟');

  const tSplitRootDot = await maidTeam.execute({
    action: 'split',
    blocks: 2,
    allWrite: true,
    serialSlower: true,
    scopesA: ['.'],
    scopesB: ['lib/a.js'],
  });
  assert.equal(tSplitRootDot.mode, 'hold', 'scopesA="." 应视为仓根通配与任意路径重叠');
  const tSplitRootSlash = await maidTeam.execute({
    action: 'split',
    blocks: 2,
    allWrite: true,
    serialSlower: true,
    scopesA: ['/'],
    scopesB: ['lib/b.js'],
  });
  assert.equal(tSplitRootSlash.mode, 'hold', 'scopesA="/" 应视为仓根通配与任意路径重叠');

  // 2b. 多会话并发 spawnGate.reserve(toolName, sidA/sidB) 隔离验证(走 index.js 真实装配出的 tools/execute 钩子)
  const execHooks = hooks.get('tools/execute') || [];
  assert.equal(execHooks.length, 1, '应挂载 1 条 tools/execute 钩子');
  division.grantSpawnTickets(tempRoot, 1, 'concurrent-isolation-test', 'sidA');

  const fireSpawn = (sid, name) => execHooks[0](
    {
      name: 'spawn_teammate',
      toolName: 'spawn_teammate',
      tool: { name: 'spawn_teammate' },
      arguments: { name, prompt: '干活' },
      agent: { session: { id: sid } },
    },
    async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, sid };
    }
  );

  // 并发触发 sidB(无票) 与 sidA(1 张票):sidB 必须被拒且不得污染 sidA,sidA 必须成功扣票
  const [resB, resA] = await Promise.allSettled([
    fireSpawn('sidB', 'maid-b'),
    fireSpawn('sidA', 'maid-a'),
  ]);
  assert.equal(resB.status, 'rejected', '无票会话 sidB 并发拉人必须被硬拒');
  assert.ok(String(resB.reason?.message || resB.reason).includes('[工序闸·拦]'));
  assert.equal(resA.status, 'fulfilled', '持票会话 sidA 并发拉人不得受 sidB 串台影响');
  assert.equal(division.readSpawnTickets(tempRoot, 'sidA').remaining, 0, 'sidA 拉人票扣减后应剩余 0');

  // sidA 票已耗尽,二次拉人必须被拒
  await assert.rejects(() => fireSpawn('sidA', 'maid-a2'), /\[工序闸·拦\]/);

  // ── 3. skill: list / load 分派 ──
  const skillTool = tools.get('skill');
  const skList = await skillTool.execute({});
  assert.equal(skList.ok, true);
  assert.equal(skList.found, true);
  assert.ok(skList.total > 0 && skList.text.includes('dev-workflow'));

  const skMeta = await skillTool.execute({ name: 'dev-workflow', load: false });
  assert.equal(skMeta.ok, true);
  assert.equal(skMeta.found, true);
  assert.ok(skMeta.file && skMeta.file.endsWith('SKILL.md'));

  const skLoad = await skillTool.execute({ name: 'dev-workflow', load: true, maxLines: 5 });
  assert.equal(skLoad.ok, true);
  assert.equal(skLoad.found, true);
  assert.equal(skLoad.lines, 5);
  assert.equal(skLoad.truncated, true);

  const skClampLow = await skillTool.execute({ name: 'dev-workflow', load: true, maxLines: 0 });
  assert.equal(skClampLow.ok, true);
  assert.equal(skClampLow.lines, 1, 'maxLines<=0 应钳制到 1');
  const skClampHigh = await skillTool.execute({ name: 'dev-workflow', load: true, maxLines: 9999 });
  assert.equal(skClampHigh.ok, true);
  assert.ok(skClampHigh.lines <= 600, 'maxLines 超大值应钳制到 600');

  const skMiss = await skillTool.execute({ name: 'not-a-real-skill-xyz' });
  assert.equal(skMiss.ok, true);
  assert.equal(skMiss.found, false);

  // ── 4. maid_review: scope 分支 ──
  const maidReview = tools.get('maid_review');
  const rvBadCommit = await maidReview.execute({ action: 'scope', commit: '--evil-flag' });
  assert.equal(rvBadCommit.ok, false);
  assert.equal(rvBadCommit.action, 'scope');
  assert.ok(rvBadCommit.text.includes('只接受单个提交名'));

  const rvBadAction = await maidReview.execute({ action: 'unknown' });
  assert.equal(rvBadAction.ok, false);
  assert.ok(rvBadAction.note.includes('未知 action'));

  // 建临时本地 git 仓验证真实 scope 命中与越界计数
  mkdirSync(join(tempRepo, 'lib'), { recursive: true });
  const git = (args) => execFileSync('git', ['-C', tempRepo, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'selftest@example.com']);
  git(['config', 'user.name', 'Selftest']);
  writeFileSync(join(tempRepo, 'lib', 'a.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(tempRepo, 'lib', 'b.js'), 'export const b = 2;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'test(scope): init']);

  const rvScopeOut = await maidReview.execute({
    action: 'scope',
    task_id: 't-scope',
    commit: 'HEAD',
    repo: tempRepo,
    scopes: ['lib/a.js'],
  });
  assert.equal(rvScopeOut.action, 'scope');
  assert.equal(rvScopeOut.ok, false, '存在越界文件 lib/b.js 时 ok 应为 false');
  assert.equal(rvScopeOut.files, 2);
  assert.equal(rvScopeOut.hit, 1);
  assert.deepEqual(rvScopeOut.outOfScope, ['lib/b.js']);

  const rvScopeOk = await maidReview.execute({
    action: 'scope',
    task_id: 't-scope',
    commit: 'HEAD',
    repo: tempRepo,
    scopes: ['./lib/'],
  });
  assert.equal(rvScopeOk.action, 'scope');
  assert.equal(rvScopeOk.ok, true);
  assert.equal(rvScopeOk.files, 2);
  assert.equal(rvScopeOk.hit, 1);
  assert.deepEqual(rvScopeOk.outOfScope, []);

  // 4b. 大 diff 截断与提交说明含 | 不误判
  mkdirSync(join(tempRepo, 'bulk'), { recursive: true });
  for (let i = 0; i < 35; i += 1) writeFileSync(join(tempRepo, 'bulk', 'f' + i + '.txt'), String(i), 'utf8');
  git(['add', 'bulk']);
  git(['commit', '-m', 'feat: keep | pipe | safe']);
  const rvBig = await maidReview.execute({
    action: 'scope',
    task_id: 't-big',
    commit: 'HEAD',
    repo: tempRepo,
    scopes: ['lib/'],
  });
  assert.equal(rvBig.ok, false);
  assert.equal(rvBig.files, 35, 'diff-tree 不受提交说明含 | 影响');
  assert.equal(rvBig.outOfScope.length, 31, 'outOfScope 展示列表应截断为 30 项 + 尾注');
  assert.equal(rvBig.outOfScope[30], '...共35项');
  assert.ok(rvBig.text.includes('...共35项'));

  // ── 4c. maid_mode: 非法 mode 报参数错误;已在 duo 补票不清空 usedSlugs ──
  const maidMode = tools.get('maid_mode');
  const mBad = await maidMode.execute({ mode: 'bogus' }, { agent: { session: { id: 'sid-mode' } } });
  assert.equal(mBad.ok, false);
  assert.ok(mBad.note.includes('参数错误'), '非法 mode 必须报参数错误而非无授权');

  division.noteUserTurn('sid-mode', 'fp-mode-1', '开团叫人');
  const mDuo = await maidMode.execute({ mode: 'duo', confirm: true, slots: 1 }, { agent: { session: { id: 'sid-mode' } } });
  assert.equal(mDuo.ok, true);
  division.writeUsedSlugs(tempRoot, ['alpha'], 'sid-mode');
  const mTopup = await maidMode.execute({ mode: 'duo', confirm: true, slots: 2 }, { agent: { session: { id: 'sid-mode' } } });
  assert.equal(mTopup.ok, true);
  assert.deepEqual(division.readMode(tempRoot, 'sid-mode').usedSlugs, ['alpha'], '已在 duo 中补票不得清空已占名册');
  const mSolo = await maidMode.execute({ mode: 'solo' }, { agent: { session: { id: 'sid-mode' } } });
  assert.equal(mSolo.ok, true);
  assert.deepEqual(division.readMode(tempRoot, 'sid-mode').usedSlugs, [], '切回 solo 应清空已占名册');

  // ── 4d. maid_git: 未知 action 拒收、master/detached 保护、子路径定向暂存 ──
  const maidGit = tools.get('maid_git');
  const gUnknown = await maidGit.execute({ action: 'push', path: tempRepo });
  assert.equal(gUnknown.ok, false);
  assert.ok(gUnknown.text.includes('未知 action'));
  const gDef = await maidGit.execute({ path: tempRepo });
  assert.equal(gDef.ok, true);
  assert.equal(gDef.action, 'status');

  // master/main 保护与 detached HEAD 保护
  git(['checkout', '-B', 'master']);
  writeFileSync(join(tempRepo, 'lib', 'm.js'), 'export const m = 1;\n', 'utf8');
  const gMasterBlock = await maidGit.execute({ action: 'commit', path: tempRepo, message: 'test master block' });
  assert.equal(gMasterBlock.ok, false, 'master 分支无 allowMain 必须被保护');
  const headSha = git(['rev-parse', 'HEAD']).trim();
  git(['checkout', '--detach', headSha]);
  const gDetachBlock = await maidGit.execute({ action: 'commit', path: tempRepo, message: 'test detach block' });
  assert.equal(gDetachBlock.ok, false, 'detached HEAD 无 allowMain 必须被保护');

  // 特性分支子路径定向暂存:仅提交 lib/sub.js,不动外层 untrack.txt
  git(['checkout', '-B', 'feat/sub-stage']);
  writeFileSync(join(tempRepo, 'lib', 'sub.js'), 'export const sub = 1;\n', 'utf8');
  writeFileSync(join(tempRepo, 'outside.txt'), 'leave me alone\n', 'utf8');
  const gSubCommit = await maidGit.execute({ action: 'commit', path: join(tempRepo, 'lib', 'sub.js'), message: 'test sub path commit' });
  assert.equal(gSubCommit.ok, true, '子路径提交应成功');
  const porcelainAfter = git(['status', '--porcelain']);
  assert.ok(porcelainAfter.includes('outside.txt'), '子路径提交不得把仓内其他未跟踪文件一并提交');

  // ── 4e. maid_flow: reviewer 缺省回退女仆长 & status 省略 task 自动读 current.json ──
  const flowDir = join(tempRoot, 'flow-state');
  process.env.MAID_FLOW_DIR = flowDir;
  const maidFlow = tools.get('maid_flow');
  const fOpen = await maidFlow.execute({ action: 'open', task: 'task-99', writer: 'maid-1', scopes: ['lib/'], acceptance: ['node --check'] });
  assert.equal(fOpen.ok, true);
  assert.equal(fOpen.record.reviewer, '女仆长', 'maid_flow open 省略 reviewer 应回退女仆长');
  const fStatusCur = await maidFlow.execute({ action: 'status' });
  assert.equal(fStatusCur.ok, true);
  assert.equal(fStatusCur.status.task, 'task-99', 'maid_flow status 省略 task 应自动读 current.json');

  // ── 5. ctx.effect 清理链验证(全部 8 工具热重载卸载) ──
  for (const cleanup of effects) cleanup();
  const expectDisposed = ['maid_mode', 'maid_review', 'maid_session', 'maid_git', 'maid_team', 'maid_ask', 'maid_flow', 'skill'];
  for (const name of expectDisposed) {
    assert.ok(disposedTools.includes(name), name + ' 注册清理函数必须挂载到 ctx.effect');
  }

  console.log('MERGED TOOLS SELFTEST PASS', JSON.stringify({
    maid_session: 'list/send/read/waitMs-clamp/token/down-hint',
    maid_team: 'board/split/root-wildcard/concurrent-spawnGate-isolation',
    skill: 'list/load/maxLines-clamp',
    maid_review: 'scope-hit/outOfScope-cap/pipe-safe',
    maid_mode: 'invalid-mode/keep-usedSlugs',
    maid_git: 'unknown-action/branch-protect/subpath-add',
    maid_flow: 'default-reviewer/status-current',
    disposedTools: expectDisposed,
  }));
} finally {
  clearInterval(keepAlive);
  delete globalThis.__MAID_MOCK_HTTP__;
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 可吞:清理临时目录失败不影响结果 */ }
}
