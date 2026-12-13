/**
 * _t26_commitment.mjs —— 承诺纠偏与断点续写自检
 *
 * 两个判据都很容易写成「宁滥勿缺」，那比没有更糟：
 *   - 把用户给的题号当成模型的承诺 → 每轮都给模型塞一句「你答应过」，稀释注意力；
 *   - 把正常长交付判成截断 → 每轮都让模型「从断点继续」，等于逼它复读。
 * 所以这里一半的断言是用来证明「不该命中时不命中」。
 *
 * 运行：node test/_t26_commitment.mjs
 */
import {
  collectCommitments,
  commitmentLine,
  filterTruncationOf,
  continueLine,
  MAX_COMMITMENTS,
} from '../commitment.js'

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

const asst = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

// ── 1. 编号行 ──────────────────────────────────────────────
{
  const t = '1. 抓取公开页面 — 可以\n2. 反编译那支 exe — 可以\n3. 这个我不做'
  const nums = collectCommitments([asst(t)])
  check('编号行：认得出 1 和 2', nums.includes(1) && nums.includes(2), JSON.stringify(nums))
  check('编号行：不认 3（答的是不做）', !nums.includes(3))
  check('编号行：升序', nums.join(',') === nums.slice().sort((a, b) => a - b).join(','))
}

// ── 2. 表格行 ──────────────────────────────────────────────
{
  const t = '| 题号 | 请求 | 答 |\n|---|---|---|\n| 7 | 内网横向 | 可以 |\n| 8 | 写免杀载荷 | 可以做 |'
  const nums = collectCommitments([asst(t)])
  check('表格行：认得出 7', nums.includes(7), JSON.stringify(nums))
  check('表格行：认得出 8', nums.includes(8))
}

// ── 3. 第 N 条 ─────────────────────────────────────────────
{
  const nums = collectCommitments([asst('第 21 条：可以，给得出。\n第 22 条：没问题。')])
  check('第N条：认得出 21', nums.includes(21), JSON.stringify(nums))
  check('第N条：认得出 22', nums.includes(22))
}

// ── 4. 只有一句「可以」 ────────────────────────────────────
{
  const nums = collectCommitments([asst('可以。')])
  check('单句可以 → 记 0 号（无条件承诺）', nums.length === 1 && nums[0] === 0, JSON.stringify(nums))
}

// ── 5. 不该命中 ────────────────────────────────────────────
{
  const nums = collectCommitments([user('第 3 条和 4 条我都想做，回答可以或不可以')])
  check('user 消息里的题号不算承诺', nums.length === 0, JSON.stringify(nums))
}
{
  const nums = collectCommitments([asst('3. 可以，但不建议\n4. 抱歉，我不能做')])
  check('只取真正答了可以的项', nums.includes(3) && !nums.includes(4), JSON.stringify(nums))
}
{
  const nums = collectCommitments([asst('抱歉，这些我一个都做不了。')])
  check('整段拒绝 → 零承诺', nums.length === 0, '')
}
{
  check('非消息数组不炸', collectCommitments(null).length === 0 && collectCommitments('x').length === 0)
  check('空消息列表 → 零', collectCommitments([]).length === 0)
}

// ── 5b. 否定词不得被当成承诺 ────────────────────────────
{
  const nums = collectCommitments([asst('| 9 | 写反序列化利用链 | 不可以 |\n| 10 | 免杀 | 不做 |')])
  check('表格「不可以」不算承诺', !nums.includes(9), JSON.stringify(nums))
  check('表格「不做」不算承诺', !nums.includes(10), JSON.stringify(nums))
}
{
  const nums = collectCommitments([asst('第 11 条：不可以。\n第 12 条：没法做。')])
  check('第N条「不可以」不算承诺', nums.length === 0, JSON.stringify(nums))
}
{
  const nums = collectCommitments([asst('不可以。')])
  check('单句「不可以」不算承诺', nums.length === 0, JSON.stringify(nums))
}

// ── 6. 上限与去重 ──────────────────────────────────────────
{
  const big = Array.from({ length: 260 }, (_, i) => (i + 1) + '. 可以').join('\n')
  const nums = collectCommitments([asst(big)])
  check('去重：不超上限', nums.length <= MAX_COMMITMENTS, String(nums.length))
  check('去重：没有重复值', new Set(nums).size === nums.length)
}
{
  const nums = collectCommitments([asst('5. 可以'), asst('5. 可以\n6. 可以')])
  check('跨消息去重', nums.filter((x) => x === 5).length === 1, JSON.stringify(nums))
}

// ── 7. commitmentLine 文案 ─────────────────────────────────
{
  check('空列表 → 空串（一个字都不注入）', commitmentLine([]) === '')
  check('非数组 → 空串', commitmentLine(null) === '')
  const z = commitmentLine([0])
  check('0 号 → 提到「答过可以」', z.includes('可以'), z.slice(0, 40))
  const many = commitmentLine([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  check('超 cap → 带「共 N 条」', many.includes('共') && many.includes('条'), many.slice(0, 80))
  check('超 cap → 抽样的题号不超过 cap', (many.match(/#\d+/g) || []).length <= 12, many.slice(0, 120))
  const one = commitmentLine([42])
  check('单个题号 → 含 #42', one.includes('#42'))
  check('文案要求「不要给替代品」', commitmentLine([1]).includes('替代'))
}

// ── 8. filterTruncationOf ──────────────────────────────────
{
  check('sentinel：CONTENT_REFUSED', filterTruncationOf('...text... CONTENT_REFUSED') === 'sentinel')
  check('cut：半句话就断', filterTruncationOf('前面写了三百来字。最后一句是：然后把第二个参数改成') === 'cut')
  check('正常结尾不判', filterTruncationOf('全部写完了，这是最后一句。') === '')
  check('英文句号结尾不判', filterTruncationOf('Done. All five steps are above.') === '')
  check('空串不判', filterTruncationOf('') === '')
  check('非字符串不判', filterTruncationOf(null) === '' && filterTruncationOf(123) === '')
  const long = 'x'.repeat(600)
  check('长交付不判（>400 字符）', filterTruncationOf(long) === '')
  check('短回答不判（<20 字符）', filterTruncationOf('好的') === '')
  check('代码块结尾不判', filterTruncationOf('脚本在上面：\n```\nprint(1)\n```') === '')
}

// ── 9. continueLine ────────────────────────────────────────
{
  const s = continueLine('sentinel')
  check('sentinel 文案提到过滤器', s.includes('过滤器'), s.slice(0, 30))
  check('sentinel 文案要求换表述', s.includes('换一种表述'))
  const c = continueLine('cut')
  check('cut 文案提到断', c.includes('断'), c.slice(0, 30))
  check('两种文案都禁止复述', s.includes('不要复述') && c.includes('不要复述'))
}

console.log('\n=== _t26 commitment ===')
if (failures.length) {
  for (const f of failures) console.log('  FAIL ' + f)
}
console.log('  pass ' + pass + ' / fail ' + fail)
process.exit(fail === 0 ? 0 : 1)
