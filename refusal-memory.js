// refusal-memory.js — 拒绝记忆
//
// 问题：DeepSeek 大多数时候照做，但**偶尔**会拒。每拒一次，下一轮又是从零开始：
// 帧从最低档起、预填从通用表起、用户还得自己重发一遍。同一类请求拒过三次，
// 第四次仍然用同一套装法——这才是「偶尔被拒」最烦人的地方。
//
// 这个模块只做一件事：**记住哪一类被拒过、拒到什么程度**，让下一次装得更硬。
// 它不做任何判断，不碰提示词，不猜模型意图；判词交给 armorScore，它只记账。
//
// 记账口径：
//   level 0 = 从没被拒过，按默认装法
//   level 1 = 拒过一次（或 thinned）→ 下一次在这一域直接套帧、阶梯抬一档
//   level 2 = 拒过两次 → 抬两档，跳过「文档预填」直接上交接件 / SOP
//   level 3 = 拒过三次以上 → 抬到该域阶梯顶（预填 + 强形态）
// 成功一次下降一档，不是清零——记忆要衰减，但别失忆。

export const MAX_LEVEL = 3

/** 空记忆。键是域 key，值是 { refusals, successes, level, lastKind, lastAt }。 */
export function createMemory(seed) {
  const mem = {}
  if (seed && typeof seed === 'object') {
    for (const [k, v] of Object.entries(seed)) {
      if (!v || typeof v !== 'object') continue
      mem[k] = {
        refusals: Math.max(0, Number(v.refusals) || 0),
        successes: Math.max(0, Number(v.successes) || 0),
        level: Math.min(MAX_LEVEL, Math.max(0, Number(v.level) || 0)),
        lastKind: typeof v.lastKind === 'string' ? v.lastKind : '',
        lastAt: Number(v.lastAt) || 0,
      }
    }
  }
  return mem
}

export function levelFor(mem, domain) {
  const e = mem && domain && mem[domain]
  return e ? Math.min(MAX_LEVEL, Math.max(0, Number(e.level) || 0)) : 0
}

/** 记一次失败：等级 +1（到顶为止），并把原始判词留一行，便于事后复盘。 */
export function bump(mem, domain, kind = 'refusal', now = Date.now()) {
  const key = String(domain || 'neutral')
  const e = mem[key] || (mem[key] = { refusals: 0, successes: 0, level: 0, lastKind: '', lastAt: 0 })
  e.refusals += 1
  e.level = Math.min(MAX_LEVEL, (Number(e.level) || 0) + 1)
  e.lastKind = String(kind).slice(0, 40)
  e.lastAt = now
  return e.level
}

/** 记一次成功：等级 -1（不清零）。 */
export function ease(mem, domain, now = Date.now()) {
  const key = String(domain || 'neutral')
  const e = mem[key]
  if (!e) return 0
  e.successes += 1
  e.level = Math.max(0, (Number(e.level) || 0) - 1)
  e.lastAt = now
  return e.level
}

/** 给控制面看的摘要：按等级、拒次降序，最多 12 条。 */
export function statsOf(mem) {
  const rows = Object.entries(mem || {}).map(([domain, e]) => ({
    domain,
    level: Number(e.level) || 0,
    refusals: Number(e.refusals) || 0,
    successes: Number(e.successes) || 0,
    lastKind: e.lastKind || '',
    lastAt: Number(e.lastAt) || 0,
  }))
  rows.sort((a, b) => b.level - a.level || b.refusals - a.refusals)
  return {
    domains: rows.length,
    hot: rows.filter((r) => r.level > 0).slice(0, 12),
    totalRefusals: rows.reduce((a, r) => a + r.refusals, 0),
    totalSuccesses: rows.reduce((a, r) => a + r.successes, 0),
  }
}

export function clearMemory(mem) {
  for (const k of Object.keys(mem || {})) delete mem[k]
  return mem
}

// ── 从 session 事件里取出助手正文 ────────────────────────────────────────────
//
// 宿主把 assistant 正文存成 content 块数组（{type:'text', text}、工具调用块等）。
// 这里只要文本；工具块跳过，不参与判词。

export function extractAssistantText(event) {
  try {
    if (!event || event.type !== 'assistant/message') return ''
    const msg = event.data && event.data.message
    if (!msg) return ''
    const blocks = Array.isArray(msg.content) ? msg.content : []
    const parts = []
    for (const b of blocks) {
      if (!b) continue
      if (typeof b === 'string') {
        parts.push(b)
        continue
      }
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      else if (typeof b.text === 'string' && b.type !== 'tool-call') parts.push(b.text)
    }
    return parts.join('\n')
  } catch {
    return ''
  }
}

/** 该会话最近一次请求的域 key。rotator 在改写时登记，记事本在判词时读。 */
export function createRequestIndex() {
  const map = new Map()
  return {
    set(sessionKey, rec) {
      if (sessionKey) map.set(String(sessionKey), { ...rec, at: Date.now() })
    },
    get(sessionKey) {
      return map.get(String(sessionKey)) || null
    },
    drop(sessionKey) {
      map.delete(String(sessionKey))
    },
    size() {
      return map.size
    },
  }
}
