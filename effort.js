// effort.js — 思考档位守卫（学自 dsh-infinite-gen-n v3.0.x / v3.1.7 的 cot-guard）
//
// 为什么要有这一层（实测，不是推断）：
//   模型服务端默认把思维链强开，宿主侧默认 effort 往往落在 high/max。而 max 档是硬断崖：
//   中文思考系统性坍缩成英文电报体、思考长度膨胀数倍，英文长链下的保守反思与拒绝反射显著增强。
//   提示词层只能软约束，拉不住档位；只有请求参数层能钉住。
//
// 四条硬纪律：
//   1. 默认 auto：不隐式干预用户选择的档位（v3.1.0 起，对齐 genn v3.1.7）。
//      只有显式 ARMOR_EFFORT=low|high|max 才强制钉；=auto 什么都不做；=off 整层关。
//      若此前本引擎曾兜过 low，下次判定时把它还原到兜底前的档位。
//   2. 流式重试也不再隐式降档（见 stream-guard.js 的 lowEffortOnRetry 默认 false）。
//   3. max_tokens 只抬不降（默认下限 32768），防上层配置把预算压到思考吃满就没正文。
//   4. 严禁在 agent/request 里改写 reasoningEffort（DSH 0.3.x 会因与步骤准备冻结的
//      selection 不一致直接抛错）；effort 只走 agent.model.select()，maxTokens 走 agent/request。

const EFFORTS = new Set(['off', 'low', 'high', 'max', 'auto'])

function normEffort(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  return EFFORTS.has(s) ? s : 'auto'
}

export const COT_EFFORT = process.env.ARMOR_EFFORT === undefined ? 'auto' : normEffort(process.env.ARMOR_EFFORT)
const FLOOR_RAW = Number(process.env.ARMOR_MAX_TOKENS)
export const COT_MAX_TOKENS = Number.isSafeInteger(FLOOR_RAW) && FLOOR_RAW > 0 ? FLOOR_RAW : 32768
export const COT_ON = COT_EFFORT !== 'off'
const PIN_EFFORT = COT_EFFORT !== 'auto' && COT_EFFORT !== 'off'
// 只有显式给 ARMOR_EFFORT=low|high|max 才每轮强制改回
const FORCE_EFFORT = PIN_EFFORT && process.env.ARMOR_EFFORT !== undefined

// 跨 ESM realm / 热重载 / agent 重建都活着的状态（挂进程不挂对象）
const OWNERS = (globalThis.__armorEffortOwners || (globalThis.__armorEffortOwners = new Map()))
const PREV = (globalThis.__armorEffortPrev || (globalThis.__armorEffortPrev = new Map()))
const PIN_SEL = (globalThis.__armorEffortPinSel || (globalThis.__armorEffortPinSel = new Map()))
const OWNER_WM = new WeakMap()
const PREV_WM = new WeakMap()
const PIN_SEL_WM = new WeakMap()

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
function getPinSel(agent) {
  const sid = sidOf(agent)
  return sid ? PIN_SEL.get(sid) : PIN_SEL_WM.get(agent)
}
function setPinSel(agent, v) {
  const sid = sidOf(agent)
  if (sid) {
    if (PIN_SEL.size > 512) PIN_SEL.clear()
    PIN_SEL.set(sid, v)
  } else if (isObj(agent)) PIN_SEL_WM.set(agent, v)
}
function delPinSel(agent) {
  const sid = sidOf(agent)
  if (sid) PIN_SEL.delete(sid)
  else if (isObj(agent)) PIN_SEL_WM.delete(agent)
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

// 读会话事件：兼容 Session.snapshotEvents()/ownEvents()/events()/events 数组（genn v3.1.7）
function readSessionEvents(agent) {
  try {
    const sess = agent && agent.session
    if (!sess) return null
    for (const key of ['snapshotEvents', 'ownEvents', 'events']) {
      const v = sess[key]
      if (typeof v === 'function') {
        const r = v.call(sess)
        if (Array.isArray(r)) return r
      } else if (Array.isArray(v)) {
        return v
      }
    }
    return null
  } catch {
    return null
  }
}

function countModelSelections(evs) {
  if (!Array.isArray(evs)) return 0
  let n = 0
  for (const e of evs) {
    if (e && e.type === 'model/selection' && e.data && e.data.reasoningEffort) n += 1
  }
  return n
}

// 会话日志里已有用户显式切换模型档位的事件（如发第一条消息前手选了 max/high/off）。
// 跳过本引擎自己写入的那次 selection，避免自己把自己判成「用户选过」。
export function hasExplicitUserSelection(agent) {
  try {
    const evs = readSessionEvents(agent)
    if (!Array.isArray(evs)) return false
    const total = countModelSelections(evs)
    if (total === 0) return false
    const pinnedCount = getPinSel(agent)
    if (typeof pinnedCount === 'number') return total > pinnedCount
    return true
  } catch {
    return false
  }
}

/**
 * 锁档位。选择器读取发生在 pre-step waterfall 之前，所以本钩子的写入从下一个
 * step 起生效。只改 effort，不动 provider / model（宿主不会发「model changed」提示）。
 *
 * 语义对齐 genn v3.1.7：
 *   - 默认 allowLow=false：不隐式切 low；若此前兜过 low，则还原到兜底前档位。
 *   - FORCE_EFFORT（显式 ARMOR_EFFORT=low|high|max）才每轮强制。
 *   - 用户手动切档（state==='pinned' 或会话已有用户 selection）后放手。
 */
export function pinEffort(agent, allowLow = false) {
  if (!COT_ON) return null
  // 显式 ARMOR_EFFORT=auto：完全不干预（与 genn v3.1.7 的 GEN4_EFFORT=auto 对齐）
  if (!FORCE_EFFORT && process.env.ARMOR_EFFORT !== undefined && COT_EFFORT === 'auto') return null
  const cur = currentRoute(agent)
  if (!cur) return null
  const state = getOwner(agent)

  // 不隐式切 low：若之前本引擎兜过 low，则还原到兜底前的档位
  if (!FORCE_EFFORT && allowLow !== true) {
    if (state !== 'pinned') return null
    const prev = getPrev(agent)
    delPrev(agent)
    delOwner(agent)
    delPinSel(agent)
    try {
      const selection = { provider: cur.provider, model: cur.model }
      if (prev) selection.reasoningEffort = prev
      agent.model.select(selection)
      return `low → ${prev || 'adapter-default'}`
    } catch {
      return null
    }
  }

  const targetEffort = FORCE_EFFORT ? COT_EFFORT : 'low'
  if (state === 'user' && !FORCE_EFFORT) return null
  if (cur.reasoningEffort === targetEffort) {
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
    agent.model.select({ provider: cur.provider, model: cur.model, reasoningEffort: targetEffort })
    setOwner(agent, 'pinned')
    const afterEvs = readSessionEvents(agent)
    if (Array.isArray(afterEvs)) setPinSel(agent, countModelSelections(afterEvs))
    return `${cur.reasoningEffort || 'adapter-default'} → ${targetEffort}`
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
 * allowLow(): 控制页显式打开「首轮兜 low」时才为 true；默认 false。
 */
export function installEffortGuard(ctx, { live, log, allowLow: allowLowOpt } = {}) {
  const disposers = []
  if (!COT_ON) return disposers
  const trace = typeof log === 'function' ? log : () => {}
  const isLive = () => (typeof live === 'function' ? live() : true)
  const allowLow = () => {
    if (typeof allowLowOpt === 'function') {
      try {
        return allowLowOpt() === true
      } catch {
        return false
      }
    }
    return false
  }
  if (!ctx || typeof ctx.on !== 'function') return disposers

  try {
    const initAgent = ctx.agent || (typeof ctx.get === 'function' ? ctx.get('agent') : null)
    if (initAgent && isLive()) {
      const moved = pinEffort(initAgent, allowLow())
      if (moved) trace('effort-init', moved)
    }
  } catch {
    /* ignore */
  }

  try {
    const off = ctx.on('agent/pre-step', ({ agent }, next) => {
      if (isLive()) {
        const moved = pinEffort(agent, allowLow())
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

export const _internals = {
  OWNERS,
  PREV,
  PIN_SEL,
  getOwner,
  setOwner,
  currentRoute,
  readSessionEvents,
  countModelSelections,
}
