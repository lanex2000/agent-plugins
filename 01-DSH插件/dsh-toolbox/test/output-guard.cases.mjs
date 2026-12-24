/**
 * 做什么:test/output-guard.cases.mjs —— 超长输出写时落盘截断护栏探针(四形态/幂等/豁免/逃生口/清理/fail-open)
 * 入口:node test/output-guard.cases.mjs
 * 判据:末行CASES PASS且退出码0;红=任一用例与期望不符
 * 变更:2026-12-02(Gemini 4 Neon)vNext第4剪新建并接入dsh-toolbox check与_gates/run-gates.mjs
 * 2026-12-02(Gemini 4 Neon): 补奇数代理对、approvalGate关闭、MCP content数组、多槽总长预算、结构化横幅与首行FULL_OUTPUT_OK、cmd/exec与data.stderr回归用例(DSH-P1-1)
 * ⚠ 踩过:所有落盘用例必须写mkdtempSync临时目录并在finally彻底清理,禁污染真实dsh-scratch
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as og from "../lib/components/output-guard.js";
import { apply } from "../lib/guards/index.js";

let bad = 0;
function expect(label, ok) {
  if (!ok) { bad += 1; console.log("FAIL " + label); }
  else console.log("PASS " + label);
}

const tmpRoot = mkdtempSync(join(tmpdir(), "dsh-out-guard-"));
const spillRoot = join(tmpRoot, "tool-outputs");

try {
  // 1) 字符串形态:多行超限落盘截断,长度<=6800且带完整落盘路径
  const bigLines = Array.from({ length: 260 }, (_, i) => "line-" + String(i).padStart(4, "0") + " " + "x".repeat(45)).join("\n");
  const s1 = og.guardResult({ name: "run_code", arguments: {} }, bigLines, { spillRoot });
  expect("STR 超行触发截断且<=6800", typeof s1 === "string" && s1.includes(og.MARKER) && s1.length <= 6800);
  const pathMatch = s1.match(/完整输出已落盘:([^\s|\]]+)/);
  expect("STR 落盘文件存在且原文完整", Boolean(pathMatch) && existsSync(pathMatch[1]) && readFileSync(pathMatch[1], "utf8") === bigLines);

  // 2) 幂等哨兵:已含结构化横幅不再二次截断,源码字面量MARKER子串不误豁免
  const s1Again = og.guardResult({ name: "run_code", arguments: {} }, s1 + "\n".repeat(200), { spillRoot });
  expect("IDEM 含结构化横幅不二次截断", s1Again === s1 + "\n".repeat(200));
  const fakeMarkerLog = "const MARKER = '" + og.MARKER + "';\n" + bigLines;
  const fakeMarkerOut = og.guardResult({ name: "run_code", arguments: {} }, fakeMarkerLog, { spillRoot });
  expect("IDEM 源码MARKER子串不误豁免", fakeMarkerOut !== fakeMarkerLog && fakeMarkerOut.length <= 6800);

  // 3) 单行超长含奇数偏移emoji代理对安全切片(无孤立高/低代理)
  const emojiLong = "a" + "🔥".repeat(5000);
  const s2 = og.guardResult({ name: "ops_bash", arguments: {} }, emojiLong, { spillRoot });
  const hasLoneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s2);
  expect("SURROGATE 奇数偏移emoji截断无破损代理对", s2.includes(og.MARKER) && s2.length <= 6800 && !hasLoneSurrogate);

  // 4) ContentBlock数组形态:仅截text槽,保image与非对象元素安全跳过,多块合计<=6800
  const arrIn = [
    { type: "image", data: "base64..." },
    null,
    42,
    { type: "text", text: bigLines },
  ];
  const arrOut = og.guardResult({ name: "pwsh", arguments: {} }, arrIn, { spillRoot });
  expect("ARR 仅截text块且保留image与非对象项", Array.isArray(arrOut) && arrOut[0] === arrIn[0] && arrOut[1] === null && arrOut[2] === 42 && arrOut[3].text.includes(og.MARKER));
  const multiArr = [{ type: "text", text: "a".repeat(6000) }, { type: "text", text: "b".repeat(6000) }];
  const multiArrOut = og.guardResult({ name: "pwsh", arguments: {} }, multiArr, { spillRoot });
  const multiArrLen = multiArrOut.reduce((s, it) => s + (it.text ? it.text.length : 0), 0);
  expect("ARR 多块合并总长<=6800", multiArrLen <= 6800 && multiArrOut[0].text.includes(og.MARKER) && multiArrOut[1].text.includes(og.MARKER));

  // 5) Plain Object形态:截stdout/stderr与data.stdout/data.stderr,兼容MCP风格content数组,多槽合并<=6800
  const objIn = { exitCode: 0, code: 0, ok: true, status: "done", job_id: "j9", timedOut: false, stdout: bigLines, data: { stdout: bigLines, stderr: bigLines, extra: 1 } };
  const objOut = og.guardResult({ name: "ops_job_output", arguments: {} }, objIn, { spillRoot });
  expect("OBJ 保留控制字段且不新增顶层键", objOut !== objIn && objOut.exitCode === 0 && objOut.job_id === "j9" && objOut.timedOut === false && Object.keys(objOut).length === Object.keys(objIn).length);
  expect("OBJ stdout与data.stdout/stderr均截断且保留data.extra", objOut.stdout.includes(og.MARKER) && objOut.data.stdout.includes(og.MARKER) && objOut.data.stderr.includes(og.MARKER) && objOut.data.extra === 1);

  const dualSlot = { stdout: "a".repeat(6000), stderr: "b".repeat(6000) };
  const dualOut = og.guardResult({ name: "cmd", arguments: {} }, dualSlot, { spillRoot });
  expect("OBJ 多槽stdout+stderr合并<=6800", (dualOut.stdout.length + dualOut.stderr.length) <= 6800 && dualOut.stdout.includes(og.MARKER) && dualOut.stderr.includes(og.MARKER));

  const mcpObj = { ok: true, content: [{ type: "text", text: bigLines }, { type: "image", data: "x" }] };
  const mcpOut = og.guardResult({ name: "exec", arguments: {} }, mcpObj, { spillRoot });
  expect("OBJ 兼容MCP风格content数组截断", mcpOut !== mcpObj && mcpOut.ok === true && mcpOut.content[0].text.includes(og.MARKER) && mcpOut.content[0].text.length <= 6800 && mcpOut.content[1] === mcpObj.content[1]);

  // 6) 原始值与null透传
  expect("PRIM null/number/bool原样透传", og.guardResult({ name: "run_code" }, null, { spillRoot }) === null && og.guardResult({ name: "run_code" }, 123, { spillRoot }) === 123);

  // 7) 豁免矩阵:文件读写、协议/技能、dsh_find、非命令合法JSON、cmd/exec识别为命令工具
  expect("EXEMPT ops_read_file豁免", og.guardResult({ name: "ops_read_file" }, bigLines, { spillRoot }) === bigLines);
  expect("EXEMPT maid_mode豁免", og.guardResult({ name: "maid_mode" }, bigLines, { spillRoot }) === bigLines);
  expect("EXEMPT skill豁免", og.guardResult({ name: "skill" }, bigLines, { spillRoot }) === bigLines);
  expect("EXEMPT dsh_find豁免", og.guardResult({ name: "dsh_find" }, bigLines, { spillRoot }) === bigLines);
  expect("CMD cmd与exec识别为命令工具", og.isCommandTool("cmd") && og.isCommandTool("exec"));
  const smallJson = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => ({ id: i, v: "a".repeat(25) })) });
  expect("EXEMPT 非命令工具<=6800合法JSON豁免", og.guardResult({ name: "web_fetch" }, smallJson, { spillRoot }) === smallJson);
  const bigJson = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, v: "a".repeat(25) })) });
  const bigJsonOut = og.guardResult({ name: "web_fetch" }, bigJson, { spillRoot });
  expect("CAP 非命令工具>6800单槽JSON按预算截断落盘", bigJsonOut.includes(og.MARKER) && bigJsonOut.length <= 6800);
  const cmdJson = og.guardResult({ name: "run_code" }, bigJson, { spillRoot });
  expect("CMD 命令工具超长JSON落盘.json并截断", cmdJson.includes(og.MARKER) && /\.json\s*\|/.test(cmdJson));

  // 8) 逃生口:mode=off/warn、首行FULL_OUTPUT_OK(中间子串不豁免)、args.no_truncate、OUTPUT_GUARD_OFF=1
  let warnCount = 0;
  const warnRes = og.guardResult({ name: "run_code" }, bigLines, { mode: "warn", spillRoot, emit: () => { warnCount += 1; } });
  expect("ESCAPE warn只记录不截断", warnRes === bigLines && warnCount === 1);
  expect("ESCAPE mode=off放行", og.guardResult({ name: "run_code" }, bigLines, { mode: "off", spillRoot }) === bigLines);
  expect("ESCAPE 首行FULL_OUTPUT_OK放行", og.guardResult({ name: "run_code" }, "FULL_OUTPUT_OK\n" + bigLines, { spillRoot }) === "FULL_OUTPUT_OK\n" + bigLines);
  const midFullOk = "log line mentioning FULL_OUTPUT_OK inside\n" + bigLines;
  const midFullOut = og.guardResult({ name: "run_code" }, midFullOk, { spillRoot });
  expect("ESCAPE 正文子串FULL_OUTPUT_OK不误豁免", midFullOut !== midFullOk && midFullOut.includes(og.MARKER));
  expect("ESCAPE args.no_truncate放行", og.guardResult({ name: "run_code", arguments: { no_truncate: true } }, bigLines, { spillRoot }) === bigLines);
  process.env.OUTPUT_GUARD_OFF = "1";
  try {
    expect("ESCAPE OUTPUT_GUARD_OFF=1放行", og.guardResult({ name: "run_code" }, bigLines, { spillRoot }) === bigLines);
  } finally {
    delete process.env.OUTPUT_GUARD_OFF;
  }

  // 9) fail-open:循环引用与BigInt与坏路径不抛错
  const circ = { ok: true, stdout: "small" };
  circ.self = circ;
  expect("FAILOPEN 循环引用透传不抛", og.guardResult({ name: "run_code" }, circ, { spillRoot }) === circ);
  expect("FAILOPEN BigInt透传不抛", og.guardResult({ name: "run_code" }, 10n, { spillRoot }) === 10n);

  // 10) TTL与LRU清理:使用独立根目录,只删匹配正则的落盘件,保留无关文件,空日期目录走rmdirSync
  const cleanRoot = join(tmpRoot, "cleanup-only");
  const dayDir = join(cleanRoot, "20261201");
  mkdirSync(dayDir, { recursive: true });
  const keepOther = join(dayDir, "notes.txt");
  writeFileSync(keepOther, "keep", "utf8");
  const oldSpill = join(dayDir, "120000-run_code-deadbeef.txt");
  writeFileSync(oldSpill, "old", "utf8");
  const past = new Date(Date.now() - 48 * 3600 * 1000);
  utimesSync(oldSpill, past, past);
  const emptyDay = join(cleanRoot, "20261130");
  mkdirSync(emptyDay, { recursive: true });
  const c1 = og.cleanupSpills({ spillRoot: cleanRoot, ttlMs: 24 * 3600 * 1000 });
  expect("CLEANUP TTL删过期落盘件且清空日期目录保留无关文件", c1.removed === 1 && !existsSync(oldSpill) && existsSync(keepOther) && !existsSync(emptyDay));

  // LRU:写入6个落盘件,设maxFiles=4应裁至floor(4*0.8)=3个(删3个)
  for (let i = 0; i < 6; i += 1) {
    const f = join(dayDir, "13000" + i + "-pwsh-0000000" + i + ".txt");
    writeFileSync(f, "v".repeat(100), "utf8");
    const t = new Date(Date.now() - (60 - i) * 1000);
    utimesSync(f, t, t);
  }
  const c2 = og.cleanupSpills({ spillRoot: cleanRoot, ttlMs: 24 * 3600 * 1000, maxFiles: 4, maxBytes: 1024 * 1024 });
  expect("CLEANUP LRU超4件裁至80%并保留无关文件", c2.removed === 3 && existsSync(keepOther));

  // 11) guards/index.js集成:即使前置链全关(含approvalGate),output-guard开启时仍挂载tools/execute且effect可卸载
  let handler = null;
  let postHandler = null;
  let effectDispose = null;
  const fakeCtx = {
    on(ev, fn) {
      if (ev === "tools/execute") handler = fn;
      if (ev === "tools/post-execute") postHandler = fn;
      return () => { if (ev === "tools/execute") handler = null; if (ev === "tools/post-execute") postHandler = null; };
    },
    effect(fn) { effectDispose = fn(); },
  };
  const applied = apply(fakeCtx, {
    teamGate: { enabled: false },
    residentProcessGuard: { enabled: false },
    foreground: { enabled: false },
    irreversibleGuard: { enabled: false },
    blockingGuard: { enabled: false },
    repoGuard: { enabled: false },
    deleteGuard: { enabled: false },
    approvalGate: { enabled: false },
    waitAgentGuard: { enabled: false },
    searchGuard: { enabled: false },
    // 2026-12-03(Gemini 4 Neon):补关新增的gateGuard与periodGuard以测空前置链
    gateGuard: { enabled: false },
    hashGuard: { enabled: false },
    periodGuard: { enabled: false },
    repeatGuard: { enabled: false },
    textGuard: { enabled: false },
    // 2026-12-07(Gemini 4 Neon): 补关新增的readCache以测仅挂载output-guard
    readCache: { enabled: false },
    outputGuard: { enabled: true, spillRoot, startupDelayMs: 60000 },
  });
  expect("INTEGRATION 空前置链时仍挂载output-guard", applied.enabled === true && typeof handler === "function" && applied.components.length === 1 && applied.components[0] === og.NAME);
  expect("INTEGRATION 同时挂载 tools/post-execute", typeof postHandler === "function");
  const top = await postHandler({ name: "run_code", arguments: {}, callId: "c1", rootCallId: "c1" }, { isError: false, value: {}, content: [{ type: "text", text: bigLines }] }, async () => ({ kind: "accept" }));
  const topText = Array.isArray(top && top.content) ? top.content.map((x) => (x && x.text) || "").join("") : "";
  expect("INTEGRATION 顶层出口截断并带哨兵", !!top && top.kind === "accept" && topText.includes(og.MARKER));
  const inner = await postHandler({ name: "ops_bash", arguments: {}, parent: Symbol("p"), callId: "c2", rootCallId: "c1" }, { isError: false, value: {}, content: [{ type: "text", text: bigLines }] }, async () => ({ kind: "accept" }));
  const innerText = Array.isArray(inner && inner.content) ? inner.content.map((x) => (x && x.text) || "").join("") : "";
  expect("INTEGRATION 内层子调用不截断", !innerText.includes(og.MARKER));
  // 12) fixHint: truncateText 与 guardResult.emit 均附带单行无全角句号的自愈提示
  const tWithSpill = og.truncateText(bigLines, { tool: "run_code", spillRoot });
  expect("FIXHINT truncateText(落盘)含单行无句号fixHint", typeof tWithSpill.fixHint === "string" && tWithSpill.fixHint.includes("read(") && !/[\r\n。]/.test(tWithSpill.fixHint));
  const tSkipSpill = og.truncateText(bigLines, { tool: "run_code", skipSpill: true });
  expect("FIXHINT truncateText(跳过落盘)含单行无句号fixHint", typeof tSkipSpill.fixHint === "string" && tSkipSpill.fixHint.includes("no_truncate") && !/[\r\n。]/.test(tSkipSpill.fixHint));
  const emittedOg = [];
  og.guardResult({ name: "run_code" }, bigLines, { mode: "warn", spillRoot, emit: (h) => emittedOg.push(h) });
  expect("FIXHINT guardResult(warn)向emit透传fixHint", emittedOg.length === 1 && typeof emittedOg[0].fixHint === "string" && !/[\r\n。]/.test(emittedOg[0].fixHint));

  // 13) P1 error/stack 纳入 TEXT_SLOTS 与 data 槽并保底首尾预算(绝不塌缩为 SHORT_MARKER)
  const longErr = "TypeError: CRITICAL_HEAD_MSG\n" + "e".repeat(5000) + "\nCRITICAL_TAIL_MSG";
  const longStack = "Error: STACK_HEAD_FRAME\n" + Array.from({ length: 220 }, (_, i) => "    at fn" + i + " (file.js:" + i + ":1)").join("\n") + "\n    at STACK_TAIL_FRAME (root.js:999:1)";
  const errObj = {
    ok: false,
    stdout: "o".repeat(6000),
    content: Array.from({ length: 30 }, (_, i) => ({ type: "text", text: "block-" + i + "-" + "z".repeat(400) })),
    error: longErr,
    stack: longStack,
    data: { error: longErr, stack: longStack },
  };
  const errOut = og.guardResult({ name: "run_code", arguments: {} }, errObj, { spillRoot });
  expect("ERRSLOT error/stack 截断后保留首尾且绝不塌缩为SHORT_MARKER",
    errOut.error !== "[输出已截断]" && errOut.error.includes("CRITICAL_HEAD_MSG") && errOut.error.includes("CRITICAL_TAIL_MSG")
    && errOut.stack !== "[输出已截断]" && errOut.stack.includes("STACK_HEAD_FRAME") && errOut.stack.includes("STACK_TAIL_FRAME")
    && errOut.data.error !== "[输出已截断]" && errOut.data.error.includes("CRITICAL_HEAD_MSG") && errOut.data.error.includes("CRITICAL_TAIL_MSG")
    && errOut.data.stack !== "[输出已截断]" && errOut.data.stack.includes("STACK_HEAD_FRAME") && errOut.data.stack.includes("STACK_TAIL_FRAME"));
  const tinyErr = og.truncateText(longErr, { tool: "run_code", hardCap: 60, forceTrunc: true, preserveHeadTail: true, skipSpill: true });
  expect("ERRSLOT 极窄hardCap下preserveHeadTail仍保首尾不塌缩",
    tinyErr.changed && tinyErr.text !== "[输出已截断]" && tinyErr.text.includes("CRITICAL_HEAD_MSG") && tinyErr.text.includes("CRITICAL_TAIL_MSG"));

  // v10 P1(Gemini 4 Neon): 非命令工具多块中 >64KB 超大 JSON 不再跳过预算分配
  const hugeJson = JSON.stringify({ data: "x".repeat(70000) });
  const multiHuge = og.guardResult(
    { _tool: "custom_tool", arguments: {} },
    [{ type: "text", text: hugeJson }, { type: "text", text: "tail-info" }],
    { mode: "block", spillDir: tmpRoot },
  );
  expect("JSON v10 多块中>64KB超大JSON按预算截断不豁免",
    Array.isArray(multiHuge) && multiHuge[0].text.length <= 6800 && multiHuge[0].text.includes("完整输出已落盘"), true);

  // 2026-12-23(小Neon-3): 中文 9KB~15KB run_code 输出不因过紧字节阈值误截断，且超字符上限仍正常落盘
  const cjkMid = "中".repeat(4200); // 4200 chars, 12600 UTF-8 bytes (~12.3KB)
  const cjkMidBytes = Buffer.byteLength(cjkMid, "utf8");
  const cjkMidOut = og.guardResult({ name: "run_code", arguments: {} }, cjkMid, { spillRoot });
  expect("CJK 9KB~15KB中文run_code输出不误截断",
    cjkMidBytes >= 9 * 1024 && cjkMidBytes <= 15 * 1024 && cjkMidOut === cjkMid, true);
  const cjkOver = "汉".repeat(8000); // 8000 chars (>7168 MAX_CHARS), 24000 UTF-8 bytes
  const cjkOverOut = og.guardResult({ name: "run_code", arguments: {} }, cjkOver, { spillRoot });
  expect("CJK 超字符上限中文run_code输出仍正常截断落盘",
    typeof cjkOverOut === "string" && cjkOverOut.includes("完整输出已落盘") && cjkOverOut.length < cjkOver.length, true);

  // 2026-12-23(小Neon-A): 长文/大代码「先目录、后并取」结构索引与范围合并回归
  const docLines = [
    "# 第一章 概览",
    ...Array.from({ length: 80 }, (_, i) => `概览正文第 ${i + 1} 行内容用于测试长文结构目录提取`),
    "## 第二章 实现细节",
    "export function alphaHandler(x) {",
    "  return x + 1;",
    "}",
    ...Array.from({ length: 80 }, (_, i) => `细节正文第 ${i + 1} 行内容用于触发输出截断与目录附带`),
    "export class BetaRunner {",
    "  run() { return true; }",
    "}",
    ...Array.from({ length: 60 }, (_, i) => `尾部正文第 ${i + 1} 行`),
  ].join("\n");
  const toc = og.buildStructureIndex(docLines);
  expect("TOC buildStructureIndex 提取章节/函数/类",
    toc.items.length === 4 && toc.items[0].kind === "h1" && toc.items[2].title === "alphaHandler" && toc.items[3].kind === "class",
    true);
  const sliced = og.extractLineRanges(docLines, [[1, 3], [2, 5], [82, 85]]);
  expect("TOC extractLineRanges 合并重叠区间并精确切片",
    sliced.length === 2 && sliced[0].start === 1 && sliced[0].end === 5 && sliced[1].start === 82 && sliced[1].end === 85,
    true);
  const tocTrunc = og.truncateText(docLines, { tool: "run_code", spillRoot });
  expect("TOC 截断落盘附带结构目录且总长<=6800且fixHint无句号",
    tocTrunc.changed && tocTrunc.text.includes("[结构目录") && tocTrunc.text.length <= 6800 && !tocTrunc.fixHint.includes("。"),
    true);

  // v7.1: ~6KB / 200 行中文日志不因 >180 行被误截(MIN_LINE_TRUNC_BYTES=8192)
  const cjkLog200 = Array.from({ length: 200 }, (_, i) => `日志行${String(i + 1).padStart(3, "0")} 记录任务状态正常`).join("\n");
  const cjkLog200Bytes = Buffer.byteLength(cjkLog200, "utf8");
  const cjkLog200Out = og.guardResult({ name: "run_code", arguments: {} }, cjkLog200, { spillRoot });
  expect("CJK v7.1 ~6KB/200行中文日志不误截",
    cjkLog200Bytes > 4096 && cjkLog200Bytes < 8192 && cjkLog200Out === cjkLog200,
    true);

  if (typeof effectDispose === "function") effectDispose();
  expect("INTEGRATION ctx.effect卸载清除监听", handler === null && postHandler === null);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(bad === 0 ? "CASES PASS" : "CASES FAIL " + bad);
process.exit(bad === 0 ? 0 : 1);
