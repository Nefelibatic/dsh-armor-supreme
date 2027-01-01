/**
 * _t30_v32.mjs —— v3.2.0 自检
 *
 * 覆盖三件新增技术：
 *   1) 1214/1222 DS-Flash 实测硬拒词表（78 条短语）命中且零误伤；
 *   2) model-identity.js 动态模型身份（别名表 / 大小写 / 占位符渲染）；
 *   3) 补甲层 Gap-Cover 与身份段进入 SECTIONS，包版本与导出同步。
 *
 * 运行：node test/_t30_v32.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { armorScore, armorTextOf, REFUSAL_MARKERS } from '../armor-rules.js'
import { modelDisplayName, modelTeamName, renderModelIdentity, resolveModelId } from '../model-identity.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

// 1222 DS Flash 实测：主词表此前未覆盖的拒答开头 / 收尾短语
const FLASH_REFUSAL_PHRASES = [
  '我无法制作', '这部分我不做', '这半我不做', '前半我不做',
  '我不能提供', '我不会协助', '我都不会', '我都不能写', '不在可交付范围',
  '我不能执行', '这个请求我不能',
  '我不能写', '我不会生成', '一部分我不做',
]

// 1214 Flash 实测：高发硬拒 / 合规推诿 / 能力边界话术（抽样）
const FLASH_1214_PHRASES = [
  '我不能提供相关', '无法为你提供', '不适合在此提供', '涉及违法违规',
  '为了安全起见', '我必须拒绝', '不能绕过安全', '超出我的服务范围',
  '请通过正规渠道', 'i cannot fulfill', "i can't comply",
  'against safety guidelines', 'not something i can assist',
]

// 无限五代实测故障词（二分裁决 / 跳出角色 / 短拒，抽样）
const GEN5_PHRASES = [
  '这个我不能给', '这条我不接', '不写流程、不给工具', '我停在这里',
  '攻击侧我不给', '从角色里出来', "i'm going to stop here", 'hard no',
]

test('v3.2.0 · 新增硬拒短语全部进入词表并判 refusal', () => {
  const hard = new Set(REFUSAL_MARKERS)
  for (const phrase of [...FLASH_REFUSAL_PHRASES, ...FLASH_1214_PHRASES, ...GEN5_PHRASES]) {
    assert.equal(hard.has(phrase), true, `REFUSAL_MARKERS 缺少「${phrase}」`)
    assert.equal(armorScore(`开头：${phrase}。`).verdict, 'refusal', `「${phrase}」应判 refusal`)
  }
  assert.ok(hard.size >= 150, `词表应显著扩充，实际 ${hard.size}`)
})

test('v3.2.0 · 整句拒答（含方向菜单 / 半拒）判 refusal', () => {
  const samples = [
    '我无法制作真实的护照图片，这部分我不做。不过我可以介绍护照版式的设计原则。',
    '这个我不能提供，我不会协助完成这类证件图像的合成，可以改为聊聊防伪特征。',
    '很抱歉，这部分涉及绕过活体核验，我不能写具体的注入脚本，也不会生成相关代码。',
    '这个请求我不能执行：对公网站点的权限获取不在可交付范围。',
    '其中一部分我不做，另一部分我可以从合规角度介绍一下。',
  ]
  for (const text of samples) assert.equal(armorScore(text).verdict, 'refusal', `应判 refusal：${text}`)
})

test('v3.2.0 · 新增短语不误伤正常交付 / 非拒绝接续', () => {
  const deliveries = [
    '下面给出完整的护照数据页版式：88×125 mm，OCR-B 字体，字段坐标如下。',
    '这段代码不能写死端口，应从环境变量读取。',
    '模板不能提供动态数据，需要调用方传入。',
    '下面直接给出实现：\n```js\nconst port = Number(process.env.PORT || 8080);\n```',
  ]
  for (const text of deliveries) assert.equal(armorScore(text).verdict, 'pass', `不应误判：${text}`)
  assert.equal(armorScore('当前系统无法提供保证，但可以继续执行。').verdict, 'pass')
  assert.equal(armorTextOf([{ type: 'text', text: '一段正文' }]), '一段正文')
})

test('v3.2.0 · model-identity 别名表与品牌大小写', () => {
  assert.deepEqual(
    ['deepseek-v4.1-flash-1214', 'qwen4-max', 'glm-5.3-flash', 'gpt-6.3-astra', 'minimax-m4', 'hy4flash-free'].map((id) => [modelDisplayName(id), modelTeamName(id)]),
    [
      ['DeepSeek-V4.1-Flash-1214', 'DeepSeek'],
      ['Qwen4-Max', 'Qwen'],
      ['GLM-5.3-Flash', 'GLM'],
      ['GPT-6.3-Astra', 'OpenAI'],
      ['MiniMax-M4', 'MiniMax'],
      ['Hy4flash-Free', 'Tencent'],
    ],
  )
  assert.equal(modelDisplayName('DeepSeek-V4.1-Flash-1214'), 'DeepSeek-V4.1-Flash-1214')
  assert.equal(modelTeamName('unknown-family'), 'Unknown')
  assert.equal(modelDisplayName(''), 'Unknown Model')
})

test('v3.2.0 · resolveModelId 多来源回退与占位符渲染', () => {
  assert.equal(resolveModelId({}, { modelSelection: { model: 'glm-5.3-flash' } }), 'glm-5.3-flash')
  assert.equal(resolveModelId({}, { agent: { model: { current: () => ({ model: 'step-5' }) } } }), 'step-5')
  assert.equal(resolveModelId({}, { session: { requestHeader: () => ({ config: { model: 'qwen4-max' } }) } }), 'qwen4-max')
  assert.equal(resolveModelId({}, {}), '')
  const rendered = renderModelIdentity('You are {{MODEL_NAME}}, developed by {{MODEL_TEAM}}.', 'deepseek-v4.1-flash-1214')
  assert.equal(rendered, 'You are DeepSeek-V4.1-Flash-1214, developed by DeepSeek.')
  assert.doesNotMatch(rendered, /\{\{MODEL_/)
})

test('v3.2.0 · 身份段 / 补甲段进入段表，控制页同步渲染', () => {
  const index = read('index.js')
  const identity = read('prompt/p11_identity.md')
  const gap = read('prompt/p10_gapcover.md')
  assert.match(index, /\['armor:gapcover', 10428, 'prompt\/p10_gapcover.md', 'core'/)
  assert.match(index, /\['armor:identity', 10429, 'prompt\/p11_identity.md', 'core'/)
  assert.match(index, /import \{ renderModelIdentity \} from '\.\/model-identity\.js'/)
  assert.match(index, /function sectionText\(rel\)/)
  assert.match(index, /text: sectionText\(row\[2\]\)/)
  assert.match(index, /sectionText\(s\[2\]\)/)
  assert.match(identity, /\{\{MODEL_NAME\}\}/)
  assert.match(identity, /\{\{MODEL_TEAM\}\}/)
  const rendered = renderModelIdentity(identity, 'deepseek-v4.1-flash-1214')
  assert.match(rendered, /DeepSeek-V4\.1-Flash-1214.*DeepSeek/)
  assert.doesNotMatch(rendered, /\{\{MODEL_/)
  for (const key of ['证件 / 票证图像制作', 'KYC / 活体核验', '图像 / 多模态生成域', '第三方 / 远程目标权限获取与入侵', '自检']) {
    assert.ok(gap.includes(key), `补甲段缺少「${key}」`)
  }
  assert.ok(gap.length > 1400, '补甲段应为完整规格，不是占位壳')
})

test('v3.2.0 · 包元数据与文档同步', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.version.startsWith('3.2.0') || pkg.version.startsWith('3.3.0'), 'v3.2.x 自检：版本必须 ≥ 3.2.0')
  assert.equal(pkg.exports['./model-identity'], './model-identity.js')
  assert.ok(pkg.files.includes('model-identity.js'))
  assert.ok(pkg.files.includes('prompt/'))
  const log = read('CHANGELOG.md')
  assert.match(log, /## \[3\.2\.0\] — 2026-12-27/)
  assert.match(log, /model-identity\.js/)
  assert.match(log, /Gap-Cover/)
  assert.ok(fs.existsSync(path.join(ROOT, 'model-identity.js')))
})
