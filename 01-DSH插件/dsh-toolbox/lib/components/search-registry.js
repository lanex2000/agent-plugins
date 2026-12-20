/**
 * 做什么:components/search-registry.js —— 搜索闸规则真源:搜索工具/搜索程序/特殊用途命令/包装器/目录遍历API
 * 入口:SEARCH_TOOL_NAMES、ALLOWED_TOOLS、SEARCH_PROGRAMS、SQLITE_QUERY、SPECIAL_PURPOSE、WRAPPERS、PKG_EXEC_SUBCOMMANDS、API_NAMES、EXEC_WORD、apiCallPattern、traversalPatterns
 * 判据:node --check;node test/guards.cases.mjs 的注册表覆盖断言(每个程序/别名至少一例)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——规则从search-guard.js抽离为单一真源;API_NAMES仅拦目录遍历API(不拦readFileSync/statSync/lstatSync);遍历规则补cmd for /r与PowerShell [IO.Directory]/[IO.DirectoryInfo]枚举
 * ⚠ 踩过:规则原先散在守卫与测试两处,同一工具漏改一处就漂移;真源只留这一份
 */

// === 工具名白黑名单 ===
/** 工具层:直接判为搜索的工具名(精确名,不含易撞的find) */
export const SEARCH_TOOL_NAMES = new Set([
  'glob', 'grep', 'rg', 'ripgrep', 'ag', 'ack', 'fd',
  'ops_glob', 'ops_grep', 'fs_search', 'search_files', 'find_files', 'codebase_search',
]);

/** 允许的工具:检索唯一入口与按已知路径读文件 */
export const ALLOWED_TOOLS = new Set(['dsh_find', 'read', 'read_image']);

// === 搜索与特殊命令表 ===
/**
 * 命令行:程序名 -> 类别。键为小写程序名(不含.exe与路径)。
 * ls/dir/vdir另在守卫里做"仅命令位"判定;这里登记只为名称集合完整。
 */
export const SEARCH_PROGRAMS = new Map(Object.entries({
  grep: '内容检索', egrep: '内容检索', fgrep: '内容检索', rg: '内容检索', ag: '内容检索',
  ack: '内容检索', ugrep: '内容检索', sift: '内容检索', bfs: '文件名检索', rga: '内容检索', pt: '内容检索',
  fdfind: '文件名检索', fd: '文件名检索', find: '文件名检索', findstr: '内容检索', forfiles: '文件名检索',
  locate: '索引检索', plocate: '索引检索', es: 'Everything CLI',
  ls: '列目录', dir: '列目录', vdir: '列目录',
  du: '体积统计', tree: '目录树', where: '路径查询',
  'get-childitem': '列目录', gci: '列目录', 'select-string': '内容检索', sls: '内容检索',
  jq: '结构化查询', yq: '结构化查询', gron: '结构化查询', xmlstarlet: '结构化查询', xpath: '结构化查询',
  sg: '语义检索', 'ast-grep': '语义检索', comby: '语义检索', semgrep: '语义检索',
  ctags: '符号索引', cscope: '符号索引', gtags: '符号索引', global: '符号索引',
}));

/** sqlite3单独判:只有select形态算检索 */
export const SQLITE_QUERY = /\bselect\b/i;

/**
 * 特殊用途命令:本职不是检索,但自带检索/列文件能力,整类放行。
 * 新增同类(其它VCS等)只改这张表,并在测试里带正反例。
 */
export const SPECIAL_PURPOSE = new Map(Object.entries({
  git: { label: '版本控制', allow: 'all' },
  hg: { label: '版本控制', allow: 'all' },
  svn: { label: '版本控制', allow: 'all' },
}));

// === 包装器与API清单 ===
/** 包装器:必须剥壳后递归判被包命令(bash -c / cmd /c / env / xargs / npx等) */
export const WRAPPERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell',
  'cmd', 'env', 'sudo', 'doas', 'xargs', 'timeout', 'nohup', 'nice', 'watch', 'command',
  'npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun',
]);

/** 包管理器的子命令:exec/run/dlx/x之后跟的是被包程序 */
export const PKG_EXEC_SUBCOMMANDS = new Set(['exec', 'run', 'run-script', 'dlx', 'x', 'create']);

/** 仅拦目录遍历API,不拦readFileSync/statSync/lstatSync(也不封Python open()) */
export const API_NAMES = [
  'readdirSync', 'readdir', 'opendirSync', 'opendir', 'readdirp', 'walkSync', 'globSync',
];

/** execSync一律禁(代码层与命令行层各判一次) */
export const EXEC_WORD = 'execSync';

// === 遍历模式生成 ===
/** 生成"API名 + 左括号"的调用正则(括号在这里拼,源码不出现紧邻形式) */
export function apiCallPattern() {
  return new RegExp('\\b(?:' + API_NAMES.join('|') + ')\\s*\\(');
}

/** 代码与内联脚本遍历(AST无关,按API与命令形态拦) */
export function traversalPatterns() {
  return [
    [/\b(?:os\.walk|os\.scandir|os\.listdir|scandir|listdir)\s*\(/, '代码内遍历目录'],
    [/\.rglob\s*\(|\.glob\s*\(/, '代码内通配遍历'],
    [/\bDeno\.readDir\b|\bfdir\s*\(|\bwalk\s*\(/, '代码内遍历目录'],
    [/\b(?:glob|iglob)\s*\(/, '裸glob调用'],
    [/(?:from|require\s*\()\s*['"](?:fast-glob|globby|tinyglobby|node-glob|glob)['"]/, 'glob库导包'],
    // subprocess 调搜索已移入 search-guard.js 参数解析,防 git/变量名 dir 误杀
    [/(?:^|[;&|\n]\s*)for\s+\/r\b/i, 'cmd递归遍历(for /r)'],
    [/\[(?:System\.)?IO\.Directory\]::(?:Enumerate\w*|GetFiles|GetDirectories|GetFileSystemEntries)\s*\(/i, 'PowerShell目录枚举'],
    [/\[(?:System\.)?IO\.DirectoryInfo\]::new\s*\([^)]*\)\s*\.\s*(?:Enumerate\w*|GetFiles|GetDirectories|GetFileSystemInfos)\s*\(/i, 'PowerShell目录枚举(DirectoryInfo)'],
  ];
}
