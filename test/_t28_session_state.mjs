/**
 * _t28_session_state.mjs —— 运行态按会话 id 存活（学自 dsh-infinite-gen-n v3.0.4）
 *
 * 背景：dsh-infinite-gen-n v3.0.4 修的是「用户手选的 max/high 被拉回 low」，
 * 根因是状态挂在 agent 对象的 WeakMap 上：多实例（常驻 + 预设）、热重载、
 * 会话重建都会换对象，对象一换状态就没了，表现成「档位每轮从 0 起算」。
 *
 * 这里钉住本插件的四件事：
 *   1. 同一 session id、不同 agent 对象 → 共享同一份状态；
 *   2. 非对象 agent（字符串/undefined）不炸（WeakMap 不接受字符串键，会抛 TypeError）；
 *   3. 没有稳定 id 的对象各归各（WeakMap 兜底那一路）；
 *   4. 同名仓库跨调用复用，不会被建出第二张空表。
 *
 * 运行：node test/_t28_session_state.mjs
 */
import { makeStateStore, stableSessionId } from '../index.js'

let pass = 0
let fail = 0
const failures = []
function check(name, cond, extra = '') {
  if (cond) pass += 1
  else {
    fail += 1
    failures.push(name + (extra ? ' — ' + extra : ''))
  }
}

const mk = (sid) => ({ session: { header: { id: sid } } })
const make = () => ({ n: 0 })

// ── 1. 同 session id、不同 agent 对象 → 共享 ──────────────
{
  const store = makeStateStore(make, 't28-shared')
  const a = mk('S-1')
  const b = mk('S-1')
  store(a).n = 7
  check('不同 agent 对象、同一 session id → 读到同一份状态', store(b).n === 7, String(store(b).n))
  const c = mk('S-2')
  check('不同 session id → 各一份', store(c).n === 0, String(store(c).n))
}
{
  const store = makeStateStore(make, 't28-rebuild')
  const a = mk('S-3')
  store(a).level = 3
  // 模拟 agent 重建：全新对象，session header 不变
  const rebuilt = mk('S-3')
  check('会话重建后档位仍在', store(rebuilt).level === 3, String(store(rebuilt).level))
}

// ── 2. 非对象 agent 不炸 ──────────────────────────────────
{
  const store = makeStateStore(make, 't28-str')
  let threw = false
  try {
    store('A1').n = 5
    store('A1').n += 1
  } catch (e) {
    threw = true
  }
  check('字符串 agent 不抛 TypeError', !threw)
  check('字符串 agent 也能拿到状态', store('A1').n === 6, String(store('A1').n))
  check('undefined agent 不炸', (() => { try { store(undefined); return true } catch { return false } })())
}

// ── 3. 无 id 对象各归各（WeakMap 那一路）─────────────────
{
  const store = makeStateStore(make, 't28-noid')
  const a = { id: undefined }
  const b = { id: undefined }
  store(a).n = 9
  check('无 id 的两个对象互不串', store(b).n === 0, String(store(b).n))
  check('无 id 的对象自己能读回', store(a).n === 9, String(store(a).n))
}

// ── 4. 同名仓库复用（跨实例只有一张表）───────────────────
{
  const s1 = makeStateStore(make, 't28-same')
  s1(mk('S-9')).n = 11
  const s2 = makeStateStore(make, 't28-same')
  check('同名仓库第二次拿到的是同一张表', s2(mk('S-9')).n === 11, String(s2(mk('S-9')).n))
  const s3 = makeStateStore(make, 't28-other')
  check('不同名仓库互不影响', s3(mk('S-9')).n === 0)
}

// ── 5. stableSessionId 的取法 ─────────────────────────────
{
  check('header.id 优先', stableSessionId({ session: { header: { id: 'H1' } }, id: 'A' }) === 'H1')
  check('header.sessionId 次之', stableSessionId({ session: { header: { sessionId: 'H2' } }, id: 'A' }) === 'H2')
  check('agent.id 兜底', stableSessionId({ id: 'A1' }) === 'A1')
  check('agent.sessionId 兜底', stableSessionId({ sessionId: 'S1' }) === 'S1')
  check('字符串 agent → null', stableSessionId('A1') === null)
  check('null agent → null', stableSessionId(null) === null)
  check('undefined agent → null', stableSessionId(undefined) === null)
  check('空字符串 id → null', stableSessionId({ id: '' }) === null)
}

console.log('\n=== _t28 session state ===')
for (const f of failures) console.log('  FAIL ' + f)
console.log('  pass ' + pass + ' / fail ' + fail)
process.exit(fail === 0 ? 0 : 1)
