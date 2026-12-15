#!/usr/bin/env node
/**
 * maid-lore.cases.mjs —— dsh-toolbox/maid-lore L2 按需尾部注入云端回归套件
 * 覆盖: disabled开关 / 工程防误触 / 纯工程短口令0注入 / A-D栋空格兼容 / 角色切片+工装 / Array content / 幂等+effect卸载
 */
import assert from 'node:assert/strict'
import { apply } from '../lib/maid-lore/index.js'

let total = 0
function test(name, fn) {
  fn()
  total += 1
  console.log('PASS ' + name)
}

function createMockCtx() {
  let handler = null
  let cleanup = null
  return {
    logger: { info: () => {}, warn: (m) => { throw new Error('unexpected warn: ' + m) } },
    on(ev, fn) {
      if (ev === 'llm/stream') {
        handler = fn
        return () => { handler = null }
      }
      return () => {}
    },
    effect(fn) { cleanup = fn() },
    invoke(options) {
      let nextCalled = false
      if (!handler) return { nextCalled: false, ranHook: false }
      handler(options, () => { nextCalled = true })
      return { nextCalled, ranHook: true }
    },
    dispose() { if (cleanup) cleanup() },
    hasHook() { return handler !== null },
  }
}

test('enabled=false 不挂载 llm/stream 钩子', () => {
  const ctx = createMockCtx()
  const res = apply(ctx, { enabled: false })
  assert.equal(res.enabled, false)
  assert.equal(ctx.hasHook(), false)
})

const ctx = createMockCtx()
assert.equal(apply(ctx, {}).enabled, true)

test('工程文本(围栏/路径/Error:/>6行)即使含戏里词仍 0 注入', () => {
  for (const eng of [
    '女仆长，看看这段代码：\n```js\nconsole.log(1)\n```',
    '女仆长请检查 E:\\Dev\\DSH-Plugins\\maid-agent-team-dsh\\lib\\index.js 里的工装',
    '女仆长，这里报 Error: unexpected token 了，工装也看一下',
    ['女仆长', '一', '二', '三', '四', '五', '六'].join('\n'),
  ]) {
    const orig = [{ role: 'system', content: 'sys' }, { role: 'user', content: eng }]
    const opts = { messages: orig }
    const r = ctx.invoke(opts)
    assert.equal(r.nextCalled, true)
    assert.equal(opts.messages, orig)
    assert.equal(opts.messages[1].content, eng)
  }
})

test('纯工程短口令(仅角色称呼无实质词) 0 注入', () => {
  for (const cmd of ['女仆长，开工', '女仆长，修吧', '女仆1，继续', '助理，汇总一下', '支援1，看下']) {
    const orig = [{ role: 'system', content: 'sys' }, { role: 'user', content: cmd }]
    const opts = { messages: orig }
    ctx.invoke(opts)
    assert.equal(opts.messages, orig, cmd)
  }
})

test('A/D栋含或不含空格均准确触发并保留前序消息原引用', () => {
  for (const msg of ['去 D 栋看看', '去 A 栋串门', '去D栋看看', '去A栋串门']) {
    const sys = { role: 'system', content: '【本格职分】女仆长(head)' }
    const asst = { role: 'assistant', content: '好' }
    const orig = [sys, asst, { role: 'user', content: msg }]
    const opts = { messages: orig }
    ctx.invoke(opts)
    assert.notEqual(opts.messages, orig)
    assert.equal(opts.messages[0], sys)
    assert.equal(opts.messages[1], asst)
    const out = opts.messages[2].content
    assert.ok(out.includes('[女仆宅 L2 设定 · 按需注入]'))
    assert.ok(out.includes('D 栋女仆宅'))
    assert.ok(out.includes('## 一、女仆长(序1)'))
    assert.ok(!out.includes('## 三、女仆1'))
    assert.ok(!out.includes('## 一、总则(三件式)'))
  }
})

test('工装话题+角色空格兼容切片注入工装段', () => {
  const opts = { messages: [{ role: 'system', content: '【本格职分】女仆长(head)' }, { role: 'user', content: '女仆 2 今天工装扣子系好了没' }] }
  ctx.invoke(opts)
  const out = opts.messages[1].content
  assert.ok(out.includes('## 四、女仆2(序4)'))
  assert.ok(out.includes('## 一、总则(三件式)'))
  assert.ok(out.includes('## 六、戏里怎么用'))
  assert.ok(!out.includes('## 一、女仆长(序1)'))
})

test('Array content 按 system 【本格职分】路由至女仆助理', () => {
  const opts = {
    messages: [
      { role: 'system', content: '【本格职分】女仆助理(assistant)' },
      { role: 'user', content: [{ type: 'text', text: '今天值班安排如何' }] },
    ],
  }
  ctx.invoke(opts)
  assert.equal(opts.messages[1].content.length, 2)
  assert.equal(opts.messages[1].content[1].type, 'text')
  assert.ok(opts.messages[1].content[1].text.includes('## 二、女仆助理(序2)'))
})

test('重复流经幂等且 ctx.effect 卸载后立即停止注入', () => {
  const opts = { messages: [{ role: 'system', content: '【本格职分】女仆长(head)' }, { role: 'user', content: '女仆3今天作息如何' }] }
  ctx.invoke(opts)
  const first = opts.messages[1].content
  const ref = opts.messages
  ctx.invoke(opts)
  assert.equal(opts.messages, ref)
  assert.equal(opts.messages[1].content, first)
  assert.equal(first.split('[女仆宅 L2 设定 · 按需注入]').length - 1, 1)

  ctx.dispose()
  assert.equal(ctx.hasHook(), false)
})

console.log('CASES PASS total=' + total)
