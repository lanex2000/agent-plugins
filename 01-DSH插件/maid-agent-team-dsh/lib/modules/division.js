/**
 * 做什么:division.js —— 桌面端(DSH 单会话档)女仆分工:模式状态 + 判据 + 注入段 + 两级轮次授权硬闸
 * 入口:NAME、MODES、MODE_NAMES、MAX_MEMBERS、DEFAULT_SLOTS、atomicWriteText、atomicWriteJson、readMode、inheritForkMode、ensureNameSetIndex、writeMode、setStandby、writeUsedSlugs、judge、renderSection、normalizeScope、scopesOverlap、firstOverlap、memberGate、writeMembers、readMemberCount、scopesGateEnabled、memberGateEnabled、TICKET_TTL_MS、readSpawnTickets、grantSpawnTickets、consumeSpawnTicket、refundSpawnTicket、extractLastUser、extractLastUserFp、getGrantLevel、isSpawnGrantText、isEmergencyStopText、getUserGrantLevel、getUserTurnSeq、noteUserTurn、noteStructuredGrant、markSpawnBlocked、isSelfGrantLocked、resetTurnAuth、checkMaidModeGate
 * 判据:node --check 本文件；scripts/mode-gate-selftest.mjs 全绿；红＝语法错误或导出/授权契约不符
 * 变更:2026-11-04~12-09 H0 硬规则、默认自己动手、拉人票、usedSlugs/standby 持久化、轮次指纹与同回合锁
 *      2026-12-12(Gemini 4 Neon) 合并 patchModeState/extractLastUser；切 _shared/core/atomic-fs.mjs；授权拆 level 1/2 并先排否定词；拉人票按 sessionId 分桶加锁
 *      2026-12-14 WORK_GRANT_RE 移除「放开」「动手」过宽词,只认明确开工指令
 *      2026-12-22(Gemini 4 Neon) renderSection() 执行态提示段补读取预算与共享基线/变更单指针
 *      2026-12-25(Gemini 4 Neon) 新增 isEmergencyStopText(短句<=40字+排否定与复盘引用)并在 noteUserTurn 透传急停信号；renderSection() 常驻补去重精修算改分离与情绪急停层级
 *      2027-01-01(霰·素灰) DEFAULT_SLOTS.team=MAX_MEMBERS-1(票数兜底,index.js按在册动态补差);checkMaidModeGate提示改指单卡三规范选项,仅待命L1/授权开工才L2解锁
 *      2027-01-02(女仆1 霓·群青) renderSection() isTeam 常驻补三条:女仆1~4 仅执行格(只按任务单执行报账,不自行拍方案;完善方案/计划/验收由长+助理出);改完核过后直接推云仓镜像仓,不再回问大人;思考档位固定 1H>1L>4O(长High/助理Low/女仆1~4 Off,禁擅自调档)
 *      2027-01-02(女仆3 箫·鸦黑) 新增 inheritForkMode():seeded分叉会话查无记录时从继承前缀取旧sid并复制旧条目到新键(fork强制待命锁,清usedSlugs/nameSetIndex,刷新updatedAt);lastUserText设4000字上限(首1024+尾)替代60字截断
 * ⚠ 踩过:单一布尔授权会让 level 1 在同回合先 duo(standby=true) 再 maid_mode({standby:false}) 绕过待命锁；未排否定词会把「别叫/不要开团/名叫」误判为授权
 * ⚠ 踩过:DSH fork 子会话不写parentSession且seed事件不发session/event,旧sid只能从继承前缀取;子格即使seeded也不继承(父格状态走 parentSid 链路)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { atomicWriteJson, atomicWriteText } from '../../../_shared/core/atomic-fs.mjs';
import { AUQ_TEAM_HOLD_LABEL, AUQ_TEAM_WORK_LABEL, AUQ_TEAM_NO_LABEL } from '../../../_shared/core/auq-match.mjs';
import { withLock } from '../flow/lock.js';
import { assignName, rosterLine } from '../persona/naming.js';
import { join } from 'node:path';

// === 模式常量与开关 ===
export const NAME = 'division';

export const MODES = {
  solo: { label: '单格', who: '只有长一格', rule: '默认自己动手,规划写码交付都由本人完成(本地零检查,CI须获批);唯一例外是大人点名开团' },
  duo: { label: '小组', who: '女仆长1+女仆助理1+女仆1', rule: '长定计划并终审、助理钉3行口径与初验清卡(不代落approved)、女仆执行报账' },
  team: { label: '女仆组', who: '女仆长1+女仆助理1+女仆4(全体6)', rule: '同小组三级链路,固定maid1~4四工位,按写域切块并在派前建共享任务' },
};

export const MODE_NAMES = Object.keys(MODES);

/** 硬约束:全体(长＋助理＋女仆)≤6;2026-10-29 task-32 起有真闸(memberGate) */
export const MAX_MEMBERS = 6;

/** 各模式默认发放的一次性拉人票张数兜底(solo清零、duo=2一次起assistant+maid1;team=MAX_MEMBERS-1,index.js会按在册人数动态补差) */
export const DEFAULT_SLOTS = { solo: 0, duo: 2, team: MAX_MEMBERS - 1 };

/** 开关:写作用域重叠判据(默认开；MAID_GATE_SCOPES=0 退回「只看sameFile」) */
export function scopesGateEnabled() {
  return String(process.env.MAID_GATE_SCOPES ?? '') !== '0';
}

/** 开关:人数闸(默认开；MAID_GATE_MAX6=0 关) */
export function memberGateEnabled() {
  return String(process.env.MAID_GATE_MAX6 ?? '') !== '0';
}

const STATE_DIR = 'state';
const STATE_FILE = 'division.json';
const TICKETS_FILE = 'spawn-tickets.json';
const GLOBAL_BUCKET = '__global__';

function clampSlots(count) {
  const n = Math.floor(Number(count) || 0);
  return Math.max(0, Math.min(MAX_MEMBERS - 1, n));
}

export { atomicWriteJson, atomicWriteText };

// === 拉人票存储管理 ===
function ticketsLockKey(dataRoot) {
  return 'division:tickets:' + String(dataRoot || '');
}

function ticketBucketKey(sessionId) {
  const s = sessionId != null ? String(sessionId).trim() : '';
  return s || GLOBAL_BUCKET;
}

function readTicketsStoreRaw(dataRoot) {
  try {
    const raw = readFileSync(join(dataRoot, STATE_DIR, TICKETS_FILE), 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') return j;
  } catch { /* 可吞:无票据文件或损坏均按空桶处理 */ }
  return null;
}

function writeTicketsStoreAtomic(dataRoot, buckets) {
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  return atomicWriteJson(join(dir, TICKETS_FILE), { version: 2, buckets });
}

function normalizeBucketsFromRaw(raw) {
  const buckets = Object.create(null);
  if (!raw || typeof raw !== 'object') return buckets;
  if (raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
    for (const [k, v] of Object.entries(raw.buckets)) {
      if (v && typeof v === 'object') buckets[k] = v;
    }
    return buckets;
  }
  // 兼容旧版平铺格式迁移
  if ('remaining' in raw || 'granted' in raw) {
    const key = ticketBucketKey(raw.sessionId);
    buckets[key] = {
      remaining: clampSlots(raw.remaining),
      granted: clampSlots(raw.granted),
      updatedAt: raw.updatedAt || null,
      reason: String(raw.reason || ''),
      sessionId: raw.sessionId ? String(raw.sessionId) : null,
      grantedAt: raw.grantedAt || null,
    };
  }
  return buckets;
}

/** 拉人票有效期:签发后 10 分钟内可用,过期按 0 张 */
export const TICKET_TTL_MS = 10 * 60 * 1000;

function evalTicketRecord(rec, sessionId) {
  if (!rec || typeof rec !== 'object') {
    return { remaining: 0, granted: 0, updatedAt: null, reason: sessionId != null ? 'session-mismatch' : '' };
  }
  const boundSid = rec.sessionId != null && String(rec.sessionId).trim() ? String(rec.sessionId).trim() : null;
  const reqSid = sessionId != null && String(sessionId).trim() ? String(sessionId).trim() : null;
  // 票据已绑 sessionId 而入参为 null 时 fail-closed 返 0
  if (boundSid && !reqSid) {
    return { remaining: 0, granted: 0, updatedAt: rec.updatedAt || null, reason: 'session-required', sessionId: boundSid };
  }
  if (reqSid && boundSid !== reqSid) {
    return { remaining: 0, granted: 0, updatedAt: rec.updatedAt || null, reason: 'session-mismatch', sessionId: boundSid };
  }
  // 非法或缺失 grantedAt 按过期返 0 (fail-closed)
  const stamped = Date.parse(String(rec.grantedAt || ''));
  if (!Number.isFinite(stamped) || Date.now() - stamped > TICKET_TTL_MS) {
    return { remaining: 0, granted: 0, updatedAt: rec.updatedAt || null, reason: 'expired', sessionId: boundSid };
  }
  return {
    remaining: clampSlots(rec.remaining),
    granted: clampSlots(rec.granted),
    updatedAt: rec.updatedAt || null,
    reason: String(rec.reason || ''),
    sessionId: boundSid,
    grantedAt: rec.grantedAt || null,
  };
}

function readTicketFromRaw(raw, sessionId) {
  if (!raw) return { remaining: 0, granted: 0, updatedAt: null, reason: '' };
  const buckets = normalizeBucketsFromRaw(raw);
  const key = ticketBucketKey(sessionId);
  const rec = buckets[key];
  if (!rec) {
    // 若入参为 null 且文件中存在已绑定 sessionId 的桶，明确返回 session-required
    if (sessionId == null && Object.keys(buckets).some((k) => k !== GLOBAL_BUCKET)) {
      return { remaining: 0, granted: 0, updatedAt: null, reason: 'session-required' };
    }
    return { remaining: 0, granted: 0, updatedAt: null, reason: sessionId != null ? 'session-mismatch' : '' };
  }
  return evalTicketRecord(rec, sessionId);
}

/** 读一次性拉人票余量;缺件、跨会话、无 sessionId 读已绑定票或非法/过期 grantedAt 均按 0 张 fail-closed */
export function readSpawnTickets(dataRoot, sessionId = null) {
  try {
    return readTicketFromRaw(readTicketsStoreRaw(dataRoot), sessionId);
  } catch { /* 可吞:无票据文件或损坏均按0张fail-closed */ }
  return { remaining: 0, granted: 0, updatedAt: null, reason: '' };
}

function pruneExpiredBuckets(buckets, nowMs) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(buckets)) {
    if (!v || typeof v !== 'object') continue;
    const stamped = Date.parse(String(v.grantedAt || ''));
    if (Number.isFinite(stamped) && nowMs - stamped <= TICKET_TTL_MS) out[k] = v;
  }
  return out;
}

/** 发放或清零一次性拉人票(按 sessionId 分桶、加锁原子落盘,上限 MAX_MEMBERS-1=5) */
export function grantSpawnTickets(dataRoot, count, reason = '', sessionId = null) {
  return withLock(ticketsLockKey(dataRoot), () => {
    const n = clampSlots(count);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const sid = sessionId != null && String(sessionId).trim() ? String(sessionId).trim() : null;
    const key = ticketBucketKey(sid);
    const buckets = pruneExpiredBuckets(normalizeBucketsFromRaw(readTicketsStoreRaw(dataRoot)), nowMs);
    const rec = {
      remaining: n,
      granted: n,
      updatedAt: now,
      reason: String(reason || ''),
      sessionId: sid,
      grantedAt: now,
    };
    buckets[key] = rec;
    writeTicketsStoreAtomic(dataRoot, buckets);
    return rec;
  });
}

/** 扣减1张一次性拉人票;余量为0时拒绝扣减并返回consumed=false */
export function consumeSpawnTicket(dataRoot, sessionId = null) {
  return withLock(ticketsLockKey(dataRoot), () => {
    const raw = readTicketsStoreRaw(dataRoot);
    const cur = readTicketFromRaw(raw, sessionId);
    if (cur.remaining <= 0) return { consumed: false, ...cur };
    const nowMs = Date.now();
    const buckets = pruneExpiredBuckets(normalizeBucketsFromRaw(raw), nowMs);
    const key = ticketBucketKey(cur.sessionId);
    const next = {
      remaining: cur.remaining - 1,
      granted: cur.granted,
      updatedAt: new Date(nowMs).toISOString(),
      reason: cur.reason,
      sessionId: cur.sessionId || null,
      grantedAt: cur.grantedAt || null,
    };
    buckets[key] = next;
    writeTicketsStoreAtomic(dataRoot, buckets);
    return { consumed: true, ...next };
  });
}

/** spawn失败时退还1张拉人票(不超过原发放额与上限,solo/未发放不退票) */
export function refundSpawnTicket(dataRoot, sessionId = null) {
  return withLock(ticketsLockKey(dataRoot), () => {
    const raw = readTicketsStoreRaw(dataRoot);
    const cur = readTicketFromRaw(raw, sessionId);
    if (cur.granted <= 0) return cur;
    const cap = Math.min(MAX_MEMBERS - 1, cur.granted);
    if (cur.remaining >= cap) return cur;
    const nowMs = Date.now();
    const buckets = pruneExpiredBuckets(normalizeBucketsFromRaw(raw), nowMs);
    const key = ticketBucketKey(cur.sessionId);
    const next = {
      remaining: Math.min(cap, cur.remaining + 1),
      granted: cur.granted,
      updatedAt: new Date(nowMs).toISOString(),
      reason: cur.reason,
      sessionId: cur.sessionId || null,
      grantedAt: cur.grantedAt || null,
    };
    buckets[key] = next;
    writeTicketsStoreAtomic(dataRoot, buckets);
    return next;
  });
}

function normUsedSlugs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const s of list) {
    const k = typeof s === 'string' ? s.trim() : '';
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

// === 会话模式状态 ===
const MODE_DEFAULT_BUCKET = 'global';
const MAX_MODE_SESSIONS = 128;

function modeBucketKey(sessionId) {
  const s = sessionId != null ? String(sessionId).trim() : '';
  return s || MODE_DEFAULT_BUCKET;
}

function modeLockKey(dataRoot) {
  return join(dataRoot, STATE_DIR, STATE_FILE);
}

function normNameSetIndex(val) {
  return Number.isInteger(val) && val >= 0 ? val : null;
}

function defaultModeState() {
  return { mode: 'solo', standby: false, autoProceed: false, updatedAt: null, reason: '', by: '', usedSlugs: [], nameSetIndex: null };
}

function normModeEntry(j) {
  if (!j || typeof j !== 'object' || !MODE_NAMES.includes(j.mode)) return null;
  const standby = j.mode === 'solo' ? false : (j.standby !== false);
  const autoProceed = j.mode !== 'solo' && !standby && j.autoProceed === true;
  return {
    mode: j.mode,
    standby,
    autoProceed,
    updatedAt: j.updatedAt || null,
    reason: j.reason || '',
    by: j.by || '',
    usedSlugs: normUsedSlugs(j.usedSlugs),
    nameSetIndex: normNameSetIndex(j.nameSetIndex),
  };
}

const CORRUPT_MODE_FLAG = Symbol('corruptMode');

function failClosedModeState(reason = '') {
  return {
    mode: 'duo',
    standby: true,
    autoProceed: false,
    updatedAt: null,
    reason: reason || 'division.json损坏或不可读，已退回只读待命锁(fail-closed)',
    by: 'system',
    usedSlugs: [],
    nameSetIndex: null,
    corrupt: true,
  };
}

function readModeStoreRaw(dataRoot) {
  const fp = join(dataRoot, STATE_DIR, STATE_FILE);
  try {
    const raw = readFileSync(fp, 'utf8');
    const j = JSON.parse(raw);
    if (j && typeof j === 'object' && j.sessions && typeof j.sessions === 'object' && !Array.isArray(j.sessions)) {
      const sessions = Object.create(null);
      for (const [k, v] of Object.entries(j.sessions)) {
        const entry = normModeEntry(v);
        if (!entry) {
          console.warn?.('[maid-division] division.json会话项非法，退回只读待命锁(fail-closed): ' + fp + '｜key=' + k);
          const bad = Object.create(null);
          bad[CORRUPT_MODE_FLAG] = 'division.json会话项非法: ' + k;
          return bad;
        }
        sessions[k] = entry;
      }
      return sessions;
    }
    // 兼容旧版单文件扁平格式: 仅归入 global 桶，避免真实会话误继承旧全局锁
    const legacy = normModeEntry(j);
    if (legacy) {
      const out = Object.create(null);
      out[MODE_DEFAULT_BUCKET] = legacy;
      return out;
    }
    console.warn?.('[maid-division] division.json结构非法，退回只读待命锁(fail-closed): ' + fp);
    const bad = Object.create(null);
    bad[CORRUPT_MODE_FLAG] = 'division.json结构非法';
    return bad;
  } catch (e) {
    if (e && e.code === 'ENOENT') return Object.create(null);
    const msg = String((e && e.message) || e);
    console.warn?.('[maid-division] division.json损坏或不可读，退回只读待命锁(fail-closed): ' + fp + '｜' + msg);
    const bad = Object.create(null);
    bad[CORRUPT_MODE_FLAG] = 'division.json损坏或不可读: ' + msg;
    return bad;
  }
}

function pruneModeSessions(sessions) {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_MODE_SESSIONS) return sessions;
  entries.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
  return Object.assign(Object.create(null), Object.fromEntries(entries.slice(0, MAX_MODE_SESSIONS)));
}

export function readMode(dataRoot, sessionId = null) {
  const key = modeBucketKey(sessionId);
  const sessions = readModeStoreRaw(dataRoot);
  if (sessions[CORRUPT_MODE_FLAG]) return failClosedModeState(sessions[CORRUPT_MODE_FLAG]);
  return (Object.hasOwn(sessions, key) ? sessions[key] : null) || defaultModeState();
}

/** 从fork继承前缀取旧会话id: fork不写parentSession且seed事件不发session/event,旧sid只存在于继承日志 */
function forkSourceSessionIdOf(session, currentKey) {
  const pick = (ev) => {
    if (!ev || ev.type !== 'session-log-deepseek/delivery-accepted') return '';
    const sid = typeof ev?.data?.sessionId === 'string' ? ev.data.sessionId.trim() : '';
    return sid && sid !== currentKey ? sid : '';
  };
  const limit = Number(session?.inheritedEventCount);
  if (Number.isSafeInteger(limit) && limit > 0) {
    if (typeof session.eventAt === 'function') {
      for (let seq = limit - 1; seq >= 0; seq -= 1) {
        const sid = pick(session.eventAt(seq));
        if (sid) return sid;
      }
    } else if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents(0, limit);
      if (Array.isArray(events)) {
        for (let i = Math.min(events.length, limit) - 1; i >= 0; i -= 1) {
          const sid = pick(events[i]);
          if (sid) return sid;
        }
      }
    }
  }
  const parent = typeof session?.header?.parentSession === 'string' ? session.header.parentSession.trim() : '';
  return parent && parent !== currentKey ? parent : '';
}

/**
 * seeded分叉会话查无记录时:从继承前缀取旧sid,按旧条目mode复制到新键(强制待命锁、清usedSlugs/nameSetIndex、reason/by留空、刷新updatedAt)
 * 返回 status: existing|not-seeded|subagent|no-source|source-missing|inherited|corrupt
 */
export function inheritForkMode(dataRoot, sessionId, session = null) {
  const key = modeBucketKey(sessionId);
  const snapshot = readModeStoreRaw(dataRoot);
  if (snapshot[CORRUPT_MODE_FLAG]) {
    return { status: 'corrupt', state: failClosedModeState(snapshot[CORRUPT_MODE_FLAG]), sourceSessionId: '' };
  }
  if (Object.hasOwn(snapshot, key)) return { status: 'existing', state: snapshot[key], sourceSessionId: '' };
  const inherited = Number(session?.inheritedEventCount);
  if (!Number.isSafeInteger(inherited) || inherited <= 0) return { status: 'not-seeded', state: null, sourceSessionId: '' };
  if (session?.header?.origin === 'subagent' || Number(session?.header?.delegationDepth) > 0) {
    return { status: 'subagent', state: null, sourceSessionId: '' };
  }
  const sourceSessionId = forkSourceSessionIdOf(session, key);
  if (!sourceSessionId) return { status: 'no-source', state: null, sourceSessionId: '' };
  if (!Object.hasOwn(snapshot, sourceSessionId)) return { status: 'source-missing', state: null, sourceSessionId };
  const copied = withLock(modeLockKey(dataRoot), () => {
    const sessions = readModeStoreRaw(dataRoot);
    if (sessions[CORRUPT_MODE_FLAG]) {
      throw new Error('division.json损坏或不可读，已拒绝覆写以保护现场：' + String(sessions[CORRUPT_MODE_FLAG]));
    }
    if (Object.hasOwn(sessions, key)) return { status: 'existing', state: sessions[key] };
    const src = sessions[sourceSessionId];
    if (!src) return { status: 'source-missing', state: null };
    // fork不继承解锁态与占位:强制待命锁、清usedSlugs/nameSetIndex、reason/by不继承;updatedAt刷新防刚写就被prune
    const entry = {
      mode: src.mode,
      standby: src.mode === 'solo' ? false : true,
      autoProceed: false,
      updatedAt: new Date().toISOString(),
      reason: '',
      by: '',
      usedSlugs: [],
      nameSetIndex: null,
    };
    sessions[key] = entry;
    const pruned = pruneModeSessions(sessions);
    const dir = join(dataRoot, STATE_DIR);
    mkdirSync(dir, { recursive: true });
    atomicWriteJson(join(dir, STATE_FILE), { version: 2, sessions: pruned });
    return { status: 'inherited', state: entry };
  });
  return { status: copied.status, state: copied.state, sourceSessionId };
}

/** 统一 division.json 按 sessionId 分桶加锁原子更新，彻底隔离跨窗口待命锁与名册 */
function patchModeState(dataRoot, patch = {}, sessionId = null) {
  return withLock(modeLockKey(dataRoot), () => {
    const key = modeBucketKey(sessionId);
    const sessions = readModeStoreRaw(dataRoot);
    if (sessions[CORRUPT_MODE_FLAG]) {
      throw new Error('division.json损坏或不可读，已拒绝覆写以保护现场：' + String(sessions[CORRUPT_MODE_FLAG]));
    }
    const cur = sessions[key] || defaultModeState();
    const curNameSetIndex = normNameSetIndex(cur.nameSetIndex);
    if (patch.ensureNameSet === true && patch.noopIfNameSetExists === true && curNameSetIndex !== null) {
      return cur;
    }
    const mode = patch.mode ?? cur.mode;
    if (!MODE_NAMES.includes(mode)) {
      throw new Error('未知模式：' + mode + '（可用：' + MODE_NAMES.join('/') + '）');
    }
    const standby = mode === 'solo'
      ? false
      : (typeof patch.standby === 'boolean' ? patch.standby : cur.standby);
    const autoProceed = (mode === 'solo' || standby)
      ? false
      : (typeof patch.autoProceed === 'boolean' ? patch.autoProceed : (cur.standby === true && standby === false ? true : Boolean(cur.autoProceed)));
    let nameSetIndex = 'nameSetIndex' in patch ? normNameSetIndex(patch.nameSetIndex) : curNameSetIndex;
    if (patch.ensureNameSet === true && nameSetIndex === null) {
      nameSetIndex = normNameSetIndex(assignName({ sessionId }).setIndex);
    }
    const nextEntry = {
      mode,
      standby,
      autoProceed,
      updatedAt: (patch.preserveUpdatedAt === true && cur.updatedAt) ? cur.updatedAt : ('updatedAt' in patch ? patch.updatedAt : new Date().toISOString()),
      reason: 'reason' in patch ? String(patch.reason || '') : cur.reason,
      by: 'by' in patch ? String(patch.by || '') : cur.by,
      usedSlugs: 'usedSlugs' in patch ? normUsedSlugs(patch.mergeUsedSlugs ? [...(Array.isArray(cur.usedSlugs) ? cur.usedSlugs : []), ...(Array.isArray(patch.usedSlugs) ? patch.usedSlugs : [])] : patch.usedSlugs) : cur.usedSlugs,
      nameSetIndex,
    };
    sessions[key] = nextEntry;
    const pruned = pruneModeSessions(sessions);
    const dir = join(dataRoot, STATE_DIR);
    mkdirSync(dir, { recursive: true });
    atomicWriteJson(join(dir, STATE_FILE), { version: 2, sessions: pruned });
    return nextEntry;
  });
}

export function ensureNameSetIndex(dataRoot, sessionId = null) {
  return patchModeState(dataRoot, { ensureNameSet: true, noopIfNameSetExists: true, preserveUpdatedAt: true }, sessionId);
}

export function writeMode(dataRoot, mode, reason = '', by = '', usedSlugs = [], standby = undefined, sessionId = null) {
  const nextStandby = mode === 'solo' ? false : (typeof standby === 'boolean' ? standby : true);
  const patch = { mode, standby: nextStandby, reason, by, usedSlugs };
  if (mode !== 'solo') {
    patch.ensureNameSet = true;
  }
  return patchModeState(dataRoot, patch, sessionId);
}

/** 单独切换待命只读锁(standby),保留现行 mode/usedSlugs 与元数据;solo 恒为 false */
export function setStandby(dataRoot, flag, sessionId = null) {
  return patchModeState(dataRoot, { standby: Boolean(flag) }, sessionId);
}

/** 更新 division.json 中对应会话的已占 slug 列表,保留现行 mode 与元数据;merge=true 时在锁内合并磁盘现值防并发覆盖 */
export function writeUsedSlugs(dataRoot, usedSlugs, sessionId = null, { merge = false } = {}) {
  return patchModeState(dataRoot, { usedSlugs, mergeUsedSlugs: merge, preserveUpdatedAt: true }, sessionId);
}

/** 写作用域归一:反斜杠→斜杠、小写、去尾斜杠、去 ./ 前缀;仓根 "."/"/" 归一为 "." */
// === 范围重叠与成员 ===
export function normalizeScope(scope) {
  const raw = String(scope == null ? '' : scope).trim().replace(/\\/g, '/');
  if (!raw) return '';
  if (/^(?:\.\/?)+$/.test(raw) || /^\/+$/.test(raw)) return '.';
  return raw
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '')
    .trim()
    .toLowerCase();
}

/** 前缀重叠判定:归一后相等、任一方为仓根 "."、或一方是另一方的前缀(按路径段边界)⇒ 重叠 */
export function scopesOverlap(a, b) {
  const x = normalizeScope(a);
  const y = normalizeScope(b);
  if (!x || !y) return false;
  if (x === '.' || y === '.') return true;
  if (x === y) return true;
  return x.startsWith(y + '/') || y.startsWith(x + '/');
}

/** 两份写作用域里第一对重叠(够报错用)；没有则null */
export function firstOverlap(scopesA, scopesB) {
  const A = Array.isArray(scopesA) ? scopesA : [];
  const B = Array.isArray(scopesB) ? scopesB : [];
  for (const a of A) {
    for (const b of B) {
      if (scopesOverlap(a, b)) return { a: String(a), b: String(b) };
    }
  }
  return null;
}

/** 写现役名册:唯一写方是 index.js 装配段；读方是人数闸与复用判定 */
export function writeMembers(dataRoot, names) {
  const list = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
  if (list.length === 0) return null;
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  atomicWriteJson(join(dir, 'members.json'), { members: list });
  return list.length;
}

export function readMemberCount(dataRoot) {
  try {
    const raw = readFileSync(join(dataRoot, STATE_DIR, 'members.json'), 'utf8');
    const j = JSON.parse(raw);
    const list = Array.isArray(j) ? j : (j && Array.isArray(j.members) ? j.members : null);
    if (!list) return null;
    return list.length;
  } catch { /* 可吞：无名册 = 人数未知(闸不生效，不误拦) */
    return null;
  }
}

/** 硬约束②:现役成员(含女仆长)计数闸;纯函数 */
export function memberGate(count) {
  const n = Number(count || 0);
  if (n >= MAX_MEMBERS) {
    return { ok: false, text: '已达上限（' + MAX_MEMBERS + ' 人，含女仆长）：先复用现有格续活，用不上再散班，别新起' };
  }
  return { ok: true, text: '' };
}

/** 分工判据闸:四条输入 → 结论 + 违规项;纯函数，不读盘 */
// === 分工判定与渲染 ===
export function judge(v = {}) {
  const blocks = Number(v.blocks || 0);
  const allWrite = Boolean(v.allWrite);
  const serialSlower = Boolean(v.serialSlower);
  const sameFile = Boolean(v.sameFile);

  const fails = [];
  if (!(blocks >= 2)) fails.push('切不出2块以上独立活（①不成立）');
  if (!allWrite) fails.push('有块只读不写盘（②不成立）');
  if (!serialSlower) fails.push('一个人串行也够快（③不成立）');
  const scopes = v && typeof v === 'object' ? v.scopes : null;
  const overlap = scopesGateEnabled() && scopes ? firstOverlap(scopes.a, scopes.b) : null;
  if (overlap) {
    fails.push('写作用域重叠：' + overlap.a + ' ↔ ' + overlap.b + '（同文件禁双写）');
  } else if (sameFile) {
    fails.push('有块要写同一个文件（同文件禁双写）');
  }
  if (blocks > 4) fails.push('桌面端固定4个女仆工位maid1~4（现在要' + blocks + '块）');
  if (memberGateEnabled() && v && v.members != null) {
    const mg = memberGate(v.members);
    if (!mg.ok) fails.push(mg.text);
  }

  const rosterSize = v && v.members != null ? Number(v.members) : null;
  const reuse = rosterSize != null && rosterSize > 1 && blocks <= rosterSize ? 'reuse' : 'new';
  const splitMode = (blocks >= 3 || (rosterSize != null && rosterSize >= 4)) ? 'team' : 'duo';
  return {
    verdict: fails.length === 0 ? '可以叫' : '不叫：自己动手；开团须大人点名',
    mode: fails.length === 0 ? splitMode : 'hold',
    fails,
    reuse,
    rosterSize,
  };
}

/** 按当前会话实际已占 slug 格式化编队描述,未拉人前退回模式默认编制 */
export function formatModeWho(state) {
  const mode = state?.mode && MODES[state.mode] ? state.mode : 'solo';
  if (mode === 'solo') return MODES.solo.who;
  const slugs = normUsedSlugs(state?.usedSlugs);
  if (slugs.length === 0) return MODES[mode].who;
  const hasAssistant = slugs.some((s) => /^assistant$/i.test(s));
  const maids = slugs.filter((s) => !/^assistant$/i.test(s));
  return '女仆长1'
    + (hasAssistant ? '+女仆助理1' : '')
    + (maids.length ? '+女仆' + maids.length : '')
    + '（共' + (1 + slugs.length) + '格；在岗:' + slugs.join(',') + '）';
}

/** 注入段正文:当前模式 + 判据 + 硬约束，随每轮上下文常驻 */
export function renderSection(state) {
  const m = MODES[state.mode] || MODES.solo;
  const who = formatModeWho(state);
  const others = MODE_NAMES.filter((n) => n !== state.mode)
    .map((n) => '`' + n + '`（' + MODES[n].label + '）')
    .join('、');
  const isTeam = state.mode !== 'solo';
  const isStandby = isTeam && state.standby === true;
  return [
    '【女仆·分工模式】现行=`' + state.mode + '`(' + m.label + '):' + who + ';' + m.rule,
    isTeam ? '· 硬规则H0(长不执行):女仆长不做大段写码/改配置/跑构建/批量替换/删文件;错别字/标点/明显语病和几字微调允许顺手预修省轮次,涉及情节走向/人物口吻/大段增删须退回执笔女仆重改,后续审阅把关流程照走不省' : '',
    isTeam ? '· [执行格分工] 女仆1~4 仅作为执行格:只按任务单执行报账,不自行拍方案;完善的方案/计划/验收由女仆长与女仆助理出' : '',
    isTeam ? '· [推送] 改完核过后直接推云仓镜像仓,不再回来问大人、不要提醒大人推仓库' : '',
    isTeam ? '· [思考档位] 固定 1H>1L>4O:女仆长 High、女仆助理 Low、女仆1~4 Off;女仆不得擅自调档' : '',
    isStandby ? '· [待命只读锁] standby=true(待命/分工期):物理禁主格派活与写盘/git提交、禁子格一切读写/执行工具,仅做纸面分工并报「人齐待命」;等大人下开工令并由女仆长调 `maid_mode({ standby: false })` 解锁后再派活' : '',
    (isTeam && !isStandby) ? '· [执行态禁早退] 子格吐纯文本即刻休眠;收到派单后把单内能修的项按范围改完并核git diff(本地零检查,标「待CI」)再汇报,严禁每改一点就写「下一步…」停步交权;女仆长见一次骂一次;派单限读取预算(基线1+终验1,中间只定点读/diff,禁「从头精读到末行」),多格共享基线与变更单,采用「锁旧节+派新节」减负、同轮并发派审+合并记账,等待审阅避免密集 `list_agents` 轮询,细则见maid-brief' : '',
    isTeam ? '· [去重/精修算改分离] 词频统计仅审校或脚本改前改后各跑1次,严禁把全文词频配额发给写手;写手只按行号逐处「打散/拆开/换写/去掉」循环,每处只拟1案读顺即过,禁列多候选权衡、禁全文机械替换、禁边改边数;每块退回<=1次,终读/终稿<=1轮即封口交卷' : '',
    isTeam ? '· [情绪与急停层级] 大人发火、吐槽、追问原因属只读态,喊「全停/全部都停/停手」自动回锁standby=true物理冻结派单与写盘;无明确派单或新开工令,助理与子格一律禁动稿' : '',
    isTeam ? '· [授权直通与冒泡纪律] ' + (state.autoProceed ? '当前已继承授权直通(autoProceed=true):' : '') + '一旦大人明确拍板放手推进，本轮任务全程直通到底、不再因常规动作中途停步反复问人；常规推进尽量静默省字，仅三情况破例简短冒泡报一声：①卡顿偏久 ②刚完成自动压缩对账 ③审阅意见明显分歧' : '',
    isTeam ? '· [压缩后防倒带] 若刚经历自动压缩或续聊，**先核对实时 `maid_mode({})`、任务板(`team_task_list`)与进度树**再动作；压缩摘要可能滞后，严禁仅凭旧摘要重派/回滚/覆盖已完成项' : '',
    isTeam ? '· [宿主底层限制] 若见进度树空壳残留或空重复树直接忽略；`team_task_update` 遇乐观锁版本冲突时先调 `team_task_list` 取最新版本号再重试，不硬改宿主行为' : '',
    '· 叫人三判据(**同时**成立才叫):①可切互不依赖的块 ②每块都改盘 ③单人串行明显更慢;全体≤6,**同文件禁双写**,缺验收标准不派',
    '· 三级链路:长定计划与终审→助理进门钉3行口径(范围上限/明确不动区/完工判据)→女仆执行报账→助理出门初验打回或关悬空子卡(**不代落最终 `approved`**);女仆长紧急纠偏可直插点名叫停女仆',
    '· 桌面分工:`spawn_teammate`由长调(固定4工位`maid1~4`,duo=长1+助理1+女仆1默认2票);`team_task_create`/`send_message`可由助理执行;任务板为唯一进度真源;助理全禁写盘改码或动正文稿件、禁重`pwsh`/禁高频轮询且不对用户开口',
    '· 本窗名册(name仅用英文slug,中文名号进任务描述,禁自造代号):' + rosterLine({ setIndex: state.nameSetIndex, sessionId: state.sessionId }) + '',
    '· 切换与拉人票:`maid_mode`(读=无参,写=带mode;切duo/team须`confirm=true`并默认进待命只读锁,开工调`maid_mode({ standby: false })`解锁;应急`MAID_NEW_SLOT=1`);可选:' + others + '',
    (state.reason || state.by === 'model') ? '· 切换说明:' + (state.reason || '已切换') + (state.by === 'model' ? '｜**本模式由模型自授,非大人点名**' : '') : '',
  ].filter(Boolean).join('\n');
}

// === 轮次授权硬闸 ===
const TURN_AUTH = new Map();
const MAX_TURN_AUTH_SESSIONS = 64;

// 先剔除否定短语与非唤人用法，防止「别叫/不要叫/不叫/没让开团/暂缓开工/名叫」误判为授权
const GRANT_NEG_RE = /(?:(?:先|暂)?(?:不要|不用|不必|无需|无须|不许|禁止|严禁|不能|不可|没让|未让|暂缓|取消|勿|别|不|没|未)[^\n，。！？、；,;]{0,4}(?:解锁写盘|解除待命|解除只读|准许动盘|可以动盘|开始写盘|准许写盘|放行写盘|解除锁|解开待命|上工令|开工|开团|进团|建团|组团|放手(?:推进|去做|干|办)?|全权(?:推进|处理|负责)?|直接推进|全程直通|一口气(?:做完|推到底)|直接做完|切(?:到|成)?(?:小组|女仆组|\bduo\b|\bteam\b)|开.{0,2}票|补票|加一?格|点名|解锁|动盘|写盘|开干|动手|叫|拉|派))|(?:(?:名叫|叫做|叫作|叫什么|叫啥|叫哪|它叫|这叫|那叫|变量叫|函数叫|文件叫|方法叫|字段叫|插件叫|工具叫|模块叫))/gi;
const STANDBY_KEEP_RE = /(?:不要|别|勿|不能|不可|不许|禁止|严禁|没让|未让|先别|暂不)[^\n，。！？、；,;]{0,4}(?:解除|取消|结束|停止|退出)待命/;
const STANDBY_NEG_RE = /(?:不要|别|不用|不必|无需|无须|取消|解除|结束|停止|退出)[^\n，。！？、；,;]{0,4}待命/g;
const STANDBY_HOLD_RE = /(?:仅|先)?待命|不准.{0,6}(?:工作|干活|动盘|写盘|动手)|禁止.{0,6}(?:工作|干活|动盘|写盘)|(?:不要|别|勿).{0,4}(?:工作|干活|动盘|写盘|动手)/;
// 2026-12-14: 删去过宽日常词「放开」「动手」(「权限放开有什么风险」「等会儿再动手」会误授L2写盘权),只留明确开工指令
const WORK_GRANT_RE = /开工|上工令|解锁(?:写盘)?|解除待命|解除只读|准许动盘|可以动盘|开始写盘|准许写盘|放行写盘|解除锁|解开待命|开干|开始干活|放手(?:推进|去做|干|办)|全权(?:推进|处理|负责)|直接推进(?:到底)?|全程直通|一口气(?:做完|推到底)|直接做完/;
const SPAWN_GRANT_RE = /叫(?:呗|吧|人|女仆|助理|[一二两三四五\d][格位名个]|个)|(?:叫|拉)(?:[A-Za-z0-9_-]{2,12}|[^\s，。！？、；,;]{1,4})(?:来|过来|出来|上来|进来|进团|帮忙|待命)|把(?:[A-Za-z0-9_-]{2,12}|[^\s，。！？、；,;]{1,4})(?:叫|拉)(?:来|过来|出来|上来|进来|进团)|(?:多|再)叫|点名|开(?!.{0,2}(?:发|支|车|机)票).{0,2}票|补票|领票|派(?:格|个|下去|女仆|助理)|开团|进团|建团|组团|切(?:到|成)?(?:小组|女仆组|\bduo\b|\bteam\b)|加一?格|拉(?:人|一格|个)/i;
const EMERGENCY_STOP_MAX_LEN = 40;
const STOP_NEG_RE = /(?:先别|别|不要|不用|不必|无需|无须|暂不|不许|禁止|严禁|不能|不可|没|未|并未|不再)[^\n，。！？、；,;]{0,3}(?:停手|全停|停下|停止|中止|收手|住手|停)|不停|没停/;
const STOP_QUOTE_RE = /[「『"“][^「『"”]*(?:停|住手|收手)[^」』"”]*[」』"”]|(?:复盘|引用|比如|例如|测试|如果|要是|假设|当初|之前|那次|日志)/;
const EMERGENCY_STOP_RE = /(?:全部(?:都)?停|全停|都停(?:下|了|手)?|立刻停手|马上停手|赶紧停手|先停手|全员停手|停止(?:一切|所有)?(?:派单|改稿|修改|写盘|执行)|(?:全部|全员|都)(?:住手|收手)|^停手[!！。.~～]*$|^停[!！。.~～]*$)/;

function normSid(sessionId) {
  return String(sessionId || 'global').trim() || 'global';
}

function getTurnAuth(sessionId) {
  const sid = normSid(sessionId);
  let st = TURN_AUTH.get(sid);
  if (!st) {
    st = { userTurnSeq: 0, userFp: '', lastUserText: '', blockedAtSeq: null, blockedAtTs: 0, grantLevel: 0 };
    TURN_AUTH.set(sid, st);
    if (TURN_AUTH.size > MAX_TURN_AUTH_SESSIONS) {
      const oldest = TURN_AUTH.keys().next().value;
      if (oldest !== undefined) TURN_AUTH.delete(oldest);
    }
  } else {
    TURN_AUTH.delete(sid);
    TURN_AUTH.set(sid, st);
  }
  return st;
}

function isToolResultOnlyUserMsg(msg) {
  if (!msg || typeof msg !== 'object' || msg.role !== 'user' || !Array.isArray(msg.content) || msg.content.length === 0) return false;
  return msg.content.every((b) => b && typeof b === 'object' && (b.type === 'tool_result' || b.type === 'tool-result'));
}

const INJECTED_TAG_RE = /<(system-reminder|time-context)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DEPRECIATED_THINK_RE = /〔思考已折旧〕/g;

function stripInjectedTags(s) {
  return String(s || '').replace(INJECTED_TAG_RE, '').trim();
}

function userMsgTextOf(msg, { stripThinkingMarker = false } = {}) {
  if (!msg || typeof msg !== 'object') return '';
  let raw = '';
  if (typeof msg.content === 'string') {
    raw = msg.content;
  } else if (Array.isArray(msg.content)) {
    const parts = [];
    for (const b of msg.content) {
      if (typeof b === 'string') { parts.push(b); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result' || b.type === 'tool-result' || b.type === 'thinking' || b.type === 'reasoning') continue;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (typeof b.content === 'string') parts.push(b.content);
    }
    raw = parts.join('\n');
  }
  let cleaned = stripInjectedTags(raw);
  if (stripThinkingMarker) cleaned = cleaned.replace(DEPRECIATED_THINK_RE, '').trim();
  return cleaned;
}

/** repeat-guard 追加在末条 user 的勿重演块不属于用户原话；指纹与授权文本都不得计入 */
function stripRepeatGuardBlock(s) {
  return String(s || '').replace(/\[文风避重[^\]]*\][\s\S]*?\[\/文风避重\]/g, '').trim();
}

/** 单次扫描 llm/stream 的 messages 提取末条真实 user 消息指纹与原文(跳过纯 tool_result 与系统注入包装；并入消息 id/时间戳或紧邻前一条 assistant 摘要，同文连发可分且不受头部裁剪与同轮工具循环/dedupe 思考折旧影响) */
export function extractLastUser(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { fp: '', text: '' };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user' || isToolResultOnlyUserMsg(m)) continue;
    if (m.source && typeof m.source === 'object' && m.source.kind && m.source.kind !== 'user') continue;
    const text = stripRepeatGuardBlock(userMsgTextOf(m));
    if (!text) continue;
    const msgKey = String(m.id ?? m.messageId ?? m.uuid ?? m.seq ?? m.timestamp ?? m.createdAt ?? '').trim();
    let anchor = msgKey;
    if (!anchor) {
      for (let j = i - 1; j >= 0; j -= 1) {
        const prev = messages[j];
        if (!prev || prev.role !== 'assistant') continue;
        const pText = userMsgTextOf(prev, { stripThinkingMarker: true }).trim();
        const pId = String(prev.id ?? prev.messageId ?? prev.timestamp ?? '').trim();
        anchor = pId || (pText ? createHash('sha256').update(pText).digest('hex').slice(0, 12) : 'asst');
        break;
      }
    }
    const h = createHash('sha256').update(anchor + '\0' + text).digest('hex').slice(0, 16);
    return { fp: `${text.length}:${h}`, text };
  }
  return { fp: '', text: '' };
}

export function extractLastUserFp(messages) {
  return extractLastUser(messages).fp;
}

/** 判定用户原话的授权等级: 0=无授权, 1=进团待命/开票, 2=开工写盘(含1) */
export function getGrantLevel(text) {
  const raw = stripInjectedTags(text);
  const holdStandby = STANDBY_KEEP_RE.test(raw) || STANDBY_HOLD_RE.test(raw.replace(STANDBY_NEG_RE, ' '));
  const cleaned = raw.replace(GRANT_NEG_RE, ' ').trim();
  if (!cleaned) return 0;
  if (!holdStandby && WORK_GRANT_RE.test(cleaned)) return 2;
  if (SPAWN_GRANT_RE.test(cleaned) || (holdStandby && WORK_GRANT_RE.test(cleaned))) return 1;
  return 0;
}

/** 判定一条用户原话是否构成至少 level 1(进团待命/拉人)授权 */
export function isSpawnGrantText(text) {
  return getGrantLevel(text) >= 1;
}

/** 判定短句急停指令(整句<=40字、排除否定词与复盘引用、排除明确开工令),用于自动回锁待命 */
export function isEmergencyStopText(text) {
  const raw = stripInjectedTags(text).replace(/\s+/g, ' ').trim();
  if (!raw || raw.length > EMERGENCY_STOP_MAX_LEN) return false;
  if (STOP_NEG_RE.test(raw) || STOP_QUOTE_RE.test(raw)) return false;
  if (WORK_GRANT_RE.test(raw.replace(GRANT_NEG_RE, ' '))) return false;
  return EMERGENCY_STOP_RE.test(raw);
}

/** 本回合大人原话的授权等级(0/1/2) */
export function getUserGrantLevel(sessionId) {
  const st = TURN_AUTH.get(normSid(sessionId));
  return st ? Number(st.grantLevel || 0) : 0;
}

const USER_LAST_TEXT_MAX_LEN = 4000;
const USER_LAST_TEXT_HEAD_LEN = 1024;
function clipLastUserText(text) {
  const s = String(text || '');
  if (s.length <= USER_LAST_TEXT_MAX_LEN) return s;
  const tailLen = USER_LAST_TEXT_MAX_LEN - USER_LAST_TEXT_HEAD_LEN - 1;
  return s.slice(0, USER_LAST_TEXT_HEAD_LEN) + '\n' + s.slice(s.length - tailLen);
}

/** 本会话最近一条真实用户原话(超4000字留首1024+尾2975,无记录返回空串;叫人直通闸需检查长消息尾部的授权词) */
export function getUserLastText(sessionId) {
  const st = TURN_AUTH.get(normSid(sessionId));
  return st ? String(st.lastUserText || '') : '';
}

/** 本会话当前记录的真实用户轮次序号(无记录返回 0) */
export function getUserTurnSeq(sessionId) {
  const st = TURN_AUTH.get(normSid(sessionId));
  return st ? Number(st.userTurnSeq || 0) : 0;
}

/** 记录真实用户消息到达:指纹变化(或无指纹显式递增)时推进 userTurnSeq,自动解除上回合被拦锁;命中短句急停指令时压零授权并回传 emergencyStop */
export function noteUserTurn(sessionId, fp = '', text = '') {
  const st = getTurnAuth(sessionId);
  const cleanFp = String(fp || '').trim();
  if (!cleanFp || cleanFp !== st.userFp) {
    const cleanText = stripInjectedTags(text);
    const emergencyStop = isEmergencyStopText(cleanText);
    st.userTurnSeq += 1;
    st.userFp = cleanFp || ('manual:' + st.userTurnSeq);
    st.lastUserText = clipLastUserText(cleanText);
    st.grantLevel = emergencyStop ? 0 : getGrantLevel(cleanText);
    return { advanced: true, userTurnSeq: st.userTurnSeq, userFp: st.userFp, grant: st.grantLevel >= 1, grantLevel: st.grantLevel, emergencyStop };
  }
  return { advanced: false, userTurnSeq: st.userTurnSeq, userFp: st.userFp, grant: st.grantLevel >= 1, grantLevel: st.grantLevel, emergencyStop: false };
}

/** 结构化审批(ask_user_question / maid_ask 审批通过)直接授予本回合授权等级,不再强迫大人猜关键词 */
export function noteStructuredGrant(sessionId, level = 1) {
  const st = getTurnAuth(sessionId);
  const lv = Math.max(0, Math.min(2, Number(level) || 0));
  if (lv > Number(st.grantLevel || 0)) st.grantLevel = lv;
  // Gemini 4 Neon: 大人通过结构化提问卡明确点选同意后, 解除同回合早先 spawn 被拦遗留的自授锁
  if (lv >= 1) st.blockedAtSeq = null;
  return { userTurnSeq: st.userTurnSeq, grantLevel: st.grantLevel };
}

/** 标记本回合发生过 spawn_teammate 闸拦:在下一条真实用户消息到来前锁死 maid_mode 自助授权 */
export function markSpawnBlocked(sessionId) {
  const st = getTurnAuth(sessionId);
  st.blockedAtSeq = st.userTurnSeq;
  st.blockedAtTs = Date.now();
  return { blockedAtSeq: st.blockedAtSeq, userTurnSeq: st.userTurnSeq };
}

/** 判定本会话当前是否处于「spawn 被拦后同回合禁止 maid_mode 自助授权」状态 */
export function isSelfGrantLocked(sessionId) {
  const st = TURN_AUTH.get(normSid(sessionId));
  if (!st || st.blockedAtSeq === null) return { locked: false, reason: '' };
  if (st.userTurnSeq <= st.blockedAtSeq) {
    return {
      locked: true,
      reason: '本回合已有spawn_teammate被闸拦下且期间无大人新消息',
      blockedAtSeq: st.blockedAtSeq,
      userTurnSeq: st.userTurnSeq,
    };
  }
  return { locked: false, reason: '' };
}

/** 重置轮次授权态(单测与会话清理用) */
export function resetTurnAuth(sessionId = null) {
  if (sessionId == null) TURN_AUTH.clear();
  else TURN_AUTH.delete(normSid(sessionId));
}

/** 单卡三规范选项提示: 仅待命项只授L1;只有授权开工项授L2解锁,可写调用按模式仍需slots足够 */
function teamCardGateHint(wantMode = '') {
  const head = '先调ask_user_question(id以maid_team开头) 出单卡规范选项「' + AUQ_TEAM_HOLD_LABEL + '」「' + AUQ_TEAM_WORK_LABEL + '」「' + AUQ_TEAM_NO_LABEL + '」';
  if (wantMode) {
    return head
      + ';选「' + AUQ_TEAM_HOLD_LABEL + '」只授L1(待命),仅可调maid_mode({ mode: "' + wantMode + '", confirm: true, standby: true }) 进团待命'
      + ';选「' + AUQ_TEAM_WORK_LABEL + '」才授L2解锁,solo首次仍先standby:true进团,随即单独调maid_mode({ standby: false })开工,无需再问'
      + ';选「' + AUQ_TEAM_NO_LABEL + '」保持原状;可写调用按模式仍需slots足够';
  }
  const enterOptions = 'maid_mode({ mode: "duo", confirm: true, standby: true }) 或maid_mode({ mode: "team", confirm: true, standby: true })';
  return head
    + ';选「' + AUQ_TEAM_HOLD_LABEL + '」只授L1(待命):若尚未进团,先按所选模式调 ' + enterOptions + ' 进团待命;若已在团,保持待命不得解锁'
    + ';选「' + AUQ_TEAM_WORK_LABEL + '」才授L2解锁:若尚未进团(solo首次),仍先调 ' + enterOptions + ' 之一进团待命,随即单独调maid_mode({ standby: false }) 开工;若已在团,取得授权后直接调maid_mode({ standby: false }) 解锁,无需再问'
    + ';选「' + AUQ_TEAM_NO_LABEL + '」保持原状;可写调用按模式仍需slots足够';
}

/** P0 越权物理硬闸判定(单一真源,供 lib/index.js 与离线自检共用) */
export function checkMaidModeGate({ curMode, want, hasStandbyArg, standby, sessionId }) {
  const normWant = String(want || '').trim().toLowerCase();
  const wantsUnlock = Boolean(hasStandbyArg) && standby === false;
  const wantsTeam = Boolean(normWant && normWant !== 'solo');
  const requiredLevel = wantsUnlock ? 2 : (wantsTeam ? 1 : 0);

  if (requiredLevel > 0) {
    const lock = isSelfGrantLocked(sessionId);
    if (lock.locked) {
      return {
        ok: false,
        code: 'spawn-blocked-same-turn',
        note: '[越权硬闸] ' + lock.reason + ',禁止同回合自助开团、补票或解锁写盘｜过闸方法：先向大人简短汇报被拦原因并停步，等大人新消息后再用单卡规范选项「' + AUQ_TEAM_HOLD_LABEL + '」「' + AUQ_TEAM_WORK_LABEL + '」「' + AUQ_TEAM_NO_LABEL + '」请示；「' + AUQ_TEAM_HOLD_LABEL + '」仅授L1待命,「' + AUQ_TEAM_WORK_LABEL + '」才授L2解锁，可写调用按模式仍需slots足够（待命锁期间不得靠切solo躲闸，散班须经大人同意）',
      };
    }
  }
  if (String(curMode || 'solo') === 'solo' && wantsTeam && wantsUnlock) {
    return {
      ok: false,
      code: 'solo-to-team-standby-false',
      note: '[越权硬闸]首次从solo切入' + normWant + '必须先以standby=true(只读待命)进团,禁止同次传standby=false｜过闸方法：' + teamCardGateHint(normWant) + '（待命锁期间不得靠切solo躲闸，散班须经大人同意）',
    };
  }
  if (requiredLevel > 0) {
    const level = getUserGrantLevel(sessionId);
    if (level < requiredLevel) {
      const seenRaw = String(TURN_AUTH.get(normSid(sessionId))?.lastUserText || '').replace(/\s+/g, ' ').slice(0, 40);
      const seenTip = seenRaw ? ('（本轮看到的原话：「' + seenRaw + '」）') : '（本轮未捕获到大人原话）';
      if (requiredLevel === 2 && level >= 1) {
        return {
          ok: false,
          code: 'no-work-grant',
          note: '[越权硬闸]本回合仅授进团待命(level 1),未获得「' + AUQ_TEAM_WORK_LABEL + '」授权(level 2)' + seenTip + ',禁止解除待命只读锁｜过闸方法：' + teamCardGateHint() + '（待命锁期间不得靠切solo躲闸，散班须经大人同意）',
        };
      }
      return {
        ok: false,
        code: 'no-user-grant',
        note: '[越权硬闸]本回合大人原话里没有「点名/叫/开票/开工/解锁/放手推进」一类授权词且未通过结构化审批卡' + seenTip + ',禁止自助开团、补票或解锁写盘｜过闸方法：' + teamCardGateHint() + '（待命锁期间不得靠切solo躲闸，散班须经大人同意）',
      };
    }
  }
  return { ok: true, code: '', note: '' };
}
