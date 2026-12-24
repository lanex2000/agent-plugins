#!/usr/bin/env node
/**
 * 做什么: 反重力自研三插件统一回归门禁(一条命令,目标<=15秒):全量node --check + everything-search/context-guard/chief-partner 离线探针与stdio JSON-RPC契约
 * 入口: node verify-agy-plugins.mjs
 * 判据: 全部PASS且exit 0;任一FAIL打印细节并exit 1;临时状态全隔离在系统tmp末尾清理
 * 变更: 2026-12-14架构升级新建;2026-12-16 safety-guard 9类绕过回归接入;2026-12-17(Gemini 4 Neon): lockFlow串行+160行文件真测、runNode超时控制、safety-guard 66条用例、es-circuit-open与schema预算检查、chief-partner零全角句号与Opus/Sonnet 5.5对齐校验
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// === 测试常量与辅助工具 ===
const HERE = path.dirname(fileURLToPath(import.meta.url));
const B = (...parts) => parts.join("");
const T0 = Date.now();
const TMP = fs.mkdtempSync(path.join(tmpdir(), "agy-verify-"));
const results = [];
let pass = 0;
let fail = 0;
let skip = 0;
const SUB_PLUGINS = ["chief-partner", "context-guard", "everything-search"];

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectJsFiles(full, out);
    else if (ent.isFile() && /\.(?:mjs|js)$/.test(ent.name)) out.push(full);
  }
  return out;
}

function check(name, cond, detail = "") {
  if (cond) { pass += 1; results.push(`PASS ${name}${detail ? " " + detail : ""}`); }
  else { fail += 1; results.push(`FAIL ${name}${detail ? " " + detail : ""}`); }
}

function skipCheck(name, detail = "") {
  skip += 1;
  results.push(`SKIP ${name}${detail ? " " + detail : ""}`);
}

async function runNode(args, { input = "", env = process.env, timeoutMs = 15000 } = {}) {
  const cp = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let so = "", se = "", timedOut = false, spawnErr = null;
  cp.stdout.on("data", (d) => { so += d; });
  cp.stderr.on("data", (d) => { se += d; });
  cp.stdin.on("error", () => { /* ignore EPIPE */ });
  const timer = setTimeout(() => {
    timedOut = true;
    try { cp.stdin.destroy(); } catch { /* ignore */ }
    try { cp.stdout.destroy(); } catch { /* ignore */ }
    try { cp.stderr.destroy(); } catch { /* ignore */ }
    try { cp.kill("SIGKILL"); } catch { /* ignore */ }
  }, timeoutMs);
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (code) => { if (!settled) { settled = true; resolve(code); } };
    cp.on("error", (err) => { spawnErr = err; finish(-1); });
    cp.on("close", (code) => finish(code));
  });
  try { cp.stdin.end(input); } catch { /* ignore */ }
  const code = await done;
  clearTimeout(timer);
  const errMsg = spawnErr ? String(spawnErr.message || spawnErr) : "";
  return { status: timedOut || spawnErr ? -1 : code, stdout: so, stderr: se || errMsg, timedOut };
}

function parseOut(res) {
  const s = String(res?.stdout || "").trim();
  if (!s) return null;
  try { const arr = s.split(/\r?\n/).filter(Boolean); return JSON.parse(arr[arr.length - 1]); } catch { return null; }
}

function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

// === 语法与清单校验 ===
async function verifySyntax() {
  const files = [
    ...SUB_PLUGINS.flatMap((p) => collectJsFiles(path.join(HERE, p))),
    path.join(HERE, "verify-agy-plugins.mjs"),
  ].sort();
  const res = await Promise.all(files.map((file) => runNode(["--check", file])));
  const bad = files.filter((_, i) => res[i].status !== 0);
  check("syntax node --check", bad.length === 0, `${files.length - bad.length}/${files.length}` + (bad.length ? " bad=" + bad.map((p) => path.relative(HERE, p)).join(",") : ""));
}

async function verifyManifests() {
  const errors = [];
  let checked = 0;
  for (const name of SUB_PLUGINS) {
    const dir = path.join(HERE, name);
    for (const mf of ["plugin.json", "hooks.json", "mcp_config.json"]) {
      const fp = path.join(dir, mf);
      if (!fs.existsSync(fp)) continue;
      checked += 1;
      let data;
      try { data = JSON.parse(fs.readFileSync(fp, "utf8")); } catch (e) {
        errors.push(`${name}/${mf}:invalid-json(${e?.message || e})`);
        continue;
      }
      if (mf === "plugin.json" && typeof data?.logo === "string" && data.logo.trim()) {
        const logoPath = path.resolve(dir, data.logo.trim());
        if (!fs.existsSync(logoPath)) errors.push(`${name}/${mf}:missing-logo(${data.logo})`);
      }
      if (mf === "hooks.json" && data && typeof data === "object") {
        const text = JSON.stringify(data);
        const matches = text.match(/hooks\/[A-Za-z0-9._/-]+\.mjs/g) || [];
        for (const rel of new Set(matches)) {
          if (!fs.existsSync(path.join(dir, rel))) errors.push(`${name}/${mf}:missing-hook(${rel})`);
        }
      }
    }
  }
  check("manifests json+refs", errors.length === 0, errors.length ? errors.join(";") : `${checked} manifests ok`);
}

async function verifyEverything() {
  const root = path.join(HERE, "everything-search");
  const server = path.join(root, "server");
  const core = await import(pathToFileURL(path.join(server, "core.mjs")).href);
  const content = await import(pathToFileURL(path.join(server, "content.mjs")).href);
  check("everything core exports", core.apply === undefined && typeof core.FATAL_BATCH_REASONS?.has === "function" && ["buildArgs", "decode", "renderRows", "formatRows", "formatFileLine", "normalizeQueries", "runEsWithRevive", "cacheGet", "cacheSet"].every((k) => typeof core[k] === "function"), Object.keys(core).sort().join(","));
  const a1 = core.buildArgs({ query: "foo bar", path: "C:/work", ext: "ts, .MD" }).argv;
  const a2 = core.buildArgs({ query: "a.*b", mode: "regex", ext: "js" }).argv;
  const a3 = core.buildArgs({ query: "src", mode: "path", ext: "py" }).argv;
  let badExt = false; try { core.buildArgs({ query: "x", ext: "ts) OR ext:exe" }); } catch { badExt = true; }
  const ri = a2.indexOf("-regex");
  check("everything buildArgs ext", a1.includes("ext:ts;md") && a3.includes("ext:py") && a2.includes("regex:a.*b") && ri < 0, "name/regex/path");
  check("everything ext injection", badExt, "bad ext rejected");
  const rendered = core.renderRows(JSON.stringify([{ filename: "E:/a.js", size: 2048, date_modified: 133000000000000000 }]), 5);
  check("everything renderRows files", rendered.count === 1 && rendered.files[0].path === "E:/a.js" && rendered.files[0].size === 2048, JSON.stringify(rendered.files[0]));
  const ffItem = typeof core.formatFileLine === "function" ? core.formatFileLine({ path: "E:/notes.txt", size: 12, mtime: "2026-12-14 00:00" }) : "";
  const ffLine = typeof core.formatFileLine === "function" ? core.formatFileLine({ path: "E:/a.js", line: 3, preview: "abc" }) : "";
  check("everything formatFileLine export", ffItem.includes("E:/notes.txt") && ffItem.includes("12 B") && ffLine === "E:/a.js:3  abc", "item path+size/mtime and line branch");
  const evDir = path.join(TMP, "ev"); mkdirp(evDir);
  fs.writeFileSync(path.join(evDir, "a.txt"), "hello alpha\nsecond hello\n", "utf8");
  fs.writeFileSync(path.join(evDir, "b.log"), "hello alpha\n", "utf8");
  fs.writeFileSync(path.join(evDir, "long.txt"), "x".repeat(9000) + "\nhello after\n", "utf8");
  const truncDir = path.join(TMP, "ev-trunc"); mkdirp(truncDir);
  fs.writeFileSync(path.join(truncDir, "bigmatches.txt"), Array.from({ length: 50 }, () => "NEEDLE " + "x".repeat(193)).join("\n") + "\n", "utf8");
  const inv = content.searchContent({ content: "([", literal: false, path: evDir });
  const unsafe = content.searchContent({ content: "(a+)+$", literal: false, path: evDir });
  const rx = content.searchContent({ content: "hello.*alpha", literal: false, path: evDir });
  const exOnly = content.searchContent({ content: "hello", literal: true, path: evDir, ext: "log" });
  check("content invalid/unsafe regex", inv.ok === false && inv.reason === "invalid-regex" && unsafe.ok === false && unsafe.reason === "unsafe-regex");
  check("content regex/longline/ext", rx.ok && rx.files.length === 2 && content.lineMatches("x".repeat(9000), "x+", false, false) === false && exOnly.files.length === 1 && exOnly.files[0].path.endsWith("b.log"));
  const truncRes = content.searchContent({ content: "NEEDLE", literal: true, path: truncDir, max: 60 });
  check("content 6000 truncation flag+tail", truncRes.ok && truncRes.truncated === true && truncRes.lines.length > 6000 && truncRes.lines.endsWith("……（截断）"), `len=${truncRes.lines.length}`);
  const sync = await runNode([path.join(root, "scripts", "sync-check-dsh.mjs"), "--check"]);
  check("everything sync-check-dsh", sync.status === 0 && /SYNC_CHECK: 8\/8 matched/.test(sync.stdout), String(sync.stdout || "").trim().split(/\r?\n/).pop());
  const mcpDir = path.join(TMP, "mcp"); mkdirp(path.join(mcpDir, "sub", "deep"));
  fs.writeFileSync(path.join(mcpDir, "a.txt"), "needle alpha\nsecond needle\n", "utf8");
  fs.writeFileSync(path.join(mcpDir, "b.log"), "needle gamma\n", "utf8");
  fs.writeFileSync(path.join(mcpDir, "sub", "deep", "c.txt"), "needle deep\n", "utf8");
  const siblingDshEv = path.join(HERE, "..", "01-DSH插件", "dsh-toolbox", "lib", "everything");
  const realEsTargetDir = fs.existsSync(siblingDshEv) ? siblingDshEv : mcpDir;
  const reqs = [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "everything_find", arguments: { queries: ["content:needle", "content:alpha"], path: mcpDir, max: 10 } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "everything_find", arguments: { query: "index", path: realEsTargetDir, ext: "js", max: 5 } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "everything_find", arguments: { content: "needle", path: mcpDir, depth: 1, max: 10 } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "everything_find", arguments: { content: "needle", path: mcpDir, depth: 5, max: 10 } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "everything_find", arguments: { queries: ["a.txt", "b.log"], path: mcpDir, max: 10 } } },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "everything_find", arguments: { queries: ["content:alpha", "content:second"], path: mcpDir, max: 10 } } },
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "everything_find", arguments: { content: "needle", path: mcpDir, max: 10, timeBudgetMs: 3000, maxMatchesPerFile: 5, maxMatchesChars: 4096 } } }
  ];
  const mcp = await runNode([path.join(server, "everything-mcp.mjs")], { input: reqs.map((r) => JSON.stringify(r)).join("\n") + "\n" });
  const msgs = new Map();
  String(mcp.stdout || "").trim().split(/\r?\n/).forEach((line) => { try { const m = JSON.parse(line); if (m && m.id !== undefined) msgs.set(m.id, m); } catch { /* ignore */ } });
  const tool = msgs.get(1)?.result?.tools?.[0];
  const props = tool?.inputSchema?.properties || {};
  check("mcp tools/list depth+queries", props.depth?.type === "integer" && props.queries?.type === "array" && props.queries?.items?.type === "string" && !/闸|拆分调用/.test(tool?.description || ""));
  const toolData = (id) => { try { return JSON.parse(msgs.get(id)?.result?.content?.[0]?.text || "null"); } catch { return null; } };
  // 校验 schema 放行 timeBudgetMs/maxMatchesPerFile/maxMatchesChars 及 es-circuit-open 熔断映射
  const schemaExtraOk = props.timeBudgetMs?.type === "integer" && props.maxMatchesPerFile?.type === "integer" && props.maxMatchesChars?.type === "integer";
  const extraCall = toolData(8);
  check("mcp schema budget+match limits", schemaExtraOk && extraCall?.ok === true && extraCall.count >= 1, `props=${schemaExtraOk} count=${extraCall?.count}`);
  const qres = toolData(2);
  const qkeys = Array.isArray(qres?.files) ? qres.files.map((x) => `${x.path}#${x.line}`) : [];
  const qline = toolData(7);
  const qlkeys = Array.isArray(qline?.files) ? qline.files.map((x) => `${x.path}#${x.line}`) : [];
  check("mcp queries batch dedupe (path#line)", qres?.ok === true && Array.isArray(qres.batch) && qres.batch.length === 2 && qkeys.length === 3 && new Set(qkeys).size === 3 && qres.nextOffset === 0 && qline?.ok === true && qlkeys.length === 2 && new Set(qlkeys).size === 2, `files=${qkeys.length} sameFileDiffLine=${qlkeys.length} nextOffset=${qres?.nextOffset}`);
  const isWin = process.platform === "win32";
  const qname = toolData(6);
  const qnameLines = String(qname?.lines || "");
  const qnameFiles = Array.isArray(qname?.files) ? qname.files.map((x) => x.path) : [];
  const qnameBody = qnameLines.split(/\r?\n/).filter((l) => l.trim() && !/^\[\d+\/\d+\]/.test(l));
  const qnameOnlySize = qnameBody.length > 0 && qnameBody.every((l) => /^\s*\([^)]*\)\s*$/.test(l));
  const qnameHasPaths = qnameFiles.length === 2 && qnameFiles.every((p) => qnameLines.includes(p)) && qnameBody.some((l) => l.includes("a.txt")) && qnameBody.some((l) => l.includes("b.log"));
  if (isWin) check("mcp queries batch lines keep paths", qname?.ok === true && qname?.count === 2 && qnameHasPaths && !qnameOnlySize, "files=" + qnameFiles.length + " body=" + qnameBody.length);
  else skipCheck("mcp queries batch lines keep paths", "skip on non-win32 (no es.exe)");
  const eres = toolData(3);
  const efiles = Array.isArray(eres?.files) ? eres.files.map((x) => x.path) : [];
  if (isWin) check("mcp ext real-es", eres?.ok === true && eres.count >= 1 && efiles.length >= 1 && efiles.every((p) => /\.js$/i.test(p)) && efiles.some((p) => /index\.js$/i.test(p)), `count=${eres?.count} files=${efiles.length}`);
  else skipCheck("mcp ext real-es", "skip on non-win32 (no es.exe)");
  const d1 = toolData(4); const d5 = toolData(5);
  const dp1 = Array.isArray(d1?.files) ? d1.files.map((x) => x.path) : [];
  const dp5 = Array.isArray(d5?.files) ? d5.files.map((x) => x.path) : [];
  const depthOk = d1?.ok === true && dp1.length === 2 && !dp1.some((p) => String(p).endsWith("c.txt")) && d5?.ok === true && dp5.some((p) => String(p).endsWith("c.txt"));
  check("mcp content depth", Boolean(depthOk), `depth1=${dp1.length} depth5=${dp5.length}`);
  const hasCircuitFatal = core.FATAL_BATCH_REASONS.has("es-circuit-open");
  if (!isWin) {
    const fakeEs = path.join(TMP, "fake-es-ipc.sh");
    fs.writeFileSync(fakeEs, "#!/bin/sh\necho \"IPC not found\" >&2\nexit 1\n", "utf8");
    fs.chmodSync(fakeEs, 0o755);
    // 串行喂入 3 次失败触发熔断器后，再发批量查询验证 es-circuit-open 立即中止
    const cbBatch = await new Promise((resolve) => {
      const cp = spawn(process.execPath, [path.join(server, "everything-mcp.mjs")], {
        env: { ...process.env, AGY_EVERYTHING_ES: fakeEs },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const seq = [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "everything_find", arguments: { query: "q1" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "everything_find", arguments: { query: "q2" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "everything_find", arguments: { query: "q3" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "everything_find", arguments: { queries: ["b1", "b2", "b3"] } } }
      ];
      let idx = 0;
      let buf = "";
      const timer = setTimeout(() => { try { cp.kill("SIGKILL"); } catch {} resolve(null); }, 8000);
      const sendNext = () => {
        if (idx < seq.length) cp.stdin.write(JSON.stringify(seq[idx++]) + "\n");
        else cp.stdin.end();
      };
      cp.stdout.on("data", (d) => {
        buf += d;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === 4) {
            clearTimeout(timer);
            cp.stdin.end();
            try { resolve(JSON.parse(msg?.result?.content?.[0]?.text || "null")); } catch { resolve(null); }
            return;
          }
          sendNext();
        }
      });
      cp.on("close", () => { clearTimeout(timer); resolve(null); });
      sendNext();
    });
    check("mcp circuit-open fatal batch abort", hasCircuitFatal && cbBatch?.ok === false && cbBatch?.reason === "es-circuit-open" && Array.isArray(cbBatch?.batch) && cbBatch.batch.length === 1, `reason=${cbBatch?.reason} batchLen=${cbBatch?.batch?.length}`);
  } else {
    check("mcp circuit-open fatal batch abort", hasCircuitFatal, "FATAL_BATCH_REASONS.has(es-circuit-open)");
  }
}

// === context-guard全量验证 ===
async function verifyContextGuard() {
  const root = path.join(HERE, "context-guard");
  const hooks = path.join(root, "hooks");
  const dataDir = path.join(TMP, "cg-data"); mkdirp(dataDir);
  const stateDir = path.join(dataDir, "state");
  const env = () => ({ ...process.env, PLUGIN_DATA: dataDir });
  const call = async (hook, payload) => parseOut(await runNode([path.join(hooks, hook)], { input: JSON.stringify(payload), env: env() }));
  const stateOf = (cid) => JSON.parse(fs.readFileSync(path.join(stateDir, cid + ".json"), "utf8"));
  const small = path.join(TMP, "cg-small.txt"); fs.writeFileSync(small, "hello\n", "utf8");
  const cpLine = JSON.stringify({ type: "CHECKPOINT" }) + "\n";
  const txFlow = async () => {
    const tx = path.join(TMP, "cg-tx.jsonl");
    const pinSec = Math.floor(Date.now() / 1000) - 5;
    fs.writeFileSync(tx, cpLine + JSON.stringify({ type: "GENERIC", content: "a" }) + "\n", "utf8");
    fs.utimesSync(tx, pinSec, pinSec);
    await call("read-guard.mjs", { conversationId: "c-tx", transcriptPath: tx, toolCall: { args: { Path: small } } });
    const ts1 = stateOf("c-tx");
    const initialSize = fs.statSync(tx).size;
    const rawTx = fs.readFileSync(tx, "utf8");
    fs.writeFileSync(tx, rawTx.replace("CHECKPOINT", "CHECKPOINX"), "utf8");
    fs.utimesSync(tx, pinSec, pinSec);
    await call("read-guard.mjs", { conversationId: "c-tx", transcriptPath: tx, toolCall: { args: { Path: small } } });
    const zero = stateOf("c-tx");
    fs.writeFileSync(tx, rawTx, "utf8");
    fs.appendFileSync(tx, cpLine, "utf8");
    await call("read-guard.mjs", { conversationId: "c-tx", transcriptPath: tx, toolCall: { args: { Path: small } } });
    const ts2 = stateOf("c-tx");
    fs.appendFileSync(tx, cpLine.slice(0, 10), "utf8");
    await call("read-guard.mjs", { conversationId: "c-tx", transcriptPath: tx, toolCall: { args: { Path: small } } });
    const ts3 = stateOf("c-tx");
    fs.appendFileSync(tx, cpLine.slice(10), "utf8");
    await call("read-guard.mjs", { conversationId: "c-tx", transcriptPath: tx, toolCall: { args: { Path: small } } });
    const ts4 = stateOf("c-tx");
    await call("read-guard.mjs", { conversationId: "c-tx", toolCall: { args: { Path: small } } });
    const tsKeep = stateOf("c-tx");
    return { ts1, initialSize, zero, ts2, ts3, ts4, tsKeep, tx };
  };
  const sliceFlow = async () => {
    const big = path.join(TMP, "cg-big.txt");
    fs.writeFileSync(big, Array.from({ length: 2000 }, (_, i) => "line " + i).join("\n") + "\n", "utf8");
    const s801 = await call("read-guard.mjs", { conversationId: "c-slice", toolCall: { args: { Path: big, StartLine: 801 } } });
    const sparse = path.join(TMP, "cg-sparse.txt");
    fs.writeFileSync(sparse, Array.from({ length: 25 }, (_, i) => "S" + i + " " + "x".repeat(2000)).join("\n") + "\n", "utf8");
    const sp = await call("read-guard.mjs", { conversationId: "c-sparse", toolCall: { args: { Path: sparse } } });
    const wide = await call("read-guard.mjs", { conversationId: "c-sparse-wide", toolCall: { args: { Path: sparse, StartLine: 1, EndLine: 300 } } });
    const spDup1 = await call("read-guard.mjs", { conversationId: "c-sparse-dup", toolCall: { args: { Path: sparse } } });
    const spDup2 = await call("read-guard.mjs", { conversationId: "c-sparse-dup", toolCall: { args: { Path: sparse } } });
    const invRange = await call("read-guard.mjs", { conversationId: "c-inv", toolCall: { args: { Path: big, StartLine: 50, EndLine: 20 } } });
    const longLines = path.join(TMP, "cg-longlines.txt");
    fs.writeFileSync(longLines, Array.from({ length: 20 }, (_, i) => "L" + i + " " + "a".repeat(6000)).join("\n") + "\n", "utf8");
    const ll = await call("read-guard.mjs", { conversationId: "c-ll", toolCall: { args: { Path: longLines } } });
    return { s801, sp, wide, spDup1, spDup2, invRange, ll };
  };
  const singleFlow = async () => {
    const huge = path.join(TMP, "cg-huge.json"); fs.writeFileSync(huge, "x".repeat(30000), "utf8");
    const hd = await call("read-guard.mjs", { conversationId: "c-one", toolCall: { args: { Path: huge } } });
    const hb = await call("read-guard.mjs", { conversationId: "c-one", toolCall: { args: { Path: huge, ByteOffset: 0 } } });
    return { hd, hb };
  };
  const parallelFlow = async () => {
    const parFiles = Array.from({ length: 8 }, (_, i) => { const p = path.join(TMP, `cg-par${i}.txt`); fs.writeFileSync(p, Array.from({ length: 200 }, (_, j) => "file " + i + " line " + j).join("\n") + "\n", "utf8"); return p; });
    await Promise.all(parFiles.map((p) => call("read-guard.mjs", { conversationId: "c-merge", toolCall: { args: { Path: p } } })));
    return { ms: stateOf("c-merge"), lockLeft: fs.existsSync(path.join(stateDir, "c-merge.json.lock")) };
  };
  const budgetFlow = async () => {
    const bwTx = path.join(TMP, "cg-bw.jsonl");
    fs.writeFileSync(bwTx, JSON.stringify({ type: "PLANNER_RESPONSE", model: "m", input_tokens: 340000, cache_read_tokens: 0 }) + "\n" + JSON.stringify({ type: "GENERIC", content: "y".repeat(200000) }) + "\n", "utf8");
    const bw1 = await call("budget-watch.mjs", { conversationId: "c-bw", transcriptPath: bwTx });
    const bw2 = await call("budget-watch.mjs", { conversationId: "c-bw", transcriptPath: bwTx });
    // 压缩后尚无新PLANNER_RESPONSE时,必须被CHECKPOINT拦住返回{}并清零alerted,严禁读旧用量毒化
    fs.appendFileSync(bwTx, cpLine, "utf8");
    const bwPostCp = await call("budget-watch.mjs", { conversationId: "c-bw", transcriptPath: bwTx });
    const bwsPostCp = stateOf("c-bw");
    // 压缩后再次涨到65%应正常重新告警
    fs.appendFileSync(bwTx, JSON.stringify({ type: "PLANNER_RESPONSE", model: "m", input_tokens: 340000, cache_read_tokens: 0 }) + "\n", "utf8");
    const bw3 = await call("budget-watch.mjs", { conversationId: "c-bw", transcriptPath: bwTx });
    const bws = stateOf("c-bw");
    // 低水位自愈迟滞: 回落至<50%时自动清空残留alerted
    fs.appendFileSync(bwTx, JSON.stringify({ type: "PLANNER_RESPONSE", model: "m", input_tokens: 50000, cache_read_tokens: 0 }) + "\n", "utf8");
    const bwLow = await call("budget-watch.mjs", { conversationId: "c-bw", transcriptPath: bwTx });
    const bwsLow = stateOf("c-bw");
    return { bw1, bw2, bwPostCp, bwsPostCp, bw3, bws, bwLow, bwsLow, bwTx };
  };
  const outputFlow = async () => {
    const art = path.join(TMP, "cg-art"); const stepDir = path.join(art, ".system_generated", "steps", "7"); mkdirp(stepDir);
    const bigText = Array.from({ length: 200 }, (_, i) => "LINE" + i + " " + "z".repeat(100)).join("\n") + "\n";
    fs.writeFileSync(path.join(stepDir, "output.txt"), bigText, "utf8");
    const ogPayload = { toolCall: { id: "t1", name: "run_command", args: { CommandLine: "node x" } }, stepIdx: 7, artifactDirectoryPath: art, conversationId: "c12345678-aaaa-bbbb-cccc-ddddeeeeffff" };
    const og = await call("output-guard.mjs", ogPayload);
    const spillDir = path.join(art, "scratch", "tool-outputs");
    const spillFiles = fs.existsSync(spillDir) ? fs.readdirSync(spillDir).filter((f) => /^c1234567-[0-9a-f]{8}-step7\.txt$/.test(f)) : [];
    const spill = spillFiles.length ? path.join(spillDir, spillFiles[0]) : path.join(spillDir, "c1234567-step7.txt");
    const ov = og?.overwriteResult || "";
    fs.writeFileSync(path.join(stepDir, "output.txt"), ov, "utf8");
    const ogIdem = await call("output-guard.mjs", ogPayload);
    fs.writeFileSync(path.join(stepDir, "output.txt"), "short\n", "utf8");
    const ogShort = await call("output-guard.mjs", ogPayload);
    fs.rmSync(path.join(stepDir, "output.txt"));
    const ogMissing = await call("output-guard.mjs", ogPayload);
    return { ov, spill, bigText, ogIdem, ogShort, ogMissing };
  };
  const safetyFlow = async () => {
    const forcePush = B("git", " push ", "--", "force origin main");
    const sgCases = [
      ["deny", forcePush],
      ["deny", B("git", " push ", "-f")],
      ["deny", B("git", " push origin ", "+", "main")],
      ["deny", B("git ", "re", "set ", "--", "hard")],
      ["deny", B("git ", "cle", "an -fd")],
      ["deny", B("git bra", "nch -", "D old")],
      ["deny", B("r", "m", " -rf ", ".git")],
      ["deny", B("r", "m", " -rf ", "\"", ".g", "it\"")],
      ["deny", B("Remo", "ve-Item", " -Recurse -Force ", "\"C:\\work\\DSH-Plugins\\.g", "it\"")],
      ["deny", B("g", "it re", "set ", "\"--ha", "rd\"")],
      ["deny", B("pwsh -Com", "mand ", "\"g", "it push ", "--fo", "rce\"")],
      ["ask", B("git", " push origin main")],
      ["allow", "echo \"" + forcePush + "\""],
      ["allow", "echo '" + B("git ", "re", "set ", "--", "hard") + "'"],
      ["allow", B("Write-Output ", "\"", "g", "it push ", "--fo", "rce origin main\"")],
      ["allow", B("git ", "commit -m ", "\"fix: keep quoted args\"")],
      ["allow", "git status # " + forcePush],
      ["allow", "ls -la"]
    ];
    const pathCases = [
      ["write_file", "C:/work/DSH-Plugins/bmpt-preset/cordis.patch.yml", "deny"],
      ["write_file", "C:/work/DSH-Plugins/dsh-ops/lib/x.js", "deny"],
      ["write_file", "C:/work/DSH-Plugins/docs/归档/a.md", "deny"],
      ["write_file", "C:/Users/demo/.astrbot/data/astrbot.db", "deny"],
      ["edit_file", "C:/Users/demo/.astrbot/data/plugins/x/a.sqlite3-wal", "deny"],
      ["write_file", "C:/work/DSH-Plugins/foo/../docs/归档/x.md", "deny"],
      ["write_file", "C:/Users/demo/.astrbot/data/plugins/astr-core/core_guard.py", "allow"],
      ["edit_file", "C:/work/a.txt", "allow"]
    ];
    const cmdRes = await Promise.all(sgCases.map(([, cmd]) => runNode([path.join(hooks, "safety-guard.mjs")], { input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: cmd } } }) })));
    const pathRes = await Promise.all(pathCases.map(([name, p]) => runNode([path.join(hooks, "safety-guard.mjs")], { input: JSON.stringify({ toolCall: { name, args: { Path: p } } }) })));
    const sgBad = sgCases.map(([want], i) => ({ want, got: parseOut(cmdRes[i])?.decision })).filter((x) => x.want !== x.got);
    const pathBad = pathCases.map(([name, p, want], i) => ({ p, want, got: parseOut(pathRes[i])?.decision })).filter((x) => x.want !== x.got);
    return { sgTotal: sgCases.length, sgBad, pathTotal: pathCases.length, pathBad };
  };
  const auditFlow = async () => {
    const brain = path.join(TMP, "cg-brain"); const logs = path.join(brain, "sess-test", ".system_generated", "logs"); mkdirp(logs);
    const auditCalls = [
      { name: "read_file", args: { Path: "C:\\work\\Data\\Foo.TXT", StartLine: 1, EndLine: 10 } },
      { name: "read_file", args: { Path: "C:/work/Data/Foo.TXT" } },
      { name: "read_file", args: { Path: "C:\\work\\data\\foo.txt" } },
      { name: "read_file", args: { Path: "C:\\work\\Data\\Bar.txt", StartLine: 1, EndLine: 50 } },
      { name: "read_file", args: { Path: "C:/work/Data/Bar.txt" } },
      { name: "read_file", args: { Path: "C:\\work\\Data\\Bar.txt" } }
    ];
    fs.writeFileSync(path.join(logs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: "m", input_tokens: 1000, cache_read_tokens: 0, tool_calls: auditCalls }) + "\n", "utf8");
    const ar = await runNode([path.join(root, "scripts", "audit.mjs"), "--brain", brain, "--id", "sess-test"]);
    const row = String(ar.stdout || "").split(/\r?\n/).find((l) => l.includes("sess-tes"));
    return { status: ar.status, dup: row ? Number(row.split("|")[6].trim()) : NaN };
  };
  const lockFlow = async () => {
    const lockConv = "c-lockfail";
    mkdirp(stateDir);
    const lockTarget = path.join(TMP, "cg-lock-160.txt");
    fs.writeFileSync(lockTarget, Array.from({ length: 160 }, (_, i) => "L" + i).join("\n") + "\n", "utf8");
    const lockPath = path.join(stateDir, lockConv + ".json.lock");
    fs.writeFileSync(lockPath, "probe", "utf8");
    const t0 = Date.now();
    const res = await call("read-guard.mjs", { conversationId: lockConv, toolCall: { args: { Path: lockTarget } } });
    return { res, elapsed: Date.now() - t0, stateExists: fs.existsSync(path.join(stateDir, lockConv + ".json")), lockPath };
  };
  const [txR, sliceR, singleR, parR, budgetR, outR, safeR, auditR] = await Promise.all([txFlow(), sliceFlow(), singleFlow(), parallelFlow(), budgetFlow(), outputFlow(), safetyFlow(), auditFlow()]);
  // 独立串行跑 lockFlow，避免高并发子进程调度拉长计时窗口
  const lockR = await lockFlow();
  const sgReg = await runNode([path.join(root, "test", "safety-guard.cases.mjs")]);
  const ts1 = txR.ts1;
  check("read-guard tx persist", ts1.txPath === txR.tx && ts1.txSize === txR.initialSize && typeof ts1.txMtimeMs === "number" && ts1.compactions === 1 && ts1.txCarry === "", `compactions=${ts1.compactions} size=${ts1.txSize}`);
  check("read-guard tx zero-io reuse", txR.zero.compactions === 1 && txR.zero.txSize === ts1.txSize, "size+mtime unchanged reuses persisted count");
  check("read-guard tx incremental", txR.ts2.compactions === 2 && txR.ts3.txCarry === cpLine.slice(0, 10) && txR.ts3.compactions === 2 && txR.ts4.txCarry === "" && txR.ts4.compactions === 3 && txR.ts4.txSize === fs.statSync(txR.tx).size, `counts=${ts1.compactions},${txR.ts2.compactions},${txR.ts4.compactions}`);
  check("read-guard missing transcript keeps state", txR.tsKeep.compactions === txR.ts4.compactions && txR.tsKeep.txPath === txR.ts4.txPath && txR.tsKeep.txCarry === txR.ts4.txCarry, `compactions=${txR.tsKeep.compactions}`);
  const s801 = sliceR.s801;
  check("read-guard StartLine801", s801?.decision === "allow" && s801?.overwrite?.StartLine === 801 && s801?.overwrite?.EndLine === 1000 && stateOf("c-slice").reads.slice(-1)[0].e === 1000, JSON.stringify(s801?.overwrite));
  const sp = sliceR.sp;
  check("read-guard sparse25", sp?.decision === "allow" && sp?.overwrite?.StartLine === 1 && sp?.overwrite?.EndLine === 25 && !/1-200/.test(sp?.reason || "") && /25 行/.test(sp?.reason || ""), JSON.stringify(sp?.overwrite));
  const wide = sliceR.wide;
  check("read-guard wide slice clamp", wide?.decision === "allow" && wide?.overwrite?.StartLine === 1 && wide?.overwrite?.EndLine === 25 && stateOf("c-sparse-wide").reads.slice(-1)[0].e === 25, JSON.stringify(wide?.overwrite));
  check("read-guard sparse full-read dedupe", sliceR.spDup1?.decision === "allow" && sliceR.spDup2?.decision === "deny" && /已在本会话读取过/.test(sliceR.spDup2?.reason || ""), `${sliceR.spDup1?.decision}/${sliceR.spDup2?.decision}`);
  check("read-guard inverted range + >4KB avg line cap", sliceR.invRange?.overwrite?.StartLine === 50 && sliceR.invRange?.overwrite?.EndLine === 50 && sliceR.ll?.overwrite?.EndLine <= 4, `inv=${JSON.stringify(sliceR.invRange?.overwrite)} ll=${JSON.stringify(sliceR.ll?.overwrite)}`);
  check("read-guard single-line 30KB", singleR.hd?.decision === "deny" && /ByteOffset/.test(singleR.hd?.reason || "") && singleR.hb?.decision === "allow", `${singleR.hd?.decision}/${singleR.hb?.decision}`);
  check("read-guard parallel state lock", parR.ms.reads.length === 8 && new Set(parR.ms.reads.map((r) => r.p)).size === 8 && !parR.lockLeft, `reads=${parR.ms.reads.length} lockLeft=${parR.lockLeft}`);
  check("read-guard lock timeout fail-open no write", lockR.res?.decision === "allow" && lockR.elapsed >= 1300 && lockR.elapsed < 4000 && lockR.stateExists === false, `elapsed=${lockR.elapsed} stateWritten=${lockR.stateExists}`);
  const bw1m = budgetR.bw1?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  const bw3m = budgetR.bw3?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  const bwAlerted = Array.isArray(budgetR.bws.alerted) ? budgetR.bws.alerted : [];
  const bwPostCpAlerted = Array.isArray(budgetR.bwsPostCp.alerted) ? budgetR.bwsPostCp.alerted : [];
  const bwLowAlerted = Array.isArray(budgetR.bwsLow.alerted) ? budgetR.bwsLow.alerted : [];
  check("budget-watch >128KB tail + CHECKPOINT barrier + self-heal", /65% 水位/.test(bw1m) && Object.keys(budgetR.bw2 || {}).length === 0 && Object.keys(budgetR.bwPostCp || {}).length === 0 && bwPostCpAlerted.length === 0 && /65% 水位/.test(bw3m) && budgetR.bws.compactions === 1 && budgetR.bws.txPath === budgetR.bwTx && bwAlerted.length === 1 && bwAlerted[0] === 65 && Object.keys(budgetR.bwLow || {}).length === 0 && bwLowAlerted.length === 0 && budgetR.bwsLow.txSize === fs.statSync(budgetR.bwTx).size, "compact=" + budgetR.bws.compactions + " postCp=" + JSON.stringify(bwPostCpAlerted) + " alerted=" + JSON.stringify(bwAlerted) + " low=" + JSON.stringify(bwLowAlerted));
  const ov = outR.ov;
  check("output-guard >10KB spill", typeof ov === "string" && ov.includes(outR.spill) && ov.includes(Buffer.byteLength(outR.bigText, "utf8") + "B") && ov.includes("行数:200") && ov.includes("LINE0") && ov.includes("LINE199") && fs.existsSync(outR.spill) && fs.readFileSync(outR.spill, "utf8") === outR.bigText, `len=${ov.length}`);
  check("output-guard fail-open {}, idempotent", Object.keys(outR.ogIdem || {}).length === 0 && Object.keys(outR.ogShort || {}).length === 0 && Object.keys(outR.ogMissing || {}).length === 0, "missing/short/banner=>{}");
  check("safety-guard run_command deny/ask/allow", safeR.sgBad.length === 0, `${safeR.sgTotal - safeR.sgBad.length}/${safeR.sgTotal}` + (safeR.sgBad.length ? " bad=" + JSON.stringify(safeR.sgBad) : ""));
  check("safety-guard paths deny/allow", safeR.pathBad.length === 0, `${safeR.pathTotal - safeR.pathBad.length}/${safeR.pathTotal}` + (safeR.pathBad.length ? " bad=" + JSON.stringify(safeR.pathBad) : ""));
  check("safety-guard bypass + local-test regression", sgReg.status === 0 && /CASES PASS (\d+)\/\1/.test(sgReg.stdout), String(sgReg.stdout || "").trim().split(/\r?\n/).pop());
  check("audit path-normalize + DupFullRead", auditR.status === 0 && auditR.dup === 2, `dup=${auditR.dup}`);
}

// === chief-partner全量验证 ===
async function verifyChiefPartner() {
  const root = path.join(HERE, "chief-partner");
  const hook = path.join(root, "hooks", "model-identity.mjs");
  const dirOf = (name) => { const d = path.join(TMP, name); mkdirp(d); return d; };
  const call = async (payload, dir) => parseOut(await runNode([hook], { input: JSON.stringify(payload), env: { ...process.env, PLUGIN_DATA: dir } })) || {};
  const msgOf = (res) => res?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  const mapFlow = async () => {
    const dir = dirOf("cp-map");
    const maps = [["opus", "Claude Opus 5.5"], ["sonnet", "Claude Sonnet 5.5"], ["neon", "Gemini 4 Neon"], ["carbon", "Gemini 4 Carbon"], ["hydrogen", "Gemini 4 Hydrogen"], ["helium", "Gemini 4 Helium"]];
    const mapRes = await Promise.all(maps.map(([code], i) => call({ conversationId: "m-" + i, modelName: "Orchestrator (" + code + ")" }, dir)));
    const mapBad = maps.filter(([, want], i) => !msgOf(mapRes[i]).includes("当前会话激活模型为 " + want)).map(([c]) => c);
    return { mapBad, total: maps.length };
  };
  const txFlow = async () => {
    const dir = dirOf("cp-tx-data");
    const stateFile = path.join(dir, "session-models.json");
    const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const tx = path.join(TMP, "cp-tx.jsonl");
    const cpLine = JSON.stringify({ type: "CHECKPOINT" }) + "\n";
    const modelLine = (m) => JSON.stringify({ type: "PLANNER_RESPONSE", model: m, input_tokens: 10, cache_read_tokens: 0 }) + "\n";
    fs.writeFileSync(tx, modelLine("Orchestrator (carbon)"), "utf8");
    const initialSize = fs.statSync(tx).size;
    const r1 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 0 }, dir);
    const e1 = state()["c-inc"];
    const r2 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    const e2 = state()["c-inc"];
    fs.appendFileSync(tx, cpLine, "utf8");
    const r3 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    fs.appendFileSync(tx, modelLine("Orchestrator (opus)"), "utf8");
    const r4 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    fs.appendFileSync(tx, cpLine.slice(0, 10), "utf8");
    await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    const e5 = state()["c-inc"];
    fs.appendFileSync(tx, cpLine.slice(10), "utf8");
    const r6 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    const e6 = state()["c-inc"];
    const r7 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: "", invocationNum: 1 }, dir);
    const e7 = state()["c-inc"];
    const r8 = await call({ conversationId: "c-inc", modelName: "auto", transcriptPath: tx, invocationNum: 1 }, dir);
    return { r1, r2, r3, r4, r6, r7, r8, e1, e2, e5, e6, e7, initialSize, tx, cpLine };
  };
  const gateFlow = async () => {
    const dir = dirOf("cp-gate");
    const stateFile = path.join(dir, "session-models.json");
    const gateIds = ["g-step1", "g-step0", "g-fence", "g-path", "g-file", "g-stack", "g-manyline", "g-ok"];
    const st = {};
    for (const cid of gateIds) st[cid] = { model: "Gemini 4 Neon", ver: "v4", l2: false, compactions: 0, txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "", txModel: "" };
    fs.writeFileSync(stateFile, JSON.stringify(st), "utf8");
    const base = (cid, input, n) => ({ conversationId: cid, modelName: "Orchestrator (neon)", lastUserInput: input, invocationNum: n });
    const gateInputs = [
      ["g-step1", "晚安", 1],
      ["g-step0", "晚安", 0],
      ["g-fence", "```js\nconsole.log(1)\n```\n晚安", 0],
      ["g-path", "看 C:\\work\\foo.js 里这个晚安", 0],
      ["g-file", "file:///C:/work/a.js 晚安", 0],
      ["g-stack", "TypeError: x is not a function\n    at foo (a.js:1:2)\n晚安", 0],
      ["g-manyline", ["一", "二", "三", "四", "五", "六", "七", "晚安"].join("\n"), 0],
      ["g-ok", "晚安", 0]
    ];
    const gateRes = await Promise.all(gateInputs.map(([cid, input, n]) => call(base(cid, input, n), dir)));
    return gateRes.map((r) => msgOf(r));
  };
  const lruFlow = async () => {
    const dir = dirOf("cp-lru");
    const sp = path.join(dir, "session-models.json");
    const seed = {};
    for (let i = 0; i < 200; i += 1) seed["p" + String(i).padStart(3, "0")] = { model: "Gemini 4 Neon", ver: "v4", l2: true, compactions: 0, txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "", txModel: "" };
    fs.writeFileSync(sp, JSON.stringify(seed), "utf8");
    const hit = await call({ conversationId: "p000", modelName: "Orchestrator (neon)", lastUserInput: "hi", invocationNum: 1 }, dir);
    const afterHit = JSON.parse(fs.readFileSync(sp, "utf8"));
    await call({ conversationId: "p200", modelName: "Orchestrator (neon)", lastUserInput: "hi", invocationNum: 1 }, dir);
    const afterAdd = JSON.parse(fs.readFileSync(sp, "utf8"));
    return { hit, afterHit, afterAdd };
  };
  const parFlow = async () => {
    const dir = dirOf("cp-par");
    await Promise.all(Array.from({ length: 8 }, (_, i) => call({ conversationId: "par" + i, modelName: "Orchestrator (neon)", lastUserInput: "hi", invocationNum: 1 }, dir)));
    const parState = JSON.parse(fs.readFileSync(path.join(dir, "session-models.json"), "utf8"));
    return { parState, lockLeft: fs.existsSync(path.join(dir, "session-models.json.lock")) };
  };
  const lockFlow = async () => {
    const dir = dirOf("cp-lock");
    const stateFile = path.join(dir, "session-models.json");
    const seed = { seed: { model: "Gemini 4 Neon", ver: "v4", l2: false, compactions: 0, txPath: "", txSize: 0, txMtimeMs: 0, txCarry: "", txModel: "" } };
    fs.writeFileSync(stateFile, JSON.stringify(seed), "utf8");
    const lockPath = stateFile + ".lock";
    fs.writeFileSync(lockPath, "probe", "utf8");
    const before = fs.readFileSync(stateFile, "utf8");
    const t0 = Date.now();
    const res = await call({ conversationId: "new-lock", modelName: "Orchestrator (neon)", lastUserInput: "hi", invocationNum: 0 }, dir);
    return { res, elapsed: Date.now() - t0, unchanged: fs.readFileSync(stateFile, "utf8") === before, lockLeft: fs.existsSync(lockPath) };
  };
  const [mapR, txR, gateMsg, lruR, parR] = await Promise.all([mapFlow(), txFlow(), gateFlow(), lruFlow(), parFlow()]);
  const lockR = await lockFlow();
  const cpTextFiles = [
    path.join(root, "README.md"),
    path.join(root, "plugin.json"),
    path.join(root, "hooks.json"),
    path.join(root, "rules", "AGENTS.md"),
    path.join(root, "skills", "partner-profile", "SKILL.md"),
    path.join(root, "skills", "local-projects", "SKILL.md"),
    path.join(root, "hooks", "model-identity.mjs"),
  ];
  const personasDir = path.join(root, "personas");
  for (const name of fs.readdirSync(personasDir)) {
    const sub = path.join(personasDir, name);
    if (!fs.statSync(sub).isDirectory()) continue;
    for (const f of fs.readdirSync(sub)) {
      if (f.endsWith(".md")) cpTextFiles.push(path.join(sub, f));
    }
  }
  const periodHits = cpTextFiles.filter((f) => fs.readFileSync(f, "utf8").includes("\u3002")).map((f) => path.relative(root, f));
  check("chief zero fullwidth period (U+3002)", periodHits.length === 0, periodHits.length ? "hits=" + periodHits.join(",") : `${cpTextFiles.length} files clean`);
  check("chief orchestrator mapping", mapR.mapBad.length === 0, mapR.mapBad.length ? "bad=" + mapR.mapBad.join(",") : "opus5.5/sonnet5.5/neon/carbon/hydrogen/helium");
  const e1 = txR.e1;
  check("chief tx persist", /Gemini 4 Carbon/.test(msgOf(txR.r1)) && e1.txPath === txR.tx && e1.txSize === txR.initialSize && e1.txModel === "Orchestrator (carbon)" && e1.compactions === 0 && typeof e1.txMtimeMs === "number" && "txCarry" in e1, `size=${e1.txSize}`);
  check("chief tx zero-io", Object.keys(txR.r2).length === 0 && txR.e2.txSize === e1.txSize, "unchanged transcript reuses txModel/compactions");
  check("chief tx append/compact/model/carry", /压缩后复锚/.test(msgOf(txR.r3)) && /Claude Opus 5\.5/.test(msgOf(txR.r4)) && txR.e5.txCarry === txR.cpLine.slice(0, 10) && txR.e5.compactions === 1 && txR.e6.txCarry === "" && txR.e6.compactions === 2 && /压缩后复锚/.test(msgOf(txR.r6)) && txR.e6.txModel === "Orchestrator (opus)", `compactions=${txR.e6.compactions}`);
  check("chief missing transcript keeps state", Object.keys(txR.r7).length === 0 && Object.keys(txR.r8).length === 0 && txR.e7.compactions === txR.e6.compactions && txR.e7.txPath === txR.e6.txPath && txR.e7.txCarry === txR.e6.txCarry, `compactions=${txR.e7.compactions} pathKept=${txR.e7.txPath === txR.e6.txPath}`);
  const gateOk = gateMsg[0] === "" && /L2 情境细则/.test(gateMsg[1]) && gateMsg[2] === "" && gateMsg[3] === "" && gateMsg[4] === "" && gateMsg[5] === "" && gateMsg[6] === "" && /L2 情境细则/.test(gateMsg[7]);
  check("chief L2 invocationNum gate + engineering guard", gateOk, JSON.stringify(gateMsg.map((m) => (m ? (m.includes("L2 情境细则") ? "L2" : "L1/other") : "{}"))));
  const keys = Object.keys(lruR.afterAdd);
  check("chief LRU 200", Object.keys(lruR.hit).length === 0 && Object.keys(lruR.afterHit).length === 200 && Object.keys(lruR.afterHit).slice(-1)[0] === "p000" && keys.length === 200 && keys.includes("p000") && !keys.includes("p001") && keys.includes("p200"), "hit refreshed then evicted oldest");
  check("chief parallel state lock", Object.keys(parR.parState).length === 8 && Array.from({ length: 8 }, (_, i) => parR.parState["par" + i]).every(Boolean) && !parR.lockLeft, `keys=${Object.keys(parR.parState).length} lockLeft=${parR.lockLeft}`);
  check("chief lock timeout fail-open no write", lockR.elapsed >= 1300 && lockR.elapsed < 4000 && lockR.unchanged === true && lockR.lockLeft === true, `elapsed=${lockR.elapsed} unchanged=${lockR.unchanged}`);
}

try {
  await verifySyntax();
  await verifyManifests();
  await verifyEverything();
  await verifyContextGuard();
  await verifyChiefPartner();
} catch (e) {
  check("verifier-no-crash", false, String(e?.stack || e).slice(0, 400));
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
const ms = Date.now() - T0;
for (const line of results) console.log(line);
console.log(`AGY_VERIFY: ${pass}/${pass + fail} PASS${skip ? ` (${skip} SKIP)` : ""} (${ms}ms)`);
process.exit(fail === 0 ? 0 : 1);
