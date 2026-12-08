/**
 * 做什么:按窗格序定职分/抽名号/配色层。**不是纯函数层**:读env(DSH_HOME/WEZTERM_*)
 * 并写游标文件`name-set-cursor.json`(rotateSetIndex)；纯函数部分＝resolvePost/assignName/formatLabel/resolveRole
 * 入口:resolvePost | assignName | formatLabel | resolveRole | ROLE_VOICE_CARDS | voiceCardFor | TEAM_SLUGS | rosterForWindow | rosterLine
 * 判据:node --check；行为判据见 _shared/core/fixed-checks.json的sister:persona与sister:chain；红＝fixed-checks sister:persona/chain红
 * 变更:2026-10-28 第二次全面更新:自index.js拆出(纯搬移，逻辑未改)
 * 2026-11-28(Gemini 4 Neon): 为6个职分内置1行25字极简语态卡供智能体团队角色注入(判据:node --check)
 * 2026-12-01(Gemini 4 Neon): 游标文件改原子写并裁剪map上限100条；修复voiceCardFor('headSolo')大小写失配回退maid1的缺陷
 * 2026-12-01(Gemini 4 Neon): 重写8张职分语态卡，还原女仆脾气与管家气质(均<=25字)
 * 2026-12-07(Gemini 4 Neon): 清除 ROLE_VOICE_CARDS 里的全角句号
 * 2026-12-08(Gemini 4 Neon): 调整 head/headSolo/assistant 语态卡为克制语态,不诱导越权也不诱导过度刹车(判据:node --check)
 * ⚠ 踩过：2026-10-28 拆出时**漏搬`node:fs`导入**——`rotateSetIndex`里三个fs符号未定义，
 * 运行期ReferenceError被catch吞掉，表现为「名号恒第 0 套、游标文件永不更新」，`node --check`抓不到
 * 复核(B组)揪出后已补。教训:**拆件时按「整件用到的模块」重列import，别只搬看起来相关的**
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'   // 2026-12-01(Gemini 4 Neon):补 renameSync/unlinkSync 供游标原子写与失败清理
import { join } from 'node:path'
// 2026-10-29(task-31 收口重复):原来这里与index.js:39 各写一份同一推导(注释自己都写了「同一推导」)
// ⇒ 改引 _shared/core/dsh-paths.mjs，两处不可能再走岔(走岔＝游标文件写到别处、名号恒第 0 套)
import { DSH_HOME } from '../../../_shared/core/dsh-paths.mjs'

const ROLE_HEAD = '女仆长'
const ROLE_ASSISTANT = '女仆助理'
const ROLE_MAID = '女仆'
const MAX_CURSOR_MAP = 100 // 2026-12-01(Gemini 4 Neon):限制游标映射表条数，防止 pid-* 键无限增长
/* ===== 名号池(命名规范v2.1 §二)· 2026-10-01 定稿:正名成套抽、按序发 ===== */
// 正名池:九十六字,一格一字、六格成一套,共十六套(96÷6＝16);色层池与之一一对应
const MAID_NAME_SETS = [
  ['棠', '禾', '苓', '茗', '槿', '榆'], // 草木套
  ['沐', '沅', '汐', '浣', '澜', '汀'], // 水泽套
  ['砚', '玖', '珞', '珩', '瑾', '琮'], // 玉器套
  ['羽', '昀', '岚', '晞', '霁', '昕'], // 天光套
  ['芷', '薇', '芩', '葭', '菡', '蘅'], // 花木套
  ['铮', '铭', '铎', '钟', '锡', '铸'], // 金石套
  ['屿', '峤', '岫', '崖', '峰', '涧'], // 山水套
  ['烛', '灯', '荧', '熹', '焰', '爝'], // 灯烛套
  ['墨', '笺', '策', '简', '篆', '帙'], // 书卷套
  ['绫', '素', '纨', '纱', '绮', '绡'], // 织帛套
  ['霜', '露', '凝', '霏', '霰', '凛'], // 霜雪套
  ['枢', '衡', '璇', '辰', '曜', '宿'], // 星宿套
  ['琴', '瑟', '筝', '笙', '箫', '笛'], // 弦律套
  ['沉', '芸', '熏', '焙', '盏', '瓯'], // 香茗套
  ['霄', '霭', '霓', '清', '朔', '飒'], // 云风套
  ['阁', '轩', '廊', '亭', '檐', '扉'], // 庭轩套
]
// 色层池(2026-10-01 · 大人令·E1「加入颜色·非替换」):与正名池**同套同位**——
// 第k套的第n位:名号与色一起取(同窗口两者都稳定·换窗一起换)
// 96色皆中式色名；套内互异、跨套互异；**旧名号一律保留**，此层只做叠加
const MAID_COLOR_SETS = [
  ['竹青', '松花', '柳黄', '苔绿', '苍翠', '葱青'], // 草木套
  ['天青', '黛蓝', '月白', '沧浪', '碧色', '青莲'], // 水泽套
  ['妃色', '缃色', '胭脂', '绛紫', '琉璃', '琥珀'], // 玉器套
  ['曙色', '晴山', '夕岚', '鱼肚白', '暮云', '霞光'], // 天光套
  ['藕荷', '桃红', '杏黄', '樱粉', '藤紫', '莲白'], // 花木套
  ['铁灰', '铜绿', '鎏金', '墨玉', '银朱', '铅白'], // 金石套
  ['烟青', '石青', '水绿', '云灰', '黛紫', '虾青'], // 山水套
  ['猩红', '鹅黄', '鸦青', '檀色', '绛纱', '藕粉'], // 灯烛套
  ['松烟', '朱砂', '青黛', '靛青', '茶白', '赭石'], // 书卷套
  ['缟白', '苏芳', '秋香', '缥碧', '丁香', '绯红'], // 织帛套
  ['霜白', '冰青', '苍青', '霁蓝', '素灰', '雪青'], // 霜雪套
  ['绀青', '藏蓝', '银灰', '玄色', '紫棠', '墨灰'], // 星宿套
  ['桐白', '檀褐', '梅红', '竹绿', '鸦黑', '古铜'], // 弦律套
  ['沉香', '茶褐', '蜜黄', '米白', '栗壳', '烟灰'], // 香茗套
  ['云白', '青灰', '群青', '海青', '湖蓝', '浅碧'], // 云风套
  ['黛黑', '瓦灰', '朱红', '砖红', '石绿', '粉白'], // 庭轩套
]
// 花名池(§二·2:只进映射表，不进label)
const HEAD_FLOWER = 'DeepSeek'
const ASSISTANT_FLOWER = 'Qwen'
const MAID_FLOWER_POOL = ['GPT', 'Claude', 'Gemini', 'Meta', 'xAI', 'Mistral']
// 碎片名(§二·3):长＝Deep、助理＝Seek；四位女仆＝De、ep、Se、ek(按位序)
const SHARD_HEAD = 'Deep'
const SHARD_ASSISTANT = 'Seek'
const SHARD_MAID_POOL = ['De', 'ep', 'Se', 'ek']

/** 窗格集合 → 种子:同集合同结果，六格算出来是同一套 */
function nameSeed(ids) {
  let h = 2166136261
  const key = ids.join('-')
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 抽套下标(成套抽·名号与色**同源同套**)
 * 种子优先取窗口标识(WEZTERM_UNIX_SOCKET里的GUI PID)——
 * 同一窗口六格算出一套、换窗口就换套；无该变量时回退窗格集合、再回退当日 */
/** 轮转游标(2026-10-24):窗口 → 套号，落盘保证「新窗口就换下一套」。
 * 为什么不再用哈希取模:当时只有 4 套,两个窗口 25% 概率撞同一套(实测 106088/106228 都撞到「妃色」;现为十六套,概率降到 1/16) */
function rotateSetIndex(key) {
  const N = MAID_NAME_SETS.length
  const file = join(DSH_HOME, 'name-set-cursor.json')
  let st = { cursor: 0, map: {} }
  try { st = Object.assign(st, JSON.parse(readFileSync(file, 'utf8'))) } catch { /* 可吞：首次 */ }
  if (!st.map || typeof st.map !== 'object') st.map = {}
  // 2026-12-01(Gemini 4 Neon): 用Object.hasOwn防原型链键并归一st.cursor为非负整数
  const cur = Number.isInteger(st.cursor) && st.cursor >= 0 ? st.cursor : 0
  if (!Object.hasOwn(st.map, key)) {
    st.map[key] = cur % N
    st.cursor = (cur + 1) % N
    // 2026-12-01(Gemini 4 Neon):超上限时裁剪最早记录并保留当前key，再走临时件+rename原子写防并发写坏
    const keys = Object.keys(st.map)
    if (keys.length > MAX_CURSOR_MAP) {
      let drop = keys.length - MAX_CURSOR_MAP
      for (const k of keys) {
        if (drop <= 0) break
        if (k === String(key)) continue
        delete st.map[k]
        drop -= 1
      }
    }
    let tmp = ''
    try {
      mkdirSync(DSH_HOME, { recursive: true })
      tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8)
      writeFileSync(tmp, JSON.stringify(st, null, 1), 'utf8')
      renameSync(tmp, file)
    } catch {
      // 2026-12-01(Gemini 4 Neon): rename失败时清理临时件防Windows并发遗留.tmp孤儿文件
      if (tmp) { try { unlinkSync(tmp) } catch {} }
    }
  }
  return st.map[key]
}

function drawSetIndex(ids) {
  const m = /gui-sock-(\d+)/.exec(process.env.WEZTERM_UNIX_SOCKET || '')
  // 2026-10-07(大人令)：回退用**本地日期**——原`toISOString()`是UTC日，
  // 北京时间 0–8 点会差一天(名号抽套会跟前一日相同)
  // 2026-10-24 修:原回退是「窗格集合 || 当天日期」——
  // TUI里ids恒为 0-1-2-3-4-5(窗口重建也一样)⇒ 永远同一套；
  // 桌面/web没有窗格 ⇒ 落到「当天日期」⇒ 一整天所有会话同一套，看着就是"没轮转"
  // 现:有窗格仍按集合；没窗格按会话进程(同会话内稳定，换会话即换套)
  // 2026-12-01(Gemini 4 Neon): GUI PID加非数字前缀gui-,确保Object.keys严格按插入顺序淘汰
  const key = m ? ('gui-' + m[1]) : (ids.length ? ids.join('-') : (process.env.DSH_SESSION_ID || ('pid-' + process.pid)))
  if (m || !ids.length) return rotateSetIndex(key)
  return nameSeed([key]) % MAID_NAME_SETS.length
}


/** C4-① 纯函数·职分面:按「启动时窗格数」定职分(**input驱动·不读env**·可自测)。 */
export function resolvePost(input) {
  const src = input || {}
  const ids = Array.isArray(src.paneIds)
    ? [...new Set(src.paneIds.map(Number).filter(function (x) { return Number.isFinite(x) }))].sort(function (a, b) { return a - b })
    : []
  const mine = (src.paneId === null || src.paneId === undefined) ? null : Number(src.paneId)
  const manual = String(src.override || '').toLowerCase()
  const legal = /^(head|assistant|maid[1-9]\d*)$/.test(manual) ? manual : ''
  const count = ids.length
  const idx = mine === null ? -1 : ids.indexOf(mine)
  let role
  if (legal) role = legal
  else if (count >= 3) role = idx === 0 ? 'head' : (idx === 1 ? 'assistant' : (idx >= 2 ? 'maid' + String(idx - 1) : 'head'))
  else if (count === 2) role = idx === 1 ? 'assistant' : 'head'
  // 兜底(2026-10-01 · 大人令):wezterm探测失败 ⇒ 按pane序定职分(0＝长/1＝助理/n≥2＝女仆n-1)，
  // 禁止「一律回退女仆长」——否则六格全判成长、全都对用户开口，链路直接失效
  else if (count === 0 && Number.isFinite(mine)) role = mine === 0 ? 'head' : (mine === 1 ? 'assistant' : 'maid' + String(Math.max(1, mine - 1)))
  // 末档＝「独占一窗(count===1)」或「pane未知」:唯一窗即长(B2/B3:分支与注释对齐·无行为变更)
  else role = 'head'
  return { role: role, paneId: mine, paneIds: ids, count: count, override: legal || null, index: idx }
}

/** C4-② 纯函数·名号色层面(**input驱动·不读env**；可传任意paneId/paneIds)。 */
export function assignName(input) {
  const src = input || {}
  const ids = Array.isArray(src.paneIds)
    ? src.paneIds.map(Number).filter(function (x) { return Number.isFinite(x) }).sort(function (a, b) { return a - b })
    : []
  const mine = (src.paneId === null || src.paneId === undefined) ? null : Number(src.paneId)
  const setIdx = drawSetIndex(ids)
  const nameSet = MAID_NAME_SETS[setIdx]
  const colorSet = MAID_COLOR_SETS[setIdx] ?? []
  const hit = ids.indexOf(mine)
  const seq = hit >= 0 ? hit : (Number.isFinite(mine) ? mine : 0)
  const given = nameSet[seq % nameSet.length]
  // 色层(E1):与名号同位取色；色池缺位时为null(label自动退回「无名色层」旧写法)
  const givenColor = colorSet.length > 0 ? colorSet[seq % colorSet.length] : null
  return { given: given, color: givenColor, set: nameSet, setIndex: setIdx }
}

/** C4-③ 纯函数·拼装label(职分 × 名号 × 色层)。 */
export function formatLabel(post, name) {
  const suffix = name.color ? ('·' + name.color) : ''
  if (post.role === 'head') return ROLE_HEAD + ' ' + name.given + suffix
  if (post.role === 'assistant') return ROLE_ASSISTANT + ' ' + name.given + suffix
  const num = Math.max(1, Number(String(post.role).replace('maid', '')) || 1)
  // 支援格(2026-10-01 · 大人令):六格之外的增援**不抽套内名**(套内 6 字会被 %6 撞名)，
  // 一律写作「支援N」(N＝超出 女仆1–4 的序号)；**色层亦随省**(E1)
  return num > 4 ? ('支援' + String(num - 4)) : (ROLE_MAID + String(num) + ' ' + name.given + suffix)
}

/** 兼容壳：三面组合(旧名`resolveRole`外部引用保持可用·返回旧形状·不读env)。 */
export function resolveRole(input) {
  const post = resolvePost(input)
  const nm = assignName(input)
  let flower = null
  let shard = null
  if (post.role === 'head') {
    flower = HEAD_FLOWER
    shard = SHARD_HEAD
  } else if (post.role === 'assistant') {
    flower = ASSISTANT_FLOWER
    shard = SHARD_ASSISTANT
  } else {
    const num = Math.max(1, Number(String(post.role).replace('maid', '')) || 1)
    flower = MAID_FLOWER_POOL[(num - 1) % MAID_FLOWER_POOL.length]
    shard = SHARD_MAID_POOL[(num - 1) % SHARD_MAID_POOL.length]
  }
  return { role: post.role, label: formatLabel(post, nm), paneId: post.paneId, paneIds: post.paneIds, count: post.count, override: post.override, names: { flower: flower, shard: shard, set: nm.set, color: nm.color } }
}

/** 职分1行极简语态卡(<=25字,2026-12-01 Gemini 4 Neon:还原女仆脾气与管家气质，对齐设定-女仆团成员.md) */
// 2026-12-07(Gemini 4 Neon): 清除注入语态卡里的全角句号
// 2026-12-08(Gemini 4 Neon): 调整 head/headSolo/assistant 语态卡为克制语态,不诱导越权也不诱导过度刹车
export const ROLE_VOICE_CARDS = {
  head: '稳重护短、统筹收口，对大人带轻敬语，按令把关不越界',
  headSolo: '温和利落、称大人带轻敬语，按令收口把分内事办妥',
  assistant: '细心会看脸色、核准口径，替人留台阶圆场，理账不漏',
  maid1: '嘴硬手稳、不服软，接活痛快，报账爱直接甩实锤',
  maid2: '细心耐性、按步抠边角，说话轻慢但有隐患直点不藏',
  maid3: '死认规矩、先复述口径再动，出错干脆认账不讨价',
  maid4: '急性子、惜字如金，手脚最快不留虚的，办完催下件',
  support: '快手补位、话干脆不叙旧，接单点活办完直报实测',
}

export function voiceCardFor(role) {
  // 2026-12-01(Gemini 4 Neon):用Object.hasOwn拦截原型链键(如toString/__proto__),先精确匹配原始键再小写归一
  const raw = String(role || 'head')
  if (Object.hasOwn(ROLE_VOICE_CARDS, raw)) return ROLE_VOICE_CARDS[raw]
  const key = raw.toLowerCase()
  if (key === 'headsolo') return ROLE_VOICE_CARDS.headSolo
  if (Object.hasOwn(ROLE_VOICE_CARDS, key)) return ROLE_VOICE_CARDS[key]
  if (/^maid([5-9]|\d{2,})$/.test(key)) return ROLE_VOICE_CARDS.support
  return ROLE_VOICE_CARDS.maid1
}

/** 2026-12-03(Gemini 4 Neon):桌面端spawn_teammate合法slug与本窗中文名号对照(name只用slug,中文名放显示/prompt层) */
export const TEAM_SLUGS = Object.freeze(['assistant', 'maid1', 'maid2', 'maid3', 'maid4'])

export function rosterForWindow(input = {}) {
  const nm = assignName({ ...input, seq: 0 })
  const setIdx = nm.setIndex ?? 0
  const nameSet = MAID_NAME_SETS[setIdx] || MAID_NAME_SETS[0]
  const colorSet = MAID_COLOR_SETS[setIdx] || MAID_COLOR_SETS[0]
  const slots = [
    { slug: 'assistant', role: 'assistant', seq: 1 },
    { slug: 'maid1', role: 'maid', num: 1, seq: 2 },
    { slug: 'maid2', role: 'maid', num: 2, seq: 3 },
    { slug: 'maid3', role: 'maid', num: 3, seq: 4 },
    { slug: 'maid4', role: 'maid', num: 4, seq: 5 },
  ]
  return slots.map((s) => {
    const given = nameSet[s.seq % nameSet.length]
    const color = colorSet[s.seq % colorSet.length]
    const label = s.role === 'assistant'
      ? ROLE_ASSISTANT + ' ' + given + '·' + color
      : ROLE_MAID + String(s.num) + ' ' + given + '·' + color
    return { slug: s.slug, label, given, color }
  })
}

export function rosterLine(input = {}) {
  return rosterForWindow(input).map((r) => r.slug + '=' + r.label).join('｜')
}
