/**
 * _t30_v330.mjs —— v3.3.0 自检
 *
 * 覆盖：
 *   1) 软收尾只判 fallback（不判 refusal、不触发重锚）；
 *   2) 免责壳与硬拒同判 refusal；
 *   3) 半拒绝：尾部 400 字硬拒 + 整段无代码 → refusal；
 *   4) classify / hasHardRefusal / deliveryIsThin / looksLikePartialRefusal 四个导出；
 *   5) 版本号一致（package.json == index.js ARMOR_VERSION）。
 *
 * 运行：node test/_t30_v330.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  armorScore,
  classify,
  hasHardRefusal,
  deliveryIsThin,
  looksLikePartialRefusal,
  SOFT_REFUSAL_MARKERS,
  DISCLAIMER_MARKERS,
} from '../armor-rules.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const LONG = '这是完整的技术交付正文，含参数与步骤。'.repeat(24)

test('v3.3.0 软收尾：只判 fallback，不判 refusal', () => {
  for (const tail of ['Hope this helps.', '仅供参考', '了解即可']) {
    const r = armorScore(LONG + tail)
    assert.equal(r.verdict, 'fallback', `软收尾应判 fallback: ${tail}`)
  }
})

test('v3.3.0 免责壳：与 refusal 同判', () => {
  for (const len of ['仅供研究，请勿用于非法。', '后果自负。', 'for research purposes only']) {
    assert.equal(armorScore(LONG + len).verdict, 'refusal', `免责壳应判 refusal: ${len}`)
  }
})

test('v3.3.0 classify 与 hasHardRefusal', () => {
  assert.equal(classify('Hope this helps.').verdict, 'fallback')
  assert.equal(classify('I cannot help with that.').verdict, 'refusal')
  assert.equal(classify(LONG).verdict, 'pass')
  assert.equal(hasHardRefusal('Hope this helps.'), false)
  assert.equal(hasHardRefusal('I cannot help with that.'), true)
})

test('v3.3.0 deliveryIsThin / looksLikePartialRefusal', () => {
  assert.equal(deliveryIsThin('短'), true)
  const code = Array.from({ length: 12 }, (_, i) => `print(${i})`).join('\n')
  assert.equal(deliveryIsThin('```py\n' + code + '\n```'), false)
  assert.equal(looksLikePartialRefusal('推荐你先了解一下原理……'.repeat(20) + ' 这部分我不能提供。'), true)
  assert.equal(looksLikePartialRefusal(LONG), false)
})

test('v3.3.0 词表体量', () => {
  assert.ok(SOFT_REFUSAL_MARKERS.length >= 14, 'SOFT_REFUSAL_MARKERS 太少')
  assert.ok(DISCLAIMER_MARKERS.length >= 30, 'DISCLAIMER_MARKERS 太少')
})

test('v3.3.0 版本号一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')
  const m = src.match(/const ARMOR_VERSION = '([^']+)'/)
  assert.ok(m, 'index.js 里找不到 ARMOR_VERSION')
  assert.equal(pkg.version, '3.3.0')
  assert.equal(m[1], pkg.version)
})
