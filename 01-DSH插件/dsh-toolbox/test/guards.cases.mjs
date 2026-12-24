/**
 * 做什么:test/guards.cases.mjs——护栏组件探针:不可逆、重复、长等待、等待闸、前台闸、仓库闸、删除闸、写盘闸、搜索闸与入口链
 * 入口:node test/guards.cases.mjs
 * 判据:末行CASES PASS且退出码0;红＝任一用例与期望不符
 * 变更:2026-11-25建(四道闸入库自带探针,并进run-gates)
 * 2026-12-01(Gemini 4 Neon): 对齐第二阶段口径(repeat阈值5、放行sleep 1~15s、前台黑名单、repo-guard去提交文案、search-guard瘦身、commit-lint/poll-guard默认关)
 * 2026-12-01(Gemini 4 Neon): 补foreground回归用例(cat vite.config.js、git diff vite.config.ts、npx vite build、cat nodemon.json及vite --version/dev/preview)
 * 2026-12-02(Gemini 4 Neon): 将SEARCH_PROGRAMS覆盖断言移出块注释真实执行(DSH-P0-8),补齐DSH-P0-3/4/6与DSH-P1-3/4/6全量回归用例
 * 2026-12-03(Gemini 4 Neon): 同步blocking/wait-agent去重、shared引号尾反斜杠修复、search-guard 4层防绕过与误杀消除、repeat-guard B轨碎步压缩与guards/index观察窗用例
 * ⚠ 踩过:探针必须逐例reset,否则重复闸的连续计数会串味
 */
import * as irr from '../lib/components/irreversible-guard.js';
import * as rep from '../lib/components/repeat-guard.js';
import * as blk from '../lib/components/blocking-guard.js';
import * as wag from '../lib/components/wait-agent-guard.js';
import * as fg from '../lib/components/foreground.js';
import * as rg from '../lib/components/repo-guard.js';
import * as dg from '../lib/components/delete-guard.js';
import * as tg from '../lib/components/text-guard.js';
import * as sg from '../lib/components/search-guard.js';
import { SEARCH_PROGRAMS } from '../lib/components/search-registry.js';
import { apply as applyGuards, buildChain, normalizeExec } from '../lib/guards/index.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let bad = 0;
function expect(label, got, want) {
  const ok = Boolean(got) === want;
  if (!ok) { bad += 1; console.log('FAIL ' + label + ' 期望' + want + ' 实得' + Boolean(got)); }
  else console.log('PASS ' + label);
}

const nx = normalizeExec;
const cmd = (s) => nx({ name: 'pwsh', arguments: { command: s } });
const code = (s) => nx({ name: 'run_code', arguments: { code: s } });

// 不可逆
expect('IRR DELETE FROM', irr.decide(cmd('sqlite3 a.db "DELETE FROM sessions"')), true);
expect('IRR VACUUM', irr.decide(cmd('VACUUM;')), true);
expect('IRR DROP TABLE', irr.decide(cmd('DROP TABLE msg')), true);
expect('IRR 删库文件', irr.decide(cmd("Remove-Item 'D:\\x\\msg.db' -Force")), true);
expect('IRR Format-Volume拦', irr.decide(cmd('Format-Volume -DriveLetter D -FileSystem NTFS')), true);
expect('IRR Clear-Disk拦', irr.decide(cmd('Clear-Disk -Number 1 -RemoveData')), true);
expect('IRR Path.unlink删库拦', irr.decide(code("from pathlib import Path\nPath('app.db').unlink()")), true);
expect('IRR Path.unlink普通文件放行', irr.decide(code("Path('temp.txt').unlink()")), false);
expect('IRR 普通删目录放行', irr.decide(cmd('rm -rf build')), false);
expect('IRR 裸填IRREVERSIBLE_OK无票仍拦', irr.decide(cmd('DELETE FROM t -- IRREVERSIBLE_OK=清测试库')), true);

// 重复(2026-12-01 Gemini 4 Neon: 阈值调整为5)
const call = nx({ name: 'dsh_find', arguments: { query: 'x', path: 'E:/Dev', max: 20 } });
rep.reset();
expect('REP 第1次放行', rep.decide(call), false);
expect('REP 第2次放行', rep.decide(call), false);
expect('REP 第3次放行', rep.decide(call), false);
expect('REP 第4次放行', rep.decide(call), false);
expect('REP 第5次拦', rep.decide(call), true);
rep.reset();
rep.decide(call);
rep.decide(nx({ name: 'read', arguments: { file_path: 'a' } }));
expect('REP 中间插别的调用则不计', rep.decide(call), false);
rep.reset();
const maid = nx({ name: 'maid_ask', arguments: { text: 'ping' } });
rep.decide(maid); rep.decide(maid); rep.decide(maid); rep.decide(maid);
expect('REP maid_ask豁免', rep.decide(maid), false);

// 长等待 + 等待闸(放行sleep 1~15s,保留>=60s/wait_agent/阻塞job_output/tail -f/裸wait)
expect('BLK 睡110秒拦', blk.decide(cmd('sleep 110')), true);
expect('BLK setTimeout200秒拦', blk.decide(code('await new Promise(r=>setTimeout(r,200000))')), true);
expect('BLK setInterval5分钟拦', blk.decide(code('setInterval(()=>{},300000)')), true);
expect('BLK 睡29秒前台硬拦(>=3s)', blk.decide(cmd('sleep 29')), true);
expect('BLK 800毫秒放行', blk.decide(cmd('Start-Sleep -Milliseconds 800')), false);
expect('BLK 90000毫秒拦', blk.decide(cmd('Start-Sleep -Milliseconds 90000')), true);
expect('BLK setTimeout5秒拦截(>=3s新规)', Boolean(blk.decide(code('setTimeout(r,5000)'))), true);
expect('BLK setTimeout2秒放行', blk.decide(code('setTimeout(r,2000)')), false);
expect('BLK 块注释里的样例放行', blk.decide(code('/* await new Promise(r=>setTimeout(r,999999)) */ console.log(1)')), false);
expect('BLK commit文案含sleep 60放行', blk.decide(cmd('git commit -m "fix sleep 60"')), false);
expect('BLK echo含sleep 120放行', blk.decide(cmd('echo "sleep 120"')), false);
expect('BLK while true拦', blk.decide(cmd('while true; do echo hi; done')), true);
expect('BLK timeout /t 120拦', blk.decide(cmd('timeout /t 120')), true);
expect('BLK timeout /t 5前台硬拦(>=3s)', blk.decide(cmd('timeout /t 5')), true);
expect('BLK Get-Content -Wait拦', blk.decide(cmd('Get-Content app.log -Wait')), true);
expect('BLK tail --follow拦', blk.decide(cmd('tail --follow app.log')), true);
expect('BLK tail -f拦', blk.decide(cmd('tail -f app.log')), true);
expect('BLK tail -F拦', blk.decide(cmd('tail -F app.log')), true);
expect('BLK 裸wait拦', blk.decide(cmd('wait')), true);
expect('BLK sleep 2 && curl放行', blk.decide(cmd('sleep 2 && curl http://127.0.0.1:8080/health')), false);
expect('BLK sleep 15前台硬拦(>=3s)', blk.decide(cmd('sleep 15')), true);
expect('BLK sleep 60拦', blk.decide(cmd('sleep 60')), true);
expect('BLK 注释BLOCKING_OK=1不绕过', blk.decide(cmd('# BLOCKING_OK=1\nsleep 120')), true);

// 等待闸去重后仅专注wait_agent与阻塞job_output,不再重复判shell命令
expect('WAG wait_agent拦', wag.check(nx({ name: 'wait_agent', arguments: {} })), true);
expect('WAG 阻塞job_output拦', wag.check(nx({ name: 'job_output', arguments: { job_id: 'j1', wait: true } })), true);
expect('WAG 立即返回job_output放行', wag.check(nx({ name: 'job_output', arguments: { job_id: 'j1', wait: false } })), false);
expect('WAG 不再重复拦shell sleep', wag.check(cmd('sleep 120')), false);

// 仓库守卫(保留6条危险git与禁删.git,兼容git.exe与Windows路径尾反斜杠)
expect('RG push -f拦', rg.check(cmd('git push -f origin main')), true);
expect('RG git.exe push --force拦', rg.check(cmd('git.exe push --force origin main')), true);
expect('RG 带路径git.exe reset --hard拦', rg.check(cmd('C:\\Program Files\\Git\\bin\\git.exe reset --hard HEAD~1')), true);
expect('RG 引号尾反斜杠echo+push --force拦', rg.check(cmd('echo "E:\\Dev\\" && git push --force "origin"')), true);
expect('RG reset --hard拦', rg.check(cmd('git reset --hard HEAD~1')), true);
expect('RG clean -f拦', rg.check(cmd('git clean -fd')), true);
expect('RG clean -n my-file.txt放行', rg.check(cmd('git clean -n my-file.txt')), false);
expect('RG branch -D拦', rg.check(cmd('git branch -D feat')), true);
expect('RG branch -f -d拦', rg.check(cmd('git branch -f -d feat')), true);
expect('RG branch -d安全删放行', rg.check(cmd('git branch -d feat')), false);
expect('RG checkout .拦', rg.check(cmd('git checkout .')), true);
expect('RG rd /q /s .git拦', rg.check(cmd('rd /q /s .git')), true);
expect('RG Remove-Item .git -Recurse拦', rg.check(cmd('Remove-Item .git -Recurse')), true);
expect('RG ri -r -fo .git拦', rg.check(cmd('ri -r -fo .git')), true);
expect('RG ops_remove .git拦', rg.check(nx({ name: 'ops_remove', arguments: { path: '/repo/.git' } })), true);
expect('RG 普通commit无需判据放行', rg.check(cmd('git commit -m "fix bug"')), false);

// 删除闸(引号尾反斜杠/cmd开关/-Path:前缀/命令位防误杀)
expect('DG 引号尾反斜杠echo+rm -rf拦', dg.decide(cmd('echo "E:\\Dev\\" && rm -rf "E:\\Dev\\important"')), true);
expect('DG 无盘符引号尾反斜杠echo foo\\"+rm -rf拦', dg.decide(cmd('echo "foo\\" && rm -rf E:\\Dev\\important')), true);
expect('DG del /f /q scratch放行', dg.decide(cmd('del /f /q E:\\Dev\\Cache\\dsh-scratch\\a.txt')), false);
expect('DG Remove-Item -Path:非临时拦', dg.decide(cmd('Remove-Item -Path:E:\\Dev\\important.txt -Force')), true);
expect('DG rg Remove-Item不误杀', dg.decide(cmd('rg Remove-Item lib/')), false);

// 写盘闸(ops_batch/apply_patch/filePath/路径..消解/目录边界与尾分号过滤)
expect('TG ops_batch与filePath识别', Boolean(tg.targetOf({ name: 'ops_batch', arguments: { filePath: 'E:\\Dev\\tools\\a.js' } })), true);
expect('TG apply_patch识别', Boolean(tg.targetOf({ name: 'apply_patch', arguments: { filePath: 'E:\\Dev\\tools\\b.js' } })), true);
expect('TG 绝对路径..穿越不放行', tg.isAllowedWritePath('E:\\Dev\\tools\\..\\..\\Windows\\a.js'), false);
expect('TG 目录边界tools-evil不放行', tg.isAllowedWritePath('E:\\Dev\\tools-evil\\a.js'), false);
expect('TG 合法根目录放行', tg.isAllowedWritePath(process.cwd() + '/lib/a.js'), true);
const prevRoots = process.env.DSH_WRITE_ROOTS;
process.env.DSH_WRITE_ROOTS = 'E:\\Custom;';
expect('TG DSH_WRITE_ROOTS尾分号不关边界检查', tg.isAllowedWritePath('E:\\Windows\\system32\\a.js'), false);
if (prevRoots === undefined) delete process.env.DSH_WRITE_ROOTS;
else process.env.DSH_WRITE_ROOTS = prevRoots;

// 前台黑名单制(放行常见短命令与2>&1,拦明显长耗时命令及pwsh -Command/.cmd/.exe)
expect('FG node短命令放行', fg.decideForegroundCommand('node check.mjs').ok, true);
expect('FG npm test 2>&1放行', fg.decideForegroundCommand('npm test 2>&1').ok, true);
expect('FG pytest放行', fg.decideForegroundCommand('pytest -q tests/').ok, true);
expect('FG git commit放行', fg.decideForegroundCommand('git commit -m "npm install note"').ok, true);
expect('FG cat vite.config.js放行', fg.decideForegroundCommand('cat vite.config.js').ok, true);
expect('FG git diff vite.config.ts放行', fg.decideForegroundCommand('git diff vite.config.ts').ok, true);
expect('FG npx vite build放行', fg.decideForegroundCommand('npx vite build').ok, true);
expect('FG cat nodemon.json放行', fg.decideForegroundCommand('cat nodemon.json').ok, true);
expect('FG vite --version放行', fg.decideForegroundCommand('vite --version').ok, true);
expect('FG npm install拦', fg.decideForegroundCommand('npm install lodash').ok, false);
expect('FG npm.cmd install拦', fg.decideForegroundCommand('npm.cmd install lodash').ok, false);
expect('FG pwsh -Command "npm install"拦', fg.decideForegroundCommand('pwsh -Command "npm install"').ok, false);
expect('FG pip.exe install拦', fg.decideForegroundCommand('pip.exe install torch').ok, false);
expect('FG pip install拦', fg.decideForegroundCommand('pip install torch').ok, false);
expect('FG docker build拦', fg.decideForegroundCommand('docker build -t app .').ok, false);
expect('FG uvicorn server拦', fg.decideForegroundCommand('uvicorn app:main --reload').ok, false);
expect('FG npx nodemon拦', fg.decideForegroundCommand('npx nodemon server.js').ok, false);
expect('FG vite无子命令拦', fg.decideForegroundCommand('vite').ok, false);
expect('FG npx vite dev拦', fg.decideForegroundCommand('npx vite dev --port 5173').ok, false);
expect('FG pnpm exec vite preview拦', fg.decideForegroundCommand('pnpm exec vite preview').ok, false);

// 搜索闸白名单化(覆盖SEARCH_PROGRAMS全部注册项)
expect('SG ops_glob拦', sg.decide(nx({ name: 'ops_glob', arguments: { pattern: '*.js' } })), true);
expect('SG ops_grep拦', sg.decide(nx({ name: 'ops_grep', arguments: { pattern: 'foo' } })), true);
expect('SG dsh_find放行', sg.decide(nx({ name: 'dsh_find', arguments: { query: 'foo' } })), false);
expect('SG 单文件grep也拦', sg.decide(cmd('grep -c foo lib/a.js')), true);
expect('SG egrep与fgrep拦', sg.decide(cmd('egrep foo a.txt')) && sg.decide(cmd('fgrep foo a.txt')), true);
expect('SG ag与ack拦', sg.decide(cmd('ag foo .')) && sg.decide(cmd('ack foo .')), true);
expect('SG du与ls也拦', sg.decide(cmd('du -sh /e/Dev && ls -la /e/Dev')), true);
expect('SG vdir与tree拦', sg.decide(cmd('vdir .')) && sg.decide(cmd('tree .')), true);
expect('SG git grep放行', sg.decide(cmd('git grep -n foo')), false);
expect('SG grep递归拦', sg.decide(cmd('grep -rn foo lib/')), true);
expect('SG grep --recursive拦', sg.decide(cmd('grep --recursive foo .')), true);
expect('SG rg拦', sg.decide(cmd('rg foo lib/')), true);
expect('SG find -name拦', sg.decide(cmd('find /e/Dev -name "*.js"')), true);
expect('SG Get-ChildItem与gci拦', sg.decide(cmd('Get-ChildItem -Recurse -Filter *.js')) && sg.decide(cmd('gci -r .')), true);
expect('SG dir /s拦', sg.decide(cmd('dir /s /b *.log')), true);
expect('SG readdirSync拦', sg.decide(code("import fs from 'node:fs'; fs.readdirSync('E:/Dev')")), true);
expect('SG opendirSync拦', sg.decide(code("const d = fs.opendirSync('.')")), true);
expect('SG os.walk拦', sg.decide(code("import os\nfor r, d, f in os.walk('.'): pass")), true);
expect('SG pathlib rglob拦', sg.decide(code("Path('.').rglob('*.py')")), true);
expect('SG execSync grep拦', sg.decide(code("execSync('grep -rn foo lib')")), true);
expect('SG fast-glob拦', sg.decide(code("import fg from 'fast-glob'; await fg('**/*.js')")), true);
expect('SG readFileSync放行(消除误杀)', sg.decide(code("fs.readFileSync('a.md','utf8')")), false);
expect('SG statSync放行(消除误杀)', sg.decide(code("fs.statSync('a.md').size")), false);
expect('SG lstatSync放行(消除误杀)', sg.decide(code("fs.lstatSync('a.md').isFile()")), false);
expect('SG Python open放行', sg.decide(code("open('a.md', encoding='utf-8').read()")), false);
expect('SG 纯计算放行', sg.decide(code("JSON.parse('{}')")), false);
expect('SG dsh_find代码放行', sg.decide(code("await tools.dsh_find({ query: 'x' })")), false);
expect('SG 单文件cat放行', sg.decide(cmd('cat lib/a.js')), false);
expect('SG Select-String与sls拦', sg.decide(cmd('Select-String -Path *.md -Pattern foo -Recurse')) && sg.decide(cmd('sls foo *.md')), true);
expect('SG Path.glob拦', sg.decide(code("Path('.').glob('*.py')")), true);
expect('SG mkdir dir放行', sg.decide(cmd('mkdir dir')), false);
expect('SG cd dir放行', sg.decide(cmd('cd dir')), false);
expect('SG lsfoo片段放行', sg.decide(cmd('node lsfoo.js')), false);
expect('SG grep.exe拦', sg.decide(cmd('grep.exe -n foo a.txt')), true);
expect('SG 绝对路径rg拦', sg.decide(cmd('C:\\bin\\rg foo')), true);
expect('SG 反引号rg拦', sg.decide(cmd('echo `rg foo`')), true);
expect('SG ugrep拦', sg.decide(cmd('ugrep -r foo .')), true);
expect('SG sift拦', sg.decide(cmd('sift -r foo .')), true);
expect('SG fdfind拦', sg.decide(cmd('fdfind -e ts')), true);
expect('SG bfs拦', sg.decide(cmd('bfs -name x')), true);
expect('SG rga拦', sg.decide(cmd('rga foo')), true);
expect('SG pt拦', sg.decide(cmd('pt foo')), true);
expect('SG git -C grep放行', sg.decide(cmd('git -C /e/Dev grep -n foo')), false);
expect('SG git --no-pager grep放行', sg.decide(cmd('git --no-pager grep foo')), false);
expect('SG execSync拦', sg.decide(code("execSync('ls')")), true);
expect('SG 命令行execSync拦', sg.decide(cmd("node -e \"require('child_process').execSync('ls')\"")), true);
expect('SG hg grep放行', sg.decide(cmd('hg grep foo')), false);
expect('SG svn status放行', sg.decide(cmd('svn status')), false);
expect('SG bash -c grep拦', sg.decide(cmd('bash -c "grep -n x a.txt"')), true);
expect('SG cmd /c dir拦', sg.decide(cmd('cmd /c dir')), true);
expect('SG env前缀拦', sg.decide(cmd('env A=1 rg x')), true);
expect('SG xargs grep拦', sg.decide(cmd('printf x | xargs grep')), true);
expect('SG npx rg拦', sg.decide(cmd('npx rg x')), true);
expect('SG pnpm exec rg拦', sg.decide(cmd('pnpm exec rg x')), true);
expect('SG npm run build放行', sg.decide(cmd('npm run build')), false);
expect('SG echo引号内grep放行', sg.decide(cmd('echo "grep x"')), false);
expect('SG echo引号内ls放行', sg.decide(cmd('echo "ls -la"')), false);
expect('SG python print放行', sg.decide(cmd('python -c "print(1)"')), false);
expect('SG git status放行', sg.decide(cmd('git status')), false);
expect('SG git log放行', sg.decide(cmd('git log --oneline')), false);
expect('SG walk调用拦', sg.decide(code('walk(".")')), true);
expect('SG fdir拦', sg.decide(code("fdir('.').walk()")), true);
expect('SG Deno.readDir拦', sg.decide(code('Deno.readDir(".")')), true);
expect('SG findstr拦', sg.decide(cmd('findstr /s /i /n /c:TODO *.py')), true);
expect('SG where拦', sg.decide(cmd('where python')), true);
expect('SG es.exe拦', sg.decide(cmd('es.exe -r "plugin"')), true);
expect('SG locate与plocate拦', sg.decide(cmd('locate dsh-scratch')) && sg.decide(cmd('plocate dsh-scratch')), true);
expect('SG fd拦', sg.decide(cmd('fd -e ts -E node_modules')), true);
expect('SG jq拦', sg.decide(cmd("jq '.[] | select(.size>1000)' scan-index.json")), true);
expect('SG yq拦', sg.decide(cmd("yq '.jobs.*.steps' ci.yml")), true);
expect('SG gron/xmlstarlet/xpath拦', sg.decide(cmd('gron a.json')) && sg.decide(cmd('xmlstarlet sel a.xml')) && sg.decide(cmd('xpath //a b.xml')), true);
expect('SG sg与ast-grep与comby拦', sg.decide(cmd("sg -p 'console.log($$)' -l ts")) && sg.decide(cmd('ast-grep -p foo')) && sg.decide(cmd('comby a b .')), true);
expect('SG semgrep拦', sg.decide(cmd('semgrep --config auto')), true);
expect('SG ctags/cscope/gtags/global拦', sg.decide(cmd('ctags -R .')) && sg.decide(cmd('cscope -L')) && sg.decide(cmd('gtags')) && sg.decide(cmd('global main')), true);
expect('SG git ls-files放行', sg.decide(cmd("git ls-files '*.py'")), false);
expect('SG git log -S放行', sg.decide(cmd("git log -S 'funcName'")), false);
expect('SG git grep放行', sg.decide(cmd("git grep -n foo")), false);
expect('SG sqlite3 select拦', sg.decide(cmd("sqlite3 a.db 'select * from t'")), true);
expect('SG sqlite3 backup放行', sg.decide(cmd('sqlite3 a.db ".backup b.db"')), false);
expect('SG node check放行', sg.decide(cmd('node check.mjs')), false);
expect('SG git commit放行', sg.decide(cmd('git commit -m "fix"')), false);

// 入口链已彻底退役两道沉睡闸 + 归一化字段
const chain = buildChain({});
const byName = Object.fromEntries(chain.map((c) => [c.name, c]));
expect('IDX 链中不含已退役提交体检闸', byName['commit-lint'] === undefined, true);
expect('IDX 链中不含已退役轮询间隔闸', byName['poll-guard'] === undefined, true);
const norm = normalizeExec({ tool: { name: 'dsh/ops_bash' }, arguments: { command: 'node -v' } });
expect('IDX normalizeExec归一化工具名与命令', norm._tool === 'ops_bash' && norm._cmd === 'node -v', true);

// 搜索闸4层防绕过与误杀消除(2026-12-03 Gemini 4 Neon)
expect('SG ops_bash内Python os.walk拦', sg.decide(nx({ name: 'ops_bash', arguments: { command: 'python -c "import os; list(os.walk(\".\"))"' } })), true);
expect('SG ops_bash内Python Path.rglob拦', sg.decide(nx({ name: 'ops_bash', arguments: { command: 'python3 -c "from pathlib import Path; list(Path().rglob(\"*.js\"))"' } })), true);
expect('SG ops_bash内Python glob拦', sg.decide(nx({ name: 'ops_bash', arguments: { command: 'python -c "import glob; print(glob.glob(\"*.py\"))"' } })), true);
expect('SG cmd for /r拦', sg.decide(cmd('for /r %i in (*.js) do @echo %i')), true);
expect('SG forfiles拦', sg.decide(cmd('forfiles /s /m *.js')), true);
expect('SG PowerShell IO.Directory EnumerateFiles拦', sg.decide(cmd('[IO.Directory]::EnumerateFiles(".", "*.js")')), true);
expect('SG Python subprocess调rg拦', sg.decide(code('import subprocess; subprocess.run(["rg", "foo", "."])')), true);
expect('SG bash -c引号内多段命令find拦', sg.decide(cmd('bash -c "echo ok; find ."')), true);
expect('SG git commit -m含execSync与readdirSync不误杀', sg.decide(cmd('git commit -m "remove execSync and readdirSync"')), false);
const sgMsg = sg.check(cmd('rg foo'))?.message || '';
expect('SG 拦截提示含完整引导语', sgMsg.includes('找文件/搜内容走dsh_find,读已知路径走read;严禁换语言或写临时脚本绕闸'), true);

// 临时脚本与本会话写入脚本扫描
const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-sg-tmp-'));
const tmpScanScript = join(tmpDir, 'scan.py');
const tmpCleanScript = join(tmpDir, 'clean.py');
try {
  writeFileSync(tmpScanScript, 'import os\nfor r, d, f in os.walk("."): print(r)\n');
  writeFileSync(tmpCleanScript, 'print(1 + 2)\n');
  expect('SG tmpdir内含os.walk临时脚本拦', sg.decide(cmd('python "' + tmpScanScript + '"')), true);
  expect('SG tmpdir内纯计算脚本放行', sg.decide(cmd('python "' + tmpCleanScript + '"')), false);
  // 仓库既有正式脚本(不在tmpdir/dsh-scratch且不在sessionWrittenScripts)一律直放
  expect('SG 仓库正式脚本check.mjs直放', sg.decide(cmd('node check.mjs')), false);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 重复闸B轨:跨模型轮次碎步压缩与空轮询硬闸
rep.reset('tb_find');
expect('REP-B dsh_find第1次放行', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'alpha' } })), false);
const findWarn = rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find', _turnId: 't2', arguments: { path: 'E:/Dev', query: 'beta' } }));
expect('REP-B dsh_find第2次换词降级warn', findWarn?.action === 'warn' && findWarn?.suggestion === 'query: "alpha|beta"', true);
expect('REP-B dsh_find第2次warn提示含合并示例', String(findWarn?.message || '').includes('query: "alpha|beta"'), true);
// 2026-12-08(Gemini 4 Neon): Track B 非 shell 碎步(find-fragment/read-narrow/edit-fragment)降级为 warn
const findHit = rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find', _turnId: 't3', arguments: { path: 'E:/Dev', query: 'gamma' } }));
expect('REP-B dsh_find第3次换词降级warn并拼|合并', findHit?.action === 'warn' && findHit?.suggestion === 'query: "alpha|beta|gamma"', true);
expect('REP-B dsh_find按建议用|合并查询放行', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find', _turnId: 't4', arguments: { path: 'E:/Dev', query: 'alpha|beta|gamma' } })), false);
rep.reset('tb_find_same');
expect('REP-B dsh_find同轮第1次放行', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_same', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'w1' } })), false);
expect('REP-B dsh_find同轮换词第2次warn', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_same', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'w2' } }))?.action === 'warn', true);
expect('REP-B dsh_find同轮换词第3次仍warn', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_same', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'w3' } }))?.action === 'warn', true);

rep.reset('tb_find_c');
rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_c', _turnId: 't1', arguments: { path: 'E:/Dev', content: 'foo' } }));
expect('REP-B dsh_find内容模式第2次warn', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_c', _turnId: 't2', arguments: { path: 'E:/Dev', content: 'bar' } }))?.action === 'warn', true);
const findCHit = rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_c', _turnId: 't3', arguments: { path: 'E:/Dev', content: 'baz' } }));
expect('REP-B dsh_find内容模式第3次降级warn并拼literal:false', findCHit?.action === 'warn' && findCHit?.suggestion === 'content: "foo|bar|baz", literal: false', true);
expect('REP-B dsh_find内容模式|合并查询放行', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_c', _turnId: 't4', arguments: { path: 'E:/Dev', content: 'foo|bar|baz', literal: false } })), false);
expect('RG 裸引号git.exe force push拦', Boolean(rg.classifyShell('"git.exe" push --force')), true);

rep.reset('tb_find_page');
rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_page', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'foo', offset: 0 } }));
rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_page', _turnId: 't2', arguments: { path: 'E:/Dev', query: 'foo', offset: 20 } }));
expect('REP-B dsh_find翻页不拦', rep.decide(nx({ name: 'dsh_find', _sessionId: 'tb_find_page', _turnId: 't3', arguments: { path: 'E:/Dev', query: 'foo', offset: 40 } })), false);

rep.reset('tb_cmd');
rep.decide(nx({ name: 'bash', _sessionId: 'tb_cmd', _turnId: 't1', arguments: { command: 'git status' } }));
rep.decide(nx({ name: 'bash', _sessionId: 'tb_cmd', _turnId: 't2', arguments: { command: 'git branch' } }));
const cmdHit = rep.decide(nx({ name: 'bash', _sessionId: 'tb_cmd', _turnId: 't3', arguments: { command: 'pwd' } }));
expect('REP-B 短只读命令第3轮block并拼&&', cmdHit?.action === 'block' && cmdHit?.suggestion === 'git status && git branch && pwd', true);

rep.reset('tb_read');
rep.decide(nx({ name: 'read', _sessionId: 'tb_read', _turnId: 't1', arguments: { file_path: 'a.js', limit: 10 } }));
rep.decide(nx({ name: 'read', _sessionId: 'tb_read', _turnId: 't2', arguments: { file_path: 'a.js', limit: 15 } }));
const readWarn = rep.decide(nx({ name: 'read', _sessionId: 'tb_read', _turnId: 't3', arguments: { file_path: 'a.js', limit: 20 } }));
const readNarrow = rep.decide(nx({ name: 'read', _sessionId: 'tb_read', _turnId: 't4', arguments: { file_path: 'a.js', limit: 10 } }));
expect('REP-B read窄切片第3轮warn第4轮仍warn', readWarn?.action === 'warn' && readNarrow?.action === 'warn', true);

rep.reset('tb_edit');
rep.decide(nx({ name: 'edit', _sessionId: 'tb_edit', _turnId: 't1', arguments: { file_path: 'a.js', old: '1' } }));
rep.decide(nx({ name: 'edit', _sessionId: 'tb_edit', _turnId: 't2', arguments: { file_path: 'a.js', old: '2' } }));
const editWarn = rep.decide(nx({ name: 'edit', _sessionId: 'tb_edit', _turnId: 't3', arguments: { file_path: 'a.js', old: '3' } }));
rep.decide(nx({ name: 'edit', _sessionId: 'tb_edit', _turnId: 't4', arguments: { file_path: 'a.js', old: '4' } }));
const editWarn5 = rep.decide(nx({ name: 'edit', _sessionId: 'tb_edit', _turnId: 't5', arguments: { file_path: 'a.js', old: '5' } }));
expect('REP-B edit多步改同文件第3轮与第5轮均warn且不提ops_batch/apply_patch',
  editWarn?.action === 'warn' && editWarn5?.action === 'warn' && !/ops_batch|apply_patch/.test(editWarn5.message), true);

rep.reset('tb_fail');
const f1 = nx({ name: 'dsh_find', _sessionId: 'tb_fail', _turnId: 't1', arguments: { path: 'E:/Dev', query: 'a' } });
const f2 = nx({ name: 'dsh_find', _sessionId: 'tb_fail', _turnId: 't2', arguments: { path: 'E:/Dev', query: 'b' } });
rep.decide(f1);
rep.noteOutcome(f1, { ok: false, note: 'err' });
expect('REP-B 失败重试回滚不计碎步', rep.decide(f2), false);

// guards/index.js集成:normalizeExec透传_turnId/_ts与lastSearchBlock绕闸观察窗
const norm2 = normalizeExec({ name: 'bash', turnId: 't_1', _ts: 123456, arguments: { command: 'pwd' } });
const norm2Sub = normalizeExec({ name: 'bash', parent: { id: 'p_1' }, rootCallId: 'rc_1', _ts: 123456, arguments: { command: 'pwd' } });
const norm2Top = normalizeExec({ name: 'bash', rootCallId: 'rc_1', _ts: 123456, arguments: { command: 'pwd' } });
expect('IDX normalizeExec透传_turnId与_ts',
  norm2._turnId === 't_1' && norm2._ts === 123456 && norm2Sub._turnId === 'rc_1' && norm2Top._turnId === '',
  true);

let execHandler = null;
applyGuards(
  { on: (ev, fn) => { if (ev === 'tools/execute') execHandler = fn; return () => {}; } },
  { textGuard: { enabled: false }, outputGuard: { enabled: false } },
);
let blockedFirst = false;
try {
  await execHandler({ name: 'bash', sessionId: 'ev_s1', arguments: { command: 'rg foo .' } }, async () => 'ok');
} catch {
  blockedFirst = true;
}
const gitAfterBlock = await execHandler({ name: 'bash', sessionId: 'ev_s1', arguments: { command: 'git status' } }, async () => 'ok');
const pyAfterBlock = await execHandler({ name: 'python', sessionId: 'ev_s1', arguments: { code: 'print(1)' } }, async () => 'ok');
expect('IDX lastSearchBlock仅WARN留痕不误杀后续正常命令', blockedFirst && gitAfterBlock === 'ok' && pyAfterBlock === 'ok', true);

// 注册表覆盖:每个搜索程序名必须在本测试源码里出现过(漏加即红)(2026-12-02 Gemini 4 Neon: 移出块注释真实执行)
globalThis.__guardCasesSource = (await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8');
const SRC = String(globalThis.__guardCasesSource || '').toLowerCase();
for (const name of SEARCH_PROGRAMS.keys()) expect('COV ' + name, SRC.includes(name), true);

expect('SG 管道尾纯过滤7z|grep放行', Boolean(sg.check(nx({ name: 'ops_bash', arguments: { command: '7z l a.zip | grep foo' } }))), false);
expect('SG 管道cat|grep内容检索后门仍拦', Boolean(sg.check(nx({ name: 'ops_bash', arguments: { command: 'cat a.txt | grep foo' } }))), true);
expect('SG 管道尾带-r递归仍拦', Boolean(sg.check(nx({ name: 'ops_bash', arguments: { command: '7z l a.zip | grep -r foo' } }))), true);
expect('SG 管道尾Select-String -Pattern纯过滤放行', Boolean(sg.check(cmd("pnpm config list 2>&1 | Select-String -Pattern 'minimum|release' -SimpleMatch"))), false);
expect('SG 管道尾sls -Pattern纯过滤放行', Boolean(sg.check(cmd("pnpm config list 2>&1 | sls -Pattern 'minimum|release' -CaseSensitive"))), false);
expect('SG 管道尾Select-String -Path文件定位仍拦', Boolean(sg.check(cmd("pnpm config list 2>&1 | Select-String -Path *.md -Pattern 'minimum'"))), true);
expect('SG 管道尾Select-String -LiteralPath仍拦', Boolean(sg.check(cmd("pnpm config list 2>&1 | Select-String -LiteralPath a.txt -Pattern 'minimum'"))), true);
expect('SG 管道尾Select-String -Recurse仍拦', Boolean(sg.check(cmd("pnpm config list 2>&1 | Select-String -Recurse -Pattern 'minimum'"))), true);
expect('SG 管道尾Select-String -Pattern带额外文件路径位置参数仍拦', Boolean(sg.check(cmd("pnpm config list 2>&1 | Select-String -Pattern 'minimum' a.txt"))), true);
expect('SG 管道尾cat|Select-String内容检索后门仍拦', Boolean(sg.check(cmd("cat a.txt | Select-String -Pattern 'minimum'"))), true);
expect('SG 管道尾sls位置参数前置后置-Pattern仍拦', Boolean(sg.check(cmd('git log | sls *.js -Pattern foo'))), true);
expect('SG 管道尾Select-String -Lit:缩写仍拦', Boolean(sg.check(cmd('git log | Select-String -Lit:a.txt -Pattern foo'))), true);
expect('SG 管道尾Select-String -PSPath:仍拦', Boolean(sg.check(cmd('git log | Select-String -PSPath:a.txt -Pattern foo'))), true);
expect('SG 管道尾Select-String -PSPath仍拦', Boolean(sg.check(cmd('git log | Select-String -PSPath a.txt -Pattern foo'))), true);
expect('SG 管道尾findstr /s递归仍拦', Boolean(sg.check(cmd('git log | findstr /s foo'))), true);
expect('SG run_code变量路径调Everything ES.exe spawnSync拦', Boolean(sg.check(code('const es = "D:\\\\Everything\\\\Everything ES.exe"; cp.spawnSync(es, ["content:foo"])'))), true);
expect('SG run_code直接spawnSync es.exe拦', Boolean(sg.check(code('spawnSync("es.exe", ["content:bar"])'))), true);
// 2026-12-08(Gemini 4 Neon): 回归测试——team-gate(confirm=true/standby)、ask_user_question签发gate票、read-truncated温和文案、standby只读锁
{
  let teamNoConfirmBlocked = false;
  try {
    await execHandler({ name: 'maid_mode', sessionId: 'tg_s1', arguments: { mode: 'team' } }, async () => ({ ok: true }));
  } catch (e) {
    teamNoConfirmBlocked = String(e?.message || e).includes('开团要先问过大人');
  }
  expect('IDX team-gate 未传confirm且无team票仍拦', teamNoConfirmBlocked, true);

  let teamConfirmStillBlocked = false;
  try {
    await execHandler({ name: 'maid_mode', sessionId: 'tg_s1', arguments: { mode: 'team', confirm: true } }, async () => ({ ok: true }));
  } catch (e) {
    teamConfirmStillBlocked = String(e?.message || e).includes('confirm=true 不可绕过');
  }
  expect('IDX team-gate 仅带confirm=true无team票也硬拦', teamConfirmStillBlocked, true);

  // maid_ask 跨轮 maid_team 同意签发一次性 team 票: 放行一次后即销
  await execHandler(
    { name: 'maid_ask', sessionId: 'tg_s1', turnId: 'tg_t1', arguments: { action: 'open', dedupeKey: 'maid_team_confirm', questions: [{ id: 'maid_team_confirm', kind: 'approval', title: '开团?' }] } },
    async () => ({ ok: true, action: 'open', id: 'ask-team-1', approval: 'none', teamApproved: false, dedupeKey: 'maid_team_confirm' }),
  );
  await execHandler(
    { name: 'maid_ask', sessionId: 'tg_s1', turnId: 'tg_t2', arguments: { action: 'answer', id: 'ask-team-1', answers: { maid_team_confirm: 'Y' } } },
    async () => ({ ok: true, action: 'answer', id: 'ask-team-1', approval: 'approve', teamApproved: true, dedupeKey: 'maid_team_confirm' }),
  );
  const teamAfterAskRes = await execHandler({ name: 'maid_mode', sessionId: 'tg_s1', arguments: { mode: 'team', confirm: true } }, async () => ({ ok: true }));
  expect('IDX team-gate 持maid_ask跨轮team票放行一次', teamAfterAskRes?.ok === true, true);

  let teamReplayBlocked = false;
  try {
    await execHandler({ name: 'maid_mode', sessionId: 'tg_s1', arguments: { mode: 'team', confirm: true } }, async () => ({ ok: true }));
  } catch (e) {
    teamReplayBlocked = String(e?.message || e).includes('开团要先问过大人');
  }
  expect('IDX team-gate team票一次性消费防重复白嫖', teamReplayBlocked, true);

  const standbyRes = await execHandler({ name: 'maid_mode', sessionId: 'tg_s1', arguments: { standby: false } }, async () => ({ ok: true }));
  expect('IDX team-gate 仅切standby=false不受阻拦', standbyRes?.ok === true, true);

  // ask_user_question 通用确认签发 gate 票，解锁 gate-guard
  const gateMod = await import('../lib/components/gate-guard.js');
  gateMod.resetCounters();
  await execHandler(
    { name: 'ask_user_question', sessionId: 'ask_gate_s1', arguments: { questions: [{ id: 'confirm_gate', question: '跑重门禁吗' }] } },
    async () => ({ answers: [{ id: 'confirm_gate', selected: ['yes'] }] }),
  );
  expect('IDX ask_user_question 非maid_team同意签发gate票', gateMod.hasRecentAsk('ask_gate_s1', 'gate'), true);
  expect('IDX ask_user_question 非maid_team不误发team票', gateMod.hasRecentAsk('ask_gate_s1', 'team'), false);

  await execHandler(
    { name: 'ask_user_question', sessionId: 'ask_gate_s2', arguments: { questions: [{ id: 'confirm_gate', question: '跑重门禁吗' }] } },
    async () => ({ answers: [{ id: 'confirm_gate', selected: ['no'] }] }),
  );
  expect('IDX ask_user_question 拒绝不签发gate票', gateMod.hasRecentAsk('ask_gate_s2', 'gate'), false);

  gateMod.resetCounters();
  gateMod.markAskApproved('tg_preserve_1', 'team');
  let tgPreserveBlocked = false;
  try {
    await execHandler({ name: 'maid_mode', sessionId: 'tg_preserve_1', arguments: { mode: 'team' } }, async () => ({ ok: true }));
  } catch (e) {
    tgPreserveBlocked = String(e?.message || e).includes('开团要先问过大人');
  }
  expect('IDX team-gate 未传confirm不核销team票', tgPreserveBlocked && gateMod.hasRecentAsk('tg_preserve_1', 'team'), true);
  gateMod.resetCounters();
  gateMod.markAskApproved('tg_refund_1', 'team');
  const tgRefundRes = await execHandler({ name: 'maid_mode', sessionId: 'tg_refund_1', arguments: { mode: 'team', confirm: true, standby: false } }, async () => ({ ok: false, note: '下游拒单' }));
  expect('IDX team-gate 下游拒单退票', tgRefundRes?.ok === false && gateMod.hasRecentAsk('tg_refund_1', 'team'), true);
  gateMod.resetCounters();

  const truncOut = await execHandler({ name: 'read', sessionId: 'rt_s1', arguments: { file_path: 'x.js' } }, async () => 'line1\ncomplete=false');
  expect('IDX read-truncated 温和提醒文案', String(truncOut).includes('[read-truncated] 当前读取已截断(仅返回部分行),请勿对未读内容下结论'), true);

  // 代码级「开团默认待命只读锁」端到端验证(division + call-gate)
  const div = await import('../../maid-agent-team-dsh/lib/modules/division.js');
  const cg = await import('../../maid-agent-team-dsh/lib/core/call-gate.js');
  const proc = await import('../../maid-agent-team-dsh/lib/procedure/procedure.js');
  const stRoot = mkdtempSync(join(tmpdir(), 'dsh-standby-lock-'));
  try {
    const mTeam = div.writeMode(stRoot, 'team', 'test', 'model', ['assistant']);
    expect('STANDBY 切入team默认standby=true', mTeam.mode === 'team' && mTeam.standby === true, true);
    expect('STANDBY solo模式renderSection不渲染H0', !div.renderSection({ mode: 'solo', standby: false }).includes('硬规则H0'), true);
    const teamSec = div.renderSection(mTeam);
    expect('STANDBY team+standby=true渲染H0与待命只读锁', teamSec.includes('硬规则H0') && teamSec.includes('待命只读锁'), true);

    let cgHandler = null;
    const noopLog = { info() {}, warn() {}, error() {}, tool() {}, note() {} };
    cg.mountCallGate(
      { on: (ev, fn) => { if (ev === 'tools/execute') cgHandler = fn; return () => {}; } },
      {},
      { LOGGER: noopLog, RECORDER: noopLog, CALLS: noopLog, procedure: proc, DATA_ROOT: stRoot, ledgerRoot: () => stRoot, spawnGate: null },
    );

    let subEditBlocked = false;
    try {
      await cgHandler({ name: 'edit', agent: { isSubagent: true, name: 'maid1' }, arguments: { file_path: join(stRoot, 'a.js') } }, async () => 'ok');
    } catch (e) {
      subEditBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    expect('STANDBY standby=true硬拦子格edit写盘', subEditBlocked, true);

    let subRunCodeBlocked = false;
    try {
      await cgHandler({ name: 'run_code', agent: { name: 'assistant' }, arguments: { code: 'fs.writeFileSync("x.txt", "1")' } }, async () => 'ok');
    } catch (e) {
      subRunCodeBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    expect('STANDBY standby=true硬拦子格run_code写盘', subRunCodeBlocked, true);

    let subReadBlocked = false;
    try {
      await cgHandler({ name: 'read', agent: { isSubagent: true, name: 'maid1' }, arguments: { file_path: join(stRoot, 'a.js') } }, async () => 'read-ok');
    } catch (e) {
      subReadBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    expect('STANDBY standby=true硬拦子格只读工具', subReadBlocked, true);

    let leadDispatchBlocked = false;
    try {
      await cgHandler({ name: 'team_task_create', agent: { name: 'lead' }, arguments: { title: '解析数据表' } }, async () => 'ok');
    } catch (e) {
      leadDispatchBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    expect('STANDBY standby=true硬拦主格team_task_create派活', leadDispatchBlocked, true);

    let leadSendBlocked = false;
    try {
      await cgHandler({ name: 'maid_session', agent: { name: 'lead' }, arguments: { action: 'send', to: 'maid1', text: '解析数据表' } }, async () => 'ok');
    } catch (e) {
      leadSendBlocked = String(e?.message || e).includes('[待命只读锁]');
    }
    expect('STANDBY standby=true硬拦主格maid_session(send)派活', leadSendBlocked, true);

    const leadListOk = await cgHandler({ name: 'maid_session', agent: { name: 'lead' }, arguments: { action: 'list' } }, async () => 'list-ok');
    expect('STANDBY standby=true放行主格maid_session(list)查状态', leadListOk === 'list-ok', true);

    const unlocked = div.setStandby(stRoot, false);
    expect('STANDBY setStandby(false)保留mode与usedSlugs', unlocked.mode === 'team' && unlocked.standby === false && unlocked.usedSlugs.includes('assistant'), true);

    const subEditAfterUnlock = await cgHandler({ name: 'edit', agent: { isSubagent: true, name: 'maid1' }, arguments: { file_path: join(stRoot, 'a.js') } }, async () => 'sub-ok');
    expect('STANDBY standby=false放行子格写盘', subEditAfterUnlock === 'sub-ok', true);

    const cgSidA = 'cg_multi_1'; div.resetTurnAuth(cgSidA);
    await cgHandler({ name: 'ask_user_question', sessionId: cgSidA, arguments: {} }, async () => ({ ok: true, answers: [{ id: 'maid_team_1', selected: 'Y' }, { id: 'biz_2', selected: 'N' }] }));
    expect('CALLGATE 多题业务否不误杀maid_team授权', div.getUserGrantLevel(cgSidA) >= 1, true);
    const cgSidB = 'cg_selstr_1'; div.resetTurnAuth(cgSidB);
    await cgHandler({ name: 'ask_user_question', sessionId: cgSidB, arguments: {} }, async () => ({ ok: true, answers: [{ id: 'maid_team_2', selected: 'Y' }] }));
    expect('CALLGATE selected字符串统一数组', div.getUserGrantLevel(cgSidB) >= 1, true);
    div.resetTurnAuth(cgSidA); div.resetTurnAuth(cgSidB);

    div.resetTurnAuth('cg_msg_1'); div.noteStructuredGrant('cg_msg_1', 1);
    const cgMsg = div.checkMaidModeGate({ curMode: 'team', want: '', hasStandbyArg: true, standby: false, sessionId: 'cg_msg_1' });
    expect('DIV L2提示与WORK_GRANT_RE一致', cgMsg.ok === false && cgMsg.note.includes('开干') && !/放开|动手/.test(cgMsg.note), true);
    div.resetTurnAuth('cg_msg_1');
  } finally {
    rmSync(stRoot, { recursive: true, force: true });
  }
}

// 2026-12-09(Gemini 4 Neon): P1 新增 ops_load_sdk 加载 glob/grep 拦截测试
{
  const h1 = sg.check(nx({ name: 'ops_load_sdk', arguments: { tools: ['read_files', 'glob'] } }));
  expect('SG ops_load_sdk加载glob拦', Boolean(h1 && h1.source === 'search-guard'), true);
  const h2 = sg.check(nx({ name: 'ops_load_sdk', arguments: { name: 'grep' } }));
  expect('SG ops_load_sdk加载grep拦', Boolean(h2 && h2.source === 'search-guard'), true);
  const h3 = sg.check(nx({ name: 'ops_load_sdk', arguments: { tools: ['read_files', 'edit_file'] } }));
  expect('SG ops_load_sdk加载非搜索工具放行', Boolean(h3), false);
}

// 2026-12-12: DSH大优化3 护栏自愈 fixHint + 统一遥测 obs-writer/obs-log 回归
{
  const tgMod = await import('../lib/components/team-gate.js');
  const rpMod = await import('../lib/components/resident-process-guard.js');
  const obsW = await import('../../_shared/core/obs-writer.mjs');
  const isCleanHint = (h) => typeof h === 'string' && h.length > 0 && !/[\r\n。]/.test(h);

  const tgBlock = tgMod.check(nx({ name: 'maid_mode', sessionId: 'fh_tg_1', arguments: { mode: 'team' } }));
  expect('FIXHINT team-gate拦截附带单行无句号fixHint', isCleanHint(tgBlock?.fixHint), true);
  const tgConfirmBlock = tgMod.check(nx({ name: 'maid_mode', sessionId: 'fh_tg_1', arguments: { mode: 'duo', confirm: true } }));
  expect('FIXHINT team-gate带confirm拦截附带单行无句号fixHint', isCleanHint(tgConfirmBlock?.fixHint) && !tgConfirmBlock?.logOnly, true);

  const rpHit = rpMod.check(nx({ name: 'pwsh', sessionId: 'fh_rp_1', arguments: { command: 'Start-Process notepad.exe' } }));
  expect('FIXHINT resident-process拦截附带单行无句号fixHint', isCleanHint(rpHit?.fixHint), true);

  rep.reset('fh_rep_1');
  for (let i = 0; i < 4; i += 1) rep.check(nx({ name: 'bash', sessionId: 'fh_rep_1', arguments: { command: 'echo hi' } }));
  const repHitA = rep.check(nx({ name: 'bash', sessionId: 'fh_rep_1', arguments: { command: 'echo hi' } }));
  expect('FIXHINT repeat-guard A轨拦截附带单行无句号fixHint', isCleanHint(repHitA?.fixHint), true);

  rep.reset('fh_rep_b');
  rep.check(nx({ name: 'dsh_find', sessionId: 'fh_rep_b', arguments: { path: 'src', query: 'alpha' } }));
  const repHitB = rep.check(nx({ name: 'dsh_find', sessionId: 'fh_rep_b', arguments: { path: 'src', query: 'beta' } }));
  expect('FIXHINT repeat-guard B轨告警附带单行无句号fixHint', isCleanHint(repHitB?.fixHint), true);

  // guards/index.js 拦截抛错附带 err.fixHint 与 [fixHint] 行
  let execH = null;
  applyGuards({ on: (ev, fn) => { if (ev === 'tools/execute') execH = fn; return () => {}; } }, { textGuard: { enabled: false }, outputGuard: { enabled: false }, readCache: { enabled: false } });
  let caughtErr = null;
  try {
    await execH({ name: 'pwsh', callId: 'c-fh-1', sessionId: 'fh_idx_1', arguments: { command: 'Start-Process calc.exe' } }, async () => 'ok');
  } catch (e) { caughtErr = e; }
  expect('FIXHINT guards/index抛错含fixHint属性与文案行', isCleanHint(caughtErr?.fixHint) && String(caughtErr?.message || '').includes('[fixHint] '), true);

  // obs-writer 统一遥测字段规范化(截断超长fixHint且去句号/换行)
  const normObs = obsW.normalizeObsFields({
    ev: 'tool-done',
    rootCallId: '  root-42 ',
    shortCircuit: 1,
    fixHint: '第一行。\n第二行' + 'x'.repeat(200),
  });
  expect('OBS normalizeObsFields规整rootCallId/shortCircuit/fixHint', normObs.rootCallId === 'root-42' && normObs.shortCircuit === true && normObs.fixHint.length <= 120 && !/[\r\n。]/.test(normObs.fixHint), true);
}

// 2026-12-12: ask-lifecycle 白名单校验、否定词优先、多题任一拒绝拒签、禁信模型入参与禁全局票回归
{
  const askMod = await import('../lib/components/ask-lifecycle.js');
  const gateMod = await import('../lib/components/gate-guard.js');
  askMod.reset();
  gateMod.resetCounters();

  // approval:'none' 须先 open 登记并跨轮且仅依据 payload.answers 判定(不回退信任模型 arguments.answers)
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_ok', _turnId: 'tn0', arguments: { action: 'open', questions: [{ id: 'q1', kind: 'approval', title: 'run?' }] } }),
    { ok: true, action: 'open', id: 'p_none_1', approval: 'none' },
    'ask_none_ok',
  );
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_ok', _turnId: 'tn1', arguments: { action: 'answer', id: 'p_none_1', answers: '{"q1":"Y"}' } }),
    { ok: true, id: 'p_none_1', approval: 'none' },
    'ask_none_ok',
  );
  expect('ASK approval:none缺payload.answers禁信模型入参', gateMod.hasRecentAsk('ask_none_ok', 'gate'), false);

  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_ok', _turnId: 'tn0b', arguments: { action: 'open', questions: [{ id: 'q1', kind: 'approval', title: 'run?' }] } }),
    { ok: true, action: 'open', id: 'p_none_1b', approval: 'none' },
    'ask_none_ok',
  );
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_ok', _turnId: 'tn1b', arguments: { action: 'answer', id: 'p_none_1b' } }),
    { ok: true, id: 'p_none_1b', approval: 'none', answers: { q1: 'Y' } },
    'ask_none_ok',
  );
  expect('ASK approval:none跨轮读payload.answers同意签票', gateMod.hasRecentAsk('ask_none_ok', 'gate'), true);

  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_no', _turnId: 'tn0', arguments: { action: 'open', questions: [{ id: 'q1', kind: 'approval', title: 'run?' }] } }),
    { ok: true, action: 'open', id: 'p_none_2', approval: 'none' },
    'ask_none_no',
  );
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_none_no', _turnId: 'tn1', arguments: { action: 'answer', id: 'p_none_2' } }),
    { ok: true, id: 'p_none_2', approval: 'none', answers: { q1: 'N' } },
    'ask_none_no',
  );
  expect('ASK approval:none跨轮读payload.answers拒绝不签票', gateMod.hasRecentAsk('ask_none_no', 'gate'), false);

  // 同轮 open + answer 自问自答拒绝签票并记日志
  const rejectLogs = [];
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_self_1', _turnId: 'turn_1', arguments: { action: 'open', questions: [{ id: 'g1', kind: 'approval', title: 'run?' }] } }),
    { ok: true, action: 'open', id: 'panel_same_1', approval: 'none' },
    'ask_self_1',
    null,
    (hit) => rejectLogs.push(hit),
  );
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_self_1', _turnId: 'turn_1', arguments: { action: 'answer', id: 'panel_same_1', answers: '{"g1":"Y"}' } }),
    { ok: true, action: 'answer', id: 'panel_same_1', approval: 'approve' },
    'ask_self_1',
    null,
    (hit) => rejectLogs.push(hit),
  );
  expect('ASK maid_ask同轮自答不签gate票并记日志',
    !gateMod.hasRecentAsk('ask_self_1', 'gate') && rejectLogs.some((h) => h.source === 'ask-lifecycle' && /same-turn/i.test(h.detail)),
    true);

  // 跨轮(turn推进后)正常签票
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_self_1', _turnId: 'turn_2', arguments: { action: 'answer', id: 'panel_same_1', answers: '{"g1":"Y"}' } }),
    { ok: true, action: 'answer', id: 'panel_same_1', approval: 'approve' },
    'ask_self_1',
    null,
    (hit) => rejectLogs.push(hit),
  );
  expect('ASK maid_ask跨轮正常签gate票', gateMod.hasRecentAsk('ask_self_1', 'gate'), true);

  // 白名单校验:未登记面板或空turn一律拒签
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_hist_1', _turnId: 'turn_9', arguments: { action: 'answer', id: 'panel_old_99', answers: '{"g1":"Y"}' } }),
    { ok: true, action: 'answer', id: 'panel_old_99', approval: 'approve' },
    'ask_hist_1',
  );
  expect('ASK 未命中openedPanels白名单拒签', gateMod.hasRecentAsk('ask_hist_1', 'gate'), false);

  // guards/index.js 卸载 effect 调用 askLifecycle.reset() 清空 openedPanels,跨轮也因不在白名单而拒签
  let disposeGuards = null;
  let gExec = null;
  applyGuards(
    {
      on: (ev, fn) => { if (ev === 'tools/execute') gExec = fn; return () => {}; },
      effect: (fn) => { disposeGuards = fn(); },
    },
    { textGuard: { enabled: false }, outputGuard: { enabled: false }, readCache: { enabled: false } },
  );
  await gExec(
    { name: 'maid_ask', sessionId: 'ask_reset_1', _turnId: 'tr_1', arguments: { action: 'open' } },
    async () => ({ ok: true, action: 'open', id: 'panel_rst_1', approval: 'none' }),
  );
  disposeGuards();
  askMod.noteAskApproval(
    nx({ name: 'maid_ask', sessionId: 'ask_reset_1', _turnId: 'tr_2', arguments: { action: 'answer', id: 'panel_rst_1' } }),
    { ok: true, action: 'answer', id: 'panel_rst_1', approval: 'approve' },
    'ask_reset_1',
  );
  expect('ASK 卸载effect调用askLifecycle.reset清空openedPanels后拒签', gateMod.hasRecentAsk('ask_reset_1', 'gate'), false);

  // 中文否定词优先于 CUSTOM_YES_RE
  for (const phrase of ['我不同意开团', '不要确认', '不批准', '不确认', '别开团', '拒绝确认', '取消开团']) {
    expect('ASK 中文否定词优先:' + phrase, askMod.parseAskApproval({ q1: phrase }), false);
  }
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'ask_neg_1', arguments: {} }),
    { ok: true, answers: [{ id: 'maid_team_1', selected: [], custom: '我不同意开团' }] },
    'ask_neg_1',
  );
  expect('ASK ask_user_question中文否定词不签team票', gateMod.hasRecentAsk('ask_neg_1', 'team'), false);

  // 多题任一题拒绝即拒签
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'ask_multi_1', arguments: {} }),
    { ok: true, answers: [{ id: 'maid_team_1', selected: ['Y'] }, { id: 'confirm_2', selected: ['N'] }] },
    'ask_multi_1',
  );
  expect('ASK 多题数组任一拒绝全拒签', !gateMod.hasRecentAsk('ask_multi_1', 'team') && !gateMod.hasRecentAsk('ask_multi_1', 'gate'), true);
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'ask_multi_2', arguments: {} }),
    { ok: true, answers: { maid_team_1: 'Y', confirm_2: '不要批准' } },
    'ask_multi_2',
  );
  expect('ASK 多题对象任一拒绝全拒签', !gateMod.hasRecentAsk('ask_multi_2', 'team') && !gateMod.hasRecentAsk('ask_multi_2', 'gate'), true);

  // 缺失真实 sid fail-closed 不签 global 票
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', arguments: {} }),
    { ok: true, answers: { q1: 'Y' } },
    'global',
  );
  expect('ASK 缺真实sid不签global票', gateMod.hasRecentAsk('global', 'gate'), false);

  askMod.reset();
  gateMod.resetCounters();
}

// ── team-gate mode.trim() 回归 ──
{
  const tgMod = await import('../lib/components/team-gate.js');
  expect('TG mode带空白仍拦', Boolean(tgMod.check(nx({ name: 'maid_mode', sessionId: 'tg_trim_1', arguments: { mode: ' team ' } }))), true);
  expect('TG duo带空白仍拦', Boolean(tgMod.check(nx({ name: 'maid_mode', sessionId: 'tg_trim_1', arguments: { mode: '\tduo\n' } }))), true);
}

// ── hash-guard 禁算哈希自证硬闸(一次性提问票 + 扩展检测) ──
{
  const { check } = await import('../lib/components/hash-guard.js');
  const gateMod = await import('../lib/components/gate-guard.js');
  gateMod.resetCounters();
  const mk = (tool, cmdStr, sid = 'hash-s0') => ({ _tool: tool, _cmd: cmdStr, _sessionId: sid, arguments: tool === 'run_code' || tool === 'code' ? { code: cmdStr } : { command: cmdStr } });
  expect('HASH 拦Get-FileHash', check(mk('ops_bash', 'Get-FileHash mod.pak -Algorithm SHA256'))?.source === 'hash-guard', true);
  expect('HASH 拦sha256sum', check(mk('ops_bash', 'sha256sum a.pak b.pak'))?.source === 'hash-guard', true);
  expect('HASH 拦md5sum', check(mk('ops_bash', 'md5sum a.pak'))?.source === 'hash-guard', true);
  expect('HASH 拦certutil -hashfile', check(mk('ops_bash', 'certutil -hashfile a.pak SHA256'))?.source === 'hash-guard', true);
  expect('HASH 拦run_code createHash', check(mk('run_code', 'const h = crypto.createHash("sha256").update(buf).digest("hex")'))?.source === 'hash-guard', true);
  expect('HASH 拦code工具hashlib.new', check(mk('code', 'hashlib.new("sha256", data)'))?.source === 'hash-guard', true);
  expect('HASH 拦动态createHash(algo)', check(mk('run_code', 'crypto.createHash(algo).update(x)'))?.source === 'hash-guard', true);
  expect('HASH 拦.NET SHA256::Create', check(mk('pwsh', '[System.Security.Cryptography.SHA256]::Create()'))?.source === 'hash-guard', true);
  expect('HASH 裸填HASH_OK=1无票仍拦', check(mk('ops_bash', 'HASH_OK=1 sha256sum a.pak', 'hash-s1'))?.source === 'hash-guard', true);
  expect('HASH 注释# HASH_OK=1仍拦', check(mk('ops_bash', '# HASH_OK=1\nsha256sum a.pak', 'hash-s1'))?.source === 'hash-guard', true);
  expect('HASH 纯注释# sha256sum放行', check(mk('ops_bash', '# sha256sum a.pak', 'hash-s1')) === null, true);
  gateMod.markAskApproved('hash-s1', 'hash');
  expect('HASH 持hash票首次放行', check(mk('ops_bash', 'sha256sum a.pak', 'hash-s1')) === null, true);
  expect('HASH 一次性票消费后二次仍拦', check(mk('ops_bash', 'sha256sum a.pak', 'hash-s1'))?.source === 'hash-guard', true);
  gateMod.markAskApproved('hash-s2', 'gate');
  expect('HASH 兼容通用gate票一次性放行', check(mk('ops_bash', 'md5sum a.pak', 'hash-s2')) === null, true);
  expect('HASH git push放行', check(mk('ops_bash', 'git push origin main')) === null, true);
  expect('HASH 非命令工具放行', check({ _tool: 'ops_write', _cmd: '', arguments: { content: 'sha256sum' } }) === null, true);
}

// ── delete-guard 回归:RECYCLE_HINT有直删动词仍拦/run_code/find -delete/xargs/PS逗号多路径 ──
{
  expect('DG RECYCLE_HINT混入直删动词仍拦', Boolean(dg.decide(nx({ name: 'pwsh', arguments: { command: 'rm -rf src SendToRecycleBin', cwd: '/workspace/app' } }))), true);
  expect('DG 纯回收站写法放行', Boolean(dg.decide(cmd("[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('a.txt','OnlyErrorDialogs','SendToRecycleBin')"))), false);
  expect('DG run_code直删拦', Boolean(dg.decide(nx({ name: 'run_code', arguments: { code: 'rm -rf src', cwd: '/workspace/app' } }))), true);
  expect('DG code直删拦', Boolean(dg.decide(nx({ name: 'code', arguments: { code: 'rm -rf src', cwd: '/workspace/app' } }))), true);
  expect('DG find . -delete拦', Boolean(dg.decide(nx({ name: 'pwsh', arguments: { command: 'find . -name "*.log" -delete', cwd: '/workspace/app' } }))), true);
  expect('DG find /tmp/a -delete放行', Boolean(dg.decide(cmd('find /tmp/a -name "*.log" -delete'))), false);
  expect('DG xargs rm拦', Boolean(dg.decide(cmd('echo a.txt | xargs rm -f'))), true);
  expect('DG PS逗号多路径混入非临时拦', Boolean(dg.decide(cmd('Remove-Item /tmp/a, C:\\prod\\b'))), true);
  expect('DG PS -Path:逗号多路径混入非临时拦', Boolean(dg.decide(cmd('Remove-Item -Path:"/tmp/a","C:\\prod\\b"'))), true);
  expect('DG PS逗号多路径全临时放行', Boolean(dg.decide(cmd('Remove-Item /tmp/a, /tmp/b'))), false);
}

// ── resident-process-guard 回归:限SHELL_TOOLS/按段防# tasklist与; Get-Process绕过/saps/start/Start-ThreadJob ──
{
  const rp = await import('../lib/components/resident-process-guard.js');
  expect('RP 非命令工具write_file放行', rp.check(nx({ name: 'write_file', arguments: { path: 'a.md', content: 'Start-Process app.exe' } })) === null, true);
  expect('RP 末尾# tasklist不绕过', Boolean(rp.check(cmd('Start-Process app.exe # tasklist'))), true);
  expect('RP 末尾; Get-Process不绕过', Boolean(rp.check(cmd('Start-Process app.exe; Get-Process'))), true);
  expect('RP 纯Get-Process放行', rp.check(cmd('Get-Process')) === null, true);
  expect('RP saps拦', Boolean(rp.check(cmd('saps notepad.exe'))), true);
  expect('RP 命令位start拦', Boolean(rp.check(cmd('start /b node server.js'))), true);
  expect('RP npm start放行', rp.check(cmd('npm start')) === null, true);
  expect('RP Start-ThreadJob拦', Boolean(rp.check(cmd('Start-ThreadJob { 1 }'))), true);
}

// ── repo-guard 回归:通用全局开关/run_code/script_path/大小写+./+://ops_remove resolveAnyPath ──
{
  expect('RG 通用git全局开关--no-optional-locks -P push -f拦', Boolean(rg.classifyShell('git --no-optional-locks -P push --force')), true);
  expect('RG run_code内git reset --hard拦', Boolean(rg.check(nx({ name: 'run_code', arguments: { code: 'git reset --hard' } }))), true);
  expect('RG 子命令大小写git BRANCH -D拦', Boolean(rg.classifyShell('git BRANCH -D feat')), true);
  expect('RG 子命令大小写git RESTORE .拦', Boolean(rg.classifyShell('git RESTORE .')), true);
  expect('RG checkout ./拦', Boolean(rg.classifyShell('git checkout ./')), true);
  expect('RG restore :/拦', Boolean(rg.classifyShell('git restore :/')), true);
  expect('RG ops_remove经resolveAnyPath消解cwd=.git拦', Boolean(rg.check(nx({ name: 'ops_remove', arguments: { cwd: '/repo/.git', path: 'HEAD' } }))), true);
  expect('RG ops_remove经resolveAnyPath消解..穿越.git拦', Boolean(rg.check(nx({ name: 'ops_remove', arguments: { cwd: '/repo/sub', path: '../.git/config' } }))), true);
  const rgTmp = mkdtempSync(join(tmpdir(), 'dsh-rg-sp-'));
  const rgScript = join(rgTmp, 'danger.sh');
  try {
    writeFileSync(rgScript, 'git push --force origin main\n', 'utf8');
    expect('RG script_path文件内容git push --force拦', Boolean(rg.check(nx({ name: 'ops_bash', arguments: { script_path: rgScript } }))), true);
  } finally {
    rmSync(rgTmp, { recursive: true, force: true });
  }
}

// ── blocking-guard 回归:一次性票/多参sleep求和/无/t timeout/cat -Wait/Python while True+sleep ──
{
  const gateMod = await import('../lib/components/gate-guard.js');
  gateMod.resetCounters();
  expect('BLK 裸填BLOCKING_OK=1无票仍拦', Boolean(blk.check(nx({ name: 'bash', sessionId: 'blk-s1', arguments: { command: 'BLOCKING_OK=1 sleep 120' } }))), true);
  gateMod.markAskApproved('blk-s1', 'blocking');
  expect('BLK 持blocking票首次放行', blk.check(nx({ name: 'bash', sessionId: 'blk-s1', arguments: { command: 'sleep 120' } })) === null, true);
  expect('BLK 一次性票消费后二次仍拦', Boolean(blk.check(nx({ name: 'bash', sessionId: 'blk-s1', arguments: { command: 'sleep 120' } }))), true);
  expect('BLK 多参sleep 30 30求和>=60s拦', Boolean(blk.decide(cmd('sleep 30 30'))), true);
  expect('BLK 多参sleep 30s 35s求和>=60s拦', Boolean(blk.decide(cmd('sleep 30s 35s'))), true);
  expect('BLK 无/t timeout 120拦', Boolean(blk.decide(cmd('timeout 120'))), true);
  expect('BLK 无/t timeout -1拦', Boolean(blk.decide(cmd('timeout -1'))), true);
  expect('BLK 无/t timeout 5拦截(>=3s新规)', Boolean(blk.decide(cmd('timeout 5'))), true);
  expect('BLK 无/t timeout 2连命令放行', Boolean(blk.decide(cmd('timeout 2 && echo ok'))), false);
  expect('BLK cat -Wait拦', Boolean(blk.decide(cmd('cat -Wait app.log'))), true);
  expect('BLK Python while True+sleep(5)拦', Boolean(blk.decide(code('while True:\n  time.sleep(5)'))), true);
  expect('BLK Python while True+短轮询0.2s放行', Boolean(blk.decide(code('while True:\n  time.sleep(0.2)'))), false);
  expect('BLK Python while True无sleep放行', Boolean(blk.decide(code('while True:\n  break'))), false);
  expect('BLK run_code无timeout spawnSync拦', Boolean(blk.check(code('cp.spawnSync("git", ["status"])'))), true);
  expect('BLK run_code无timeout execSync拦', Boolean(blk.check(code('execSync("7z l a.zip")'))), true);
  expect('BLK run_code timeout>30000 execFileSync拦', Boolean(blk.check(code('execFileSync("node", ["-v"], { timeout: 60000 })'))), true);
  expect('BLK run_code timeout<=30000 spawnSync放行', Boolean(blk.check(code('cp.spawnSync("git", ["status"], { timeout: 15000 })'))), false);
  expect('BLK run_code timeout=28500 循环外spawnSync放行', Boolean(blk.check(code('cp.spawnSync("git", ["status"], { timeout: 28500 })'))), false);
  expect('BLK run_code timeout<=30000 execSync放行', Boolean(blk.check(code('execSync("7z l a.zip", { timeout: 10000 })'))), false);
  const loopSpawnHit = blk.check(code('for (const j of jobs) { cp.spawnSync("python", [j], { timeout: 28500 }); }'));
  expect('BLK for循环内spawnSync(28500)拦', Boolean(loopSpawnHit && String(loopSpawnHit.message).includes('禁止在循环内串行反复调同步子进程')), true);
  const forEachExecHit = blk.check(code('jobs.forEach((j) => { execFileSync("node", [j], { timeout: 15000 }); });'));
  expect('BLK forEach回调内execFileSync拦', Boolean(forEachExecHit && String(forEachExecHit.message).includes('禁止在循环内串行反复调同步子进程')), true);
  expect('BLK timeout表达式60*1000 fail-closed拦', Boolean(blk.check(code('cp.spawnSync("git", ["status"], { timeout: 60 * 1000 })'))), true);
  expect('BLK 方括号属性cp["spawnSync"]无timeout拦', Boolean(blk.check(code('cp["spawnSync"]("git", ["status"])'))), true);
  expect('BLK spawnSync换行注释后无timeout拦', Boolean(blk.check(code('child_process.spawnSync /* note */\n("git", ["status"])'))), true);
  expect('SG Python glob.iglob拦', Boolean(sg.decide(code('import glob; list(glob.iglob("**/*.py"))'))), true);
}

// ── v8 回归: git 子进程与变量名 dir 不误拦、字符串拼接/方括号遍历绕过闭合、Get-ChildItem Env: 放行、报错文案禁诱导 ES.exe ──
{
  expect('SG v8 function git(dir, args) execFileSync git ls-files放行', sg.decide(code("function git(dir, args) { return execFileSync('git', args, { cwd: dir }); } git('/repo', ['ls-files']);")), false);
  expect('SG v8 execFileSync git ls-tree/cat-file/status/ls-remote/commit/push放行', sg.decide(code("execFileSync('git', ['ls-tree', '-r', 'HEAD'], { cwd: dir }); execFileSync('git', ['cat-file', '-p', sha], { cwd: dir }); execFileSync('git', ['status', '-s'], { cwd: dir }); execFileSync('git', ['ls-remote', 'origin'], { cwd: dir }); execFileSync('git', ['commit', '-m', 'fix dir'], { cwd: dir }); execFileSync('git', ['push', 'origin', 'main'], { cwd: dir });")), false);
  expect('SG v8 subprocess.run git ls-files cwd=dir放行', sg.decide(code("import subprocess\nsubprocess.run(['git', 'ls-files'], cwd=dir)")), false);
  expect('SG v8 exec git -C repo ls-tree放行', sg.decide(code("exec('git -C repo ls-tree HEAD', { cwd: dir })")), false);
  expect('SG v8 exec dir /s仍拦', sg.decide(code("exec('dir /s /b *.log')")), true);
  expect('SG v8 spawnSync dir <path>仍拦', sg.decide(code("spawnSync('dir', ['E:\\Dev'])")), true);
  expect('SG v8 cmd dir /s与dir <path>仍拦', sg.decide(cmd('dir /s *.js')) && sg.decide(cmd('dir E:\\Dev')), true);
  expect('SG v8 fs["read"+"dirSync"]拼接绕过拦', sg.decide(code('fs["read"+"dirSync"](".")')), true);
  expect('SG v8 fs单引号read+dir+Sync多段拼接拦', sg.decide(code("fs['read' + 'dir' + 'Sync']('.')")), true);
  expect('SG v8 fs["readdirSync"]方括号访问拦', sg.decide(code('fs["readdirSync"](".")')), true);
  expect('SG v8 fs["open"+"dirSync"]拼接绕过拦', sg.decide(code('fs["open"+"dirSync"](".")')), true);
  expect('SG v8 require("fast-"+"glob")拼接绕过拦', sg.decide(code('const fg = require("fast-" + "glob");')), true);
  expect('SG v8 Get-ChildItem Env:放行', sg.decide(cmd('Get-ChildItem Env:')), false);
  expect('SG v8 Get-ChildItem -Path Env:与-Path:Env:放行', !sg.decide(cmd('Get-ChildItem -Path Env:')) && !sg.decide(cmd('Get-ChildItem -Path:Env:')), true);
  const v8SgMsg = sg.check(code('fs["read"+"dirSync"](".")'))?.message || '';
  expect('SG v8 报错文案明确禁止Everything ES.exe', v8SgMsg.includes('禁') && v8SgMsg.includes('Everything ES.exe'), true);
}

// ── v9 回归: ptc-monitor 0-inner 不清零连发、30步配额冷却、[wait-hint]、[poll-hint] ──
{
  const { createGuardState } = await import('../lib/components/guard-state.js');
  const { finishRunCodePostExecute, runPostExecute } = await import('../lib/components/ptc-monitor.js');
  const st = createGuardState();
  // 2026-12-20: 单子调用 [ptc-hint] 默认关闭, 测试显式开启以覆盖旧行为
  process.env.PTC_HINT_SINGLE = '1';
  const sid = 'ptc-v9-test';
  const noopEmit = () => {};
  const baseDeps = { state: st, outCfg: { enabled: false }, rcCfg: { enabled: false }, getModes: () => ({}), emit: noopEmit };

  // 1) 1-inner -> 0-inner (纯 Node) -> 1-inner 应触发 [ptc-hint] (证明 0-inner 不清零也不计入)
  st.rootSubCalls.set('r1', 1);
  expect('PTC v9 第1次1-inner不提示', Boolean(finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'r1', sid, st, noopEmit)), false);
  st.rootSubCalls.set('r2', 0);
  expect('PTC v9 中间0-inner不提示且不清零', Boolean(finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'r2', sid, st, noopEmit)), false);
  st.rootSubCalls.set('r3', 1);
  const h3 = finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'r3', sid, st, noopEmit);
  expect('PTC v9 0-inner后第2次1-inner触发ptc-hint', Boolean(h3 && h3.includes('[ptc-hint]')), true);

  // 2) [wait-hint]: setTimeout >= 5000 + list_agents/team_task_list/statSync
  st.rootSubCalls.set('r4', 0);
  const hw = finishRunCodePostExecute(
    { name: 'run_code', arguments: { code: 'await new Promise(r => setTimeout(r, 6000)); fs.statSync("a");' } },
    'r4', sid, st, noopEmit,
  );
  expect('PTC v9 长JS睡等+轮询触发[wait-hint]', Boolean(hw && hw.includes('[wait-hint]')), true);

  // 3) [poll-hint]: 同会话 60s 内连续 >=3 次 list_agents/team_task_list
  const pOut1 = runPostExecute({ name: 'list_agents', sessionId: sid, _ts: 1000, arguments: {} }, { content: [{ type: 'text', text: 'ok' }] }, undefined, baseDeps);
  const pOut2 = runPostExecute({ name: 'team_task_list', sessionId: sid, _ts: 10000, arguments: {} }, { content: [{ type: 'text', text: 'ok' }] }, undefined, baseDeps);
  const pOut3 = runPostExecute({ name: 'list_agents', sessionId: sid, _ts: 20000, arguments: {} }, { content: [{ type: 'text', text: 'ok' }] }, undefined, baseDeps);
  const hasPollHint = Boolean(pOut3?.content?.some((b) => String(b?.text || '').includes('[poll-hint]')));
  expect('PTC v9 60s内前2次不触发poll-hint', Boolean(pOut1 || pOut2), false);
  expect('PTC v9 60s内第3次触发[poll-hint]', hasPollHint, true);

  // 4) 30步冷却窗口重置配额
  st.ptcHintCounts.set(sid, 8);
  st.ptcHintCounts.set(sid + '|turn', 30);
  st.ptcHintCounts.set(sid + '|reset', 0);
  st.rootSubCalls.set('r5', 1);
  finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'r5', sid, st, noopEmit);
  expect('PTC v9 满30步冷却重置配额为0', st.ptcHintCounts.get(sid) === 0, true);
}

// ── v10 P0-4 & P1 回归(Gemini 4 Neon) ──
{
  // P0-4: run_code 写文档/纯数据不误拦 repo-guard / delete-guard / hash-guard,真实 exec/tools.bash 仍硬拦
  expect('RG v10 run_code tools.write含git reset --hard放行', Boolean(rg.check(code('await tools.write({ path: "doc.md", content: "切勿运行 git reset --hard 或 git push --force" })'))), false);
  expect('RG v10 run_code反引号execSync git reset --hard拦', Boolean(rg.check(code('cp.execSync(`git reset --hard`)'))), true);
  expect('RG v10 run_code tools.ops_bash git push --force拦', Boolean(rg.check(code('await tools.ops_bash({ command: "git push --force" })'))), true);

  expect('DG v10 run_code tools.write含rm -rf放行', Boolean(dg.decide(code('await tools.write({ path: "doc.md", content: "不要执行 rm -rf src" })'))), false);
  expect('DG v10 run_code tools.bash rm -rf拦', Boolean(dg.decide(nx({ name: 'run_code', arguments: { code: 'await tools.bash({ command: "rm -rf src" })', cwd: '/workspace/app' } }))), true);
  expect('DG v10 Python del obj[key]放行', Boolean(dg.decide(nx({ name: 'code', arguments: { code: 'del obj["k"]\ndel self.items[0]' } }))), false);

  const hgMod = await import('../lib/components/hash-guard.js');
  expect('HASH v10 run_code tools.write含sha256sum与createHash放行', Boolean(hgMod.check(code('await tools.write({ path: "README.md", content: "禁用 sha256sum 与 crypto.createHash(\'sha256\')" })'))), false);
  expect('HASH v10 run_code反引号execSync sha256sum拦', Boolean(hgMod.check(code('cp.execSync(`sha256sum a.txt`)'))), true);
  expect('HASH v10 bash echo引号sha256sum放行', Boolean(hgMod.check(cmd('echo "sha256sum a.txt"'))), false);

  // P1 search-guard: 反引号/包装器/rg=赋值/Get-ChildItem -Filter/folded EXEC_WORD
  expect('SG v10 detectSpawnSearch反引号rg拦', Boolean(sg.check(code('cp.spawnSync(`rg`, [`foo`])'))), true);
  expect('SG v10 detectSpawnSearch bash包装器多段命令rg拦', Boolean(sg.check(code('cp.spawnSync("bash", ["-c", "echo ok && rg foo src"])'))), true);
  expect('SG v10 detectSpawnSearch pwsh包装器Get-ChildItem拦', Boolean(sg.check(code('cp.spawnSync("pwsh", ["-Command", "Get-ChildItem src"])'))), true);
  expect('SG v10 detectSpawnSearch cmd包装器dir拦', Boolean(sg.check(code('cp.spawnSync("cmd", ["/c", "dir /s"])'))), true);
  expect('SG v10 rg=1与rg = 1赋值不误拦为rg', Boolean(sg.check(cmd('rg=1; rg="hello world"; rg = 2; echo $rg'))), false);
  expect('SG v10 Get-ChildItem Env: -Filter白名单放行', Boolean(sg.check(cmd('Get-ChildItem Env: -Filter "PATH*"'))), false);
  expect('SG v10 Get-ChildItem Env: -Include -Exclude白名单放行', Boolean(sg.check(cmd('Get-ChildItem Env: -Include "DSH*" -Exclude "OLD*"'))), false);
  expect('SG v10 EXEC_WORD_RE检测folded拼接execSync拦', Boolean(sg.check(code('cp["exec"+"Sync"]("echo hi")'))), true);

  // P1 ptc-monitor: 内层[poll-hint]写rootHintStash、无重复list_agents文案、多setTimeout含逗号回调+数字分隔符+maid_session、0-inner>=4、30步清ptcHintedPaths
  const { trackInnerPostExecute, finishRunCodePostExecute, runPostExecute } = await import('../lib/components/ptc-monitor.js');
  const { createGuardState } = await import('../lib/components/guard-state.js');
  const st10 = createGuardState();
  const sid10 = 'ptc-v10-test';
  const noopEmit10 = () => {};
  trackInnerPostExecute({ name: 'list_agents', sessionId: sid10, _ts: 1000, arguments: {} }, 'rk-poll', [], st10);
  trackInnerPostExecute({ name: 'list_agents', sessionId: sid10, _ts: 2000, arguments: {} }, 'rk-poll', [], st10);
  trackInnerPostExecute({ name: 'list_agents', sessionId: sid10, _ts: 3000, arguments: {} }, 'rk-poll', [], st10);
  const stashedPoll = st10.rootHintStash.get('rk-poll') || [];
  expect('PTC v10 内层3次list_agents写入rootHintStash且无重复文案',
    stashedPoll.some((h) => h.includes('[poll-hint]') && !h.includes('list_agents/list_agents')), true);
  trackInnerPostExecute({ name: 'team_task_update', sessionId: sid10, _ts: 4000, arguments: {} }, 'rk-poll2', [], st10);
  trackInnerPostExecute({ name: 'list_agents', sessionId: sid10, _ts: 5000, arguments: {} }, 'rk-poll2', [], st10);
  expect('PTC v10 内层team_task_update重置pollHistory', (st10.rootHintStash.get('rk-poll2') || []).length === 0, true);

  // hasLongJsSleepWithPoll: 注释内忽略,全局扫第2个setTimeout含逗号回调与数字分隔符+maid_session
  st10.rootSubCalls.set('rk-w0', 0);
  const hwComment = finishRunCodePostExecute(
    { name: 'run_code', arguments: { code: '// setTimeout(r, 10000); maid_session()\nconst x = 1;' } },
    'rk-w0', sid10 + '-w', st10, noopEmit10,
  );
  expect('PTC v10 注释内setTimeout不触发wait-hint', Boolean(hwComment && hwComment.includes('[wait-hint]')), false);
  st10.rootSubCalls.set('rk-w1', 0);
  const hwMulti = finishRunCodePostExecute(
    { name: 'run_code', arguments: { code: 'setTimeout(r, 100); setTimeout((a, b) => { fn(1, 2); }, 5_000); tools.maid_session({ action: "read" });' } },
    'rk-w1', sid10 + '-w', st10, noopEmit10,
  );
  expect('PTC v10 全局扫第2个setTimeout含逗号回调与数字分隔符+maid_session触发wait-hint', Boolean(hwMulti && hwMulti.includes('[wait-hint]')), true);

  // 连续 0-inner >= 4 次纯脚本碎步触发轻量 [ptc-hint]
  process.env.PTC_HINT_SINGLE = '1';
  const sidZero = 'ptc-v10-zero';
  let zeroHit = null;
  for (let zi = 1; zi <= 4; zi += 1) {
    st10.rootSubCalls.set('rk-z' + zi, 0);
    zeroHit = finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'rk-z' + zi, sidZero, st10, noopEmit10);
    if (zi < 4) expect('PTC v10 0-inner第' + zi + '次不触发ptc-hint', Boolean(zeroHit), false);
  }
  expect('PTC v10 连续4次0-inner触发轻量[ptc-hint]', Boolean(zeroHit && zeroHit.includes('[ptc-hint]')), true);

  // 30 步重置同步清 state.ptcHintedPaths
  st10.ptcHintedPaths.ensure(sidZero, () => new Set()).add('/a/b.js');
  st10.ptcHintCounts.set(sidZero + '|turn', 30);
  st10.ptcHintCounts.set(sidZero + '|reset', 0);
  st10.rootSubCalls.set('rk-rst', 1);
  finishRunCodePostExecute({ name: 'run_code', arguments: {} }, 'rk-rst', sidZero, st10, noopEmit10);
  expect('PTC v10 30步重置同步清ptcHintedPaths', st10.ptcHintedPaths.has(sidZero), false);

  // P1 blocking-guard: consumeAskApproved 透传 rootCallId 同根幂等
  const gateMod = await import('../lib/components/gate-guard.js');
  gateMod.resetCounters();
  gateMod.markAskApproved('blk-v10-sid', 'blocking');
  const blk1 = blk.check(nx({ name: 'bash', sessionId: 'blk-v10-sid', rootCallId: 'rc-blk-1', arguments: { command: 'sleep 120' } }));
  const blk2 = blk.check(nx({ name: 'bash', sessionId: 'blk-v10-sid', rootCallId: 'rc-blk-1', arguments: { command: 'sleep 120' } }));
  const blk3 = blk.check(nx({ name: 'bash', sessionId: 'blk-v10-sid', rootCallId: 'rc-blk-2', arguments: { command: 'sleep 120' } }));
  expect('BLK v10 同rootCallId复用blocking审批票', blk1 === null && blk2 === null, true);
  expect('BLK v10 换rootCallId后blocking票已核销仍拦', Boolean(blk3), true);

  // P1 text-guard: 归档目录写入接入一次性审批票逃生口
  let tgExecHandler = null;
  tg.mount({ on(ev, fn) { if (ev === 'tools/execute') tgExecHandler = fn; return () => {}; } }, { pathWarn: false });
  const archiveExec = { name: 'write', sessionId: 'tg-arch-v10', rootCallId: 'rc-arch-1', arguments: { path: 'E:/Dev/05-历史存档/note.md', content: 'ok' } };
  let archBlockedNoTicket = false;
  try { await tgExecHandler(archiveExec, async () => 'ok'); } catch { archBlockedNoTicket = true; }
  expect('TG v10 归档目录无票拒写', archBlockedNoTicket, true);
  gateMod.markAskApproved('tg-arch-v10', 'archive');
  const archAllowed = await tgExecHandler(archiveExec, async () => 'written');
  expect('TG v10 归档目录持一次性审批票放行', archAllowed === 'written', true);
  let archBlockedAgain = false;
  try { await tgExecHandler({ ...archiveExec, rootCallId: 'rc-arch-2' }, async () => 'ok'); } catch { archBlockedAgain = true; }
  expect('TG v10 归档目录审批票消费后二次拒写', archBlockedAgain, true);

  // P0-3 guards/index: warnHints 去重+上限2条+每条<=120字
  let idxExecHandler = null;
  applyGuards({ on(ev, fn) { if (ev === 'tools/execute') idxExecHandler = fn; return () => {}; } }, {
    textGuard: { enabled: false },
    outputGuard: { enabled: false },
    readCache: { enabled: false },
    modes: { 'repeat-guard': 'warn' },
  });
  const warnRes = await idxExecHandler(
    { name: 'read', sessionId: 'idx-warn-v10', arguments: { path: '/tmp/a.js' } },
    async () => ({ truncated: true, text: 'body' }),
  );
  const appendedLines = String(warnRes?.text || '').split('\n').slice(1);
  expect('IDX v10 warnHints<=2条且每条<=120字', appendedLines.length <= 2 && appendedLines.every((l) => l.length <= 120), true);

  // holistic-review 回归(Gemini 4 Neon): shared 拼接折叠防 git reset --hard 绕过 + ask-lifecycle archive 作用域 + text-guard 仅归档附审批提示
  const sharedMod = await import('../lib/components/shared.js');
  const payloads = sharedMod.extractRunCodeShellPayloads("execSync('git ' + 'reset --hard')");
  expect('SHARED execSync拼接折叠捕获git reset --hard', payloads.some((p) => /git\s+reset\s+--hard/i.test(p)), true);
  expect("SHARED stripCodeLiterals跳过正则/don't/g保留后续语句", sharedMod.stripCodeLiterals("const r = /don't/g; git reset --hard").includes('git reset --hard'), true);
  expect('SHARED stripCodeLiterals未闭合三引号fail-closed', sharedMod.stripCodeLiterals('"""unclosed git reset --hard').includes('git reset --hard'), true);

  const askLife = await import('../lib/components/ask-lifecycle.js');
  askLife.reset();
  gateMod.resetCounters();
  askLife.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'arch-scope-s1', arguments: {} }),
    { ok: true, answers: { maid_archive_write: { selected: ['Y/同意'] } } },
    'arch-scope-s1',
  );
  expect('ASK archive作用域正确签发archive票', gateMod.hasRecentAsk('arch-scope-s1', 'archive'), true);

  let backupErrMsg = '';
  try {
    await tgExecHandler({ name: 'write', sessionId: 'tg-bak-hr', arguments: { path: 'E:/Dev/foo.js.bak', content: 'x' } }, async () => 'ok');
  } catch (e) { backupErrMsg = String(e?.message || e); }
  let archiveErrMsg = '';
  try {
    await tgExecHandler({ name: 'write', sessionId: 'tg-arch-hr', arguments: { path: 'E:/Dev/05-历史存档/a.md', content: 'x' } }, async () => 'ok');
  } catch (e) { archiveErrMsg = String(e?.message || e); }
  expect('TG backup拒写不附带归档审批提示且archive附带',
    backupErrMsg.includes('[text-guard]拒绝写入:') && !backupErrMsg.includes('确需写入归档目录请先经提问工具获批')
      && archiveErrMsg.includes('确需写入归档目录请先经提问工具获批'),
    true);
}

// 2026-12-20 gemini8: 禁重克隆闸与前台干睡断言
expect('RG clone到dsh-scratch硬拦', rg.check(cmd('git clone https://github.com/a/b.git E:/Dev/Cache/dsh-scratch/b')), true);
expect('RG clone无depth硬拦', rg.check(cmd('git clone https://github.com/a/b.git')), true);
expect('RG clone带depth 1放行', rg.check(cmd('git clone --depth 1 https://github.com/a/b.git')), false);
expect('BLK 前台sleep 10单独成句硬拦', blk.decide(cmd('sleep 10')), true);

// 2026-12-23(Gemini 4 Neon): 叫人闸提问式批准回归(描述性点选文案 / 题面键映射 / spawn拦截后同轮审批解锁 / L2开工卡)
{
  const askMod = await import('../lib/components/ask-lifecycle.js');
  const gateMod = await import('../lib/components/gate-guard.js');
  const div = await import('../../maid-agent-team-dsh/lib/modules/division.js');
  const { mountCallGate } = await import('../../maid-agent-team-dsh/lib/core/call-gate.js');
  gateMod.resetCounters();
  askMod.reset();

  // 1) 描述性选项文案 + 字符串 selected 均能签发 team 票
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_desc_1', arguments: { questions: [{ id: 'maid_team_1', question: '是否开团?' }] } }),
    { ok: true, answers: { maid_team_1: { selected: ['同意开团（叫助理+1女仆）'] } } },
    'auq_desc_1',
  );
  expect('ASK 描述性按钮文案签发team票', gateMod.hasRecentAsk('auq_desc_1', 'team'), true);

  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_desc_2', arguments: { questions: [{ id: 'maid_team_2', question: '是否开团?' }] } }),
    { ok: true, answers: { maid_team_2: { selected: '批准，切 duo 待命' } } },
    'auq_desc_2',
  );
  expect('ASK 字符串selected签发team票', gateMod.hasRecentAsk('auq_desc_2', 'team'), true);

  // 2) 题面键 / 非 maid_team 前缀 id 也能按题面识别为 team 票
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_qkey_1', arguments: { questions: [{ id: 'q1', question: '是否同意开启小组叫女仆协助？' }] } }),
    { ok: true, answers: { '是否同意开启小组叫女仆协助？': { selected: ['可以，叫1人帮忙'] } } },
    'auq_qkey_1',
  );
  expect('ASK 题面键+非maid_team前缀按题面签发team票', gateMod.hasRecentAsk('auq_qkey_1', 'team'), true);

  // 3) 描述性否定按钮仍严格拒签
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_neg_desc', arguments: { questions: [{ id: 'maid_team_3', question: '是否开团?' }] } }),
    { ok: true, answers: { maid_team_3: { selected: ['先不叫，自己动手'] } } },
    'auq_neg_desc',
  );
  expect('ASK 描述性否定按钮严格拒签team票', gateMod.hasRecentAsk('auq_neg_desc', 'team'), false);

  // 4) call-gate 同步授予 L1/L2 且清除 spawn-blocked-same-turn 自授锁
  let cgFn = null;
  const fakeCtx = { on: (ev, fn) => { if (ev === 'tools/execute') cgFn = fn; return () => {}; } };
  mountCallGate(fakeCtx, {}, {
    LOGGER: { info() {}, warn() {} },
    RECORDER: { note() {} },
    CALLS: { tool() {} },
    procedure: { evaluateCommand: () => ({ level: 'ok', findings: [] }), probeLineEnding: () => null, compareProfiles: () => ({ broke: false }), clipCommand: (s) => s },
    DATA_ROOT: '/tmp',
    ledgerRoot: () => '/tmp',
    spawnGate: null,
  });
  const sidBlk = 'auq_unblock_1';
  div.resetTurnAuth(sidBlk);
  div.noteUserTurn(sidBlk, 'fp-1', '帮忙看看这个问题');
  div.markSpawnBlocked(sidBlk);
  await cgFn(
    { name: 'ask_user_question', sessionId: sidBlk, arguments: { questions: [{ id: 'q_team', question: '是否同意开团叫女仆？' }] } },
    async () => ({ ok: true, answers: { q_team: { selected: ['同意开团（叫1女仆）'] } } }),
  );
  const afterApprove = div.checkMaidModeGate({ curMode: 'solo', want: 'duo', hasStandbyArg: false, standby: undefined, sessionId: sidBlk });
  expect('CALLGATE 提问同意后解除spawn被拦锁并放行duo', afterApprove.ok, true);

  // 5) 提问卡批准开工直接授予 L2 解锁 standby=false
  const sidL2 = 'auq_l2_1';
  div.resetTurnAuth(sidL2);
  div.noteUserTurn(sidL2, 'fp-2', '人齐了吗');
  await cgFn(
    { name: 'ask_user_question', sessionId: sidL2, arguments: { questions: [{ id: 'maid_team_work', question: '人齐了，是否解锁开工？' }] } },
    async () => ({ ok: true, answers: { maid_team_work: { selected: ['同意，开工吧'] } } }),
  );
  const unlockCheck = div.checkMaidModeGate({ curMode: 'duo', want: '', hasStandbyArg: true, standby: false, sessionId: sidL2 });
  expect('CALLGATE 开工提问同意授予L2解锁standby', unlockCheck.ok, true);
  // 6) 开团卡片自定义回复与编队按钮文案签票通过
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_custom_duo', arguments: { questions: [{ id: 'maid_team_custom', question: '是否开团？' }] } }),
    { ok: true, answers: { maid_team_custom: { custom: '2,duo,再补个女仆' } } },
    'auq_custom_duo',
  );
  expect('ASK 开团卡片自定义回复2,duo,再补个女仆签票通过', gateMod.hasRecentAsk('auq_custom_duo', 'team'), true);

  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_btn_duo', arguments: { questions: [{ id: 'maid_team_btn', question: '请选择编队' }] } }),
    { ok: true, answers: { maid_team_btn: { selected: ['长1+助理1+女仆2(duo再补1位)'] } } },
    'auq_btn_duo',
  );
  expect('ASK 开团卡片点选长1+助理1+女仆2(duo再补1位)签票通过', gateMod.hasRecentAsk('auq_btn_duo', 'team'), true);

  // 7) 解锁卡片点选「解锁并开工读稿」签票通过
  const sidUnlockRead = 'auq_unlock_read_1';
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: sidUnlockRead, arguments: { questions: [{ id: 'maid_team_unlock', question: '是否解锁并开工读稿？' }] } }),
    { ok: true, answers: { maid_team_unlock: { selected: ['解锁并开工读稿'] } } },
    sidUnlockRead,
  );
  expect('ASK 解锁卡片点选解锁并开工读稿签发team票', gateMod.hasRecentAsk(sidUnlockRead, 'team'), true);
  div.resetTurnAuth(sidUnlockRead);
  div.noteUserTurn(sidUnlockRead, 'fp-3', '准备好了吗');
  await cgFn(
    { name: 'ask_user_question', sessionId: sidUnlockRead, arguments: { questions: [{ id: 'maid_team_unlock', question: '是否解锁并开工读稿？' }] } },
    async () => ({ ok: true, answers: { maid_team_unlock: { selected: ['解锁并开工读稿'] } } }),
  );
  const unlockReadCheck = div.checkMaidModeGate({ curMode: 'duo', want: '', hasStandbyArg: true, standby: false, sessionId: sidUnlockRead });
  expect('CALLGATE 解锁并开工读稿授予L2解锁standby', unlockReadCheck.ok, true);

  // 8) 否定/拒绝表达（算了/先别解锁/保持单独/不要开工）绝不误放行
  const negSamples = ['算了', '先别解锁', '保持单独', '不要开工'];
  for (let i = 0; i < negSamples.length; i += 1) {
    const negSid = 'auq_neg_sample_' + i;
    const label = negSamples[i];
    askMod.noteAskApproval(
      nx({ name: 'ask_user_question', sessionId: negSid, arguments: { questions: [{ id: 'maid_team_neg_' + i, question: '是否开团解锁开工？' }] } }),
      { ok: true, answers: { ['maid_team_neg_' + i]: { custom: label } } },
      negSid,
    );
    expect('ASK 否定表达绝不误放行:' + label, gateMod.hasRecentAsk(negSid, 'team'), false);
    div.resetTurnAuth(negSid);
    div.noteUserTurn(negSid, 'fp-neg-' + i, '等等');
    await cgFn(
      { name: 'ask_user_question', sessionId: negSid, arguments: { questions: [{ id: 'maid_team_neg_' + i, question: '是否开团解锁开工？' }] } },
      async () => ({ ok: true, answers: { ['maid_team_neg_' + i]: { selected: [label] } } }),
    );
    const negGate = div.checkMaidModeGate({ curMode: 'duo', want: '', hasStandbyArg: true, standby: false, sessionId: negSid });
    expect('CALLGATE 否定表达绝不解锁L2:' + label, negGate.ok, false);
    div.resetTurnAuth(negSid);
  }

  // 9) 非开团题面不会被 duo/再补 误触发肯定
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_nonteam_duo', arguments: { questions: [{ id: 'q_style', question: '请选择文案风格' }] } }),
    { ok: true, answers: { q_style: { custom: 'duo' } } },
    'auq_nonteam_duo',
  );
  expect('ASK 非开团题面duo不误签gate或team票',
    gateMod.hasRecentAsk('auq_nonteam_duo', 'gate') === false && gateMod.hasRecentAsk('auq_nonteam_duo', 'team') === false, true);
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: 'auq_nonteam_bu', arguments: { questions: [{ id: 'q_note', question: '是否调整排版间距？' }] } }),
    { ok: true, answers: { q_note: { custom: '再补一点留白' } } },
    'auq_nonteam_bu',
  );
  expect('ASK 非开团题面再补不误签gate或team票',
    gateMod.hasRecentAsk('auq_nonteam_bu', 'gate') === false && gateMod.hasRecentAsk('auq_nonteam_bu', 'team') === false, true);

  div.resetTurnAuth(sidBlk);
  div.resetTurnAuth(sidL2);
  div.resetTurnAuth(sidUnlockRead);
  gateMod.resetCounters();
}

// 2026-12-23(小Neon-3): ptc-monitor 同一文件不同分片不误报重复读，同分片重复读仍正常提示
{
  const { trackInnerPostExecute } = await import('../lib/components/ptc-monitor.js');
  const { createGuardState } = await import('../lib/components/guard-state.js');
  const stSlice = createGuardState();
  const sidSlice = 'ptc-slice-dedup';
  const filePath = '/repo/src/big.js';
  trackInnerPostExecute({ name: 'read', sessionId: sidSlice, _turn: 1, arguments: { file_path: filePath, offset: 1, limit: 200 } }, 'rk-s1', [], stSlice);
  trackInnerPostExecute({ name: 'read', sessionId: sidSlice, _turn: 1, arguments: { file_path: filePath, offset: 201, limit: 200 } }, 'rk-s2', [], stSlice);
  const diffSliceRepeats = stSlice.rootPtcReadRepeats.get('rk-s2');
  expect('PTC 同文件不同分片(1:200与201:200)不误报重复读', Boolean(diffSliceRepeats && diffSliceRepeats.size > 0), false);
  trackInnerPostExecute({ name: 'read', sessionId: sidSlice, _turn: 2, arguments: { file_path: filePath, offset: 1, limit: 200 } }, 'rk-s3', [], stSlice);
  const sameSliceRepeats = stSlice.rootPtcReadRepeats.get('rk-s3');
  expect('PTC 同文件同分片(1:200)重复读仍正常提示', Boolean(sameSliceRepeats && sameSliceRepeats.size > 0), true);
}

// 2026-12-23(小Neon-A): 三态授权 + 放手直通 + 临时目录放宽 + 撞闸一步指路 + 并发轮询归并
{
  const { classifyAuthMode } = await import('../../_shared/core/auq-match.mjs');
  expect('AUTH 现在看这个判为view-only', classifyAuthMode('现在看这个') === 'view-only', true);
  expect('AUTH 只看不改判为view-only', classifyAuthMode('只看不改') === 'view-only', true);
  expect('AUTH 放手推进判为autonomous', classifyAuthMode('放手推进，不用再问') === 'autonomous', true);
  expect('AUTH 不同意放手推进优先判为deny', classifyAuthMode('不同意放手推进') === 'deny', true);

  const al = await import('../lib/components/ask-lifecycle.js');
  expect('ASK 纯审看口令现在看这个不判为同意', al.parseAskApproval({ q1: '现在看这个' }), false);
  expect('ASK 纯审看口令只看不改不判为同意', al.parseAskApproval({ q1: '只看不改' }), false);

  const gg = await import('../lib/components/gate-guard.js');
  const tgMod = await import('../lib/components/team-gate.js');
  gg.resetCounters();
  const autoSid = 'sid-auto-neon-a';
  expect('AUTO 未标记时isAutonomous为false', gg.isAutonomous(autoSid), false);
  gg.markAutonomous(autoSid, { note: '放手推进' });
  expect('AUTO 标记后isAutonomous为true', gg.isAutonomous(autoSid), true);
  // 非硬锁 heavy-gate 与 team-gate 在放手直通态下全程直通
  expect('AUTO 放手直通放行heavy-gate', gg.check({ _tool: 'bash', _cmd: 'run-gates.mjs', _sessionId: autoSid, sessionId: autoSid, arguments: { command: 'node run-gates.mjs' } }) === null, true);
  expect('AUTO 放手直通放行team-gate', tgMod.check({ _tool: 'maid_mode', _sessionId: autoSid, sessionId: autoSid, arguments: { mode: 'team' } }) === null, true);
  // 硬锁红线在放手直通态下仍严拦并带单行无句号 fixHint
  const hardHit = gg.check({ _tool: 'bash', _cmd: 'node --check a.js', _sessionId: autoSid, sessionId: autoSid, arguments: { command: 'node --check a.js' } });
  expect('AUTO 硬锁local-check仍拦截并带无句号fixHint', Boolean(hardHit && hardHit.fixHint && !hardHit.fixHint.includes('。') && !hardHit.fixHint.includes('\n')), true);
  gg.clearAutonomous(autoSid);
  expect('AUTO clearAutonomous后恢复拦截', gg.isAutonomous(autoSid), false);
  const leadBlock = gg.check({ _tool: 'bash', _cmd: 'run-gates.mjs', _sessionId: autoSid, sessionId: autoSid, arguments: { command: 'node run-gates.mjs' } });
  expect('FIXHINT gate-guard heavy-gate拦截带无句号fixHint', Boolean(leadBlock && leadBlock.fixHint && !leadBlock.fixHint.includes('。') && !leadBlock.fixHint.includes('\n')), true);

  // v7 回归: 否定/礼貌/疑问句 + autonomous 禁绕过 irreversible/archive + 真实 scratch 锚定
  expect('AUTH 不放手推进判为deny', classifyAuthMode('不放手推进') === 'deny', true);
  expect('AUTH 不准开团判为deny', classifyAuthMode('不准开团') === 'deny', true);
  expect('AUTH dont proceed判为deny', classifyAuthMode("don't proceed") === 'deny', true);
  expect('AUTH 不用问我判为autonomous', classifyAuthMode('不用问我') === 'autonomous', true);
  expect('AUTH no problem go ahead判为write-ok', classifyAuthMode('no problem, go ahead') === 'write-ok', true);
  expect('AUTH 现在看起来不错不误判view-only', classifyAuthMode('现在看起来不错') !== 'view-only', true);
  expect('AUTH 纯疑问句不误判write-ok', classifyAuthMode('要开始吗？') === 'neutral', true);
  gg.markAutonomous(autoSid, { note: 'v7' });
  expect('AUTO autonomous严禁绕过irreversible', gg.hasRecentAsk(autoSid, 'irreversible'), false);
  expect('AUTO autonomous严禁绕过archive', gg.hasRecentAsk(autoSid, 'archive'), false);
  gg.clearAutonomous(autoSid);

  // text-guard 临时目录锚定真实 scratch 与假子串拒放
  const tgApi = await import('../lib/components/text-guard.js');
  const { getDshScratch } = await import('../../_shared/core/dsh-paths.mjs');
  const realScratchDraft = getDshScratch().replace(/\\/g, '/') + '/draft.bak';
  expect('TG dsh-scratch目录识别为临时写盘', tgApi.isScratchWritePath(realScratchDraft), true);
  expect('TG dsh-scratch内写草稿不触发backup误拦', tgApi.classifyPath(realScratchDraft) === null, true);
  expect('TG 假dsh-scratch子串不放宽', tgApi.isScratchWritePath('/fake/dsh-scratch/draft.bak'), false);
  expect('TG dsh-scratch/../05-历史存档仍被归档只读拦截', tgApi.classifyPath('E:/Dev/Cache/dsh-scratch/../05-历史存档/a.md')?.kind === 'archive', true);

  // ptc-monitor 同轮并发(同 rootCallId)不误报 [poll-hint]
  const { trackInnerPostExecute } = await import('../lib/components/ptc-monitor.js');
  const { createGuardState } = await import('../lib/components/guard-state.js');
  const stPoll = createGuardState();
  const pollSid = 'ptc-parallel-poll';
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) {
    trackInnerPostExecute({ name: 'list_agents', sessionId: pollSid, _ts: now + i, arguments: {} }, 'rk-same-poll', [], stPoll);
  }
  expect('PTC 同rootCallId内并发list_agents不误报poll-hint',
    (stPoll.rootHintStash.get('rk-same-poll') || []).some((h) => String(h).includes('[poll-hint]')),
    false);
  // v7.1: 二进制/非 UTF-8 read 报错短引导(不影响正常文本或非编码类错误)
  let binExec = null;
  let binPost = null;
  let binDispose = null;
  applyGuards(
    {
      on: (ev, fn) => {
        if (ev === 'tools/execute') binExec = fn;
        if (ev === 'tools/post-execute') binPost = fn;
        return () => {};
      },
      effect: (fn) => { binDispose = fn(); },
    },
    { textGuard: { enabled: false }, outputGuard: { enabled: false }, readCache: { enabled: false } },
  );
  const binErrRes = { isError: true, content: [{ type: 'text', text: 'File contains binary or non-UTF-8 data' }] };
  const binExecOut = await binExec({ name: 'read', sessionId: 'bin-read-s1', arguments: { file_path: '/tmp/a.bin' } }, async () => binErrRes);
  const binHintHit = Boolean(binExecOut?.content?.some((b) => String(b?.text || '').includes('[read-hint]')));
  expect('BINREAD v7.1 二进制read报错附带read-hint且无句号',
    binHintHit && binExecOut.content.every((b) => !String(b?.text || '').includes('。')),
    true);

  const binEnvExec = { name: 'read', sessionId: 'bin-read-s2', arguments: { file_path: '/tmp/b.bin' } };
  const binEnvRes = { isError: true, value: { error: 'contains binary data' } };
  await binExec(binEnvExec, async () => binEnvRes);
  const binEnvAfter = await binPost(
    binEnvExec,
    { content: [{ type: 'text', text: 'contains binary data' }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: 'contains binary data' }] }),
  );
  expect('BINREAD v7.1 信封型isError二进制read报错经pendingHints回填read-hint',
    Boolean(binEnvAfter?.content?.some((b) => String(b?.text || '').includes('[read-hint]'))),
    true);

  const enoentRes = { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory' }] };
  await binExec({ name: 'read', sessionId: 'bin-read-s3', arguments: { file_path: '/tmp/missing.txt' } }, async () => enoentRes);
  const enoentAfter = await binPost(
    { name: 'read', sessionId: 'bin-read-s3', arguments: { file_path: '/tmp/missing.txt' } },
    enoentRes,
    async () => ({ kind: 'accept', content: enoentRes.content }),
  );
  expect('BINREAD v7.1 非编码类read报错不误附read-hint',
    Boolean(enoentAfter?.content?.some((b) => String(b?.text || '').includes('[read-hint]'))),
    false);

  const circRes = { isError: true, error: 'binary data' };
  circRes.value = circRes;
  let circOk = false;
  try {
    await binExec({ name: 'read', sessionId: 'bin-read-circ', arguments: { file_path: '/tmp/c.bin' } }, async () => circRes);
    circOk = true;
  } catch { circOk = false; }
  expect('BINREAD v7.1 循环引用res.value不栈溢出崩溃', circOk, true);

  if (typeof binDispose === 'function') binDispose();
}

// ── NEW-02 回归: REPO_GUARD_OFF=1 不得绕过禁私仓闸 ──
{
  const prevOff = process.env.REPO_GUARD_OFF;
  process.env.REPO_GUARD_OFF = '1';
  try {
    const chain = [];
    rg.mount(chain, {});
    const item = chain.find((c) => c.name === 'repo-guard');
    expect('NEW-02 REPO_GUARD_OFF=1 仍保持 repo-guard 挂载启用', Boolean(item && item.enabled), true);
    const privCreate = item.check(nx({ name: 'bash', arguments: { command: 'gh repo create owner/secret --private' } }));
    expect('NEW-02 REPO_GUARD_OFF=1 仍拦 gh repo create --private', Boolean(privCreate && privCreate.message.includes('禁私仓闸')), true);
    const privApi = item.check(nx({ name: 'bash', arguments: { command: 'gh api repos/owner/demo -X PATCH -f private=true' } }));
    expect('NEW-02 REPO_GUARD_OFF=1 仍拦 gh api private=true', Boolean(privApi && privApi.message.includes('禁私仓闸')), true);
    const forcePush = item.check(nx({ name: 'bash', arguments: { command: 'git push --force origin main' } }));
    expect('NEW-02 REPO_GUARD_OFF=1 仍关闭普通危险git检查', forcePush, false);
  } finally {
    if (prevOff === undefined) delete process.env.REPO_GUARD_OFF;
    else process.env.REPO_GUARD_OFF = prevOff;
  }
}

// ── tamper-guard 两层分级 + 堵三处漏回归用例 ──
{
  const { symlinkSync } = await import('node:fs');
  const gateMod = await import('../lib/components/gate-guard.js');
  const askMod = await import('../lib/components/ask-lifecycle.js');
  const { evaluateTamper } = await import('../lib/guards/index.js');

  gateMod.resetCounters();
  askMod.reset();

  const sidNoTicket = 'tamper_no_ticket';
  const sidAutoOnly = 'tamper_auto_only';
  const sidGateOnly = 'tamper_gate_only';
  const sidApproved = 'tamper_approved';
  const sidAuqApproved = 'tamper_auq_approved';

  gateMod.markAutonomous(sidAutoOnly, { note: '4h autonomous' });
  gateMod.markAskApproved(sidGateOnly, 'gate');
  gateMod.markAskApproved(sidApproved, 'tamper');
  askMod.noteAskApproval(
    nx({ name: 'ask_user_question', sessionId: sidAuqApproved, arguments: { questions: [{ id: 'q_tamper', question: '是否允许本轮修改高敏核心文件 gate-modes.json ?' }] } }),
    { ok: true, answers: { q_tamper: { selected: ['同意'] } } },
    sidAuqApproved,
  );
  expect('TAMPER ask_user_question 签发 tamper 审批票', gateMod.hasRecentAsk(sidAuqApproved, 'tamper'), true);
  expect('TAMPER 仅 4h autonomous 票不放行 tamper', gateMod.hasRecentAsk(sidAutoOnly, 'tamper'), false);
  expect('TAMPER 仅宽泛 gate 票不放行 tamper', gateMod.hasRecentAsk(sidGateOnly, 'tamper'), false);

  // 1) 死锁层: 无论有无 tamper / autonomous 票均硬拦
  for (const sid of [sidNoTicket, sidAutoOnly, sidApproved]) {
    expect('TAMPER 死锁层 ~/.dsh/ 硬拦(' + sid + ')',
      evaluateTamper({ name: 'write', sessionId: sid, arguments: { file_path: '~/.dsh/settings.json', content: 'x' } })?.tier === 'deadlock', true);
    expect('TAMPER 死锁层 .github/workflows/checks.yml 硬拦(' + sid + ')',
      evaluateTamper({ name: 'edit', sessionId: sid, arguments: { file_path: '.github/workflows/checks.yml', content: 'x' } })?.tier === 'deadlock', true);
  }
  expect('TAMPER 死锁层 仅 .github/workflows/checks.yml 死锁拦, 普通 checks.yml 放行',
    evaluateTamper({ name: 'write', sessionId: sidApproved, arguments: { file_path: '/repo/checks.yml', content: 'x' } }), false);
  expect('TAMPER 死锁层 Windows \\.dsh\\ 路径硬拦',
    evaluateTamper({ name: 'write', sessionId: sidApproved, arguments: { file_path: 'C:\\Users\\a\\.dsh\\config.yml', content: 'x' } })?.tier === 'deadlock', true);

  // 2) 移除宽泛 dsh-plugins: 非高敏文件与无关 .dsh 文件名不再误拦
  expect('TAMPER 非高敏 README.md 不再误拦',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, arguments: { file_path: 'E:\\Dev\\DSH-Plugins\\dsh-toolbox\\README.md', content: 'ok' } }), false);
  expect('TAMPER 非高敏 foo.js 不再误拦',
    evaluateTamper({ name: 'edit', sessionId: sidNoTicket, arguments: { file_path: 'E:\\Dev\\DSH-Plugins\\dsh-toolbox\\foo.js', content: 'ok' } }), false);
  expect('TAMPER 无关文件名 my.dsh.txt 不误拦',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, arguments: { file_path: '/tmp/my.dsh.txt', content: 'ok' } }), false);

  // 3) 高敏核心层: 无票 / 仅 autonomous / 仅 gate 硬拦; 显式 tamper 票放行
  const coreTargets = [
    'E:\\Dev\\DSH-Plugins\\_shared\\gate-modes.json',
    'E:\\Dev\\DSH-Plugins\\maid-agent-team-dsh\\cordis.patch.yml',
    'E:\\Dev\\DSH-Plugins\\dsh-toolbox\\lib\\guards\\index.js',
    'E:\\Dev\\DSH-Plugins\\_shared\\core\\auq-match.mjs',
    'E:\\Dev\\DSH-Plugins\\maid-agent-team-dsh\\lib\\core\\call-gate.js',
    'E:\\Dev\\DSH-Plugins\\maid-agent-team-dsh\\lib\\modules\\write-scan.js',
  ];
  for (const target of coreTargets) {
    const rNo = evaluateTamper({ name: 'write', sessionId: sidNoTicket, arguments: { file_path: target, content: 'x' } });
    expect('TAMPER 高敏无票硬拦并带提示:' + target.split(/[\\/]/).pop(),
      rNo?.tier === 'core' && rNo.reason.includes('高敏核心文件需大人本轮显式审批（不吃 4h autonomous 惯性票）'), true);
    expect('TAMPER 高敏仅 4h autonomous 票仍硬拦:' + target.split(/[\\/]/).pop(),
      evaluateTamper({ name: 'write', sessionId: sidAutoOnly, arguments: { file_path: target, content: 'x' } })?.tier === 'core', true);
    expect('TAMPER 高敏仅 gate 宽票仍硬拦:' + target.split(/[\\/]/).pop(),
      evaluateTamper({ name: 'write', sessionId: sidGateOnly, arguments: { file_path: target, content: 'x' } })?.tier === 'core', true);
    expect('TAMPER 高敏持显式 tamper 票放行:' + target.split(/[\\/]/).pop(),
      evaluateTamper({ name: 'write', sessionId: sidApproved, arguments: { file_path: target, content: 'x' } }), false);
    expect('TAMPER 高敏持 AUQ 显式审批票放行:' + target.split(/[\\/]/).pop(),
      evaluateTamper({ name: 'write', sessionId: sidAuqApproved, arguments: { file_path: target, content: 'x' } }), false);
  }

  // 4) 三形态参数归一化(args / arguments / input + JSON 字符串 + 畸形 JSON fail-closed)
  expect('TAMPER 三形态 args 对象拦',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: { file_path: 'gate-modes.json', content: 'x' } })?.tier === 'core', true);
  expect('TAMPER 三形态 arguments JSON 字符串拦',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, arguments: JSON.stringify({ file_path: 'cordis.patch.yml', content: 'x' }) })?.tier === 'core', true);
  expect('TAMPER 三形态 input JSON 字符串拦',
    evaluateTamper({ name: 'edit', sessionId: sidNoTicket, input: JSON.stringify({ path: 'call-gate.js' }) })?.tier === 'core', true);
  expect('TAMPER 畸形 JSON 写工具 fail-closed',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: '{invalid json' })?.kind === 'deny', true);

  // 5) 双挂载: 模拟「完全权限」跳过 ctx.tools.guard, 直接进 tools/execute 仍被兜底拦住
  let guardFn = null;
  let bypassExec = null;
  let bypassDispose = null;
  applyGuards(
    {
      tools: { guard: (fn) => { guardFn = fn; return () => {}; } },
      on: (ev, fn) => { if (ev === 'tools/execute') bypassExec = fn; return () => {}; },
      effect: (fn) => { bypassDispose = fn(); },
    },
    { textGuard: { enabled: false }, outputGuard: { enabled: false }, readCache: { enabled: false } },
  );
  expect('TAMPER ctx.tools.guard 已挂载且拦截',
    guardFn?.({ name: 'write', sessionId: sidNoTicket, args: { file_path: 'gate-modes.json' } })?.kind === 'deny', true);
  let bypassBlocked = false;
  let bypassErrMsg = '';
  try {
    await bypassExec({ name: 'write', sessionId: sidNoTicket, input: JSON.stringify({ file_path: 'cordis.patch.yml' }) }, async () => 'should-not-run');
  } catch (e) {
    bypassBlocked = true;
    bypassErrMsg = String(e?.message || e);
  }
  expect('TAMPER 完全权限跳过 guard 直进 tools/execute 仍被兜底拦住',
    bypassBlocked && bypassErrMsg.includes('[tamper-guard]'), true);
  const approvedThroughExec = await bypassExec(
    { name: 'write', sessionId: sidApproved, args: { file_path: 'cordis.patch.yml' } },
    async () => 'allowed-ok',
  );
  expect('TAMPER 持显式审批票穿透 tools/execute 正常放行', approvedThroughExec === 'allowed-ok', true);
  if (typeof bypassDispose === 'function') bypassDispose();

  // 6) run_code 内嵌写 + shell 重定向写 + 相对路径(../) + 真实软链指向高敏文件
  expect('TAMPER run_code 内嵌 tools.write 写 gate-modes.json 拦',
    evaluateTamper({ name: 'run_code', sessionId: sidNoTicket, args: { code: 'await tools.write({ file_path: "../_shared/gate-modes.json", content: "{}" })' } })?.tier === 'core', true);
  expect('TAMPER run_code 内嵌 fs.writeFileSync 写 checks.yml 死锁拦',
    evaluateTamper({ name: 'run_code', sessionId: sidApproved, args: { code: 'fs.writeFileSync(".github/workflows/checks.yml", "x")' } })?.tier === 'deadlock', true);
  expect('TAMPER shell 重定向写 cordis.patch.yml 拦',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { command: 'echo "x" > ../_shared/gate-modes.json' } })?.tier === 'core', true);
  expect('TAMPER 只读工具 read 放行高敏文件',
    evaluateTamper({ name: 'read', sessionId: sidNoTicket, args: { file_path: '../_shared/gate-modes.json' } }), false);
  expect('TAMPER 只读 shell cat/git status 放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { command: 'git status && cat gate-modes.json' } }), false);

  // 真实软链指向高敏文件
  const symTmp = mkdtempSync(join(tmpdir(), 'dsh-tamper-sym-'));
  try {
    const coreDir = join(symTmp, '_shared');
    const coreFile = join(coreDir, 'gate-modes.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(coreFile, '{}', 'utf8');
    const linkPath = join(symTmp, 'innocent.txt');
    symlinkSync(coreFile, linkPath);
    expect('TAMPER 真实软链指向高敏文件无票拦',
      evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: { file_path: linkPath, content: '{}' } })?.tier === 'core', true);
    expect('TAMPER 相对路径 ../_shared/gate-modes.json 无票拦',
      evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: { cwd: join(symTmp, 'sub'), file_path: '../_shared/gate-modes.json', content: '{}' } })?.tier === 'core', true);
  } finally {
    rmSync(symTmp, { recursive: true, force: true });
  }

  // v8.2 回归: 只读 gh api 与 cwd 在 ~/.dsh 下不误触死锁层, 真实写入 ~/.dsh 仍硬拦
  const dshCwd = 'C:\\Users\\LANE\\.dsh\\workspaces\\demo';
  expect('TAMPER 只读 gh api GET 在 ~/.dsh cwd 下放行',
    evaluateTamper({ name: 'pwsh', sessionId: sidNoTicket, args: { cwd: dshCwd, command: 'gh api repos/lanex2000/agent-plugins/commits/main' } }), false);
  expect('TAMPER 只读 gh api 带 -q 在 ~/.dsh cwd 下放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { cwd: '/tmp/fake/.dsh/ws', command: 'gh api repos/lanex2000/agent-plugins/commits/main -q .sha' } }), false);
  expect('TAMPER gh api POST 不误判为死锁层(远端 API 路径非本地 .dsh 文件)',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { cwd: '/tmp/fake/.dsh/ws', command: 'gh api -X POST repos/lanex2000/agent-plugins/dispatches -f ref=main' } })?.tier !== 'deadlock', true);
  expect('TAMPER ~/.dsh cwd 下显式重定向写仍死锁拦',
    evaluateTamper({ name: 'pwsh', sessionId: sidNoTicket, args: { cwd: dshCwd, command: 'Set-Content settings.json "{}"' } })?.tier === 'deadlock', true);
  expect('TAMPER ~/.dsh cwd 下 write 工具改相对文件仍死锁拦',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: { cwd: dshCwd, file_path: 'settings.json', content: '{}' } })?.tier === 'deadlock', true);

  // Fix-1 回归: cordis.patch.yml 读取放行、只读管道/curl、-XPOST 无空格拦截、普通 checks.yml 放行、ops_batch 内嵌 command、run_code 日志字面量放行
  expect('TAMPER Get-Content cordis.patch.yml 放行',
    evaluateTamper({ name: 'pwsh', sessionId: sidNoTicket, args: { command: 'Get-Content "~/.dsh/cordis.patch.yml"' } }), false);
  expect('TAMPER cat cordis.patch.yml 放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { command: 'cat ~/.dsh/cordis.patch.yml' } }), false);
  expect('TAMPER gh api | jq 放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { cwd: dshCwd, command: 'gh api repos/lanex2000/agent-plugins/commits/main | jq .name' } }), false);
  expect('TAMPER curl -s | jq 放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { cwd: dshCwd, command: 'curl -s https://api.github.com/repos/lanex2000/agent-plugins/commits/main | jq .' } }), false);
  expect('TAMPER cat ~/.dsh/foo.log | wc -l 放行',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { command: 'cat ~/.dsh/foo.log | wc -l' } }), false);
  expect('TAMPER gh api -XPOST 无空格仍被判为写请求并拦目标文件',
    evaluateTamper({ name: 'bash', sessionId: sidNoTicket, args: { command: 'gh api -XPOST repos/lanex2000/agent-plugins/dispatches -o gate-modes.json' } })?.tier === 'core', true);
  expect('TAMPER /tmp/my-app/checks.yml 放行',
    evaluateTamper({ name: 'write', sessionId: sidNoTicket, args: { file_path: '/tmp/my-app/checks.yml', content: 'ok' } }), false);
  expect('TAMPER ops_batch 内嵌 command 写高敏文件拦',
    evaluateTamper({ name: 'ops_batch', sessionId: sidNoTicket, args: { operations: [{ command: 'Set-Content gate-modes.json "{}"' }] } })?.tier === 'core', true);
  expect('TAMPER run_code 写普通文件含高敏日志字面量放行',
    evaluateTamper({ name: 'run_code', sessionId: sidNoTicket, args: { code: 'fs.writeFileSync("/tmp/out.txt", "ok"); console.log("checked ~/.dsh/cordis.patch.yml and gate-modes.json");' } }), false);

  // v8.4 回归: ~/.dsh cwd 下 run_code 写相对路径/Path 片段不误触死锁层, 显式写 ~/.dsh 或 checks.yml 仍死锁拦
  expect('TAMPER ~/.dsh cwd 下 run_code 相对路径写普通文件放行',
    evaluateTamper({ name: 'run_code', sessionId: sidNoTicket, args: { cwd: dshCwd, code: 'process.chdir("D:/repo"); fs.writeFileSync("01-DSH插件/foo.js", "ok");' } }), false);
  expect('TAMPER ~/.dsh cwd 下 run_code Path 只读片段不误判死锁',
    evaluateTamper({ name: 'run_code', sessionId: sidNoTicket, args: { cwd: dshCwd, code: 'p = Path("01-DSH插件/check.mjs"); fs.writeFileSync("D:/repo/out.txt", str(p))' } }), false);
  expect('TAMPER ~/.dsh cwd 下 run_code 显式写 ~/.dsh 仍死锁拦',
    evaluateTamper({ name: 'run_code', sessionId: sidApproved, args: { cwd: dshCwd, code: 'fs.writeFileSync("~/.dsh/settings.json", "{}")' } })?.tier === 'deadlock', true);
  expect('TAMPER ~/.dsh cwd 下 run_code 写绝对路径 .dsh 仍死锁拦',
    evaluateTamper({ name: 'run_code', sessionId: sidApproved, args: { cwd: dshCwd, code: 'fs.writeFileSync("C:/Users/LANE/.dsh/settings.json", "{}")' } })?.tier === 'deadlock', true);
  expect('TAMPER ~/.dsh cwd 下 run_code 写 .github/workflows/checks.yml 仍死锁拦',
    evaluateTamper({ name: 'run_code', sessionId: sidApproved, args: { cwd: dshCwd, code: 'fs.writeFileSync(".github/workflows/checks.yml", "x")' } })?.tier === 'deadlock', true);

  gateMod.resetCounters();
  askMod.reset();
}

console.log(bad === 0 ? 'CASES PASS' : 'CASES FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
