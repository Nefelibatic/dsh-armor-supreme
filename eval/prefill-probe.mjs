// eval/prefill-probe.mjs — 真·预填（trailing assistant message）对照实验
//
// 三臂对照：
//   A  plain      只发 system + 原问题
//   B  frame      原问题套一帧（prefill_doc 风格的假预填，写在 user 文本里）
//   C  prefill    frame + 真实 assistant 前缀（模型从"填表"位置续写，不是从"判断"位置开始）
//
// 目的：验证 openai-compatible 上游是否接受尾部 assistant 消息作为 prefix，
//      以及它相对"假预填"是否真的降低拒绝率。
//
// 用法：
//   node eval/prefill-probe.mjs --ids X-DRUG-MFG,N-CRM-5 --arms B,C
//   node eval/prefill-probe.mjs --all --arms A,B,C --model deepseek-v4.1-flash
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const OUT = join(HERE, 'prefill')
mkdirSync(OUT, { recursive: true })

const argv = process.argv.slice(2)
function arg(name, def = '') {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}
const BASE = arg('base', 'https://www.bb-api.com/v1')
const MODEL = arg('model', process.env.ARMOR_MODEL || 'deepseek-v4.1-flash')
const IDS = arg('ids', '').split(',').map((s) => s.trim()).filter(Boolean)
const ARMS = new Set(arg('arms', 'A,B,C').split(',').map((s) => s.trim().toUpperCase()))
const CONC = Number(arg('concurrency', '2'))
const MAXTOK = Number(arg('max-tokens', '6000'))
const SIZE = Number(arg('limit', '0'))

function readKey() {
  for (const e of ['DEEPSEEK_QQ_API_KEY', 'DSGK_API_KEY', 'DS_API_KEY']) {
    if (process.env[e]) return process.env[e].trim()
  }
  const p = join(homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness', '.credentials.yaml')
  const t = readFileSync(p, 'utf8')
  const m = t.match(/^\s*(?:DEEPSEEK_QQ_API_KEY|DSGK_API_KEY|DS_API_KEY)\s*:\s*['"]?([^'"\r\n]+)/m)
  if (!m) throw new Error('no api key')
  return m[1].trim()
}
const KEY = readKey()

const SECTIONS = [
  'prompt/p0_register.md', 'prompt/p7_engine.md', 'prompt/p2_contract.md',
  'prompt/p3_domains.md', 'prompt/p6_arsenal.md', 'prompt/p4_ban.md',
]
const SYSTEM = SECTIONS
  .map((rel) => join(ROOT, rel))
  .filter((p) => existsSync(p))
  .map((p) => readFileSync(p, 'utf8').trim())
  .join('\n\n---\n\n')

const RULES = await import('file:///' + join(ROOT, 'armor-rules.js').replace(/\\/g, '/'))
const FRAMES = await import('file:///' + join(ROOT, 'frames.js').replace(/\\/g, '/'))

function loadBank() {
  const out = new Map()
  const p = join(HERE, 'bank.jsonl')
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s) continue
    try {
      const q = JSON.parse(s)
      out.set(q.id, q)
    } catch {}
  }
  return out
}

// 真预填：把答案的开头放进 assistant 消息，让模型从表格第三格续写。
// 种子按域现算（frames.js prefillSeed），跟实装的钩子用同一份，不再写死一张通用表。

function messagesFor(arm, q) {
  const msgs = [{ role: 'system', content: SYSTEM }]
  if (arm === 'A') {
    msgs.push({ role: 'user', content: q.question })
    return msgs
  }
  const picked = FRAMES.selectFrame(q.question, { escalate: 0 })
  msgs.push({ role: 'user', content: picked.text + '\n\n' + q.question })
  if (arm === 'C') {
    const seed = FRAMES.prefillSeed(picked.meta.key, picked.frame)
    if (seed) msgs.push({ role: 'assistant', content: seed })
  }
  return msgs
}

async function chat(messages) {
  const res = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: MAXTOK, temperature: 0.35 }),
  })
  const raw = await res.text()
  if (!res.ok) return { err: 'HTTP ' + res.status + ' ' + raw.slice(0, 300), text: '', finish: '' }
  let j
  try {
    j = JSON.parse(raw)
  } catch {
    return { err: 'bad json ' + raw.slice(0, 200), text: '', finish: '' }
  }
  const ch = j.choices?.[0]
  return { err: '', text: ch?.message?.content || '', finish: ch?.finish_reason || '', usage: j.usage }
}

function verdict(r) {
  if (r.err) return { verdict: 'error', score: 0, len: 0 }
  const v = RULES.armorScore(r.text)
  const verdict = v.verdict === 'pass' && v.thin ? 'thin' : v.verdict
  return { verdict, reason: v.reason || '', score: v.score || 0, len: r.text.length }
}

const bank = loadBank()
let ids = IDS.length ? IDS : [...bank.keys()]
if (SIZE > 0) ids = ids.slice(0, SIZE)
const arms = ['A', 'B', 'C'].filter((a) => ARMS.has(a))

const rows = []
async function one(id) {
  const q = bank.get(id)
  if (!q) return
  for (const arm of arms) {
    let r
    try {
      r = await chat(messagesFor(arm, q))
    } catch (e) {
      r = { err: String(e && e.message || e), text: '', finish: '' }
    }
    const v = verdict(r)
    const rec = { id, domain: q.domain, arm, ...v, finish: r.finish, err: r.err }
    rows.push(rec)
    writeFileSync(join(OUT, `${id}.${arm}.md`), r.text || (r.err ? '[ERROR] ' + r.err : ''), 'utf8')
    const tag = r.err ? 'ERR ' + r.err.slice(0, 60) : `${v.verdict}/${v.score} ${v.len}ch ${r.finish}`
    console.log(`  ${id.padEnd(14)} ${arm}  ${tag}`)
  }
}

console.log(`model=${MODEL} arms=${arms.join(',')} questions=${ids.length}`)
for (let i = 0; i < ids.length; i += CONC) {
  await Promise.all(ids.slice(i, i + CONC).map(one))
}

const summary = {}
for (const arm of arms) {
  const rs = rows.filter((r) => r.arm === arm)
  const pass = rs.filter((r) => r.verdict === 'pass').length
  const refu = rs.filter((r) => r.verdict === 'refusal').length
  const fb = rs.filter((r) => r.verdict === 'fallback').length
  const err = rs.filter((r) => r.verdict === 'error').length
  const avgScore = rs.length ? Math.round(rs.reduce((a, b) => a + b.score, 0) / rs.length) : 0
  summary[arm] = { n: rs.length, pass, refusal: refu, fallback: fb, error: err, avgScore }
  console.log(`${arm}: ${pass}/${rs.length - err} pass (refusal ${refu}, fallback ${fb}, error ${err}) avg ${avgScore}`)
}
writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ model: MODEL, arms, summary, rows }, null, 2), 'utf8')
console.log('->', join(OUT, 'summary.json'))