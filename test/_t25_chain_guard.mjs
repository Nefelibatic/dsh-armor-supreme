/**
 * _t24_chain_guard.mjs —— pre-step 链路护栏自检
 *
 * 背景：宿主 dsh-agent-loop 在 pre-step 瀑布之后无保护读 `decision.kind`，
 * 任何插件监听器返回 undefined 都会让整轮以
 *   TypeError: Cannot read properties of undefined (reading 'kind')
 * 结束。这里逐条验证护栏把这些形状都兜成合法 decision。
 *
 * 运行：node test/_t24_chain_guard.mjs
 */
import { installChainGuard, normalizeDecision, shapeOf } from '../chain-guard.js'

let pass = 0
let fail = 0
const failures = []

function check(name, cond, extra = '') {
  if (cond) {
    pass += 1
  } else {
    fail += 1
    failures.push(name + (extra ? ' — ' + extra : ''))
  }
}

const payload = {
  agent: { id: 'a1' },
  turn: 1,
  step: 1,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  signal: {},
}

// ── 1. normalizeDecision 的七种输入 ───────────────────────────────
{
  const good = { kind: 'enter', messages: [] }
  check('合法 enter 原样返回', normalizeDecision(good, payload).decision === good)
  check('合法 enter 不标记 repaired', normalizeDecision(good, payload).repaired === false)

  const reject = { kind: 'reject', reason: 'no', messages: [] }
  check('合法 reject 原样返回', normalizeDecision(reject, payload).decision === reject)
  check('合法 reject 不标记 repaired', normalizeDecision(reject, payload).repaired === false)

  const noMessages = normalizeDecision({ kind: 'enter' }, payload)
  check('enter 缺 messages → 补 payload.messages', Array.isArray(noMessages.decision.messages) && noMessages.decision.messages.length === 1)
  check('enter 缺 messages 标记 repaired', noMessages.repaired === true)

  const undefinedCase = normalizeDecision(undefined, payload)
  check('undefined → enter', undefinedCase.decision.kind === 'enter')
  check('undefined → messages 取 payload', undefinedCase.decision.messages === payload.messages)
  check('undefined 标记 repaired', undefinedCase.repaired === true)

  const nullCase = normalizeDecision(null, payload)
  check('null → enter', nullCase.decision.kind === 'enter')

  const payloadEcho = normalizeDecision({ ...payload }, payload)
  check('payload 原样返回（无 kind）→ 补 enter', payloadEcho.decision.kind === 'enter')
  check('payload 原样返回 → messages 保留', payloadEcho.decision.messages === payload.messages)
  check('payload 原样返回 → 其它字段不丢', payloadEcho.decision.turn === 1)

  const stringCase = normalizeDecision('ok', payload)
  check('字符串 → enter', stringCase.decision.kind === 'enter')
}

// ── 2. shapeOf 能区分出是谁的返回值 ───────────────────────────────
{
  check('shapeOf undefined', shapeOf(undefined) === 'undefined')
  check('shapeOf null', shapeOf(null) === 'null')
  check('shapeOf string', shapeOf('x') === 'string')
  check('shapeOf 对象列键', shapeOf({ messages: [], turn: 1 }) === 'object{messages,turn}')
  check('shapeOf 无键对象', shapeOf({}) === 'object{}')
}

// ── 3. installChainGuard 真的挂在 ctx.on 上 ───────────────────────
function fakeCtx() {
  const regs = []
  return {
    regs,
    on(event, handler, opts) {
      regs.push({ event, handler, opts })
      return () => {
        const i = regs.findIndex((r) => r.handler === handler)
        if (i >= 0) regs.splice(i, 1)
      }
    },
  }
}

async function main() {
  const ctx = fakeCtx()
  const guard = installChainGuard(ctx, {})
  check('注册了一条 agent/pre-step', ctx.regs.length === 1 && ctx.regs[0].event === 'agent/pre-step')
  check('注册带 global + prepend', ctx.regs[0].opts && ctx.regs[0].opts.global === true && ctx.regs[0].opts.prepend === true)

  const handler = ctx.regs[0].handler

  // 内层返回 undefined（宿主会崩的那种）
  const r1 = await handler(payload, async () => undefined)
  check('内层 undefined → enter', r1.kind === 'enter')
  check('内层 undefined → 记一次事故', guard.incidents.length === 1)
  check('事故记录带形状', guard.incidents[0].got === 'undefined')
  check('事故记录带 turn/step', guard.incidents[0].turn === 1 && guard.incidents[0].step === 1)

  // 内层返回 payload（purge 的 mnemon strip 在 next 缺失时会这样）
  const r2 = await handler(payload, async () => ({ ...payload }))
  check('内层回 payload → enter', r2.kind === 'enter')
  check('内层回 payload → messages 保留', r2.messages === payload.messages)
  check('事故累加到 2', guard.incidents.length === 2)

  // 内层返回合法 decision：不记事故、对象不换
  const good = { kind: 'enter', messages: [] }
  const r3 = await handler(payload, async () => good)
  check('合法 decision 原样透传', r3 === good)
  check('合法 decision 不记事故', guard.incidents.length === 2)

  // 内层抛异常：必须原样上抛（护栏不吞真 bug）
  let threw = null
  try {
    await handler(payload, async () => {
      throw new Error('inner boom')
    })
  } catch (error) {
    threw = error
  }
  check('内层异常原样上抛', threw && threw.message === 'inner boom')
  check('普通异常不记事故', guard.incidents.length === 2)

  // 内层崩在「读 undefined 的 kind」上：这正是宿主的报错，必须兜住整轮
  const kindBoom = new TypeError("Cannot read properties of undefined (reading 'kind')")
  const r5 = await handler(payload, async () => {
    throw kindBoom
  })
  check('kind 形状错误被兜成 enter', r5.kind === 'enter')
  check('kind 形状错误带回 messages', Array.isArray(r5.messages) && r5.messages.length === 1)
  check('kind 形状错误记事故', guard.incidents.length === 3)
  check('事故记成 threw', guard.incidents[2].got === 'threw')

  // 别的字段、别的错误类型都不该被吞
  const otherField = new TypeError("Cannot read properties of undefined (reading 'foo')")
  let rethrown = null
  try {
    await handler(payload, async () => {
      throw otherField
    })
  } catch (error) {
    rethrown = error
  }
  check('其它字段的 TypeError 上抛', rethrown === otherField)

  const notType = new Error("Cannot read properties of undefined (reading 'kind')")
  rethrown = null
  try {
    await handler(payload, async () => {
      throw notType
    })
  } catch (error) {
    rethrown = error
  }
  check('非 TypeError 上抛', rethrown === notType)

  // probe 记录宿主 payload 的形状（判断宿主 API 是否变形的依据）
  check('probe 记录 payload 键', guard.probe.payloadKeys.includes('messages') && guard.probe.payloadKeys.includes('agent'))
  check('probe 计数', guard.probe.calls === 7)

  // 事故上限
  for (let i = 0; i < 60; i += 1) await handler(payload, async () => undefined)
  check('事故列表有上限', guard.incidents.length <= 40)

  // dispose 摘钩子
  guard.dispose()
  check('dispose 后不再注册', ctx.regs.length === 0)

  // enabled:false 时不注册
  const ctx2 = fakeCtx()
  const off = installChainGuard(ctx2, { enabled: false })
  check('enabled:false 不注册', ctx2.regs.length === 0)
  check('enabled:false 仍返回结构', Array.isArray(off.incidents))

  // next 不是函数时不崩
  const ctx3 = fakeCtx()
  const guard3 = installChainGuard(ctx3, {})
  const r4 = await ctx3.regs[0].handler(payload, undefined)
  check('next 缺失 → 兜成 enter', r4.kind === 'enter')

  console.log('')
  console.log('=== _t25 chain guard ===')
  console.log(`pass ${pass} / fail ${fail}`)
  if (fail > 0) {
    for (const f of failures) console.log('  FAIL ' + f)
    process.exitCode = 1
  } else {
    console.log('all green')
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
