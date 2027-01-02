/**
 * 做什么:开团/授权判定共享文本原语(纯函数零I/O):词表 + 分句边界 + 剥非正文 + 统一负判/讨论/疑问判定;两类词表(CALL_FLOW 叫人直通闸 / SPAWN+WORK 授权等级)保持分开,只共享分句与负判
 * 入口:CALL_FLOW_WORD_SRC、SPAWN_GRANT_RE、WORK_GRANT_RE、GRANT_NEG_RE、STANDBY_KEEP_RE、STANDBY_HOLD_RE、STANDBY_NEG_RE、NEG_RE、NEG_WORDS_SRC、DISC_RE、ASK_RE、CLAUSE_SEP_RE、stripNonProse、clauseBounds、isNegated、isDiscussOrAsk、isCallFlowRequest、isGrantWorkOrSpawn
 * 判据:本地零检查(待CI);判定表:怎么开团/开团几个人/先别开团/讨论开团方案/「开团」这词什么意思=0, 开团吧=1, 叫人=1, 开工=2, 别开工=0, 开团吧？=0, 开团并开工=2, 叫人并开工=2; 反证 开团购/叫人家人/别叫人/怎么叫人 在 CALL_FLOW 闸不拦(叫人家人 在 SPAWN_GRANT_RE 仍命中=level1, 旧行为, 词表不动)
 * 变更:2027-01-02(女仆1 霓·群青) 新增:自 call-gate.js(CALL_FLOW 五常量+stripCallFlowNonProse+callFlowClauseBounds+isCallFlowRequest)与 division.js(GRANT_NEG_RE/SPAWN_GRANT_RE/WORK_GRANT_RE/STANDBY三件)抽出共享;ASK 加 [？?] 句末问号判负(已拍板)
 * ⚠ 踩过:词表每条成词或带环视,禁裸单字;区分大小写禁挂/i;否定只命中所处分句、且只在命中点前文里找否定词;分句前先剥代码块/行内代码/URL/路径, 否则文档里的词会把真指令判成讨论
 */

// === 词表(原样搬) ===
// 叫人直通闸词表: 叫人(?!家)排除叫人家; 开团/进团/建团/组团右侧排团购/团建/团队/团长; duo/team 不挂 i, 小写+首字母大写+全大写显式列, 两侧加 ASCII 词边界防误伤
export const CALL_FLOW_WORD_SRC = '(?:叫人(?!家)|叫(?:个|一个|一位)?(?:女仆|助理)|拉人(?!员)|拉(?:个|一个|一位)?女仆|开团(?!购|建|长|队)|开个团|进团(?!购|建|长|队)|建团(?!购|建|长|队)|组团(?!购|建|长|队)|切\\s*(?:到|成)?\\s*(?:(?<![A-Za-z0-9_])(?:duo|Duo|DUO|team|Team|TEAM)(?![A-Za-z0-9_])|小组|女仆组))';
// 授权等级词表(SPAWN/WORK 与 CALL_FLOW 分开,不合并): 先剔除否定短语与非唤人用法,防止「别叫/不要叫/不叫/没让开团/暂缓开工/名叫」误判为授权
export const GRANT_NEG_RE = /(?:(?:先|暂)?(?:不要|不用|不必|无需|无须|不许|禁止|严禁|不能|不可|没让|未让|暂缓|取消|勿|别|不|没|未)[^\n，。！？、；,;]{0,4}(?:解锁写盘|解除待命|解除只读|准许动盘|可以动盘|开始写盘|准许写盘|放行写盘|解除锁|解开待命|上工令|开工|开团|进团|建团|组团|放手(?:推进|去做|干|办)?|全权(?:推进|处理|负责)?|直接推进|全程直通|一口气(?:做完|推到底)|直接做完|切(?:到|成)?(?:小组|女仆组|\bduo\b|\bteam\b)|开.{0,2}票|补票|加一?格|点名|解锁|动盘|写盘|开干|动手|叫|拉|派))|(?:(?:名叫|叫做|叫作|叫什么|叫啥|叫哪|它叫|这叫|那叫|变量叫|函数叫|文件叫|方法叫|字段叫|插件叫|工具叫|模块叫))/gi;
export const STANDBY_KEEP_RE = /(?:不要|别|勿|不能|不可|不许|禁止|严禁|没让|未让|先别|暂不)[^\n，。！？、；,;]{0,4}(?:解除|取消|结束|停止|退出)待命/;
export const STANDBY_NEG_RE = /(?:不要|别|不用|不必|无需|无须|取消|解除|结束|停止|退出)[^\n，。！？、；,;]{0,4}待命/g;
export const STANDBY_HOLD_RE = /(?:仅|先)?待命|不准.{0,6}(?:工作|干活|动盘|写盘|动手)|禁止.{0,6}(?:工作|干活|动盘|写盘)|(?:不要|别|勿).{0,4}(?:工作|干活|动盘|写盘|动手)/;
// 2026-12-14: 删去过宽日常词「放开」「动手」(「权限放开有什么风险」「等会儿再动手」会误授L2写盘权),只留明确开工指令
export const WORK_GRANT_RE = /开工|上工令|解锁(?:写盘)?|解除待命|解除只读|准许动盘|可以动盘|开始写盘|准许写盘|放行写盘|解除锁|解开待命|开干|开始干活|放手(?:推进|去做|干|办)|全权(?:推进|处理|负责)|直接推进(?:到底)?|全程直通|一口气(?:做完|推到底)|直接做完/;
export const SPAWN_GRANT_RE = /叫(?:呗|吧|人|女仆|助理|[一二两三四五\d][格位名个]|个)|(?:叫|拉)(?:[A-Za-z0-9_-]{2,12}|[^\s，。！？、；,;]{1,4})(?:来|过来|出来|上来|进来|进团|帮忙|待命)|把(?:[A-Za-z0-9_-]{2,12}|[^\s，。！？、；,;]{1,4})(?:叫|拉)(?:来|过来|出来|上来|进来|进团)|(?:多|再)叫|点名|开(?!.{0,2}(?:发|支|车|机)票).{0,2}票|补票|领票|派(?:格|个|下去|女仆|助理)|开团|进团|建团|组团|切(?:到|成)?(?:小组|女仆组|\bduo\b|\bteam\b)|加一?格|拉(?:人|一格|个)/i;

// === 统一负判/讨论/疑问(两个词表共用) ===
// NEG: 命中所在分句、命中点前文含否定词判负(不跨标点); 含 甭/别/不/没/未 与 不要/不用/不必/无需/无须/不许/禁止/严禁/不能/不可/没让/未让/暂缓/取消/停止/勿
export const NEG_WORDS_SRC = '不要|不用|不必|无需|无须|不许|禁止|严禁|不能|不可|没让|未让|暂缓|取消|停止|勿|别|甭|不|没|未';
export const NEG_RE = new RegExp('(?:' + NEG_WORDS_SRC + ')');
// DISC: 讨论词(闸/规则/方案等)按「误拦比漏拦更伤」从宽判负不拦; 代价是「按方案叫人」这类真指令会漏
export const DISC_RE = /闸|拦|规则|词表|方案|策略|测试|文案|设计|功能|逻辑|机制/;
// ASK: 疑问/数量问句 + 句末问号(开团吧？=0 已拍板); 注意: 任何问号都在分句内即判负
export const ASK_RE = /要不要|怎么|如何|是否|能否|吗|[？?]|几个|几人|几位|多少|什么意思/;
export const CLAUSE_SEP_RE = /[，。！？；、,.;!?\n]/;

/** 剥代码块/行内代码/URL/路径,只留自然语言正文再扫词 */
export function stripNonProse(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\.{1,2}[\\/])[^\s，。；;、]*/g, ' ')
    .replace(/(?:^|\s)[~/][A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g, ' ');
}

/** 命中点所在分句边界(不含分隔标点, 不跨句) */
export function clauseBounds(text, idx, len) {
  let s = idx;
  while (s > 0 && !CLAUSE_SEP_RE.test(text[s - 1])) s -= 1;
  let e = idx + len;
  while (e < text.length && !CLAUSE_SEP_RE.test(text[e])) e += 1;
  return { start: s, end: Math.min(text.length, e + 1) };
}

/** 命中点(m.index)前文是否含否定词(取所在分句内、命中点之前) */
export function isNegated(text, start, hitIdx) {
  return NEG_RE.test(String(text).slice(start, hitIdx));
}

/** 所在分句是否含讨论词或疑问词(含问号) */
export function isDiscussOrAsk(clause) {
  return DISC_RE.test(clause) || ASK_RE.test(clause);
}

/** 叫人直通闸文本判定: 剥非正文→逐命中取所在分句; 命中点前文含否定词判负, 分句含讨论词或问句判负 */
export function isCallFlowRequest(text) {
  const prose = stripNonProse(text);
  if (!prose) return false;
  const re = new RegExp(CALL_FLOW_WORD_SRC, 'g');
  let m = re.exec(prose);
  while (m) {
    const { start, end } = clauseBounds(prose, m.index, m[0].length);
    const before = prose.slice(start, m.index);
    const clause = prose.slice(start, end);
    if (!NEG_RE.test(before) && !isDiscussOrAsk(clause)) return true;
    m = re.exec(prose);
  }
  return false;
}

/** 扫一个正则在 cleaned 中的全部命中, 返回是否存在未被否定/讨论/疑问判负的分句命中 */
function firstPositiveHit(re, cleaned) {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  const g = new RegExp(re.source, flags);
  let m = g.exec(cleaned);
  while (m) {
    const { start, end } = clauseBounds(cleaned, m.index, m[0].length);
    if (!NEG_RE.test(cleaned.slice(start, m.index)) && !isDiscussOrAsk(cleaned.slice(start, end))) return true;
    m = g.exec(cleaned);
  }
  return false;
}
/** 授权等级文本判定(供 division.getGrantLevel 调): 先按 GRANT_NEG_RE 剥否定与「名叫」类非唤人用法, 再按分句负判/讨论疑问判负; 返回 'work'|'spawn'|'' */
export function isGrantWorkOrSpawn(text) {
  const raw = String(text ?? '');
  const holdStandby = STANDBY_KEEP_RE.test(raw) || STANDBY_HOLD_RE.test(raw.replace(STANDBY_NEG_RE, ' '));
  const cleaned = raw.replace(GRANT_NEG_RE, ' ').trim();
  if (!cleaned) return '';
  // 先 WORK 后 SPAWN: '开团并开工'/'叫人并开工' 要得 level2(work); holdStandby 时 WORK 只授 spawn(level1)
  if (firstPositiveHit(WORK_GRANT_RE, cleaned)) return holdStandby ? 'spawn' : 'work';
  if (firstPositiveHit(SPAWN_GRANT_RE, cleaned)) return 'spawn';
  return '';
}
