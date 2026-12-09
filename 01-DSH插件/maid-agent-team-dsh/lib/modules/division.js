/**
 * 做什么:division.js —— 桌面端(DSH单会话档)女仆分工:模式状态 + 判据 + 注入段
 * 入口:NAME、MODES、MODE_NAMES、MAX_MEMBERS、DEFAULT_SLOTS、readMode、writeMode、setStandby、judge、renderSection、normalizeScope、scopesOverlap、
 * firstOverlap、memberGate、readMemberCount、scopesGateEnabled、memberGateEnabled、readSpawnTickets、grantSpawnTickets、consumeSpawnTicket、refundSpawnTicket
 * 判据:node --check本文件；红＝node --check失败或导出契约不符
 * 变更:2026-11-04大人令「长不执行」:注入加H0硬规则、judge失败回hold；2026-11-23大人令「默认自己动手」:删只读档口径，hold只表示不开团
 * 变更:2026-10-28样式梳理(task-28):补五段头与「可吞:」注释
 * 变更:2026-12-02(Gemini 4 Neon): 新增一次性拉人票状态(readSpawnTickets/grantSpawnTickets/consumeSpawnTicket/refundSpawnTicket)取代纯静态环境变量锁死
 * 变更:2026-12-03(Gemini 4 Neon): 清零全文件全角句号,统一标点口径(判据:node --check)
 * 变更:2026-12-07(Gemini 4 Neon): division.json 持久化 usedSlugs 并提供 writeUsedSlugs 防重启重名
 * 变更:2026-12-08(Gemini 4 Neon): division.json 持久化 standby(待命只读锁)并导出 setStandby;renderSection 仅非 solo 渲染 H0 且明示待命只读锁
 * 变更:2026-12-09(Gemini 4 Neon): 新增按会话用户轮次指纹与 spawn 被拦同回合锁(extractLastUserFp/noteUserTurn/markSpawnBlocked/isSelfGrantLocked/resetTurnAuth)
 * ⚠ 踩过:(暂无)
 *
 * 背景(2026-10-23 大人令):TUI侧有pane多格的分工(长/助理/女仆1-4)，
 * 桌面端只有一格、靠宿主Agent Teams(spawn_teammate)拉人 ⇒ 缺的是「分工判断」
 * 与「模式可调」这两层;本件只做这两层，不碰pane、不碰投递
 *
 * 三种模式(2026-11-23 大人令「默认自己动手」):
 * solo(默认)—— 单格:只有长一格；默认自己动手，唯一例外是大人点名开团(判据齐也不自行升档)
 * duo(小组) —— 长 1 + 助理 1 + 女仆 1:长做计划→助理细化拆解并直派→女仆执行报账→长与助理共验
 * team(女仆组) —— 长 1 + 助理 1 + 女仆 4(全体 6)，链路同上，按写域切块、派前建共享任务
 *
 * 判据(三条**同时**满足才叫人，大人定的规则):
 * ① 活能切成互不依赖的块；
 * ② 每块都要动手改盘(只读调研不值当)；
 * ③ 一个人串行做明显更慢
 * 外加两条硬约束:同文件不许两人写；桌面端女仆最多 5 位、全体不超过 6 人
 * (2026-10-25 大人令:桌面端上限由 2 提到 5 位女仆，全体含女仆长/助理 ≤6)
 * 不叫＝自己动手(2026-11-23 大人令):判据未过只说明不值得开团，动手仍由本人做;开团须大人点名，齐了也只报「可以叫」
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rosterLine } from '../persona/naming.js';
import { join } from 'node:path';

export const NAME = 'division';

export const MODES = {
  solo: { label: '单格', who: '只有长一格', rule: '默认自己动手,规划写码跑判据交付都由本人完成;唯一例外是大人点名开团' },
  duo: { label: '小组', who: '女仆长1+女仆助理1+女仆1', rule: '长做计划、助理拆解直派、女仆执行报账、长与助理共验' },
  team: { label: '女仆组', who: '女仆长1+女仆助理1+女仆4(全体6)', rule: '同小组三级链路,女仆扩至4位,按写域切块并在派前建共享任务' },
};

export const MODE_NAMES = Object.keys(MODES);

/** 硬约束:全体(长＋助理＋女仆)≤6;2026-10-29 task-32 起有真闸(memberGate) */
export const MAX_MEMBERS = 6;

/** 各模式默认发放的一次性拉人票张数(solo清零、duo=助理1+女仆1、team=助理1+女仆4) */
export const DEFAULT_SLOTS = { solo: 0, duo: 1, team: 1 };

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

function clampSlots(count) {
  const n = Math.floor(Number(count) || 0);
  return Math.max(0, Math.min(MAX_MEMBERS - 1, n));
}

// 2026-12-02(Gemini 4 Neon):原子落盘加3次EBUSY/EPERM短重试与finally清理残留.tmp
function atomicWriteJson(target, payload) {
  const tmp = target + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  let renamed = false;
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmp, target);
        renamed = true;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const code = e && e.code;
        if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && attempt < 2) {
          const until = Date.now() + 25 * (attempt + 1);
          while (Date.now() < until) { /* 短自旋等待Windows句柄释放 */ }
          continue;
        }
        throw e;
      }
    }
    if (lastErr) throw lastErr;
    return payload;
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* 可吞:清理临时件失败不掩盖主错 */ }
    }
  }
}

function writeTicketsAtomic(dataRoot, payload) {
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  return atomicWriteJson(join(dir, TICKETS_FILE), payload);
}

/** 拉人票有效期:签发后 10 分钟内可用,过期按 0 张(2026-12-08 跨话题作废的替代实现) */
export const TICKET_TTL_MS = 10 * 60 * 1000;

/** 读一次性拉人票余量;缺件或损坏按0张处理(fail-closed) */
export function readSpawnTickets(dataRoot, sessionId = null) {
  try {
    const raw = readFileSync(join(dataRoot, STATE_DIR, TICKETS_FILE), 'utf8');
    const j = JSON.parse(raw);
    // 2026-12-08: 拉人票只在签发它的会话内有效；换会话或旧版无 sessionId 一律按 0 张(fail-closed)
    if (sessionId != null && String((j && j.sessionId) || '') !== String(sessionId)) {
      return { remaining: 0, granted: 0, updatedAt: (j && j.updatedAt) || null, reason: 'session-mismatch' };
    }
    const stamped = Date.parse(String((j && j.grantedAt) || ''));
    if (Number.isFinite(stamped) && Date.now() - stamped > TICKET_TTL_MS) {
      return { remaining: 0, granted: 0, updatedAt: (j && j.updatedAt) || null, reason: 'expired', sessionId: (j && j.sessionId) || null };
    }
    const remaining = clampSlots(j && j.remaining);
    const granted = clampSlots(j && j.granted);
    return {
      remaining,
      granted,
      updatedAt: (j && j.updatedAt) || null,
      reason: String((j && j.reason) || ''),
      sessionId: (j && j.sessionId) || null,
      grantedAt: (j && j.grantedAt) || null,
    };
  } catch { /* 可吞:无票据文件或损坏均按0张fail-closed */ }
  return { remaining: 0, granted: 0, updatedAt: null, reason: '' };
}

/** 发放或清零一次性拉人票(原子落盘,上限MAX_MEMBERS-1=5) */
export function grantSpawnTickets(dataRoot, count, reason = '', sessionId = null) {
  const n = clampSlots(count);
  return writeTicketsAtomic(dataRoot, {
    remaining: n,
    granted: n,
    updatedAt: new Date().toISOString(),
    reason: String(reason || ''),
    sessionId: sessionId ? String(sessionId) : null,
    grantedAt: new Date().toISOString(),
  });
}

/** 扣减1张一次性拉人票;余量为0时拒绝扣减并返回consumed=false */
export function consumeSpawnTicket(dataRoot, sessionId = null) {
  const cur = readSpawnTickets(dataRoot, sessionId);
  if (cur.remaining <= 0) {
    return { consumed: false, ...cur };
  }
  const next = writeTicketsAtomic(dataRoot, {
    remaining: cur.remaining - 1,
    granted: cur.granted,
    updatedAt: new Date().toISOString(),
    reason: cur.reason,
    sessionId: cur.sessionId || null,
    grantedAt: cur.grantedAt || null,
  });
  return { consumed: true, ...next };
}

/** spawn失败时退还1张拉人票(不超过原发放额与上限,solo/未发放不退票) */
export function refundSpawnTicket(dataRoot, sessionId = null) {
  const cur = readSpawnTickets(dataRoot, sessionId);
  // 2026-12-02(Gemini 4 Neon):granted<=0直接返回,上限取min(MAX_MEMBERS-1,granted)防solo复活与duo超发
  if (cur.granted <= 0) return cur;
  const cap = Math.min(MAX_MEMBERS - 1, cur.granted);
  if (cur.remaining >= cap) return cur;
  const next = writeTicketsAtomic(dataRoot, {
    remaining: Math.min(cap, cur.remaining + 1),
    granted: cur.granted,
    updatedAt: new Date().toISOString(),
    reason: cur.reason,
    sessionId: cur.sessionId || null,
    grantedAt: cur.grantedAt || null,
  });
  return next;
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

export function readMode(dataRoot) {
  try {
    const raw = readFileSync(join(dataRoot, STATE_DIR, STATE_FILE), 'utf8');
    const j = JSON.parse(raw);
    if (MODE_NAMES.includes(j.mode)) {
      // 2026-12-08(Gemini 4 Neon): solo 恒为 standby=false; duo/team 缺省为 standby=true(开团默认待命只读锁)
      const standby = j.mode === 'solo' ? false : (j.standby !== false);
      return {
        mode: j.mode,
        standby,
        updatedAt: j.updatedAt || null,
        reason: j.reason || '',
        by: j.by || '',
        usedSlugs: normUsedSlugs(j.usedSlugs),
      };
    }
  } catch { /* 可吞：没状态文件 = 默认 solo */ }
  return { mode: 'solo', standby: false, updatedAt: null, reason: '', by: '', usedSlugs: [] };
}

export function writeMode(dataRoot, mode, reason = '', by = '', usedSlugs = [], standby = undefined) {
  if (!MODE_NAMES.includes(mode)) {
    throw new Error('未知模式：' + mode + '（可用：' + MODE_NAMES.join('/') + '）');
  }
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  // 2026-11-29:记谁切的方向——工具面自己切的标model，大人亲手切的留空
  // 2026-12-07(Gemini 4 Neon): 持久化 usedSlugs 防重启撞名
  // 2026-12-08(Gemini 4 Neon): 持久化 standby——solo 恒为 false, 切入 duo/team 默认 true
  const nextStandby = mode === 'solo' ? false : (typeof standby === 'boolean' ? standby : true);
  const payload = {
    mode,
    standby: nextStandby,
    updatedAt: new Date().toISOString(),
    reason: String(reason || ''),
    by: String(by || ''),
    usedSlugs: normUsedSlugs(usedSlugs),
  };
  // 2026-12-02(Gemini 4 Neon):统一收口到atomicWriteJson,复用EBUSY重试与残留.tmp清理
  return atomicWriteJson(join(dir, STATE_FILE), payload);
}

/** 2026-12-08(Gemini 4 Neon): 单独切换待命只读锁(standby),保留现行 mode/usedSlugs 与元数据;solo 恒为 false */
export function setStandby(dataRoot, flag) {
  const cur = readMode(dataRoot);
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  const nextStandby = cur.mode === 'solo' ? false : Boolean(flag);
  const payload = {
    mode: cur.mode,
    standby: nextStandby,
    updatedAt: new Date().toISOString(),
    reason: cur.reason,
    by: cur.by,
    usedSlugs: normUsedSlugs(cur.usedSlugs),
  };
  return atomicWriteJson(join(dir, STATE_FILE), payload);
}

/** 2026-12-07(Gemini 4 Neon): 更新 division.json 中的已占 slug 列表,保留现行 mode 与元数据 */
export function writeUsedSlugs(dataRoot, usedSlugs) {
  const cur = readMode(dataRoot);
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  const payload = {
    mode: cur.mode,
    standby: cur.standby,
    updatedAt: cur.updatedAt,
    reason: cur.reason,
    by: cur.by,
    usedSlugs: normUsedSlugs(usedSlugs),
  };
  return atomicWriteJson(join(dir, STATE_FILE), payload);
}

/**
 * 写作用域归一(2026-10-29 task-32·纪律硬化):反斜杠→斜杠、小写、去尾斜杠、去 ./ 前缀
 * 为什么：`sameFile`是调用方自报的布尔，自报false就没人拦；作用域是任务卡上本来就有的字段
 */
export function normalizeScope(scope) {
  return String(scope == null ? '' : scope)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .trim()
    .toLowerCase();
}

/**
 * 前缀重叠判定:归一后相等、或一方是另一方的前缀(按路径段边界)⇒ 重叠
 * 边界必须按 '/' 切，否则`lib2/x`会被当成`lib/x`的前缀(假重叠)
 */
export function scopesOverlap(a, b) {
  const x = normalizeScope(a);
  const y = normalizeScope(b);
  if (!x || !y) return false;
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

/**
 * 现役人数来源(2026-10-29 task-32)：读`<DATA_ROOT>/state/members.json`
 * 接受两种形状：`["女仆长","女仆甲"]`或`{"members":[...]}`
 * 文件不在/不是合法JSON ⇒ 返回null(＝「人数未知」)⇒ 人数闸不摘spawn，**不误拦**
 * 为什么要文件:插件拿不到宿主roster(deskassist同款约束:插件不能代替模型调宿主工具)；
 * 有个可写的名册位就够把「≥6 拒」落成机制，名册由女仆长/助理维护
 */
/** 写现役名册(2026-11-20):唯一写方是index.js的装配段；读方是人数闸与复用判定
 * 为什么单独一个函数:名册是「现役还有谁」的唯一凭据，格式与读法必须成对，不能两处各写一套 */
export function writeMembers(dataRoot, names) {
  const list = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
  if (list.length === 0) return null;
  const dir = join(dataRoot, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  // 2026-12-02(Gemini 4 Neon):统一收口到atomicWriteJson,复用EBUSY重试与残留.tmp清理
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

/**
 * 硬约束②:现役成员(含女仆长)计数闸;纯函数
 * @param {number} count现役人数(含lead)
 * @returns {{ok:boolean, text:string}}
 */
export function memberGate(count) {
  const n = Number(count || 0);
  if (n >= MAX_MEMBERS) {
    return { ok: false, text: '已达上限（' + MAX_MEMBERS + ' 人，含女仆长）：先复用现有格续活，用不上再散班，别新起' };
  }
  return { ok: true, text: '' };
}

/**
 * 分工判据闸:四条输入 → 结论 + 违规项;纯函数，不读盘
 * 2026-10-29(task-32)：同文件改按写作用域真算——给了`scopes`(两份数组)就算前缀重叠，
 * 重叠即拒；`sameFile`只作兼容兜底(老调用方仍只传布尔);开关：MAID_GATE_SCOPES=0 退回纯布尔
 * @param {{blocks?:number, allWrite?:boolean, serialSlower?:boolean, sameFile?:boolean, scopes?:{a?:string[],b?:strin
 * g[]}, members?:number}} v
 */
export function judge(v = {}) {
  const blocks = Number(v.blocks || 0);
  const allWrite = Boolean(v.allWrite);
  const serialSlower = Boolean(v.serialSlower);
  const sameFile = Boolean(v.sameFile);

  const fails = [];
  if (!(blocks >= 2)) fails.push('切不出 2 块以上独立活（①不成立）');
  if (!allWrite) fails.push('有块只读不写盘（②不成立）');
  if (!serialSlower) fails.push('一个人串行也够快（③不成立）');
 // 同文件:2026-10-29 task-32 起按写作用域真算(重叠即拒)，sameFile只作兼容兜底
  const scopes = v && typeof v === 'object' ? v.scopes : null;
  const overlap = scopesGateEnabled() && scopes ? firstOverlap(scopes.a, scopes.b) : null;
  if (overlap) {
    fails.push('写作用域重叠：' + overlap.a + ' ↔ ' + overlap.b + '（同文件禁双写）');
  } else if (sameFile) {
    fails.push('有块要写同一个文件（同文件禁双写）');
  }
  if (blocks > 5) fails.push('桌面端最多 5 名女仆（现在要 ' + blocks + ' 块）');
 // 人数闸:调用方给了现役人数就算(≥6 拒)；没给就只按块数(老调用方兼容)
  if (memberGateEnabled() && v && v.members != null) {
    const mg = memberGate(v.members);
    if (!mg.ok) fails.push(mg.text);
  }

 // 不叫＝自己动手:判据未过只说明不值得开团，动手仍由本人做(2026-11-23 大人令)
 // 2026-11-20 大人令「复用优先」:先看现役名册，能续给现有格的不许另开一批
  const rosterSize = v && v.members != null ? Number(v.members) : null;
  const reuse = rosterSize != null && rosterSize > 1 && blocks <= rosterSize ? 'reuse' : 'new';
  // 2026-11-26(D-2b):原blocks>=2?team:duo恒真、duo永不返回；改按members判:1人走duo,2人及以上走team
  // 2026-11-30(修):2人(长+助理)推6人女仆组是错的——块≥3或现役≥4才够team
  const splitMode = (blocks >= 3 || (rosterSize != null && rosterSize >= 4)) ? 'team' : 'duo';
  return {
    verdict: fails.length === 0 ? '可以叫' : '不叫：自己动手；开团须大人点名',
    mode: fails.length === 0 ? splitMode : 'hold',
    fails,
    reuse,
    rosterSize,
  };
}

/** 注入段正文:当前模式 + 判据 + 硬约束，随每轮上下文常驻 */
export function renderSection(state) {
  const m = MODES[state.mode] || MODES.solo;
  const others = MODE_NAMES.filter((n) => n !== state.mode)
    .map((n) => '`' + n + '`（' + MODES[n].label + '）')
    .join('、');
  const isTeam = state.mode !== 'solo';
  const isStandby = isTeam && state.standby === true;
  return [
    '【女仆·分工模式】现行=`' + state.mode + '`(' + m.label + '):' + m.who + ';' + m.rule,
    // 2026-12-08(Gemini 4 Neon): 仅非 solo 渲染 H0(长不执行),并在 standby=true 时明示「待命只读锁」
    isTeam ? '· 硬规则H0(长不执行):女仆长不做执行性改盘(写码/改配置/跑构建/批量替换/删文件);执行落女仆,长只做规划、派单、验收、汇报' : '',
    isStandby ? '· [待命只读锁] standby=true(待命/分工期):物理禁子格写盘改码,仅做纸面分工;等大人下开工令并由女仆长调 `maid_mode({ standby: false })` 解锁后再动盘' : '',
    (isTeam && !isStandby) ? '· [执行态禁早退] 子格吐纯文本即刻休眠;收到派单后把单内能修的项一次性改完验绿再汇报,严禁每改一点就写「下一步…」停步交权;女仆长见一次骂一次' : '',
    '· 叫人三判据(**同时**成立才叫):①可切互不依赖的块 ②每块都改盘 ③单人串行明显更慢;全体≤6,**同文件禁双写**,缺验收标准不派',
    '· 三级链路:长定计划→助理拆解直派→女仆执行报账→长与助理共验;**长不直连女仆**,女仆不直报长',
    '· 桌面分工:`spawn_teammate`由长调;`team_task_create`/`send_message`可由助理执行;任务板为唯一进度真源;助理用`maid_board`汇总催办、派前核作用域与验收并做初验,不改源码且不对用户开口',
    '· 本窗名册(name仅用英文slug,中文名号进任务描述,禁自造代号):' + rosterLine() + '',
    '· 切换与拉人票:`maid_mode`(读=无参,写=带mode;切duo/team须`confirm=true`并默认进待命只读锁,开工调`maid_mode({ standby: false })`解锁;应急`MAID_NEW_SLOT=1`);可选:' + others + '',
    state.updatedAt ? '· 上次切换:' + state.updatedAt + (state.reason ? '(' + state.reason + ')' : '') + (state.by === 'model' ? '｜**本模式由模型自授,非大人点名**' : '') : '',
  ].filter(Boolean).join('\n');
}


// 2026-12-09(Gemini 4 Neon): P0 越权硬闸——按会话追踪真实用户消息指纹与 spawn 被拦轮次,物理阻断同回合自助补票/开团/解锁
const TURN_AUTH = new Map();
const MAX_TURN_AUTH_SESSIONS = 64;

function normSid(sessionId) {
  return String(sessionId || 'global').trim() || 'global';
}

function getTurnAuth(sessionId) {
  const sid = normSid(sessionId);
  let st = TURN_AUTH.get(sid);
  if (!st) {
    st = { userTurnSeq: 0, userFp: '', blockedAtSeq: null, blockedAtTs: 0, grant: false };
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
  if (!msg || typeof msg !== 'object') return false;
  if (!Array.isArray(msg.content)) return false;
  if (msg.content.length === 0) return true;
  return msg.content.every((b) => b && typeof b === 'object' && (b.type === 'tool_result' || b.type === 'tool-result'));
}

function userMsgTextOf(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const b of msg.content) {
      if (typeof b === 'string') { parts.push(b); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result' || b.type === 'tool-result') continue;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (typeof b.content === 'string') parts.push(b.content);
    }
    return parts.join('\n');
  }
  return '';
}

/** 从 llm/stream 的 messages 提取末条真实 user 消息指纹(跳过纯 tool_result 包装) */
export function extractLastUserFp(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (isToolResultOnlyUserMsg(m)) continue;
    const text = userMsgTextOf(m).trim();
    if (!text) continue;
    const h = createHash('sha256').update(text).digest('hex').slice(0, 16);
    return `${i}:${text.length}:${h}`;
  }
  return '';
}

/** 判定一条用户原话是否构成「可以叫女仆」的授权(大人惯用极短语:叫呗 / 点名 / 派 / 开票 / 开工) */
export function isSpawnGrantText(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/叫(?!什么)/.test(s)) return true;
  return /点名|开.{0,2}票|派格|派个|派下去|子代理|分工|开团|加一格|多叫|开工|上工|上工令|解锁写盘/.test(s);
}

/** 取 llm/stream 里末条真实用户消息的原文(供授权词判定) */
export function extractLastUserText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (isToolResultOnlyUserMsg(m)) continue;
    const text = userMsgTextOf(m).trim();
    if (text) return text;
  }
  return '';
}

/** 本回合大人原话是否含授权词 */
export function isUserGranted(sessionId) {
  const st2 = TURN_AUTH.get(normSid(sessionId));
  return Boolean(st2 && st2.grant);
}

/** 记录真实用户消息到达:指纹变化(或无指纹显式递增)时推进 userTurnSeq,自动解除上回合被拦锁 */
export function noteUserTurn(sessionId, fp = '', text = '') {
  const st = getTurnAuth(sessionId);
  const cleanFp = String(fp || '').trim();
  if (!cleanFp) {
    st.userTurnSeq += 1;
    st.userFp = 'manual:' + st.userTurnSeq;
    st.grant = isSpawnGrantText(text);
    return { advanced: true, userTurnSeq: st.userTurnSeq, userFp: st.userFp, grant: st.grant };
  }
  if (cleanFp !== st.userFp) {
    st.userTurnSeq += 1;
    st.userFp = cleanFp;
    st.grant = isSpawnGrantText(text);
    return { advanced: true, userTurnSeq: st.userTurnSeq, userFp: st.userFp, grant: st.grant };
  }
  return { advanced: false, userTurnSeq: st.userTurnSeq, userFp: st.userFp };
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
      reason: '本回合已有 spawn_teammate 被闸拦下且期间无大人新消息',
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

/** P0 越权物理硬闸判定(单一真源,供 lib/index.js 与离线自检共用) */
export function checkMaidModeGate({ curMode, want, hasStandbyArg, standby, sessionId }) {
  const normWant = String(want || '').trim().toLowerCase();
  const isPrivilegedGrant = (normWant && normWant !== 'solo') || (Boolean(hasStandbyArg) && standby === false);
  if (isPrivilegedGrant) {
    const lock = isSelfGrantLocked(sessionId);
    if (lock.locked) {
      return {
        ok: false,
        code: 'spawn-blocked-same-turn',
        note: '[越权硬闸] ' + lock.reason + ',禁止同回合自助开团、补票或解锁写盘;请先向大人汇报并等待新指令',
      };
    }
  }
  if (String(curMode || 'solo') === 'solo' && normWant && normWant !== 'solo' && Boolean(hasStandbyArg) && standby === false) {
    return {
      ok: false,
      code: 'solo-to-team-standby-false',
      note: '[越权硬闸] 首次从 solo 切入 ' + normWant + ' 禁止同次传 standby=false;必须先以 standby=true(只读待命) 进团,等大人下开工令后再单独调 maid_mode({ standby: false }) 解锁',
    };
  }
  if (isPrivilegedGrant && !isUserGranted(sessionId)) {
    return {
      ok: false,
      code: 'no-user-grant',
      note: '[越权硬闸] 本回合大人原话里没有「点名/叫/开票/开工」一类授权词,禁止自助开团、补票或解锁写盘;先把方案与读数报给大人,等他一句话',
    };
  }
  return { ok: true, code: '', note: '' };
}
