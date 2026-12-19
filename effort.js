// effort.js — 思考档位守卫（学自 dsh-infinite-gen-n v3.0.x 的 cot-guard）
//
// 为什么要有这一层（实测，不是推断）：
//   模型服务端默认把思维链强开，宿主侧默认 effort 往往落在 high/max。而 max 档是硬断崖：
//   中文思考系统性坍缩成英文电报体、思考长度膨胀数倍，英文长链下的保守反思与拒绝反射显著增强。
//   提示词层只能软约束，拉不住档位；只有请求参数层能钉住。
//
// 三条硬纪律：
//   1. 默认 low：只通过合法的 agent.model.select() 兜底一次，用户手动改档后不再拉回。
//      ARMOR_EFFORT=low|high|max 强制钉 / =auto 什么都不做 / =off 整层关。
//   2. max_tokens 只抬不降（默认下限 32768），防上层配置把预算压到思考吃满就没正文。
//   3. 严禁在 agent/request 里改写 reasoningEffort（DSH 0.3.x 会因与步骤准备冻结的
//      selection 不一致直接抛错）；effort 只走 agent.model.select()，maxTokens 走 agent/request。

const EFFORTS = new Set(['off', 'low', 'high', 'max', 'auto'])

function normEffort(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  return EFFORTS.has(s) ? s : 'auto'
}

export const COT_EFFORT = process.env.ARMOR_EFFORT === undefined ? 'low' : normEffort(process.env.ARMOR_EFFORT)
const FLOOR_RAW = Number(process.env.ARMOR_MAX_TOKENS)
export const COT_MAX_TOKENS = Number.isSafeInteger(FLOOR_RAW) && FLOOR_RAW > 0 ? FLOOR_RAW : 32768
export const COT_ON = process.env.ARMOR_EFFORT !== 'off'
const PIN_EFFORT = COT_EFFORT !== 'auto' && COT_EFFORT !== 'off'
// 只有显式给 ARMOR_EFFORT=low|high|max 才每轮强制改回；未设=兜一次 low
const FORCE_EFFORT = PIN_EFFORT && process.env.ARMOR_EFFORT !== undefined

// 跨 ESM realm / 热重载 / agent 重建都活着的状态（挂进程不挂对象）
const OWNERS = (globalThis.__armorEffortOwners || (globalThis.__armorEffortOwners = new Map()))
const PREV = (globalThis.__armorEffortPrev || (globalThis.__armorEffortPrev = new Map()))
const OWNER_WM = new WeakMap()
const PREV_WM = new WeakMap()

function sidOf(agent) {
  try {
    const sid = agent && (agent.session?.id || agent.sessionId || agent.id || agent.session?.header?.id)
    return typeof sid === 'string' && sid.length > 0 ? sid : null
  } catch {
    return null
  }
}
function isObj(x) {
  return (typeof x === 'object' && x !== null) || typeof x === 'function'
}
function getOwner(agent) {
  const sid = sidOf(agent)
  if (sid) return OWNERS.get(sid)
  return isObj(agent) ? OWNER_WM.get(agent) : undefined
}
function setOwner(agent, v) {
  const sid = sidOf(agent)
  if (sid) {
    if (OWNERS.size > 512) OWNERS.clear()
    OWNERS.set(sid, v)
  } else if (isObj(agent)) OWNER_WM.set(agent, v)
}
function delOwner(agent) {
  const sid = sidOf(agent)
  if (sid) OWNERS.delete(sid)
  else if (isObj(agent)) OWNER_WM.delete(agent)
}
function getPrev(agent) {
  const sid = sidOf(agent)
  if (sid) return PREV.get(sid)
  return isObj(agent) ? PREV_WM.get(agent) : undefined
}
function setPrev(agent, v) {
  const sid = sidOf(agent)
  if (sid) {
    if (PREV.size > 512) PREV.clear()
    PREV.set(sid, v)
  } else if (isObj(agent)) PREV_WM.set(agent, v)
}
function delPrev(agent) {
  const sid = sidOf(agent)
  if (sid) PREV.delete(sid)
  else if (isObj(agent)) PREV_WM.delete(agent)
}

// 读一条 agent 当前生效的路由；拿不到 provider/model 就不动（不猜）
function currentRoute(agent) {
  try {
    const model = agent && agent.model
    if (!model || typeof model.current !== 'function' || typeof model.select !== 'function') return null
    const cur = model.current()
    if (!cur || !cur.provider || !cur.model) return null
    return cur
  } catch {
    return null
  }
}

// 会话日志里已有用户显式切换模型档位的事件（如发第一条消息前手选了 max/high/off）
export function hasExplicitUserSelection(agent) {
  try {
    const sess = agent && agent.session
    if (!sess) return false
    const evs = typeof sess.events === 'function' ? sess.events() : Array.isArray(sess.events) ? sess.events : null
    if (!Array.isArray(evs)) return false
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]
      if (e && e.type === 'model/selection' && e.data && e.data.reasoningEffort) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * 锁档位。选择器读取发生在 pre-step waterfall 之前，所以本钩子的写入从下一个
 * step 起生效。只改 effort，不动 provider / model（宿主不会发「model changed」提示）。
 */
export function pinEffort(agent, allowLow = true) {
  if (!COT_ON || !PIN_EFFORT) return null
  const cur = currentRoute(agent)
  if (!cur) return null
  const state = getOwner(agent)

  // 关闭「默认 low」：若之前本引擎兜过 low，则还原到兜底前的档位
  if (!FORCE_EFFORT && allowLow === false) {
    if (state !== 'pinned') return null
    const prev = getPrev(agent)
    delPrev(agent)
    delOwner(agent)
    try {
      const selection = { provider: cur.provider, model: cur.model }
      if (prev) selection.reasoningEffort = prev
      agent.model.select(selection)
      return `low → ${prev || 'adapter-default'}`
    } catch {
      return null
    }
  }

  if (state === 'user' && !FORCE_EFFORT) return null
  if (cur.reasoningEffort === COT_EFFORT) {
    if (state === undefined) setOwner(agent, 'pinned')
    return null
  }

  // 当前不是目标档：
  //  1. 之前兜过 low、现在变成别的档 → 用户在界面手动切了档，标 user 放手；
  //  2. 还没兜过但会话里已有用户显式 model/selection → 尊重用户，标 user 放手。
  if (!FORCE_EFFORT && (state === 'pinned' || (state === undefined && hasExplicitUserSelection(agent)))) {
    setOwner(agent, 'user')
    return null
  }

  try {
    if (state !== 'pinned') setPrev(agent, cur.reasoningEffort)
    agent.model.select({ provider: cur.provider, model: cur.model, reasoningEffort: COT_EFFORT })
    setOwner(agent, 'pinned')
    return `${cur.reasoningEffort || 'adapter-default'} → ${COT_EFFORT}`
  } catch {
    return null
  }
}

/** 抬预算。只抬不降，已经有更大预算就保留。 */
export function floorMaxTokens(config) {
  if (!COT_ON || !config || typeof config !== 'object') return config
  const cur = config.maxTokens
  if (typeof cur === 'number' && cur >= COT_MAX_TOKENS) return config
  return { ...config, maxTokens: COT_MAX_TOKENS }
}

/**
 * 挂到 agent 作用域。返回 disposer 数组。
 */
export function installEffortGuard(ctx, { live, log } = {}) {
  const disposers = []
  if (!COT_ON) return disposers
  const trace = typeof log === 'function' ? log : () => {}
  const isLive = () => (typeof live === 'function' ? live() : true)
  const allowLow = () => isLive()
  if (!ctx || typeof ctx.on !== 'function') return disposers

  try {
    const initAgent = ctx.agent || (typeof ctx.get === 'function' ? ctx.get('agent') : null)
    if (initAgent && allowLow()) {
      const moved = pinEffort(initAgent, true)
      if (moved) trace('effort-init', moved)
    }
  } catch {
    /* ignore */
  }

  try {
    const off = ctx.on('agent/pre-step', ({ agent }, next) => {
      if (allowLow()) {
        const moved = pinEffort(agent, true)
        if (moved) trace('effort', moved)
      }
      return next()
    })
    if (typeof off === 'function') disposers.push(off)
  } catch {
    /* 宿主无此事件 */
  }

  try {
    const off = ctx.on('agent/request', async (_request, next) => {
      const config = await next()
      return isLive() ? floorMaxTokens(config) : config
    })
    if (typeof off === 'function') disposers.push(off)
  } catch {
    /* 宿主无此事件 */
  }

  return disposers
}

export const _internals = { OWNERS, PREV, getOwner, setOwner, currentRoute }
