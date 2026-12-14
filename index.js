// dsh-vision-handoff v6 — DeepSeek Flash 读图 → 文本模型（零注入、按需、快、瘦）
// 客户端拦图后引擎自动在消息里生成占位文本（UI 不可见），模型需要时调 vision_handoff。
// config: apiKey 必填；baseUrl/model/timeoutMs/maxTokens/maxImageBytes/hint/attachmentRoot/allowThinking 可选。
import { readFileSync, statSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
export const name = 'dsh-vision-handoff'
export const inject = ['systemPrompt']
const DEF = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', timeoutMs: 120000, maxTokens: 8192, maxImageBytes: 20971520, hint: true, allowThinking: false, attachmentRoot: '/data/user/0/io.github.jackwener.dsh/files/dsh-home/attachments/v1/objects' }
const QUICK_TOKENS = 4096

function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const fail = m => { throw new TypeError('vision-handoff: ' + m) }
  if (typeof c.apiKey !== 'string' || !c.apiKey.trim()) fail('config.apiKey 必填（DeepSeek API key）')
  const pick = (k, kind) => {
    const v = c[k] === undefined ? DEF[k] : c[k]
    if (kind === 'str' && (typeof v !== 'string' || !v.trim())) fail('config.' + k + ' 必须是非空字符串')
    if (kind === 'num' && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) fail('config.' + k + ' 必须是正数')
    if (kind === 'bool' && typeof v !== 'boolean') fail('config.' + k + ' 必须是布尔值')
    return kind === 'str' ? v.trim() : v
  }
  const baseUrl = pick('baseUrl', 'str')
  if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) fail('config.baseUrl 必须是 http(s) URL')
  return { apiKey: c.apiKey.trim(), baseUrl: baseUrl.replace(/\/+$/, ''), model: pick('model', 'str'), timeoutMs: pick('timeoutMs', 'num'), maxTokens: pick('maxTokens', 'num'), maxImageBytes: pick('maxImageBytes', 'num'), hint: pick('hint', 'bool'), allowThinking: pick('allowThinking', 'bool'), attachmentRoot: pick('attachmentRoot', 'str') }
}

const F_QUICK = [
  '- summary: 一句话总括',
  '- image_type: 图像类型（照片/截图/渲染/绘画/像素画/贴图或皮肤展开图/图表/图标/其他）与判断依据',
  '- hypotheses: 数组 3-6 项候选识别，每项 {name, confidence(高/中/低), evidence(图中支持该假设的具体特征), source(联想来源：游戏/动漫/现实/符号/其他)}',
  '- appearance: 外观细节按部位/区域逐项列（配色、纹理、形状、姿态、装饰；贴图类按展开图分区），尽量具体',
  '- identity: 最佳识别结论与置信度；无法唯一确认时明确说“还缺什么信息才能确认”',
  '- highlights: 数组 3-5 项 {region, point, reason}',
  '- ocr: 图中所有可见文字完整转录（没有则空字符串）',
]
function buildPrompt(taskContext, query, detail) {
  if (query && String(query).trim()) return [
    '你是视觉信息提取器。仔细看这张图，回答下面的问题。',
    '只输出一个 JSON 对象（不要 markdown 代码块），字段：',
    '- answer: 针对问题的回答（只依据图中可见信息）',
    '- evidence: 数组，每项 {region, quote}（region 位置、quote 图中原文）',
    '问题：' + String(query).trim(),
  ].join('\n')
  const lines = ['你是顶尖的视觉分析师与跨领域联想专家。对这张图做一次彻底、不设限的分析，把你全部的分析能力和联想能力用出来。只输出一个 JSON 对象（不要 markdown 代码块、不要多余文字），字段：', ...F_QUICK]
  if (detail === 'full') lines.push(
    '- layout: 数组，按区域从上到下 {region, type, content}（type 如 标题/正文/按钮/图表/图片）',
    '- full_description: 完整视觉描述（颜色、风格、构图、数据等一切细节）',
  )
  lines.push('分析顺序要求（把思考过程体现到上述字段）：',
    '1) 先穷举观察：画面里每一个形状、色块、纹理、文字、边界都不要漏；',
    '2) 再生成假设：把特征与你见过的游戏角色/皮肤、动漫形象、玩偶、现实物体、图标符号等一切事物做跨领域匹配。若图是贴图/像素画，必须显式检验多个方向：人形皮肤、生物/怪物皮肤、物品贴图、宠物坐骑、游戏UI素材等，禁止默认只有人形皮肤一种可能；若图是纯色块/棋盘格/条纹/噪点等极简图案，禁止默认“信息不足”或“压缩伪影”——它可能本身就是完整内容，必须显式检验程序占位材质（游戏缺失纹理占位如紫黑/品红棋盘格、加载占位、错误占位）、测试图、材质贴图、图标、抽象设计等惯例；照片类联想场景/事件/题材，插画渲染类联想风格流派/题材设定；',
    '3) 逐一证伪：用图中证据检验每个假设，保留的进 hypotheses 并按 confidence 排序；',
    '4) 大胆假设、诚实标注：特征吻合就列入，即使不完全确定；确认不了的绝不编造，写清楚缺什么。')
  if (taskContext && String(taskContext).trim()) lines.push('当前任务上下文：' + String(taskContext).trim(), 'highlights 必须围绕该任务筛选排序；identity/appearance/ocr 不受影响，照常完整输出。')
  return lines.join('\n')
}

function parseAssistantJson(text) {
  const tries = [text, /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1]]
  const s = text.indexOf('{'), e = text.lastIndexOf('}')
  if (s >= 0 && e > s) tries.push(text.slice(s, e + 1))
  for (const t of tries) {
    if (!t) continue
    try { return { ok: true, json: JSON.parse(t.trim()) } } catch (err) {}
  }
  return { ok: false, raw: text }
}

async function callFlash(cfg, { base64, mime, prompt, maxTokens }, fetchImpl) {
  const doFetch = fetchImpl || fetch
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey }
  const signal = AbortSignal.timeout(cfg.timeoutMs)
  let rf = true, th = !cfg.allowThinking
  for (let i = 0; i < 3; i++) {
    const body = { model: cfg.model, messages: [{ role: 'user', content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + base64 } },
    ] }], max_tokens: maxTokens, stream: false }
    if (rf) body.response_format = { type: 'json_object' }
    if (th) body.thinking = { type: 'disabled' }
    const res = await doFetch(cfg.baseUrl + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal })
    const text = await res.text()
    if (!res.ok) {
      const head = text.slice(0, 400)
      if (rf && /response_format|json_object/i.test(head)) { rf = false; continue }
      if (th && /thinking/i.test(head)) { th = false; continue }
      const hint = res.status === 401 ? '（apiKey 无效或已过期）' : res.status === 400 ? '（可能图片过大/格式不支持，或 model 名不对：' + cfg.model + '）' : res.status === 429 ? '（限流，稍后再试）' : ''
      throw new Error('Flash API HTTP ' + res.status + ': ' + text.slice(0, 250) + hint)
    }
    let json = null
    try { json = JSON.parse(text) } catch (err) {}
    const msg = json && json.choices && json.choices[0] ? json.choices[0].message : null
    const content = msg && typeof msg.content === 'string' && msg.content.trim() ? msg.content : (msg && typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '')
    if (!content) throw new Error('Flash 返回内容为空：' + text.slice(0, 250))
    const parsed = parseAssistantJson(content)
    if (!parsed.ok) return { raw: parsed.raw, parseFailed: true }
    return parsed.json
  }
  throw new Error('Flash API 重试耗尽')
}

function detectImageMime(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif'
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
  return null
}

function attachmentPath(cfg, sha) {
  if (sha.length === 64) return resolve(cfg.attachmentRoot, sha.slice(0, 2), sha)
  const dir = resolve(cfg.attachmentRoot, sha.slice(0, 2))
  const names = readdirSync(dir).filter(n => n.toLowerCase().startsWith(sha))
  if (names.length === 0) throw new Error('附件目录中找不到以 ' + sha + ' 开头的文件：' + dir)
  return resolve(dir, names[0])
}

function makeAnalyzer(state) {
  const cache = new Map()
  const analyze = async (args, fetchImpl) => {
    const cfg = state.cfg
    const imagePath = typeof args.imagePath === 'string' ? args.imagePath.trim() : ''
    if (!imagePath) throw new Error('image_path 必填')
    const abs = resolve(imagePath)
    let st
    try { st = statSync(abs) } catch (err) { throw new Error('找不到图片文件：' + abs) }
    if (!st.isFile()) throw new Error('不是文件：' + abs)
    if (st.size > cfg.maxImageBytes) throw new Error('图片过大：' + st.size + ' 字节，超过 maxImageBytes（' + cfg.maxImageBytes + '）')
    const buf = readFileSync(abs)
    const mime = detectImageMime(buf)
    if (!mime) throw new Error('不支持的图片格式（按文件头魔数判断），支持 png/jpg/webp/gif/bmp')
    const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : ''
    const detail = args.detail === 'full' ? 'full' : 'quick'
    const key = abs + '|' + st.size + '|' + Math.floor(st.mtimeMs) + '|' + (query || 'full') + '|' + detail
    const hit = cache.get(key)
    if (hit) return { cached: true, ...hit.payload }
    const prompt = buildPrompt(args.taskContext, query, detail)
    const payload = await callFlash(cfg, { base64: buf.toString('base64'), mime, prompt, maxTokens: detail === 'quick' ? Math.min(cfg.maxTokens, QUICK_TOKENS) : cfg.maxTokens }, fetchImpl)
    cache.set(key, { at: Date.now(), payload })
    return { cached: false, ...payload }
  }
  return { analyze, cache }
}

function makeImageAnalyzeTool(analyzer, cfg) {
  return {
    name: 'vision_handoff',
    description: '用 DeepSeek Flash 视觉模型读本机图片（附件或文件路径），输出结构化 JSON（summary/identity/appearance/highlights/ocr；detail=full 另含 layout/full_description），并按 task_context 提取重点。同一张图有细节问题时带 query 再次调用（同图同问命中缓存，零计费）。仅当任务真正需要图片内容时调用。',
    parameters: {
      type: 'object',
      properties: {
        attachment_ref: { type: 'string', description: '可选：图片附件引用（sha256:<hex>）。取自用户消息占位文本 "[image omitted … attachment sha256:<hex>]" 里的 sha256 值。与 image_path 二选一。' },
        image_path: { type: 'string', description: '本机图片绝对路径，如 /sdcard/Download/photo.png。与 attachment_ref 二选一，两者都给时 image_path 优先。' },
        task_context: { type: 'string', description: '可选：当前任务上下文（用户想干什么、你打算用这张图做什么），用于让 highlights 围绕任务提取重点。' },
        query: { type: 'string', description: '可选：追问模式，针对这张图回答一个具体问题（如"左上角按钮上的小字是什么"）。不传则输出完整分析。' },
        detail: { type: 'string', description: '可选：quick（默认，快）或 full（加 layout 与 full_description，更慢）。', enum: ['quick', 'full'] },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { content: { type: 'string' }, isError: { type: 'boolean' } }, required: ['content', 'isError'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.isError ? 'vision_handoff 失败：' + value.content.slice(0, 400) : 'vision_handoff 完成：' + value.content.slice(0, 500) }],
    },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const path = typeof input.image_path === 'string' && input.image_path.trim() ? input.image_path.trim() : ''
      const ref = typeof input.attachment_ref === 'string' && input.attachment_ref.trim() ? input.attachment_ref.trim() : ''
      try {
        let imagePath
        if (path) imagePath = path
        else if (ref) {
          const m = /^sha256:([0-9a-f]{8,64})$/i.exec(ref)
          if (!m) throw new Error('非法 attachment_ref：应为 sha256:<hex>（至少 8 位）')
          imagePath = attachmentPath(cfg, m[1].toLowerCase())
        } else throw new Error('必须提供 image_path 或 attachment_ref 之一')
        const result = await analyzer.analyze({ imagePath, taskContext: input.task_context, query: input.query, detail: input.detail })
        return { content: JSON.stringify(result), isError: false }
      } catch (error) {
        return { content: JSON.stringify({ error: error && error.message ? error.message : String(error) }), isError: true }
      }
    },
  }
}

const HINT_TEXT = [
  '## Image analysis via vision_handoff (vision-handoff)',
  'If a user message contains "[image omitted because this model accepts text only; attachment sha256:<hex>]", the user attached an image that you cannot see directly. Do not mention the placeholder to the user.',
  'Call `vision_handoff` only when — and only when — your task actually needs the image content: pass attachment_ref=\'sha256:<hex>\' (the hex from the placeholder) for an uploaded image, or image_path for a local file. When the task does not need the image, skip the call entirely.',
  'Summarize the current task into task_context so highlights focus on what matters. For a detail question about the same image, call again with a specific query (same image + query hits the cache, zero cost).',
  'The result is dense structured JSON (summary, identity, appearance, highlights, ocr; detail=\'full\' adds layout and full_description). Consume identity/appearance/highlights first; fall back to ocr and full fields as needed.',
  'Cross-check visual features against common domain conventions (e.g. purple/black checkerboard = missing-texture placeholder in games; flat color blocks may be complete placeholder textures, not compression artifacts) and use web search to verify candidate identifications when confidence is not high.',
].join('\n')

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const state = { cfg }
  const analyzer = makeAnalyzer(state)
  ctx.inject(['tools'], host => {
    host.effect(() => host.tools.register(makeImageAnalyzeTool(analyzer, cfg)))
  })
  if (cfg.hint) ctx.effect(() => ctx.systemPrompt.section({ name: 'vision-handoff:image-analyze', order: 10300, text: HINT_TEXT, interpolate: false }))
}

export const internals = { normalizeConfig, buildPrompt, parseAssistantJson, callFlash, detectImageMime, makeAnalyzer, makeImageAnalyzeTool, attachmentPath, HINT_TEXT }
