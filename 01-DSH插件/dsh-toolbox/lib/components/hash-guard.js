/**
 * 做什么:components/hash-guard.js —— 禁算哈希自证硬闸:拦下 ops_bash/run_code 中无授权的 Get-FileHash/sha256sum/md5sum/certutil -hashfile/hashlib 算哈希自证
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;node test/guards.cases.mjs 末行 CASES PASS;红=裸算哈希漏拦或 HASH_OK=1 误杀
 * 变更:2026-12-12[Neon小姐] 新建:禁对 git push/打包/复制产物算哈希或 MD5 做无效自证(仅大人明确要求核校验和时带 HASH_OK=1 放行)
 */
import { COMMAND_TOOLS, stripComments, stripDocHeredoc, stripSafeQuoted } from './shared.js';

export const NAME = 'hash-guard';
export const defaultMode = 'block';

const SHELL_TOOLS = new Set([...COMMAND_TOOLS, 'ops_run_background', 'run_code']);
const ALLOW_TOKEN_RE = /\bHASH_OK\s*=\s*1\b/;
const HASH_CMD_RE = [
  { tag: 'Get-FileHash', re: /\bGet-FileHash\b/i },
  { tag: 'sha/md5sum', re: /(?:^|[\s;&|(`])(?:sha(?:1|224|256|384|512)sum|md5sum|shasum|cksum|b2sum)(?:\.exe)?\b/i },
  { tag: 'certutil-hashfile', re: /\bcertutil(?:\.exe)?\s+-hashfile\b/i },
  { tag: 'openssl-dgst', re: /\bopenssl(?:\.exe)?\s+(?:dgst|sha256|md5|sha1)\b/i },
  { tag: 'hashlib', re: /\bhashlib\.(?:md5|sha1|sha224|sha256|sha384|sha512|file_digest)\s*\(/i },
  { tag: 'crypto.createHash', re: /\bcreateHash\s*\(\s*['"](?:md5|sha1|sha256|sha512)['"]\s*\)/i },
];

export function check(normExec) {
  const tool = normExec?._tool || '';
  if (!SHELL_TOOLS.has(tool)) return null;
  const raw = String(normExec?._cmd || normExec?.arguments?.code || '');
  if (!raw) return null;
  if (ALLOW_TOKEN_RE.test(raw)) return null;
  // 写盘 heredoc 与注释不误伤
  const cleaned = stripComments(stripDocHeredoc(raw));
  const scan = tool === 'run_code' ? cleaned : stripSafeQuoted(cleaned);
  for (const { tag, re } of HASH_CMD_RE) {
    if (re.test(scan)) {
      return {
        source: NAME,
        detail: 'BLOCK hash-self-verify :: ' + tag,
        message: '[禁算哈希闸] 禁止在命令行/脚本里算文件哈希或 MD5 做无效自证(' + tag + ');git push/复制/同源打包退出码为 0 即视为到位,直接报结果即可;仅大人明确要求核校验和时带 HASH_OK=1 放行',
        fixHint: '直接按退出码报结果(打包数/路径/commit号);若大人明确要求算校验和,带 HASH_OK=1 再执行',
      };
    }
  }
  return null;
}

export function mount(chain, config = {}) {
  chain.push({
    name: NAME,
    defaultMode,
    enabled: config.enabled !== false && process.env.HASH_GUARD_OFF !== '1',
    check,
  });
  return chain;
}
