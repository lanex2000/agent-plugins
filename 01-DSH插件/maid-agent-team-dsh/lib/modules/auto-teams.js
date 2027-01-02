/**
 * 做什么:新会话(lead,source=startup)默认把宿主 Agent Teams 开关开起来,并落 team+待命锁(standby=true);已有记录(fork继承/已设)不动
 * 入口:mountAutoTeams(ctx,{DATA_ROOT,LOGGER,emitPromptChange}) → dispose(只返清理函数,ctx.effect 由 index.js 登记)
 * 判据:本地零检查(待CI);挂载后 agent/created 对 startup 非子格会话先开宿主开关,成功才调 writeMode(DATA_ROOT,'team','默认开启协作(待命锁)','auto-teams',[],true,sid) 并 emitPromptChange;config.autoTeams===false 整段不挂(回退开关)
 * 变更:2027-01-02(女仆1 霓·群青) 新增;挂 agent/created,只认 lead 新会话;宿主开关缺服务/无 setEnabled/setEnabled 抛错都只 warn 并跳过,不写 division
 * ⚠ 踩过:dispatch 不 await,监听回调里抛错会变 unhandledRejection,故整段 try/catch 只记 warn;division.readMode 对无记录返回 defaultModeState(solo,updatedAt:null),与 corrupt 的 duo 分开判;默认 team+待命锁 是大人拍板口径(新会话默认协作开+待命锁)
 * ⚠ 契约出处(2027-01-02 女仆长 cordis_inspect 核过):agent/created 事件 payload {agent, source: SessionStartSource='startup'|'resume'|'clear'|'compact', signal?};agentTeams 服务 isEnabled(caller): boolean(同步),@Remote async setEnabled(agent, enabled, signal?)
 */
import { isMaidSubagent } from '../core/call-gate.js';
import { detectAgentSlug } from '../core/agent-slug.js';
import * as division from './division.js';

const MODE = 'team';
const REASON = '默认开启协作(待命锁)';
const BY = 'auto-teams';

/** 取宿主服务:ctx.get 读未注入服务名会抛,按缺失返 null */
function getSvc(ctx, key) {
  try { return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]; } catch { /* 可吞:未注入服务名在 Cordis ctx.get 会抛,按缺失返 null,后面只记 warn 不写 division */ return null; }
}

/** 新会话默认态:无 division 记录(mode==='solo' 且 updatedAt 为空);已设/fork继承/corrupt(fail-closed)都不算 */
function isDefaultDivisionState(st) {
  return !!st && st.mode === 'solo' && st.updatedAt == null;
}

/** 只处理主格新会话:source=startup 且不是女仆子格 */
function isNewLeadSession(payload, ctx) {
  if (!payload || payload.source !== 'startup') return false;
  const agent = payload.agent;
  if (!agent) return false;
  if (isMaidSubagent({ agent }, ctx)) return false;
  const slug = detectAgentSlug({ agent }, getSvc(ctx, 'subagents'));
  if (slug && slug !== 'lead') return false;
  return String(agent.id || '').trim() !== '';
}

export function mountAutoTeams(ctx, deps = {}) {
  const { DATA_ROOT, LOGGER, emitPromptChange } = deps;
  const log = LOGGER || console;
  if (!ctx || typeof ctx.on !== 'function') return null;
  const off = ctx.on('agent/created', async (payload) => {
    try {
      if (!isNewLeadSession(payload, ctx)) return;
      const agent = payload.agent;
      const sid = String(agent.id).trim();
      const before = division.readMode(DATA_ROOT, sid);
      if (!isDefaultDivisionState(before)) return;
      // 先开宿主开关,成功后再落 team+待命锁;缺服务/无 setEnabled/抛错都只记 warn 并 return,不写 division
      const svc = getSvc(ctx, 'agentTeams');
      if (!svc || typeof svc.setEnabled !== 'function') {
        log.warn('agentTeams 服务不可用(无 setEnabled),跳过新会话默认协作: sid=' + sid);
        return;
      }
      // isEnabled 为同步 boolean,不需要 await
      if (typeof svc.isEnabled === 'function' && svc.isEnabled(agent) === true) {
        log.info('新会话宿主团队协作开关已是开启态: sid=' + sid);
      } else {
        try {
          await svc.setEnabled(agent, true, payload?.signal);
          log.info('新会话宿主团队协作开关已开: sid=' + sid);
        } catch (e) {
          log.warn('agentTeams.setEnabled 失败,跳过新会话默认协作: sid=' + sid + ' err=' + String((e && e.message) || e));
          return;
        }
      }
      // 默认 team+待命锁 是大人拍板口径(新会话默认协作开+待命锁);config.autoTeams===false 可整段回退
      division.writeMode(DATA_ROOT, MODE, REASON, BY, [], true, sid);
      if (typeof emitPromptChange === 'function') emitPromptChange();
      log.info('新会话默认分工: sid=' + sid + ' mode=' + MODE + ' standby=true');
    } catch (e) {
      log.warn('新会话默认协作挂载失败: ' + String((e && e.message) || e));
    }
  });
  const dispose = () => { try { if (typeof off === 'function') off(); } catch (e) { log.warn('auto-teams 清理失败: ' + String((e && e.message) || e)); } };
  return dispose;
}
