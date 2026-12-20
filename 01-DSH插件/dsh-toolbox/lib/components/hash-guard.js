/**
 * 做什么:components/hash-guard.js —— 禁算哈希自证硬闸:拦下命令行/脚本中无授权的哈希自证,须经提问工具一次性审批放行
 * 入口:NAME、defaultMode、check、mount
 * 判据:node --check;node test/guards.cases.mjs 全PASS(未获批硬拦,一次性提问票放行,纯只读检索/打印放行)
 * 变更:2026-12-20(Gemini 4 Neon): 收敛现役实现——限SHELL_TOOLS;经stripComments->stripDocHeredoc净化,run_code/code走stripCodeLiterals与extractRunCodeShellPayloads;跳过纯只读检索/打印命令(拒放$()/<()/>());覆盖常见CLI/hashlib/createHash/.NET/git hash-object/crc32/subtle.digest;接入提问工具一次性审批票
 * ⚠ 踩过:纯只读检索跳过时若不拒放$()/<()/>()会留命令替换绕口;run_code/code须先剥代码字面量防文档说明误拦
 */
import { resolveRootCallId } from '../../../_shared/core/obs-writer.mjs';
import { resolveSessionId } from '../../../_shared/core/session-id.mjs';
import * as gateGuard from './gate-guard.js';
import { SHELL_TOOLS, extractRunCodeShellPayloads, stripCodeLiterals, stripComments, stripDocHeredoc, stripSafeQuoted } from './shared.js';

export const NAME = 'hash-guard';
export const defaultMode = 'block';

const HASH_CMD_RE = [
  { tag: 'Get-FileHash', re: /\bGet-FileHash\b/i },
  { tag: 'sha/md5sum', re: /(?:^|[\s;&|(`])(?:[^\s;&|("']*[\\/])?(?:sha(?:1|224|256|384|512)sum|md5sum|shasum|cksum|b2sum)(?:\.exe)?\b/i },
  { tag: 'certutil-hashfile', re: /\bcertutil(?:\.exe)?\b[^\n;&|]*[-\/]hashfile\b/i },
  { tag: 'openssl-dgst', re: /\bopenssl(?:\.exe)?\s+(?:dgst|sha256|md5|sha1)\b/i },
  { tag: 'hashlib', re: /\bhashlib\.(?:new|md5|sha1|sha224|sha256|sha384|sha512|blake2b|blake2s|file_digest)\s*\(/i },
  { tag: 'crypto.createHash', re: /\bcreateHash\s*\(/i },
  { tag: 'dotnet-hash', re: /\b(?:System\.Security\.Cryptography\.)?(?:(?:SHA(?:1|256|384|512)|MD5|HashAlgorithm)(?:Managed|CryptoServiceProvider)?\]?\s*(?:::|\.)\s*(?:Create|HashData)\s*\(|(?:SHA(?:1|256|384|512)|MD5)(?:Managed|CryptoServiceProvider)\b)/i },
  { tag: 'git-hash-object', re: /\bgit(?:\.exe)?\b[^\n;|&]*\bhash-object\b/i },
  { tag: 'crc32/checksum', re: /\b(?:zlib\.(?:crc32|adler32)|binascii\.crc32|xxh(?:32|64|128)?sum|rhash|fciv)\b/i },
  { tag: 'crypto-subtle-digest', re: /\bcrypto\.subtle\.digest\s*\(/i },
];

export function check(normExec) {
  const tool = normExec?._tool || '';
  if (!SHELL_TOOLS.has(tool)) return null;
  const raw = String(normExec?._cmd || normExec?.arguments?.code || '');
  if (!raw) return null;
  const cleaned = stripDocHeredoc(stripComments(raw));
  const scan = (tool === 'run_code' || tool === 'code')
    ? [stripSafeQuoted(stripCodeLiterals(cleaned)), ...extractRunCodeShellPayloads(cleaned)].filter(Boolean).join('\n')
    : stripSafeQuoted(cleaned);
  // 跳过纯只读检索/打印命令时拒放 $()/<()/>() 命令替换
  if (tool !== 'run_code' && tool !== 'code' && /^\s*(?:rg|grep|git(?:\.exe)?\s+grep|Write-Output)\b/i.test(scan) && !/[|;&`]|\$\(|[<>]\(/.test(scan)) return null;
  for (const { tag, re } of HASH_CMD_RE) {
    if (re.test(scan)) {
      const sid = resolveSessionId(normExec);
      const rid = resolveRootCallId(normExec);
      if (gateGuard.consumeTicketForExec(normExec, sid, 'hash', rid)) return null;
      return {
        source: NAME,
        detail: 'BLOCK hash-self-verify :: ' + tag,
        message: '[禁算哈希闸] 禁止在命令行/脚本里算文件哈希或 MD5 做无效自证(' + tag + ');请直接看写盘退出码或用 git status / git diff 确认改动,禁做写入后哈希自证;确需核校验和请先调 ask_user_question(GUI点选) 或 maid_ask(纯文本落盘贴正文) 获批后一次性放行',
        fixHint: '直接按退出码报结果(打包数/路径/commit号);若大人明确要求算校验和,先经提问工具获批再执行',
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
