/**
 * 做什么:test/ctx-compact.cases.mjs —— dedupe.js阶梯式整块折旧探针用例
 * 入口:node dsh-toolbox/test/ctx-compact.cases.mjs
 * 判据:末行打印CASES PASS且退出码0；红＝任一断言失败
 * 变更:2026-12-02(Gemini 4 Neon):新建阶梯折旧、前缀冻结、协议配对与豁免工具探针
 * 2026-12-02(Gemini 4 Neon):补四边角断言(空串/null纯思考补占位、宿主前裁不漂移、数组tool_result保块结构、首条user被裁锚点续接)
 * 2026-12-03(Gemini 4 Neon):补空数组/纯空白text块纯思考补占位、AI SDK非text对象型output保对象形态、配置Number.isFinite校验、sessionKeyOf容错、跨回合清思考记账与热区首条tool配对assistant保护
 * 2026-12-12: 补热区首条run_code不误折及字符串/对象型arguments/input/args统一折叠用例
 * ⚠ 踩过:每轮滑动裁剪会打穿Prefix Cache，必须断言两次折旧之间前缀逐字节全等
 */
import assert from 'node:assert/strict'
import { compactHistory, dedupeMessages, mountDedupe } from '../lib/stream/components/dedupe.js'

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
}

function makeToolTurn(idx, toolName, len = 1200) {
  const id = 'call_' + idx
  return [
    {
      role: 'assistant',
      reasoning_content: '思考内容_' + idx + '_' + 'x'.repeat(300),
      content: [{ type: 'thinking', thinking: '内部思考_' + idx }, { type: 'text', text: '执行第' + idx + '步' }],
      tool_calls: [{ id, function: { name: toolName, arguments: '{}' } }],
    },
    {
      role: 'tool',
      tool_call_id: id,
      name: toolName,
      content: '输出_' + idx + '_' + 'a'.repeat(len),
    },
  ]
}

test('未推进hotThinkStart时跨user回合保留thinking防击穿KV缓存', () => {
  const msgs = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', reasoning_content: '旧思考', content: '旧回答' },
    { role: 'user', content: '第二轮问题' },
    { role: 'assistant', reasoning_content: '新思考', content: '新回答' },
  ]
  const r = compactHistory(msgs, { foldedBefore: 0, foldedAnchor: '', epochs: 0 })
  assert.equal(r.thinkingStripped, 0)
  assert.equal(r.next[1].reasoning_content, '旧思考')
  assert.equal(r.next[3].reasoning_content, '新思考')
})

test('空串与null及空数组与纯空白text块纯思考assistant消息剥离后补非空占位防400', () => {
  const msgs = [
    { role: 'user', content: '第一轮' },
    { role: 'assistant', reasoning_content: '只有推理1', content: '' },
    { role: 'assistant', reasoning: '只有推理2', content: null },
    { role: 'assistant', reasoning_content: '空数组纯思考', content: [] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '思考块' }, { type: 'text', text: '  \n\t ' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '带媒体不替换' }, { type: 'image', url: 'https://example.com/a.png' }] },
    { role: 'assistant', reasoning_content: '带tool_calls不补正文', content: '', tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'user', content: '第二轮' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c_tail', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c_tail', name: 'read', content: 'ok' },
  ]
  const r = compactHistory(msgs, { foldedBefore: 9, foldedAnchor: 'tc:c_tail', epochs: 1 })
  assert.equal(r.next[1].content, '〔思考已折旧〕')
  assert.equal(r.next[2].content, '〔思考已折旧〕')
  assert.deepEqual(r.next[3].content, [{ type: 'text', text: '〔思考已折旧〕' }])
  assert.deepEqual(r.next[4].content, [{ type: 'text', text: '〔思考已折旧〕' }])
  assert.deepEqual(r.next[5].content, [{ type: 'image', url: 'https://example.com/a.png' }])
  assert.equal(r.next[6].content, '')
})

test('阶梯触发与前缀冻结:两次折旧之间输出逐字节一致且热区首条tool配对assistant思考链受保护', () => {
  const state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }
  const msgs = [{ role: 'user', content: '长任务' }]
  for (let i = 1; i <= 15; i += 1) msgs.push(...makeToolTurn(i, 'read', 1200))

  const r1 = compactHistory(msgs, state, { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 500 })
  assert.equal(r1.epochAdvanced, true)
  assert.equal(r1.toolsFolded, 11)
  assert.equal(state.foldedAnchor, 'tc:call_12')
  const lastTool = r1.next[r1.next.length - 1]
  assert.equal(lastTool.content.startsWith('输出_15_'), true)
  const firstTool = r1.next[2]
  assert.equal(firstTool.tool_call_id, 'call_1')
  assert.match(firstTool.content, /^\[ctx-compact已折旧\|工具:read\|原长:\d+字\|需要时请重读\]$/)
  const asst11 = r1.next.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_11')
  const asst12 = r1.next.find((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_12')
  assert.equal(asst11.reasoning_content, undefined)
  assert.equal(typeof asst12.reasoning_content, 'string')
  assert.equal(asst12.content.some((b) => b.type === 'thinking'), true)

  const prefixBefore = JSON.stringify(r1.next)
  for (let i = 16; i <= 18; i += 1) msgs.push(...makeToolTurn(i, 'read', 1200))
  const r2 = compactHistory(msgs, state, { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 500 })
  assert.equal(r2.epochAdvanced, false)
  assert.equal(JSON.stringify(r2.next.slice(0, r1.next.length)), prefixBefore)
})

test('宿主前裁历史后锚点精准对齐不多折且首条user被裁不断链', () => {
  let handler = null
  const ctx = { on: (_ev, fn) => { handler = fn; return () => {} }, logger: {} }
  mountDedupe(ctx, { compact: { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 500 } })
  assert.equal(typeof handler, 'function')

  const base = [{ role: 'user', content: '首条原始问题' }]
  for (let i = 1; i <= 15; i += 1) base.push(...makeToolTurn(i, 'read', 1200))
  const m1 = base.slice()
  handler({ messages: m1 }, () => null)
  const idx12Before = m1.findIndex((m) => m.tool_call_id === 'call_12')
  assert.equal(m1[idx12Before].content.startsWith('输出_12_'), true)

  const trimmed = [{ role: 'user', content: '被裁后新首条' }, ...base.slice(3)]
  handler({ messages: trimmed }, () => null)
  const idx11After = trimmed.findIndex((m) => m.tool_call_id === 'call_11')
  const idx12After = trimmed.findIndex((m) => m.tool_call_id === 'call_12')
  assert.match(trimmed[idx11After].content, /^\[ctx-compact已折旧\|/)
  assert.equal(trimmed[idx12After].content.startsWith('输出_12_'), true)
})

test('数组形态tool_result.content折后保留块结构', () => {
  const state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }
  const msgs = [
    { role: 'user', content: 'Anthropic块结构测试' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: '长块_' + 'z'.repeat(1500) }] }] },
  ]
  for (let i = 2; i <= 15; i += 1) msgs.push(...makeToolTurn(i, 'bash', 1200))

  const r = compactHistory(msgs, state, { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 500 })
  const foldedBlock = r.next[2].content[0]
  assert.equal(foldedBlock.tool_use_id, 'tu_1')
  assert.equal(Array.isArray(foldedBlock.content), true)
  assert.equal(foldedBlock.content[0].type, 'text')
  assert.match(foldedBlock.content[0].text, /^\[ctx-compact已折旧\|工具:read\|原长:\d+字\|需要时请重读\]$/)
})

test('AI SDK非text对象型tool-result.output(json/error-text/content)折旧后保留对象形态', () => {
  const state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }
  const msgs = [
    { role: 'user', content: 'AI SDK对象output测试' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'sdk_1', toolName: 'read', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'sdk_1', toolName: 'read', output: { type: 'json', value: { data: 'j'.repeat(1500) } } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'sdk_2', toolName: 'bash', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'sdk_2', toolName: 'bash', output: { type: 'error-text', value: 'ERR_' + 'e'.repeat(1500) } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'sdk_3', toolName: 'read', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'sdk_3', toolName: 'read', output: { type: 'content', value: [{ type: 'text', text: 'c'.repeat(1500) }] } }] },
  ]
  for (let i = 4; i <= 17; i += 1) msgs.push(...makeToolTurn(i, 'bash', 1200))

  const r = compactHistory(msgs, state, { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 500 })
  const out1 = r.next[2].content[0].output
  const out2 = r.next[4].content[0].output
  const out3 = r.next[6].content[0].output
  assert.equal(out1.type, 'text')
  assert.match(out1.value, /^\[ctx-compact已折旧\|工具:read\|/)
  assert.equal(out2.type, 'error-text')
  assert.match(out2.value, /^\[ctx-compact已折旧\|工具:bash\|/)
  assert.equal(out3.type, 'text')
  assert.match(out3.value, /^\[ctx-compact已折旧\|工具:read\|/)
})

test('非有限配置校验与sessionKeyOf循环引用容错及未推进水位线保留thinking', () => {
  const rBadCfg = compactHistory(
    [{ role: 'user', content: 'u1' }, { role: 'assistant', reasoning_content: 'r1', content: 'a1' }, { role: 'user', content: 'u2' }],
    { foldedBefore: 0, foldedAnchor: '', epochs: 0 },
    { hotToolTurns: NaN, stepToolTurns: 'bad', foldMinChars: null, runCodeFoldMinChars: Infinity },
  )
  assert.equal(rBadCfg.thinkingStripped, 0)

  let handler = null
  const ctx = { on: (_ev, fn) => { handler = fn; return () => {} }, logger: {} }
  const mounted = mountDedupe(ctx, { compact: { maxSessions: NaN } })
  const cyc = { label: 'loop' }
  cyc.self = cyc
  const msgs = [
    { role: 'user', content: cyc },
    { role: 'assistant', reasoning_content: '跨回合旧思考_123456', content: '旧答复' },
    { role: 'user', content: '第二回合' },
  ]
  handler({ messages: msgs }, () => null)
  assert.equal(mounted.stats.compactEpochs, 0)
  assert.equal(mounted.stats.compactThinking, 0)
  assert.equal(mounted.stats.compactSavedChars, 0)
})

test('豁免工具与短结果不折旧且不产生空content数组', () => {
  const state = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }
  const msgs = [{ role: 'user', content: '测试豁免' }]
  msgs.push(...makeToolTurn(1, 'ask_user_question', 2000))
  msgs.push(...makeToolTurn(2, 'read', 200))
  msgs.push({ role: 'assistant', content: [{ type: 'thinking', thinking: '纯思考' }] })
  for (let i = 3; i <= 16; i += 1) msgs.push(...makeToolTurn(i, 'bash', 1500))

  const r = compactHistory(msgs, state, { hotToolTurns: 4, stepToolTurns: 10, foldMinChars: 800 })
  assert.equal(r.epochAdvanced, true)
  assert.equal(r.next[2].content.startsWith('输出_1_'), true)
  assert.equal(r.next[4].content.startsWith('输出_2_'), true)
  assert.equal(Array.isArray(r.next[5].content) && r.next[5].content.length === 1, true)
})

test('dedupeMessages正序保留首次出现的system消息防打穿KV缓存', () => {
  const msgs = [
    { role: 'system', content: 'sys-A' },
    { role: 'user', content: 'u1' },
    { role: 'system', content: 'sys-A' },
    { role: 'system', content: 'sys-B' },
    { role: 'system', content: 'sys-B' },
  ]
  const removed = dedupeMessages(msgs)
  assert.equal(removed, 2)
  assert.equal(msgs.length, 3)
  assert.equal(msgs[0].role, 'system')
  assert.equal(msgs[0].content, 'sys-A')
  assert.equal(msgs[1].role, 'user')
  assert.equal(msgs[2].content, 'sys-B')
})

test('未推进hotThinkStart时多轮对话均保留历史thinking防击穿KV缓存', () => {
  let handler = null
  const logs = []
  const ctx = { on: (_ev, fn) => { handler = fn; return () => {} }, logger: { info: (m) => logs.push(m) } }
  const mounted = mountDedupe(ctx, {})
  const base = [
    { role: 'user', content: '第一回合' },
    { role: 'assistant', reasoning_content: '旧思考_abcde', content: '旧答复' },
    { role: 'user', content: '第二回合' },
  ]
  const call1 = base.map((m) => ({ ...m }))
  handler({ sessionId: 's-dedupe-turn', messages: call1 }, () => null)
  assert.equal(call1[1].reasoning_content, '旧思考_abcde')
  assert.equal(mounted.stats.compactThinking, 0)

  const call2 = [...base.map((m) => ({ ...m })), { role: 'assistant', content: '调工具' }]
  handler({ sessionId: 's-dedupe-turn', messages: call2 }, () => null)
  assert.equal(call2[1].reasoning_content, '旧思考_abcde')
  assert.equal(mounted.stats.compactThinking, 0)

  const call3 = [...base.map((m) => ({ ...m })), { role: 'assistant', reasoning_content: '第二回合思考', content: '答复2' }, { role: 'user', content: '第三回合' }]
  handler({ sessionId: 's-dedupe-turn', messages: call3 }, () => null)
  assert.equal(call3[1].reasoning_content, '旧思考_abcde')
  assert.equal(call3[3].reasoning_content, '第二回合思考')
  assert.equal(mounted.stats.compactThinking, 0)
  assert.equal(logs.some((m) => String(m).includes('跨回合清思考')), false)
})

test('热区外超长run_code折叠且热区首条run_code不被误折(兼容字符串与对象型入参)', () => {
  const bigCode = 'const x = ' + 'a'.repeat(1600) + ';'
  const msgs = [{ role: 'user', content: 'start' }]
  for (let i = 0; i < 14; i += 1) {
    if (i === 0) {
      msgs.push({
        role: 'assistant',
        tool_calls: [{ id: 'rc_0', function: { name: 'run_code', arguments: JSON.stringify({ code: bigCode, description: 'str-args' }) } }],
      })
      msgs.push({ role: 'tool', tool_call_id: 'rc_0', name: 'run_code', content: 'ok-0' })
    } else if (i === 1) {
      msgs.push({
        role: 'assistant',
        tool_calls: [{ id: 'rc_1', function: { name: 'run_code', arguments: { code: bigCode, description: 'obj-args' } } }],
      })
      msgs.push({ role: 'tool', tool_call_id: 'rc_1', name: 'run_code', content: 'ok-1' })
    } else if (i === 2) {
      msgs.push({
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'rc_2', toolName: 'run_code', args: JSON.stringify({ code: bigCode, description: 'sdk-str-args' }) }],
      })
      msgs.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'rc_2', toolName: 'run_code', output: 'ok-2' }] })
    } else {
      msgs.push({
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'rc_' + i, name: 'run_code', input: { code: bigCode, description: 'step-' + i } }],
      })
      msgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'rc_' + i, content: 'ok-' + i }],
      })
    }
  }
  const st = { foldedBefore: 0, foldedAnchor: '', epochs: 0 }
  const res = compactHistory(msgs, st, { hotToolTurns: 4, stepToolTurns: 8, runCodeFoldMinChars: 1200 })
  assert.ok(res.epochAdvanced, '达到 stepToolTurns 应推进水位线')
  assert.equal(st.foldedAnchor, 'tc:rc_10')

  // 冷区:字符串 arguments / 对象 arguments / 字符串 args / 对象 input 均正确折叠并保留配对
  const f0 = JSON.parse(res.next[1].tool_calls[0].function.arguments)
  assert.ok(f0.code.startsWith('/* [ctx-compact已折旧|run_code|') && f0.code.includes('str-args'))
  const f1 = res.next[3].tool_calls[0].function.arguments
  assert.ok(f1.code.startsWith('/* [ctx-compact已折旧|run_code|') && f1.code.includes('obj-args'))
  const f2 = JSON.parse(res.next[5].content[0].args)
  assert.ok(f2.code.startsWith('/* [ctx-compact已折旧|run_code|') && f2.code.includes('sdk-str-args'))
  const f9 = res.next[19].content[0].input.code
  assert.ok(f9.startsWith('/* [ctx-compact已折旧|run_code|') && f9.includes('step-9'))

  // 热区首条(rc_10, 对应 hotThinkStart)与末条(rc_13)均不可被误折
  const hotFirst = res.next[21].content[0].input.code
  assert.equal(hotFirst, bigCode, '热区首条 run_code 不得误折')
  const hotLast = res.next[res.next.length - 2].content[0].input.code
  assert.equal(hotLast, bigCode, '热区末条 run_code 必须保持原样')
})

console.log('CASES PASS total=' + passed)
