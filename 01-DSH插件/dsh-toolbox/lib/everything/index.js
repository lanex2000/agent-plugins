/**
 * 做什么:dsh-toolbox/everything —— 本机文件检索工具(Everything的es.exe，只读)
 * 入口:name、inject、apply(apply里注册工具dsh_find)
 * 判据:node --check lib/everything/index.js
 *  node -e "import('file:///E:/Dev/DSH-Plugins/dsh-toolbox/lib/everything/index.js')"；红＝import报错或注册名单缺项
 * 行为判据:dsh_find查E:/Dev下 *.png，能回出路径与修改时间
 * 变更:2026-10-28 新建(大人令:DSH侧没有Everything插件，补一个，与AB侧find_files同口径)
 * 2026-12-03(搜索闸白名单化): 内容检索回退(content.js)、结果分页(total/nextOffset)、同参3秒缓存、超时16s→8s
 * 2026-12-03(Gemini 4 Neon): 新增paths多目录数组入参(不拆分号),描述补|合并范例
 * 2026-11-01 失败不再静默:es有stderr(如Error 8 IPC not found)一律抛，别把连不上当没找到
 * ⚠ 踩过:es.exe输出编码随系统区域变化(UTF-8 / GBK都见过)——解码要两级兜底，不许只写一种
 */
/**
 * dsh-toolbox/everything —— 本机文件检索(Everything索引，只读)
 *
 * 为什么要有它:
 * agent找文件时若逐目录walk，一个盘几十秒；Everything已建好索引，查一次几十毫秒。
 * AB侧(astr-tools/tools_files.py)已用同一套es.exe口径，两边工具名不同、行为一致。
 *
 * 形状:
 * 走`ctx.tools.register`注册一个工具`dsh_find`；defineTool三级解析(包名 → 绝对路径 → 直传)，
 * 解析失败也**不许抛**——抛出去整条loader entry就不激活(照maid-agent-team的define-tool.js)。
 *
 * 只读边界:
 * 不删、不改、不打开、不起GUI、不重建索引。查询失败只回错误，不动文件系统。
 *
 * 关掉:config enabled:false，或env DSH_EVERYTHING_DISABLED=1。
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { searchContent } from './content.js';

export const name = 'dsh-everything';
/**
 * 必须声明inject:['tools']——cordis不允许在apply里直接取ctx.tools，
 * 没声明就抛`cannot get property "tools" without inject`(2026-10-28 22:42 实测原文)。
 * 想「拿不到也不报错」的话，不能靠"不声明"，要靠apply里typeof判断。
 */
export const inject = ['tools'];

const ES_CANDIDATES = [
  'D:\\Everything\\Everything ES.exe',
  'C:\\Program Files\\Everything\\es.exe',
  'C:\\Program Files (x86)\\Everything\\es.exe',
];
const FILETIME_EPOCH = 116444736000000000n;
const NUM_DEFAULT = 20;
const NUM_MAX = 128;
const TIMEOUT_MS = 8000;
const OUT_MAX = 8192;
const CACHE_TTL = 3000;
const CACHE = new Map();
function cacheGet(key) {
  const v = CACHE.get(key);
  if (v && Date.now() - v.t < CACHE_TTL) return v.r;
  CACHE.delete(key);
  return null;
}
function cacheSet(key, r) {
  if (CACHE.size > 64) CACHE.clear();
  CACHE.set(key, { t: Date.now(), r });
}

// defineTool走直传:模块级不await(DSH加载bundle时对top-level await不友好，
// 2026-10-28 首次装配报「启用失败」就是这一行)。直传定义与宿主defineTool同形状，能直接用
const defineTool = (options) => options;

/** 找es.exe:env DSH_EVERYTHING_ES → 常见位置。找不到回空串。 */
function esPath(config = {}) {
  const fromConfig = typeof config.esPath === 'string' ? config.esPath.trim() : '';
  // 显式指定即权威:给了但不存在就直说(es-missing)，别偷偷回落到候选——那条回落会把拼错的路径藏起来
  if (fromConfig) return existsSync(fromConfig) ? fromConfig : '';
  const fromEnv = (process.env.DSH_EVERYTHING_ES || '').trim();
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : '';
  for (const p of ES_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return '';
}

/** 跑一次es:参数走数组不过shell；returning stdout Buffer。 */
function runEs(es, args) {
  return new Promise((resolve, reject) => {
    execFile(es, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout, stderr) => {
        const errText = stderr ? String(decode(stderr)).trim() : '';
        // 2026-11-30(修):空Buffer是对象,原来 !stdout恒假 ⇒ 空输出与报错全被当成功
        const outEmpty = !stdout || stdout.length === 0;
        if (err) {
          // 2026-11-30(修):输出超上限先认出来,别一律报成超时
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new Error('es 输出超过 8MB 上限,请收窄查询'));
            return;
          }
          // 超时与"没有结果"要分开:超时是真错，空结果不是
          if (err.killed || /ETIMEDOUT|timed out/i.test(String(err.message))) {
            reject(new Error('检索超时'));
            return;
          }
          // 2026-11-01 实测:Everything跑在服务会话(session 0)时，es会在stderr吐
          // "Error 8: Everything IPC not found"，stdout为空。旧逻辑把空stdout当"没结果"，
          // 于是dsh_find静默回 0 条——比报错更坏。有stderr就一律按失败抛
          if (errText) {
            reject(new Error(errText));
            return;
          }
          // es在无结果时退出码可能非 0，stdout为空即视为空结果
          if (outEmpty) { resolve(''); return; }
        }
        if (outEmpty && errText) { reject(new Error(errText)); return; }
        resolve(stdout);
      });
  });
}

/** Everything主程序位置:与es同目录优先，其次常见安装位。 */
const EVERYTHING_CANDIDATES = [
  'D:\\Everything\\Everything.exe',
  'C:\\Program Files\\Everything\\Everything.exe',
  'C:\\Program Files (x86)\\Everything\\Everything.exe',
];

/** 无则自拉:起一个用户会话实例，detached不阻塞。返回是否尝试过。 */
function launchEverything() {
  for (const exe of EVERYTHING_CANDIDATES) {
    if (!existsSync(exe)) continue;
    try {
      // 2026-11-29:-startup让它留在后台托盘，别弹出GUI主窗口抢焦点
      const child = spawn(exe, ['-startup'], { detached: true, stdio: 'ignore', windowsHide: true });
      // 2026-11-27:ENOENT/EACCES走异步error事件,外面try/catch抓不到;
      //   不挂监听会变成未捕获异常,或让"没起来"被当成"起过了"
      child.on('error', (e) => { process.emitWarning('[dsh-everything]自拉Everything失败:' + String((e && e.message) || e)); });
      child.unref();
      return true;
    } catch { /* 可吞：起不来就交给下面的重试判定 */ }
  }
  return false;
}

/**
 * 跑es；若报IPC连不上(Everything不在本会话)，自拉一次再重试。
 * 2026-11-01 大人令:把「定时拉起」改成「用到时发现没有才拉」，不靠轮询。
 */
async function runEsWithRevive(es, argv) {
  try {
    return await runEs(es, argv);
  } catch (first) {
    const msg = String(first?.message || first);
    if (!/IPC not found|Error 8/i.test(msg)) throw first;
    if (!launchEverything()) throw first;
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        return await runEs(es, argv);
      } catch (again) {
        const m2 = String(again?.message || again);
        if (!/IPC not found|Error 8/i.test(m2)) throw again;
      }
    }
    throw first;
  }
}

/** UTF-8 优先，出现替换符就按GBK再解一次(es的文件名常是ANSI/GBK)。 */
function utf8OrGbk(buf) {
  const text = buf.toString('utf8');
  if (!text.includes('\uFFFD')) return text;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return text;
  }
}

/** Buffer → 字符串:先认BOM(UTF-16LE/BE、UTF-8)，再UTF-8，最后GBK。 */
function decode(buf) {
  if (typeof buf === 'string') return buf.replace(/^\uFEFF/, '');
  const b = buf || Buffer.alloc(0);
  // 2026-10-28 实测两种来源都要认:
  // ① 走管道(execFile)时es吐的是 **系统ANSI(本机cp936/GBK)**，靠下面的UTF-8→GBK兜底；
  // ② 走PowerShell控制台重定向时会是 **UTF-16LE + FF FE BOM**(hexdump 5B 00 7B 00…)
  // 两个分支都留着:谁先命中谁负责，别只写一种(本仓踩过「只看UTF-8/GBK导致中文全乱」)
  if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) {
    return b.subarray(2).toString('utf16le');
  }
  if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) {
    const swapped = Buffer.from(b.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  // BOM单独认:EF BB BF就是UTF-8，切掉再解，别丢给GBK兜底(否则前三个字节会被解成「锘縖」)
  // 但**切完BOM仍要再过一道GBK兜底**:2026-10-28 实测es打 -utf8-bom时，JSON骨架是ASCII、
  // 文件名仍是GBK字节，只切BOM直解UTF-8 会把中文名解成「40-乱码」
  if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
    return utf8OrGbk(b.subarray(3));
  }
  return utf8OrGbk(b);
}

/** FILETIME(1601 起 100ns) → 'YYYY-MM-DD HH:mm'。 */
function filetimeToText(v) {
  try {
    const n = BigInt(v);
    const ms = Number((n - FILETIME_EPOCH) / 10000n);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function fmtSize(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 组装es参数(供execute与离线探针共用；纯函数) */
export function buildArgs(args = {}) {
  const q = String(args.query ?? '').trim();
  // 2026-12-06: 手写 parent: 会把带空格路径截成多个词并落空, 还会让 repeat-guard 拿不到目录键;
  // 一律引导改用 path / paths(含空格由 -path 单参数承载)
  if (/parent:/i.test(q)) {
    throw new Error('[dsh_find]查询词里别手写 parent:;限定目录请传 path 或 paths 数组');
  }
  let n = Number(args.max ?? NUM_DEFAULT);
  if (!Number.isFinite(n)) n = NUM_DEFAULT;
  n = Math.max(1, Math.min(NUM_MAX, Math.trunc(n)));

  // 2026-12-02(Gemini 4 Neon):正整数offset真实透传es.exe的-offset参数
  let offset = Number(args.offset ?? 0);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  offset = Math.trunc(offset);
  const out = ['-json', '-n', String(n), ...(offset > 0 ? ['-offset', String(offset)] : []), '-size', '-dm', '-utf8-bom'];
  const mode = String(args.mode ?? 'name').toLowerCase();
  // 2026-10-30(实测):ES只把**紧跟在 -regex后面的那个参数**当表达式；原来 -regex后面跟的是
  // /a-d、-path等开关，ES就把 /a-d当pattern ⇒ regex模式恒 0 条。改成先把查询词挂到 -regex后面
  if (mode === 'regex') {
    // 2026-11-29:-regex后面紧跟的就是表达式，以es.exe开关名开头等于把开关喂给它
    if (/^-(?:export|save-settings|clear-settings|inc-run-count|set-run-count)/i.test(q)) {
      throw new Error('[dsh_find]正则查询词禁止以 es.exe 开关开头');
    }
    out.push('-regex', q);
  } else if (mode === 'path') out.push('-match-path');

  // dirs收三种写法:'no'/'only'/'both'(规范)，以及布尔true=只要目录/false=只要文件
  // 2026-10-28 实测:传dirs:true会被String(true) 变成 'true'，落进"排除目录"分支 ⇒ 明明要目录却全回文件
  const dirs = args.dirs === true ? 'only' : args.dirs === false ? 'no' : String(args.dirs ?? 'no').toLowerCase();
  if (dirs === 'only') out.push('/ad');
  else if (dirs !== 'both') out.push('/a-d');

  // 2026-12-03(Gemini 4 Neon):支持paths多目录数组(严禁按分号拆分),逐项做Git-Bash盘符归一与选项注入校验
  const normDir = (raw) => {
    const pRaw = String(raw ?? '').trim().replace(/\\/g, '/');
    if (!pRaw) return '';
    const drive = /^\/([a-zA-Z])\/(.*)$/.exec(pRaw);
    const p = drive ? (drive[1].toUpperCase() + ':/' + drive[2]) : pRaw;
    if (/^-[A-Za-z]/.test(p) || /^\/-[A-Za-z]/.test(p)) {
      throw new Error('[dsh_find]检索路径禁止以-或/-开头(防es.exe选项注入)');
    }
    return p;
  };
  const dirList = [];
  const seenDir = new Set();
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      const d = normDir(item);
      if (d && !seenDir.has(d)) { seenDir.add(d); dirList.push(d); }
    }
  }
  const singleDir = normDir(args.path);
  if (singleDir && !seenDir.has(singleDir)) { seenDir.add(singleDir); dirList.push(singleDir); }
  if (dirList.length === 1) out.push('-path', dirList[0]);

  const sort = String(args.sort ?? 'path').toLowerCase();
  const desc = args.desc === true;
  if (sort === 'date') out.push('-sort', desc ? 'date-modified-descending' : 'date-modified');
  else if (sort === 'size') out.push('-sort', desc ? 'size-descending' : 'size');
  else out.push('-sort', 'path');

  // 2026-10-30(实测)：ES把**单个带空格的参数**当字面短语 ⇒ `path:plain f1.txt`恒 0 条
  // 切成多个argv后AND才生效(拆开后`path:plain` + `f1.txt`回 1 条)。引号在本机ES里本就不可用
  if (mode !== 'regex') {
    // 2026-12-02(Gemini 4 Neon):修复前缀贴合引号切裂正则(如path:"my folder"),仅剥整串首尾成对引号
    const tokens = (q.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) || [])
      .map((x) => (/^"[^"]*"$|^'[^']*'$/.test(x) ? x.slice(1, -1) : x))
      .filter(Boolean);
    // 2026-11-29:切开的每个token都会原样进argv，以-或/开头就是开关注入
    if (tokens.some((t) => /^[-/]/.test(t))) {
      throw new Error('[dsh_find]查询词禁止以 - 或 / 开头(防 es.exe 选项注入；排除词请用 !词)');
    }
    out.push(...tokens);
  }
  return { argv: out, limit: n, offset, query: q, paths: dirList };
}

/** 解析es的JSON输出 → 文本行。纯函数，供探针直接测 */
export function renderRows(raw, limit) {
  const text = String(raw ?? '').trim();
  if (!text) return { count: 0, lines: [] };
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    return { count: -1, lines: [text.slice(0, OUT_MAX)] };
  }
  if (!Array.isArray(rows) || !rows.length) return { count: 0, lines: [] };
  const lines = rows.slice(0, limit).map((r) => {
    const tail = [fmtSize(r.size), filetimeToText(r.date_modified)].filter(Boolean).join(' · ');
    return `${r.filename || ''}${tail ? `  (${tail})` : ''}`;
  });
  return { count: rows.length, lines };
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false && process.env.DSH_EVERYTHING_DISABLED !== '1';
  const logger = ctx?.logger ?? console;
  if (!enabled) {
    logger.info?.('[dsh-everything] 已关闭');
    return { enabled: false, reason: 'disabled' };
  }
  if (typeof ctx?.tools?.register !== 'function') {
    logger.info?.('[dsh-everything] 无 tools 服务，跳过注册');
    return { enabled: false, reason: 'no-tools' };
  }

  const es = esPath(config);
  if (!es) logger.warn?.('[dsh-everything] 没找到 es.exe，dsh_find 会在调用时报错（可用 config.esPath 或 DSH_EVERYTHING_ES 指定）');

  const disposeTool = ctx.tools.register(defineTool({
    name: 'dsh_find',
    // 2026-12-08(Gemini 4 Neon): 移除恐吓式「拆分调用会被闸拦」与全部全角句号
    description: '本机文件检索(Everything索引,只读):按名字/正则找文件、按内容词检索、看某目录里有什么、按修改时间或大小排序;并列词建议用|合并查完,如query:"foo|bar"或content:"foo|bar",literal:false;多目录传paths:["dirA","dirB"](不拆分号);内容检索必须给path或paths,走受限本地扫描(maxFiles/maxBytesPerFile可调),不会全盘扫;结果可翻页(offset/nextOffset);连不上Everything会明确报ok=false,别把报错当「没找到」;不删、不改、不打开文件',
    // 2026-10-30 修(Invalid schema for function 'dsh_find': type null):
    // 本插件**没走宿主defineTool**(模块级identity直传)，所以parameters不会被
    // parameterSchemaSpecToJsonSchema() 编译；写成属性表再注册出去，type就是null，
    // 模型API直接拒整条请求。这里按「已编译JSON Schema」写全，与output.schema同形
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        query: { type: 'string', description: '搜索词，支持Everything语法：ext:py、空格=与、|=或（如foo|bar）、!=非、path:、size:>10mb' },
        path: { type: 'string', description: '限定单个目录，例如E:/Dev；留空＝全盘' },
        paths: { type: 'array', items: { type: 'string' }, description: '限定多个目录数组，如["E:/Dev/a","E:/Dev/b"]（不拆分号）' },
        max: { type: 'number', description: '返回条数，默认 20，上限 128' },
        mode: { type: 'string', description: 'name=按名字（默认）／path=匹配全路径／regex=正则' },
        dirs: { type: 'string', description: 'no=只要文件（默认）／only=只要文件夹／both=都要' },
        sort: { type: 'string', description: 'path=按路径（默认）／date=按修改时间／size=按大小' },
        desc: { type: 'boolean', description: 'sort 为 date 或 size 时是否倒序（默认正序）' },
        content: { type: 'string', description: '内容检索词（给了就走内容检索，必须同时给path或paths；多词合并传content:"a|b",literal:false）' },
        ext: { type: 'string', description: '扩展名过滤，逗号分隔，如 ts,md' },
        offset: { type: 'number', description: '结果游标（翻页用）' },
        maxFiles: { type: 'number', description: '内容检索最多扫多少个文件，默认 2000，上限 20000' },
        maxBytesPerFile: { type: 'number', description: '单文件最大字节，默认 1MB，上限 8MB' },
        caseSensitive: { type: 'boolean', description: '内容检索区分大小写，默认否' },
        literal: { type: 'boolean', description: '内容检索按定串匹配，默认是；false 走正则' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        // 2026-10-28 修:宿主只认对象级required数组；写成属性内required:true会整条entry不激活
        //(报JsonSchemaError: schema.properties.ok.required is not supported on type "boolean")
        required: ['ok', 'count', 'lines', 'note'],
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'number' },
          lines: { type: 'string' },
          note: { type: 'string' },
          // 2026-10-30 task-56:缺es/调用失败要能机读区分(es-missing)，不再只有中文note
          reason: { type: 'string' },
          total: { type: 'number' },
          truncated: { type: 'boolean' },
          nextOffset: { type: 'number' },
          files: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `dsh_find｜${value.count} 条｜${value.lines}${value.note ? '｜' + value.note : ''}`
          : `dsh_find｜失败：${value.note}`,
      }],
    },
      // 2026-11-30(修):参数错原来在Promise外同步抛,直接逃出工具契约;整段纳入try/catch
    async execute(args) {
      const safeArgs = (args && typeof args === 'object') ? args : {};
      // 内容检索优先:显式content参数,或query以content:前缀给出;二级回退在本机受限扫描
      let contentQuery = String(safeArgs.content || '').trim();
      if (!contentQuery) {
        const m = /^content:(.*)$/i.exec(String(safeArgs.query || '').trim());
        if (m) contentQuery = m[1].trim();
      }
      if (contentQuery) return searchContent({ ...safeArgs, content: contentQuery });
      let built;
      try {
        built = buildArgs(safeArgs);
      } catch (e) {
        return { ok: false, count: 0, lines: '', note: String(e?.message ?? e), reason: 'invalid-args' };
      }
      const { argv, limit, offset, query, paths } = built;
      if (!query) {
        return { ok: false, count: 0, lines: '', note: '搜索词为空（名字检索给query，内容检索给content+path/paths）' };
      }
      if (!es) {
        return { ok: false, count: 0, lines: '', note: '没找到es.exe（Everything命令行版）；用config.esPath或DSH_EVERYTHING_ES指定', reason: 'es-missing' };
      }
      const cacheKey = argv.join('\u0001') + '\u0002' + (paths || []).join('\u0003') + '\u0002' + offset + '\u0002' + String(Boolean(safeArgs.desc));
      const cached = cacheGet(cacheKey);
      if (cached) return cached;
      try {
        let count;
        let lines;
        if (Array.isArray(paths) && paths.length > 1) {
          // 2026-12-03(Gemini 4 Neon):多目录数组逐目录调es并按filename去重合并,兼容name/path/regex全模式
          const merged = [];
          const seenFile = new Set();
          var multiSubCapped = false;
          const subCap = Math.min(NUM_MAX, offset + limit);
          for (const dir of paths) {
            const sub = buildArgs({ ...safeArgs, path: dir, paths: undefined, offset: 0, max: subCap });
            const buf = await runEsWithRevive(es, sub.argv);
            const rawText = decode(buf).trim();
            if (!rawText) continue;
            let parsed;
            try { parsed = JSON.parse(rawText); } catch {
              return { ok: false, count: 0, lines: rawText.slice(0, OUT_MAX), note: 'es输出不是JSON，原文截一段', reason: 'es-bad-json' };
            }
            if (Array.isArray(parsed)) {
              if (parsed.length >= subCap) multiSubCapped = true;
              for (const row of parsed) {
                const fn = String(row?.filename || '');
                if (fn && seenFile.has(fn)) continue;
                if (fn) seenFile.add(fn);
                merged.push(row);
              }
            }
          }
          // 2026-12-03(Gemini 4 Neon): 多目录合并后按 sort/desc 重排再切片，并记录真实 total
          const sortMode = String(safeArgs.sort || 'path').toLowerCase();
          const dir = safeArgs.desc ? -1 : 1;
          const cmpNum = (x, y) => {
            try {
              const bx = BigInt(x ?? 0), by = BigInt(y ?? 0);
              return bx < by ? -1 : (bx > by ? 1 : 0);
            } catch {
              const nx = Number(x || 0), ny = Number(y || 0);
              return nx < ny ? -1 : (nx > ny ? 1 : 0);
            }
          };
          merged.sort((a, b) => {
            if (sortMode === 'size') return cmpNum(a?.size, b?.size) * dir;
            if (sortMode === 'date') return cmpNum(a?.date_modified, b?.date_modified) * dir;
            return String(a?.filename || '').localeCompare(String(b?.filename || '')) * dir;
          });
          const pageRows = merged.slice(offset, offset + limit);
          const rendered = renderRows(JSON.stringify(pageRows), limit);
          count = rendered.count;
          lines = rendered.lines;
          var multiTotal = merged.length;
        } else {
          const buf = await runEsWithRevive(es, argv);
          const rendered = renderRows(decode(buf), limit);
          count = rendered.count;
          lines = rendered.lines;
        }
        if (count < 0) {
          // 2026-11-30(修):es吐非JSON就是失败,原来包装成ok:true的假成功
          return { ok: false, count: 0, lines: lines[0] ?? '', note: 'es输出不是JSON，原文截一段', reason: 'es-bad-json' };
        }
        const done = count
          ? {
              ok: true,
              count,
              lines: (() => { const body = lines.join('\n'); return body.length > OUT_MAX ? body.slice(0, OUT_MAX) + '\n……（截断）' : body; })(),
              note: count >= limit ? `es=${es}｜已到上限 ${limit} 条，可能还有更多（收窄 query 或加更准的片段）` : `es=${es}`,
              total: typeof multiTotal === 'number' ? multiTotal : count,
              truncated: typeof multiTotal === 'number' ? (offset + count < multiTotal || multiSubCapped) : (count >= limit),
              nextOffset: count >= limit ? offset + limit : offset + count,
            }
          : { ok: true, count: 0, lines: '', note: '没找到', total: 0, truncated: false, nextOffset: 0 };
        if (done.ok) cacheSet(cacheKey, done);
        return done;
      } catch (err) {
        const msg = String(err?.message || err);
        // 2026-11-01:IPC类失败单列原因，别与「没找到」混为一谈
        const reason = /IPC not found|Error 8/i.test(msg) ? 'es-ipc' : 'es-error';
        return { ok: false, count: 0, lines: '', note: msg, reason };
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'dsh_find 检索', kind: 'other', rawInput: args }),
  }));
  // 2026-11-29:热重载要把工具登记一起撤掉，否则工具表里留着上一代实例
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof disposeTool === 'function') disposeTool();
    });
  }

  logger.info?.(`[dsh-everything] dsh_find registered (es=${es || '未找到'})`);
  return { enabled: true, es };
}
