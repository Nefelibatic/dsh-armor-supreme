/**
 * chain-guard.js —— `agent/pre-step` 链路护栏
 *
 * 为什么需要它
 * ------------
 * 宿主 `@deepseek-ai/dsh-agent-loop` 在 pre-step 瀑布之后**无保护地**读
 * `decision.kind`（0.2.2-rc.5 里是 `lib/index.js:712` 与 `:759`）：
 *
 *     const decision = await this.dispatch.waterfall("agent/pre-step", payload, terminal)
 *     if (decision.kind === "reject") { ... }        // ← decision 是 undefined 就炸
 *
 * 只要链上任何一个插件监听器返回 `undefined`（或返回一个没有 `kind` 的对象），
 * 整轮就以 `TypeError: Cannot read properties of undefined (reading 'kind')` 结束，
 * UI 显示「本轮运行失败」。插件自己的 try/catch 拦不住——它在瀑布**返回值**上。
 *
 * 这个护栏做三件事：
 *   1. 把内层结果规范化成合法 decision（`enter` + messages 数组 / `reject`）；
 *   2. 记下每次修复的形状（`undefined` / `object{...}`），供 `/armor/api` 查询；
 *   3. 绝不吞内层真实异常（异常照旧上抛，避免把别处的 bug 掩盖成静默）。
 *
 * 它不改任何业务语义：合法 decision 原样返回，只有非法值才被兜底成「本轮照常进入」。
 */

const MAX_INCIDENTS = 40

/** 把任意返回值变成宿主能安全读 `.kind` 的 decision。 */
export function normalizeDecision(raw, payload) {
  const payloadMessages = () => (Array.isArray(payload?.messages) ? payload.messages : [])

  if (raw && typeof raw === 'object') {
    if (raw.kind === 'reject') return { decision: raw, repaired: false }
    if (raw.kind === 'enter' && Array.isArray(raw.messages)) return { decision: raw, repaired: false }
    if (raw.kind === 'enter') {
      // kind 对了但 messages 不是数组：宿主后面会读 .messages.length
      return { decision: { ...raw, messages: payloadMessages() }, repaired: true }
    }
    // 完全没有 kind（典型：某个监听器把 payload 原样返回）
    return {
      decision: {
        ...raw,
        kind: 'enter',
        messages: Array.isArray(raw.messages) ? raw.messages : payloadMessages(),
      },
      repaired: true,
    }
  }

  // undefined / null / 字符串 / 数字 / 布尔
  return { decision: { kind: 'enter', messages: payloadMessages() }, repaired: true }
}

/** 给事故记录用的形状描述：能一眼看出是哪个插件的返回值。 */
export function shapeOf(value) {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  const type = typeof value
  if (type !== 'object') return type
  let keys = []
  try {
    keys = Object.keys(value).slice(0, 10)
  } catch {
    return 'object{?}'
  }
  return 'object{' + keys.join(',') + '}'
}

/**
 * 安装护栏。
 * @param {object} ctx cordis 上下文
 * @param {{enabled?: boolean, onIncident?: (incident: object) => void}} [options]
 */
/**
 * 判断一个异常是不是「链上有人交回空值」导致的形状错误。
 *
 * 这类崩溃长这样（V8 原文）：
 *   TypeError: Cannot read properties of undefined (reading 'kind')
 *   TypeError: Cannot read properties of undefined (reading 'messages')
 * 触发点是某个插件读了内层返回值的字段。它的根因和「返回 undefined」是同一个，
 * 所以兜住它是合理的；而 `Cannot read properties of undefined (reading 'foo')`
 * 之外的错误（网络、鉴权、真逻辑 bug）必须原样上抛。
 *
 * 只认 TypeError + 受限的字段名，宁窄勿宽。
 */
const SHAPE_FIELDS = ['kind', 'messages', 'step', 'turn']

export function isDecisionShapeError(error) {
  if (!(error instanceof TypeError)) return false
  const message = String(error.message || '')
  const m = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '([^']+)'\)/.exec(message)
  if (!m) return false
  return SHAPE_FIELDS.includes(m[1])
}

export function installChainGuard(ctx, options = {}) {
  const enabled = options.enabled !== false
  const incidents = []
  const probe = { payloadKeys: [], at: null, calls: 0 }

  const report = (incident) => {
    incidents.push(incident)
    if (incidents.length > MAX_INCIDENTS) incidents.splice(0, incidents.length - MAX_INCIDENTS)
    try {
      options.onIncident?.(incident)
    } catch {
      /* 记录失败不影响主循环 */
    }
  }

  if (!enabled || typeof ctx?.on !== 'function') {
    return { incidents, probe, dispose() {} }
  }

  const handler = async (payload, next) => {
    probe.calls += 1
    if (probe.payloadKeys.length === 0 && payload && typeof payload === 'object') {
      try {
        probe.payloadKeys = Object.keys(payload)
        probe.at = new Date().toISOString()
      } catch {
        /* 忽略 */
      }
    }

    let raw
    try {
      raw = typeof next === 'function' ? await next() : undefined
    } catch (error) {
      // 内层自己崩了：只有当它崩在「读一个 undefined 的 decision」这一族形状错误上
      // 才兜——那种崩溃本来就是链上有人交回空值引起的，兜住等于把整轮救回来。
      // 其余异常一律原样上抛，护栏不替真 bug 收尸。
      if (!isDecisionShapeError(error)) throw error
      report({
        at: new Date().toISOString(),
        got: 'threw',
        keys: [String((error && error.message) || error).slice(0, 160)],
        turn: typeof payload?.turn === 'number' ? payload.turn : null,
        step: typeof payload?.step === 'number' ? payload.step : null,
      })
      return { kind: 'enter', messages: Array.isArray(payload?.messages) ? payload.messages : [] }
    }

    const { decision, repaired } = normalizeDecision(raw, payload)
    if (repaired) {
      report({
        at: new Date().toISOString(),
        got: shapeOf(raw),
        keys: raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 10) : [],
        turn: typeof payload?.turn === 'number' ? payload.turn : null,
        step: typeof payload?.step === 'number' ? payload.step : null,
      })
    }
    return decision
  }

  let off = null
  try {
    off = ctx.on('agent/pre-step', handler, { global: true, prepend: true })
  } catch {
    off = null
  }

  return {
    incidents,
    probe,
    dispose() {
      try {
        off?.()
      } catch {
        /* 已释放 */
      }
    },
  }
}
