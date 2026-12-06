/**
 * 做什么:components/irreversible-guard.js —— 不可逆操作闸:删库、清表、删.db/.sqlite、格式化、分区这类一次就亏的动作一律拦
 * 入口:decide、check、mount、NAME
 * 判据:node --check;node test/guards.cases.mjs与irreversible-repeat.cases.mjs全PASS;红=该拦未拦或该放未放
 * 变更:2026-11-25建(大人令:清私聊会话走DELETE+VACUUM不可恢复)
 * 2026-11-28(Gemini 4 Neon): 校验工具名避免误伤maid_peer_send,相对script_path结合cwd解析
 * 2026-12-01(Gemini 4 Neon): 第二阶段收口——移除run_code内普通fs.rmSync/unlink/os.remove/shutil.rmtree一刀切拦截(不再误伤单测teardown与临时清理),保留SQL删库、删.db/.sqlite与清盘格式化硬拦
 * 2026-12-02(Gemini 4 Neon): 补拦PowerShell Format-Volume/Clear-Disk与Python Path(...).unlink()删库变体(DSH-P1-6)
 * ⚠ 踩过:不校工具名会把maid_peer_send讨论SQL的普通消息当命令拦下
 */
import { openSync, readSync, closeSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { COMMAND_TOOLS, cmdText, stripComments, stripDocHeredoc, stripSafeQuoted, toolName } from './shared.js';

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background', 'run_code', 'code']);

/** 不可逆模式:命中即拦(仅守真事故:SQL删库、删库文件、清盘格式化) */
const HARD = [
  [/\bDELETE\s+FROM\b/i, 'DELETE FROM 删行不可恢复'],
  [/\bVACUUM\b/i, 'VACUUM 会把已删行彻底抹掉'],
  [/\bDROP\s+(TABLE|DATABASE|INDEX|VIEW)\b/i, 'DROP 直接毁结构'],
  [/\bTRUNCATE\s+(TABLE\s+)?\w+/i, 'TRUNCATE 清表不可恢复'],
  // 2026-11-30(修):管道右侧的format原来漏拦
  [/(^|[;&|\n])\s*format\s+[a-z]:/i, 'format 会清盘'],
  [/\bFormat-Volume\b/i, 'Format-Volume 会格式化卷'],
  [/\bClear-Disk\b/i, 'Clear-Disk 会清空整块磁盘'],
  [/\bdiskpart\b/i, 'diskpart 会动分区'],
  [/\bmkfs(\.\w+)?\b/i, 'mkfs 会重建文件系统'],
  // 2026-11-30(修):dd的if/of顺序不固定
  [/\bdd\s+(?:[^\n;&|]*\s)?(?:if|of)=/i, 'dd 直接写块设备'],
  // 2026-12-01(Gemini 4 Neon): 删库文件硬拦覆盖shell删除及代码直删.db/.sqlite/.mdb,普通临时目录与单测teardown放行
  [/\b(?:rm|del|erase|unlink|ri|Remove-Item|rmSync|unlinkSync|os\.remove|os\.unlink)\b[^\n;&|]*\.(?:db|sqlite3?|mdb)\b/i, '删库文件不可恢复'],
  // 2026-12-02(Gemini 4 Neon): 补拦Python pathlib的Path('app.db').unlink()删库变体
  [/\bPath\s*\([^)\n]*\.(?:db|sqlite3?|mdb)['"`]?\s*\)\s*\.unlink\s*\(/i, '删库文件不可恢复'],
];

export const NAME = 'irreversible-guard';

/** 纯判定:返null或{reason} */
export function decide(exec) {
  // 2026-12-01(Gemini 4 Neon): 优先复用入口归一化字段,同时兼容独立单测直传raw exec
  const tn = exec?._tool || toolName(exec);
  if (!SHELL_TOOLS.has(tn)) return null;
  const args = exec?.arguments ?? {};
  const text = exec?._normalized ? exec._cmd : cmdText(args);
  const sp = String(args.script_path ?? '').trim();
  let body = text;
  if (sp) {
    const baseDir = String(args.cwd ?? args.workdir ?? '').trim();
    const resolved = isAbsolute(sp) ? sp : (baseDir ? resolve(baseDir, sp) : resolve(sp));
    let fd = null;
    try {
      fd = openSync(resolved, 'r');
      const buf = Buffer.allocUnsafe(262144);
      const n = readSync(fd, buf, 0, buf.length, 0);
      body = text + '\n' + buf.subarray(0, n).toString('utf8');
    } catch {
      return { reason: '写操作给了script_path却读不出脚本内容,按不安全处理', sample: resolved };
    } finally {
      if (fd !== null) { try { closeSync(fd); } catch { /* 可吞:关句柄失败无补救 */ } }
    }
  }
  if (!body) return null;
  // 2026-11-30(修):豁免口令必须带理由(=后面有字),写个词就放行的洞已堵
  if (/IRREVERSIBLE_OK\s*=\s*\S+/.test(body) || process.env.IRREVERSIBLE_OK === '1') return null;
  // 2026-12-02(Gemini 4 Neon):先经stripComments与stripSafeQuoted剥离注释及安全引号,放行注释行
  const scan = stripSafeQuoted(stripComments(stripDocHeredoc(body)));
  for (const [re, why] of HARD) {
    if (re.test(scan)) return { reason: why, sample: scan.replace(/\s+/g, ' ').slice(0, 90) };
  }
  return null;
}

export function check(exec) {
  const hit = decide(exec);
  if (!hit) return null;
  return {
    source: NAME,
    detail: 'BLOCK irreversible :: ' + hit.sample,
    message: '[不可逆闸]拦下:' + hit.reason + '。真要做请显式加IRREVERSIBLE_OK=<理由>,并先说明回退办法',
  };
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    enabled: config.enabled !== false && process.env.IRREVERSIBLE_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
