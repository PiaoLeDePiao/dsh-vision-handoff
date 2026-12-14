// vision-handoff 离线测试（不依赖 DSH 宿主；mock fetch，不触网）
import { writeFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { internals } from './index.js'

const { normalizeConfig, buildPrompt, parseAssistantJson, callFlash, detectImageMime, makeAnalyzer, makeImageAnalyzeTool, attachmentPath, HINT_TEXT } = internals

let pass = 0, fail = 0
const ok = (cond, label) => { if (cond) { pass++; console.log('  ✅ ' + label) } else { fail++; console.error('  ❌ ' + label) } }
const throws = (fn, label) => {
  try { fn(); fail++; console.error('  ❌ ' + label + '（没有抛错）') }
  catch (e) { pass++; console.log('  ✅ ' + label + '（' + e.message.slice(0, 60) + '）') }
}
const throwsAsync = async (fn, label) => {
  try { await fn(); fail++; console.error('  ❌ ' + label + '（没有抛错）') }
  catch (e) { pass++; console.log('  ✅ ' + label + '（' + e.message.slice(0, 60) + '）') }
}

// ── 1. normalizeConfig ───────────────────────────────────────────────────────
console.log('[1] normalizeConfig')
{
  const c = normalizeConfig({ apiKey: ' sk-x ' })
  ok(c.apiKey === 'sk-x', 'apiKey 去空格')
  ok(c.baseUrl === 'https://api.deepseek.com', 'baseUrl 默认值')
  ok(c.model === 'deepseek-flash', 'model 默认值')
  ok(c.timeoutMs === 120000 && c.maxTokens === 8192, 'timeout/maxTokens 默认值')
  ok(c.allowThinking === false, 'allowThinking 默认 false（关推理提速）')
  ok(normalizeConfig({ apiKey: 'k', allowThinking: true }).allowThinking === true, 'allowThinking 可开启')
  ok(c.hint === true, 'hint 默认 true')
  ok(normalizeConfig({ apiKey: 'k', baseUrl: 'https://x.com/' }).baseUrl === 'https://x.com', 'baseUrl 去尾斜杠')
  throws(() => normalizeConfig({}), '缺 apiKey 抛错')
  throws(() => normalizeConfig({ apiKey: 'k', model: '' }), '空 model 抛错')
  throws(() => normalizeConfig({ apiKey: 'k', timeoutMs: 'x' }), '非法 timeoutMs 抛错')
  throws(() => normalizeConfig({ apiKey: 'k', baseUrl: 'ftp://x' }), '非法 baseUrl 抛错')
}

// ── 2. buildPrompt ───────────────────────────────────────────────────────────
console.log('[2] buildPrompt')
{
  const quick = buildPrompt('', '')
  ok(quick.includes('summary') && quick.includes('identity') && quick.includes('appearance') && quick.includes('highlights') && quick.includes('ocr'), 'quick 档含 identity/appearance 加强识别字段')
  ok(quick.includes('image_type') && quick.includes('hypotheses'), 'quick 档含 image_type/hypotheses 联想识别字段')
  ok(quick.includes('穷举') && quick.includes('证伪') && quick.includes('大胆假设'), 'quick 档含分析链引导（穷举→假设→证伪→结论）')
  ok(quick.includes('生物/怪物皮肤') && quick.includes('禁止默认') && quick.includes('跨领域'), 'quick 档含反框架锁定与跨领域联想指令')
  ok(quick.includes('缺失纹理') && quick.includes('紫黑/品红') && quick.includes('占位材质') && quick.includes('禁止默认“信息不足”'), 'quick 档含极简图案惯例联想（缺失纹理/占位材质）')
  ok(HINT_TEXT.includes('Cross-check') && HINT_TEXT.includes('missing-texture'), 'HINT 含领域惯例交叉验证与联网验证引导')
  ok(!quick.includes('layout') && !quick.includes('full_description'), 'quick 档不含 layout/full_description（提速）')
  const full = buildPrompt('', '', 'full')
  ok(full.includes('layout') && full.includes('full_description'), 'full 档含 layout/full_description')
  ok(!full.includes('任务上下文'), '无 task_context 时不提上下文')
  const ctx = buildPrompt('用户想修手机', '')
  ok(ctx.includes('用户想修手机') && ctx.includes('highlights 必须围绕该任务'), 'task_context 注入并加权')
  const q = buildPrompt('', '左上角是什么')
  ok(q.includes('answer') && q.includes('evidence') && q.includes('左上角是什么'), '追问模式含 answer/evidence 与问题')
}

// ── 3. parseAssistantJson ────────────────────────────────────────────────────
console.log('[3] parseAssistantJson')
{
  ok(parseAssistantJson('{"a":1}').ok === true && parseAssistantJson('{"a":1}').json.a === 1, '纯 JSON')
  ok(parseAssistantJson('```json\n{"a":2}\n```').json.a === 2, 'markdown 代码块')
  ok(parseAssistantJson('好的：{"a":3} 就这些').json.a === 3, '前后杂文剥离')
  const bad = parseAssistantJson('完全不是 JSON')
  ok(bad.ok === false && bad.raw.includes('完全不是'), '非 JSON 返回 raw')
}

// ── 4. callFlash ─────────────────────────────────────────────────────────────
console.log('[4] callFlash')
const CFG = { apiKey: 'sk-test', baseUrl: 'https://api.example.com', model: 'm', timeoutMs: 1000, maxTokens: 100, allowThinking: false }
const fakeRes = (status, text) => ({ ok: status >= 200 && status < 300, status, text: async () => text })
const chatRes = content => fakeRes(200, JSON.stringify({ choices: [{ message: { content } }] }))
{
  let calls = 0
  const f = async () => { calls++; return chatRes('{"answer":"是","evidence":[]}') }
  const out = await callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, f)
  ok(out.answer === '是', '正常响应解析出对象')
  ok(calls === 1, '只请求一次')

  const f401 = async () => fakeRes(401, '{"error":"bad key"}')
  await throwsAsync(() => callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, f401), '401 报错含 key 提示')

  let n = 0
  const fDowngrade = async () => { n++; return n === 1 ? fakeRes(400, 'response_format json_object not supported') : chatRes('{"answer":"ok","evidence":[]}') }
  const out2 = await callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, fDowngrade)
  ok(out2.answer === 'ok' && n === 2, 'response_format 被拒后降级重试成功')

  const fEmpty = async () => chatRes('')
  await throwsAsync(() => callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, fEmpty), '空内容报错')

  let body = null
  const fBody = async (_url, init) => { body = JSON.parse(init.body); return chatRes('{"answer":"x","evidence":[]}') }
  await callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, fBody)
  ok(body.messages[0].content[1].type === 'image_url' && body.messages[0].content[1].image_url.url === 'data:image/png;base64,AA==', '请求体为 [text, image_url] 多模态格式')
  ok(body.response_format && body.response_format.type === 'json_object', '默认带 response_format')
  ok(body.thinking && body.thinking.type === 'disabled', '默认关推理（thinking disabled）提速')

  let body2 = null
  const fBody2 = async (_url, init) => { body2 = JSON.parse(init.body); return chatRes('{"answer":"y","evidence":[]}') }
  await callFlash({ ...CFG, allowThinking: true }, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, fBody2)
  ok(body2.thinking === undefined, 'allowThinking 开启时不带 thinking 字段')

  let m2 = 0
  const fThink = async () => { m2++; return m2 === 1 ? fakeRes(400, 'thinking parameter not supported') : chatRes('{"answer":"z","evidence":[]}') }
  const out3 = await callFlash(CFG, { base64: 'AA==', mime: 'image/png', prompt: 'q' }, fThink)
  ok(out3.answer === 'z' && m2 === 2, 'thinking 被拒后降级重试成功')
}

// ── 5. makeAnalyzer（缓存 / 错误路径 / execute 层） ────────────────────────────
console.log('[5] makeAnalyzer')
{
  const dir = mkdtempSync(join(tmpdir(), 'vh-test-'))
  const png = join(dir, 'a.png')
  const txt = join(dir, 'a.txt')
  const missing = join(dir, 'none.png')
  writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
  writeFileSync(txt, 'not an image')
  const noext = join(dir, 'noext')
  writeFileSync(noext, readFileSync(png))

  const cfg = { ...CFG, maxImageBytes: 1024 * 1024 }
  const state = { cfg }
  const { analyze, cache } = makeAnalyzer(state)

  let calls = 0
  const fetchImpl = async () => { calls++; return chatRes('{"summary":"s","highlights":[],"ocr":"h","layout":[],"full_description":"d"}') }

  const r1 = await analyze({ imagePath: png }, fetchImpl)
  ok(r1.cached === false && r1.summary === 's' && r1.ocr === 'h', '首次完整分析 cached:false 且字段齐全')
  ok(calls === 1, '首次分析发出 1 次请求')

  const r2 = await analyze({ imagePath: png }, fetchImpl)
  ok(r2.cached === true && calls === 1, '同图同问命中缓存，零新请求')

  const r3 = await analyze({ imagePath: png, query: '左上角是什么' }, fetchImpl)
  ok(r3.cached === false && calls === 2, '不同 query 是新请求（无损追问）')
  const r4 = await analyze({ imagePath: png, query: '左上角是什么' }, fetchImpl)
  ok(r4.cached === true && calls === 2, '同 query 追问命中缓存')

  const r5 = await analyze({ imagePath: png, query: '别的' }, fetchImpl)
  ok(r5.cached === false && calls === 3, '再换 query 又发请求')

  ok(cache.size === 3, '缓存键数正确（full + 2 个 query）')
  const r7 = await analyze({ imagePath: png, detail: 'full' }, fetchImpl)
  ok(r7.cached === false && calls === 4, 'detail full 是新请求（档位独立缓存）')
  ok(cache.size === 4, '缓存键含档位，quick/full 分开')

  await throwsAsync(() => analyze({ imagePath: missing }, fetchImpl), '文件不存在报错')
  await throwsAsync(() => analyze({ imagePath: txt }, fetchImpl), '非图片内容报错')

  const tiny = { ...cfg, maxImageBytes: 10 }
  await throwsAsync(() => makeAnalyzer({ cfg: tiny }).analyze({ imagePath: png }, fetchImpl), '超大图报错')

  // execute 层：错误转 isError，成功转 content JSON
  const baseAn = makeAnalyzer(state)
  const tool = makeImageAnalyzeTool({ analyze: args => baseAn.analyze(args, fetchImpl) }, cfg)
  const errOut = await tool.execute({ image_path: missing })
  ok(errOut.isError === true && JSON.parse(errOut.content).error.includes('找不到图片文件'), 'execute 错误转 isError + content')
  const okOut = await tool.execute({ image_path: png, query: 'q1' })
  ok(okOut.isError === false && JSON.parse(okOut.content).cached !== undefined, 'execute 成功返回 content JSON')
  ok(typeof tool.output.render === 'function' && Array.isArray(tool.output.render({}, okOut)), 'render 返回数组')
  const r6 = await analyze({ imagePath: noext }, fetchImpl)
  ok(r6.cached === false && r6.summary === 's', '无扩展名文件按魔数识别成功')
  rmSync(dir, { recursive: true, force: true })
}

// ── 6. detectImageMime ────────────────────────────────────────────────────────
console.log('[6] detectImageMime')
{
  const hex = h => Buffer.from(h.replace(/\s/g, ''), 'hex')
  ok(detectImageMime(hex('89 50 4E 47 0D 0A 1A 0A')) === 'image/png', 'PNG 魔数')
  ok(detectImageMime(hex('FF D8 FF E0')) === 'image/jpeg', 'JPEG 魔数')
  ok(detectImageMime(Buffer.from('RIFFxxxxWEBP')) === 'image/webp', 'WebP 魔数')
  ok(detectImageMime(Buffer.from('GIF89a')) === 'image/gif', 'GIF 魔数')
  ok(detectImageMime(Buffer.from('BMxx')) === 'image/bmp', 'BMP 魔数')
  ok(detectImageMime(Buffer.from('not an image at all')) === null, '未知内容返回 null')
  ok(detectImageMime(Buffer.from([0x89])) === null, '过短 buffer 返回 null')
}


// ── 7. 零注入按需识别（attachmentPath / attachment_ref / HINT_TEXT / 无 pre-step） ──
console.log('[7] zero-injection on-demand')
{
  const dir = mkdtempSync(join(tmpdir(), 'vh-z-'))
  const sha64 = 'a'.repeat(64)
  const att = join(dir, 'att')
  mkdirSync(join(att, sha64.slice(0, 2)), { recursive: true })
  writeFileSync(join(att, sha64.slice(0, 2), sha64), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
  const cfgAtt = { attachmentRoot: att }
  ok(attachmentPath(cfgAtt, sha64) === join(att, sha64.slice(0, 2), sha64), '64 位 sha 直接拼附件路径')
  ok(attachmentPath(cfgAtt, sha64.slice(0, 8)) === join(att, sha64.slice(0, 2), sha64), '8 位前缀目录内匹配唯一文件')
  throws(() => attachmentPath(cfgAtt, 'ffffffff'), '前缀无匹配抛错')

  // attachment_ref → 附件路径 → analyze
  const cfg = { ...CFG, maxImageBytes: 1024 * 1024, attachmentRoot: att }
  let gotPath = null
  const fakeAnalyze = async args => { gotPath = args.imagePath; return { cached: false, summary: 's' } }
  const tool = makeImageAnalyzeTool({ analyze: fakeAnalyze }, cfg)
  const outRef = await tool.execute({ attachment_ref: 'sha256:' + sha64, query: 'q' })
  ok(outRef.isError === false && gotPath === join(att, sha64.slice(0, 2), sha64), 'attachment_ref 解析为附件路径并分析')
  const outBoth = await tool.execute({ image_path: '/tmp/x.png', attachment_ref: 'sha256:' + sha64 })
  ok(outBoth.isError === false && gotPath === '/tmp/x.png', '同时给 path 与 ref 时 path 优先')
  const outNone = await tool.execute({})
  ok(outNone.isError === true && JSON.parse(outNone.content).error.includes('必须提供'), '两者都缺报错')
  const outBad = await tool.execute({ attachment_ref: 'zzz' })
  ok(outBad.isError === true && JSON.parse(outBad.content).error.includes('非法'), '非法 ref 报错')
  const state = { cfg }
  state.analyzer = makeAnalyzer(state)
  const realTool = makeImageAnalyzeTool(state.analyzer, cfg)
  const outMiss = await realTool.execute({ attachment_ref: 'sha256:' + 'b'.repeat(64) })
  ok(outMiss.isError === true && JSON.parse(outMiss.content).error.includes('找不到图片文件'), 'ref 指向不存在的文件报错')

  // 零注入：源码不得再注册 pre-step；HINT 指引模型按需读取占位文本
  const src = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  ok(!src.includes('agent/pre-step'), '插件不再注册 agent/pre-step（零改写、零注入）')
  ok(!src.includes('图片附件已登记'), '登记行文案已移除')
  ok(HINT_TEXT.includes('[image omitted because this model accepts text only'), 'HINT 教模型识别引擎占位文本')
  ok(HINT_TEXT.includes('attachment_ref') && HINT_TEXT.includes('when — and only when'), 'HINT 教模型按需调 attachment_ref')
  ok(HINT_TEXT.includes('Do not mention the placeholder to the user'), 'HINT 要求不向用户复述占位行')

  rmSync(dir, { recursive: true, force: true })
}

console.log('')
console.log(pass + ' passed, ' + fail + ' failed')
process.exit(fail > 0 ? 1 : 0)
