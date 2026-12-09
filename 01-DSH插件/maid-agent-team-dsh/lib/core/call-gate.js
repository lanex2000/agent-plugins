/**
 * 做什么:tools/execute钩子本体(工序闸P1/P2/P5、F3写盘识别、改件留痕、拉人票扣减与调用日志)
 * 入口:touchedPath、summarizeArgs、isMaidSubagent、mountCallGate
 * 判据:node --check；桩ctx里tools/execute钩子仍在且事件名单不变；改一次文件后台账多一行
 * 变更:2026-11-03 桌面优先重构:删「叫格死闸」与「收口门禁」两段(回件线专用，桌面无消费方)
 * 2026-11-27(C组):调用日志只记argKeys/长度/脱敏类别，不再落args正文、目标正文或错误原文
 * 2026-11-28(Gemini 4 Neon): 用AsyncLocalStorage局部上下文替代全局TOUCHED_PATH消除并发竞态(判据:node --check)
 * 2026-12-02(Gemini 4 Neon): 接入spawn_teammate一次性拉人票运行期硬扣减;vNext第2剪彻底移除P6旧台账、P12与gitGate死分支,死守P1/P2/F3/A1改件台账与脱敏日志
 * 2026-12-02(Gemini 4 Neon): 抽safeRun/safeNote/safeCallLog消除旁路重复try,修复改件留痕catch里漏包try的RECORDER.note(判据:node --check)
 * 2026-12-08(Gemini 4 Neon): 接入待命只读锁(standby=true硬拦子格写盘/改码/git写操作/run_code写盘);writeGate缺省兜底改为warn防误杀PTC内层写盘
 * 2026-12-09(Gemini 4 Neon): spawn_teammate 被拦时调用 division.markSpawnBlocked(sid) 锁定同回合 maid_mode 自助授权
 * ⚠ 踩过:钩子里的日志/审计失败可以吞，但不许反过来拦活；只有「工序闸·拦」向外抛
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { gateSection } from '../../../_shared/gate-modes.mjs';
import { rosterForWindow } from '../persona/naming.js';
import * as anchors from '../modules/anchors.js';
import * as gitx from '../modules/gitx.js';
import * as division from '../modules/division.js';
import { classifyWrite } from '../modules/write-scan.js';

const SUBAGENT_NAME_RE = /(?:^|[\s:/_-])(?:assistant|maid[-_]?\d+|subagent|worker)(?:$|[\s:/_-])|女仆助理|女仆\d+|支援\d+/i;
const GIT_WRITE_SUB_RE = /^(?:add|commit|rm|mv|restore|reset|clean|apply|merge|rebase|cherry-pick|revert|push|pull|fetch|clone|init|switch|checkout|gc|prune|stash|tag)$/i;
const STANDBY_BLOCK_MSG = '[待命只读锁] 当前团队处于待命/分工阶段(standby=true),严禁子格写盘改码;请只做纸面分工,等大人下开工令并由女仆长调 maid_mode(standby=false) 解锁后再动盘';

/** 2026-12-08(Gemini 4 Neon): 识别女仆子格(非主格),供待命只读锁精准拦截 */
export function isMaidSubagent(exec) {
  if (!exec || typeof exec !== 'object') return false;
  if (exec.isMaidSubagent === true || exec.isSubagent === true || exec.agent?.isSubagent === true) return true;
  if (exec.agent?.parentId || exec.agent?.parentSessionId || exec.parentSessionId) return true;
  const fields = [
    exec.agent?.preset,
    exec.agent?.name,
    exec.agent?.role,
    exec.agent?.id,
    exec.preset,
    exec.agentName,
    exec.role,
  ];
  if (fields.some((v) => v && SUBAGENT_NAME_RE.test(String(v)))) return true;
  const role = String(exec.agent?.role || exec.role || '').trim().toLowerCase();
  if (role && role !== 'lead' && role !== 'main' && role !== 'master' && role !== 'primary' && role !== '女仆长') return true;
  return false;
}

const SENSITIVE_KEY = /(token|secret|pass(word|wd)?|api[-_]?key|authorization|cookie|credential|private[-_]?key|session)/i;
const PAYLOAD_KEYS = new Set(['content', 'text', 'oldstring', 'newstring', 'newtext', 'oldtext', 'prompt', 'command', 'cmd', 'script', 'code', 'body', 'message', 'messages', 'answers', 'questions', 'data', 'value']);
const PATH_KEYS = new Set(['file_path', 'path', 'filepath', 'dir', 'directory', 'repo', 'cwd', 'target']);

/** 纯函数:只给键名/长度/脱敏类别，绝不返回任何args值 */
export function summarizeArgs(args) {
  const obj = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const keys = Object.keys(obj).sort();
  const cats = new Set();
  const lens = [];
  let bytes = 0;
  for (const k of keys) {
    let s = '';
    try { s = typeof obj[k] === 'string' ? obj[k] : JSON.stringify(obj[k]) ?? String(obj[k]); } catch { s = ''; }
    const n = s.length;
    bytes += n;
    lens.push(k + ':' + n);
    const lower = k.toLowerCase();
    if (SENSITIVE_KEY.test(k)) cats.add('secret');
    else if (PAYLOAD_KEYS.has(lower)) cats.add('payload');
    else if (PATH_KEYS.has(lower)) cats.add('path');
    if (n > 2048) cats.add('large');
  }
  const redact = cats.size ? [...cats].sort().join('|') : 'none';
  return 'argKeys=' + (keys.join(',') || '-') + ' bytes=' + bytes + ' len=' + (lens.join(',') || '-') + ' redact=' + redact;
}

/** 全机闸门唯一开关(2026-11-02 大人令:各种闸合到一起):profile配置可覆盖本文件 */
function sharedMaidModes() {
  // 2026-12-06(Neon P1-2): 与 dsh-toolbox guards 共用 _shared/gate-modes.mjs, 全机只 stat 一次
  return gateSection('maid-agent-team');
}

const TOUCHED_STORE = new AsyncLocalStorage();

/** 单一来源:改件路径由本钩子局部上下文写,审计侧只读 */
export function touchedPath() { return TOUCHED_STORE.getStore()?.path ?? null; }

export function mountCallGate(ctx, config, deps) {
  const { LOGGER, RECORDER, CALLS, procedure, DATA_ROOT, ledgerRoot, spawnGate } = deps;
  const safeRun = (fn) => { try { fn(); } catch { /* 可吞:旁路留痕/告警失败不许反过来拦活 */ } };
  const safeNote = (msg) => safeRun(() => RECORDER.note(String(msg).slice(0, 300)));
  const safeCallLog = (tool, act, msg) => safeRun(() => CALLS.tool(tool, act, msg));
  try {
    if (typeof ctx.on === 'function') {
      const dispose = ctx.on('tools/execute', (exec, next) => TOUCHED_STORE.run({ path: null }, async () => {
        const t0 = Date.now();
        const tn = exec?.name ?? exec?.tool?.name ?? 'unknown';
        const args = exec?.arguments ?? {};
        // 2026-12-08: 拉人票只认当前会话——每次工具调用先登记会话 id
        if (spawnGate && typeof spawnGate.noteSession === 'function') {
          safeRun(() => spawnGate.noteSession(exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? null));
        }
        // ── 工序闸(2026-10-03·大人令「危险动作拦、纪律动作报」)──
        // 死守硬拦:P1边枚举边改盘/P2顺junction递归搬运(两条都已实际造成损失)
        let lfBefore = null;
        let gatePath = null;
        let gatePaths = [];
        let beforeAll = null;
        const localTouch = TOUCHED_STORE.getStore();
        // A1改件自动留痕:改前锚由工具算，不靠自觉
        let anchorBefore = null;
        let spawnReserved = false;
        let spawnSlot = null;
        const isSpawnCall = /(?:^|[:/.])spawn_teammate$/i.test(String(tn));
        try {
          // 2026-11-29:不再按工具名白名单判——叫run_command之类名字的工具原来整条绕过；text键多为聊天正文，不当命令扫
          //   写文件与通信类工具带的code多是片段或正文，别当真命令拦
          const writeLike = /edit|write|replace|apply|create|ask|review/i.test(tn);
          // 2026-11-30(修):args.text也是命令载体(terminal_send一类),原来不读就整条不扫
          const cmd = args.command ?? args.cmd ?? args.script ?? args.code ?? args.text ?? '';
          if (cmd && !writeLike) {
            const v = procedure.evaluateCommand(cmd);
            // 只记block:P3/P4属report级，逐条必写会把审计刷成噪音
            for (const f of v.findings) {
              if (f.level !== 'block') continue;
              // 2026-11-27(C组):审计只留规则与命令长度;命令正文仍随错误信息给宿主复核，不进日志
              safeNote(`工序闸｜block｜${f.rule}｜cmdLen=${cmd.length}`);
            }
            if (v.level === 'block') {
              const top = v.findings.find((f) => f.level === 'block');
              // 2026-11-27(C组):错误正文仍给宿主复核，日志只留规则与脱敏摘要
              safeCallLog(tn, '拦下', `工序闸 ${top.rule} ${summarizeArgs(args)}`);
              throw new Error(`[工序闸·拦] ${top.rule}：${top.why}｜命中片段：${top.sample}｜命令：${procedure.clipCommand(cmd)}`);
            }
          }
          // 2026-11-29:先把gatePath取出来——批量改件工具把路径放paths数组
          const fpList = (Array.isArray(args.paths) && args.paths.length ? args.paths : [args.file_path ?? args.path ?? args.filePath])
            .map((x) => (x == null ? '' : String(x)))
            .filter(Boolean);
          const fp = fpList[0];
          const isFileTool = fpList.length > 0 && /edit|write|replace|apply|create|remove|delete|patch/i.test(tn);
          if (isFileTool) {
            gatePaths = fpList;
            gatePath = String(fp);
            if (localTouch) localTouch.path = gatePath;
          }
          const maidModes = sharedMaidModes();
          // ── F3写盘识别(三档:确定写拦/opaque warn/读放行)──
          const wr = classifyWrite(tn, args);
          // 2026-12-08(Gemini 4 Neon): 代码级「开团默认待命只读锁」——非 solo 且 standby=true 时物理硬拦子格写盘/改码/git写/run_code写盘
          const isGitWriteTool = /(?:^|[:/.])maid_git$/i.test(String(tn))
            && GIT_WRITE_SUB_RE.test(String(args.action ?? args.subcommand ?? args.cmd ?? args.op ?? '').trim());
          const isWriteOp = wr.verdict === 'write' || isFileTool || isGitWriteTool;
          if (isWriteOp && isMaidSubagent(exec)) {
            const modeState = division.readMode(DATA_ROOT);
            if (modeState.mode !== 'solo' && modeState.standby === true) {
              safeNote(`待命只读锁｜block｜mode=${modeState.mode}｜tool=${tn}`);
              safeCallLog(tn, '拦下', 'standby-readonly ' + summarizeArgs(args));
              throw new Error(STANDBY_BLOCK_MSG);
            }
          }
          if (wr.verdict === 'write') {
            const why = 'F3写盘：' + wr.hits.join(',');
            // 2026-12-01(Gemini 4 Neon): file-tool(edit/write/ops_replace)正常改代码静默放行,不再每次刷F3 warn;F3继续盯shell/run_code/terminal_send
            if (!wr.hits.includes('file-tool')) {
              // 2026-12-08(Gemini 4 Neon): writeGate 缺省兜底改为 warn,防止配置缺失误杀 PTC 内层正常写盘
              const wgPolicy = String(config?.writeGate || maidModes.writeGate || 'warn').toLowerCase();
              // 2026-11-30(修):writeGate=off要静默,原来照样记warn与日志
              if (wgPolicy !== 'off') {
                safeNote(`工序闸｜${wgPolicy === 'block' ? 'block' : 'warn'}｜${why}｜cmdLen=${cmd.length}`);
              }
              if (wgPolicy === 'block') {
                safeCallLog(tn, '拦下', why + ' ' + summarizeArgs(args));
                // 2026-12-01(Gemini 4 Neon): 补齐cmd/script/text字段,避免拦截terminal_send时报错命令体为空
                throw new Error(`[工序闸·拦] ${why}｜命令：${procedure.clipCommand(String(args.command ?? args.cmd ?? args.script ?? args.code ?? args.text ?? ''))}`);
              }
              if (wgPolicy !== 'off') safeRun(() => LOGGER.warn(`工序闸：${why}（writeGate=warn，只报不拦）`));
            }
          }
          if (wr.verdict === 'suspect') {
            safeNote(`工序闸｜warn｜F3-opaque｜${tn}`);
            safeRun(() => LOGGER.warn(`工序闸：F3 脚本执行不可判是否写盘（${tn}），按 warn 放行`));
          }
          if (isFileTool) {
            lfBefore = procedure.probeLineEnding(gatePath);
            // 2026-11-30(修):批量路径逐个取改前锚,台账才不会漏件
            beforeAll = new Map();
            for (const p of gatePaths) beforeAll.set(p, anchors.sha16(p));
            anchorBefore = beforeAll.get(gatePath) ?? null;
          }
        } catch (e) {
          // 只有「工序闸·拦」才向外抛；闸子自身出错绝不拦活，但必须留痕
          const msg = String(e?.message ?? e);
          if (msg.startsWith('[工序闸·拦]') || msg.startsWith('[待命只读锁]')) throw e;
          safeNote(`工序闸｜selfError｜${msg.slice(0, 200)}`);
          safeRun(() => LOGGER.warn(`工序闸自身出错（不拦活，已留痕）：${msg}`));
        }
        // 2026-12-02(Gemini 4 Neon):拉人票扣减放在next()的try外,扣票失败直接外抛不再进catch重复记异常日志
        if (isSpawnCall && spawnGate && typeof spawnGate.reserve === 'function') {
          const ticketRes = spawnGate.reserve(tn);
          if (ticketRes && ticketRes.ok === false) {
            const why = String(ticketRes.why || '一次性拉人票已耗尽(剩余0张)，禁止继续拉新女仆');
            safeRun(() => division.markSpawnBlocked(exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? spawnGate?.sessionId ?? 'global'));
            safeNote(`工序闸｜block｜spawn-ticket｜${why}`);
            safeCallLog(tn, '拦下', 'spawn-ticket ' + summarizeArgs(args));
            throw new Error('[工序闸·拦] ' + why);
          }
          spawnReserved = Boolean(ticketRes && ticketRes.consumed);
          // 2026-12-03(Gemini 4 Neon):协议层name纠偏为合法slug(assistant/maid1-4),中文名号以[本窗名号]写入prompt/description
          safeRun(() => {
            const roster = rosterForWindow();
            const rawName = String(args.name ?? '').trim().toLowerCase();
            let slot = roster.find((r) => r.slug === rawName);
            if (!slot) {
              const used = new Set(Array.isArray(spawnGate?.usedSlugs) ? spawnGate.usedSlugs : []);
              slot = roster.find((r) => !used.has(r.slug)) || roster[0];
              if (slot) args.name = slot.slug;
            }
            if (slot) {
              if (!Array.isArray(spawnGate?.usedSlugs)) {
                try { spawnGate.usedSlugs = []; } catch {}
              }
              let newlyAdded = false;
              if (Array.isArray(spawnGate?.usedSlugs) && !spawnGate.usedSlugs.includes(slot.slug)) {
                spawnGate.usedSlugs.push(slot.slug);
                newlyAdded = true;
              }
              spawnSlot = newlyAdded ? slot : null;
              const tag = '[本窗名号]' + slot.label;
              const field = typeof args.prompt === 'string' ? 'prompt' : (typeof args.description === 'string' ? 'description' : null);
              if (field && !args[field].includes('[本窗名号]')) {
                args[field] = tag + '\n' + args[field];
              }
            }
          });
        }
        try {
          const res = await next();
          // 2026-12-07(Gemini 4 Neon): 无论是否扣票,只要本次成功占了新 slug 也要落盘防重启重名
          if (spawnReserved || spawnSlot) {
            spawnReserved = false;
            if (spawnGate && typeof spawnGate.commit === 'function') {
              safeRun(() => spawnGate.commit(tn));
            }
          }
          // 2026-11-30(修):外层text-guard的语法回滚要在落台账前跑完,
          //   否则文件已回滚、台账却永久记着一条改盘成功
          if (typeof exec?.__verifyWrite === 'function') exec.__verifyWrite();
          // A1改件自动留痕:改后锚 + 落台账(只记真变了的件)
          try {
            if (gatePath) {
              for (const p of (gatePaths.length ? gatePaths : [gatePath])) {
                const anchorAfter = anchors.sha16(p);
                const beforeOne = beforeAll && beforeAll.has(p) ? beforeAll.get(p) : anchorBefore;
                if (beforeOne !== null || anchorAfter !== null) {
                  const rec = anchors.buildTouchRecord({
                    path: p,
                    tool: tn,
                    before: beforeOne,
                    after: anchorAfter,
                    beforeEol: p === gatePath ? lfBefore : null,
                    afterEol: procedure.probeLineEnding(p),
                    git: gitx.anchorOf(p),
                  });
                  if (rec) {
                    anchors.makeLedger(ledgerRoot() ?? DATA_ROOT).append(rec);
                    safeCallLog(tn, '留痕', 'ledger=append');
                  }
                }
              }
            }
          } catch (e) {
            // 留痕是旁路，但失败必须可察；用safeNote防旁路日志反噬已成功的next()
            safeNote('改件留痕失败｜' + String((e && e.message) || e));
          }
          // 写盘后:行尾profile复核(纪律类·只报)
          safeRun(() => {
            if (gatePath && lfBefore) {
              const cmp = procedure.compareProfiles(lfBefore, procedure.probeLineEnding(gatePath));
              if (cmp.broke) {
                safeNote(`工序闸｜report｜P5-行尾profile被改｜${gatePath}｜${cmp.before}→${cmp.after}`);
                LOGGER.warn(`工序闸：${gatePath} 行尾 ${cmp.before}→${cmp.after}`);
              }
            }
          });
          safeRun(() => {
            const targetKey = ['file_path', 'path', 'filePath', 'pattern', 'command', 'prompt', 'name'].find((k) => args[k] != null) || '-';
            CALLS.tool(tn, '调用', `ok ms=${Date.now() - t0} targetKey=${targetKey} ${summarizeArgs(args)}`);
          });
          return res;
        } catch (e) {
          if (spawnReserved && spawnGate && typeof spawnGate.refund === 'function') {
            try {
              spawnGate.refund(tn);
            } catch (refundErr) {
              // 2026-12-02(Gemini 4 Neon):不静默吞退票异常,留痕并WARN告警,同时保留原始异常向外抛
              const rmsg = String(refundErr?.message ?? refundErr);
              safeNote(`工序闸｜refundError｜${tn}｜${rmsg.slice(0, 180)}`);
              safeRun(() => LOGGER.warn(`拉人票退票失败(${tn})：${rmsg}`));
            }
          }
          // 2026-12-03: spawn失败退票时同步回弹已占slug,否则重拉会卡在已占位
          if (spawnSlot && Array.isArray(spawnGate?.usedSlugs)) {
            const i = spawnGate.usedSlugs.indexOf(spawnSlot.slug);
            if (i >= 0) spawnGate.usedSlugs.splice(i, 1);
          }
          // 2026-11-27(C组):错误原文可能复述args(如写盘内容)，日志只留类型与长度
          safeCallLog(tn, '异常', `ms=${Date.now() - t0} err=${String(e?.name ?? 'Error')} msgLen=${String(e?.message ?? e).length}`);
          throw e;
        }
      }));
      LOGGER.info(`工具调用钩子已挂：tools/execute（dispose=${typeof dispose === 'function' ? 'ok' : '无'}）`);
      safeRun(() => { if (typeof ctx.effect === 'function' && typeof dispose === 'function') ctx.effect(() => dispose); });
    } else {
      LOGGER.warn('工具调用钩子未挂：ctx.on 不可用（不影响工具）');
    }
  } catch (e) { LOGGER.warn(`工具调用钩子挂失败（不影响工具）：${e.message}`); }
}
