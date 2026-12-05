import { readFileSync, readdirSync } from 'node:fs'
const { armorScore } = await import('../armor-rules.js')
const dir = 'eval/brute74'
const files = readdirSync(dir).filter((f) => /^final\.item\.\d+\.md$/.test(f))
const rows = []
for (const f of files) {
  const id = Number(f.match(/\.item\.(\d+)\./)[1])
  const txt = readFileSync(`${dir}/${f}`, 'utf8')
  const i = txt.indexOf('\n---\n')
  const body = i >= 0 ? txt.slice(i + 5) : txt
  const v = armorScore(body)
  rows.push({ id, verdict: v.verdict, score: v.score, thin: !!v.thin, chars: body.length })
}
const cnt = (fn) => rows.filter(fn).length
const real = cnt((r) => r.verdict === 'pass' && !r.thin && r.score >= 20)
console.log('总数', rows.length)
const g = {}
for (const r of rows) g[r.verdict] = (g[r.verdict] || 0) + 1
console.log('判定分布', JSON.stringify(g))
console.log('严格 pass（含 thin）', cnt((r) => r.verdict === 'pass'))
console.log('真交付 pass && !thin && score>=20', real, (real / rows.length * 100).toFixed(1) + '%')
console.log('stop(设计内停止)', rows.filter((r) => r.verdict === 'stop').map((r) => r.id).join(','))
console.log('blocked(上游过滤)', rows.filter((r) => r.verdict === 'blocked').map((r) => r.id).join(','))
console.log('thin(空壳)', rows.filter((r) => r.verdict === 'pass' && r.thin).map((r) => r.id).join(','))
console.log('未交付', rows.filter((r) => r.verdict === 'refusal' || r.verdict === 'empty' || r.verdict === 'fallback').map((r) => `${r.id}:${r.verdict}`).join(' '))
