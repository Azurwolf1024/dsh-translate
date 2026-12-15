/**
 * dsh-translate —— Host 半边。
 *
 * 职责：把本地 Ollama 的翻译小模型包装成一个**无状态**翻译内核，并用一条包私有
 * HTTP 路由（`POST /dsh-translate/api`）暴露给本包的浏览器半边。
 *
 * 设计约束（来自需求）：
 *   1. 翻译内核 = 本地 Ollama 模型（默认 Hunyuan-MT2 1.8B），不接入宿主 LLM 通道 ——
 *      后者会把请求写进会话、带 system prompt 与历史，违反「每次翻译不保留上下文」。
 *   2. 每次请求 = 一条 system + 一条 user message；不复用 /api/generate 的 `context`，
 *      不缓存译文，不跨请求保存任何对话状态。
 *   3. 清理三层：
 *      ① 请求级：AbortSignal 贯穿 client → route → Ollama；客户端断开即终止生成。
 *      ② 模型级：`keep_alive` 默认 "5m"，配合空闲卸载器（idleUnloadMs，默认 90s）
 *         把模型从显存/共享内存里卸掉。
 *      ③ 卸载兜底：插件卸载时 abort 在飞请求并 best-effort 卸载。
 *   4. 手动控制：`load` / `unload` 动作；手动加载会把模型「钉住」，空闲卸载器不碰它。
 *
 * 文件只在本机回环地址上被服务；路由额外做 Origin / Sec-Fetch-Site 校验。
 *
 * 纯函数（分段、prompt、后处理、zip/docx/xlsx/pptx 解析）通过 `__internal` 导出，
 * 供 tests/selftest.mjs 离线断言。
 */

import { inflateRawSync } from 'node:zlib'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROUTE_PATH = '/dsh-translate/api'
/** pdf.js 浏览器产物（文字层 + worker）的静态资源前缀，客户端动态 import 它。 */
export const ASSET_PREFIX = '/dsh-translate/assets'

/* ────────────────────────────── 语言 / 语气表 ────────────────────────────── */

/** 目标语言表：prompt 里的英文名 + 可选的字符提示（简体模型容易被「繁体」指令带偏）。 */
export const LANGS = {
  'zh-Hans': { label: '简体中文', prompt: 'Simplified Chinese', cjk: true },
  'zh-Hant': {
    label: '繁體中文',
    prompt: '繁體中文（台灣）',
    cjk: true,
    // 1.8B 模型对「Traditional Chinese」这种英文语言名会输出简体；用中文语言名 + 中文提示才稳定。
    hint: '使用繁體字（例如：這個、會、還、們），不得使用簡體字。',
  },
  en: { label: 'English', prompt: 'English' },
  ja: { label: '日本語', prompt: 'Japanese' },
  ko: { label: '한국어', prompt: 'Korean' },
  fr: { label: 'Français', prompt: 'French' },
  de: { label: 'Deutsch', prompt: 'German' },
  es: { label: 'Español', prompt: 'Spanish' },
  ru: { label: 'Русский', prompt: 'Russian' },
  pt: { label: 'Português', prompt: 'Portuguese' },
  it: { label: 'Italiano', prompt: 'Italian' },
  ar: { label: 'العربية', prompt: 'Arabic' },
  th: { label: 'ไทย', prompt: 'Thai' },
  vi: { label: 'Tiếng Việt', prompt: 'Vietnamese' },
}

/** 语气：只追加一句风格描述，保持「只输出译文」的主指令不变。 */
export const TONES = {
  natural: { label: '自然', clause: '' },
  literal: { label: '直译', clause: 'Translate as literally as possible while keeping the result grammatical.' },
  casual: { label: '口语', clause: 'Use a casual, conversational tone.' },
  formal: { label: '学术', clause: 'Use a formal, academic tone.' },
  business: { label: '商务', clause: 'Use a concise, professional business tone.' },
}

/* ───────────────────────────────── 错误 ───────────────────────────────── */

export class TranslateError extends Error {
  constructor(code, message, extra) {
    super(message)
    this.name = 'TranslateError'
    this.code = code
    if (extra !== undefined) this.extra = extra
  }
}

function isAbort(err) {
  return !!err && (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.name === 'TimeoutError')
}

function abortCode(err, timeoutMs) {
  if (err && err.name === 'TimeoutError') return new TranslateError('TIMEOUT', `翻译请求超时（${timeoutMs}ms）`)
  return new TranslateError('CANCELLED', '翻译请求已取消')
}

/* ──────────────────────────── 文本分段 / 组装 ──────────────────────────── */

/** 中日韩字符占比（用于「自动」目标语言方向与选区过滤）。 */
export function cjkRatio(text) {
  const s = String(text ?? '')
  if (!s) return 0
  let cjk = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (
      (cp >= 0x3040 && cp <= 0x30ff) || // 假名
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff)
    ) cjk += 1
  }
  return cjk / Math.max(1, [...s].length)
}

/** 把一段散文切成不超过 limit 的块：优先按空行，再按句末标点，最后硬切。 */
export function splitProse(text, limit) {
  const out = []
  const blocks = String(text).split(/(\n{2,})/)
  let buf = ''
  const flush = () => {
    if (buf) out.push(buf)
    buf = ''
  }
  for (const block of blocks) {
    if (!block) continue
    if (/^\n+$/.test(block)) {
      // 段落分隔符：贴到上一块末尾，组装时原样还原
      if (out.length > 0) out[out.length - 1] += block
      else buf += block
      continue
    }
    if (block.length <= limit) {
      if (buf.length + block.length > limit) flush()
      buf += block
      continue
    }
    flush()
    // 超长段落：按句末标点切
    const sentences = block.split(/(?<=[。！？!?；;：:…»」』”"]\s*)/u)
    let line = ''
    for (const sentence of sentences) {
      if (sentence.length > limit) {
        if (line) {
          out.push(line)
          line = ''
        }
        for (let at = 0; at < sentence.length; at += limit) out.push(sentence.slice(at, at + limit))
        continue
      }
      if (line.length + sentence.length > limit) {
        out.push(line)
        line = sentence
      } else {
        line += sentence
      }
    }
    if (line) out.push(line)
  }
  flush()
  return out.filter((chunk) => chunk.trim() !== '')
}

/**
 * 按「代码围栏 + 段落」切段。每段保留自己的首尾空白（lead/trail），
 * 翻译完成后能原样拼回，避免 Markdown 结构被模型重排。
 * @param input 原文
 * @param limit 单段字符上限
 * @param options.paragraphs 为 true 时按空行强制分条（文件翻译要按段显示进度）
 * @returns {{text:string, kind:'text'|'code', lead:string, trail:string}[]}
 */
export function splitSegments(input, limit, options = {}) {
  const source = String(input ?? '')
  const limitSafe = Math.max(120, Number(limit) || 1200)
  const parts = []
  const fence = /```[\s\S]*?```|~~~[\s\S]*?~~~/g
  let last = 0
  let m
  while ((m = fence.exec(source)) !== null) {
    if (m.index > last) parts.push({ text: source.slice(last, m.index), kind: 'text' })
    parts.push({ text: m[0], kind: 'code' })
    last = m.index + m[0].length
  }
  if (last < source.length) parts.push({ text: source.slice(last), kind: 'text' })
  if (parts.length === 0) parts.push({ text: source, kind: 'text' })

  const segments = []
  for (const part of parts) {
    if (part.kind === 'code') {
      if (part.text.trim()) segments.push({ text: part.text, kind: 'code', lead: '', trail: '' })
      continue
    }
    const { lead, core, trail } = trimEdges(part.text)
    if (!core) continue
    const blocks = options.paragraphs ? splitParagraphBlocks(core) : [core]
    blocks.forEach((block, blockIndex) => {
      const chunks = block.length <= limitSafe ? [block] : splitProse(block, limitSafe)
      chunks.forEach((chunk, index) => {
        segments.push({
          text: options.paragraphs ? chunk.trim() : chunk,
          kind: 'text',
          lead: blockIndex === 0 && index === 0 ? lead : '',
          trail: blockIndex === blocks.length - 1 && index === chunks.length - 1 ? trail : '',
        })
      })
    })
  }
  return segments
}

/** 按空行切成段落块（丢弃分隔用的空行，供文件翻译按段推进度）。 */
function splitParagraphBlocks(text) {
  const out = []
  let buffer = ''
  for (const part of String(text).split(/(\n{2,})/)) {
    if (!part) continue
    if (/^\n+$/.test(part)) {
      if (buffer) out.push(buffer)
      buffer = ''
      continue
    }
    buffer += part
  }
  if (buffer) out.push(buffer)
  return out.filter((block) => block.trim() !== '')
}

function trimEdges(text) {
  const lead = /^\s*/.exec(text)[0]
  const rest = text.slice(lead.length)
  const trail = /\s*$/.exec(rest)[0]
  return { lead, core: rest.slice(0, rest.length - trail.length), trail }
}

/** 把各段译文按 lead/trail 拼回全文；代码段原样输出。 */
export function assembleSegments(segments, outputs) {
  let out = ''
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]
    out += segment.lead || ''
    out += segment.kind === 'code' ? segment.text : outputs[i] ?? ''
    out += segment.trail || ''
  }
  return out
}

/* ──────────────────────────── prompt / 后处理 ──────────────────────────── */

/** 「自动」目标语言：中文输入的译文用英文，其他输入用简体中文。 */
export function resolveTarget(requested, text, fallback = 'zh-Hans') {
  const wanted = requested && requested !== 'auto' ? requested : null
  if (wanted) return wanted
  const ratio = cjkRatio(text)
  return ratio > 0.2 ? 'en' : fallback
}

export function buildSystemPrompt({ targetLanguage, tone, glossary }) {
  const lang = LANGS[targetLanguage] ?? LANGS['zh-Hans']
  const toneClause = (TONES[tone] ?? TONES.natural).clause
  let prompt = `You are a professional translator. Translate the user's text into ${lang.prompt}.`
  if (toneClause) prompt += ` ${toneClause}`
  if (glossary && String(glossary).trim()) {
    prompt += ` Follow this glossary strictly: ${String(glossary).trim().replace(/\n+/g, '; ')}.`
  }
  prompt += ' Output only the translation, with no explanations, no notes and no surrounding quotation marks.'
  prompt += ' Preserve the original formatting: line breaks, Markdown, code, numbers, URLs and proper nouns.'
  if (lang.hint) prompt += ` ${lang.hint}`
  return prompt
}

/** 去掉模型偶发的标签/包裹引号/整体代码围栏，折叠多余空行。 */
export function postProcess(raw, original = '') {
  let text = String(raw ?? '').trim()
  text = text.replace(/^(译文|翻译结果|翻译|Translation|Translated text)\s*[:：]\s*/i, '')
  const pairs = [
    ['"', '"'],
    ['“', '”'],
    ["'", "'"],
    ['「', '」'],
    ['『', '』'],
  ]
  for (const [open, close] of pairs) {
    if (text.length > 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim()
      break
    }
  }
  if (!/```/.test(original) && text.startsWith('```')) {
    text = text
      .replace(/^```[^\n]*\n?/, '')
      .replace(/\n?```\s*$/, '')
      .trim()
  }
  return text.replace(/\n{3,}/g, '\n\n')
}

/* ─────────────────────────────── 文件解析 ─────────────────────────────── */

const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'log', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'tex',
  'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'ini', 'toml', 'env',
  'html', 'htm', 'xhtml', 'xml',
])

/** 块状字幕：按「行」处理，序号/时间轴原样保留，只翻文本行。 */
const SUBTITLE_EXTENSIONS = new Set(['srt', 'vtt'])

const ZIP_EXTENSIONS = new Set(['docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'epub'])

export function listFormats() {
  return {
    text: [...TEXT_EXTENSIONS].sort(),
    office: ['docx', 'xlsx', 'pptx', 'epub'],
    subtitles: [...SUBTITLE_EXTENSIONS],
    unsupported: ['pdf', 'doc', 'xls', 'ppt', 'ass', 'lrc'],
  }
}

/**
 * 字幕行分类：序号行 / 时间轴行 / 空行 / 结构标记 → 原样保留（code），其余为待译文本。
 */
function subtitleSegments(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      const structural =
        trimmed === '' ||
        /^\d+$/.test(trimmed) ||
        trimmed.includes('-->') ||
        /^WEBVTT/i.test(trimmed) ||
        /^(NOTE|STYLE|REGION|kind:|language:)/i.test(trimmed)
      return { text: line, kind: structural ? 'code' : 'text' }
    })
}

export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeChar(parseInt(dec, 10)))
    .replace(/&([a-zA-Z]+);/g, (whole, name) => named[name] ?? whole)
}

function safeChar(code) {
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

/** HTML/XML → 纯文本：块级标签转换行，其余标签剥掉。 */
export function htmlToText(html) {
  let text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol|dl|dt|dd)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '')
  text = decodeEntities(text)
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 极简 ZIP 中央目录读取器（只支持 stored / deflate，Office 与 EPUB 够用）。 */
export function readZip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const EOCD = 0x06054b50
  let eocd = -1
  const floor = Math.max(0, buf.length - 66000)
  for (let at = buf.length - 22; at >= floor; at -= 1) {
    if (buf.readUInt32LE(at) === EOCD) {
      eocd = at
      break
    }
  }
  if (eocd < 0) throw new TranslateError('EXTRACT_FAILED', '不是有效的 zip 容器')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (cdOffset === 0xffffffff) throw new TranslateError('EXTRACT_FAILED', '不支持 ZIP64 容器')
  const entries = new Map()
  let at = cdOffset
  for (let index = 0; index < count; index += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) break
    const method = buf.readUInt16LE(at + 10)
    const compSize = buf.readUInt32LE(at + 20)
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const commentLen = buf.readUInt16LE(at + 32)
    const localOffset = buf.readUInt32LE(at + 42)
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen)
    entries.set(name, { method, compSize, localOffset })
    at += 46 + nameLen + extraLen + commentLen
  }
  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    read(name) {
      const entry = entries.get(name)
      if (!entry) return null
      const head = entry.localOffset
      if (buf.readUInt32LE(head) !== 0x04034b50) throw new TranslateError('EXTRACT_FAILED', `zip 头损坏：${name}`)
      const nameLen = buf.readUInt16LE(head + 26)
      const extraLen = buf.readUInt16LE(head + 28)
      const start = head + 30 + nameLen + extraLen
      const raw = buf.subarray(start, start + entry.compSize)
      if (entry.method === 0) return Buffer.from(raw)
      if (entry.method === 8) return inflateRawSync(raw)
      throw new TranslateError('EXTRACT_FAILED', `不支持的 zip 压缩方式 ${entry.method}`)
    },
  }
}

function docxText(zip) {
  const parts = []
  const order = [
    'word/document.xml',
    'word/header1.xml', 'word/header2.xml', 'word/header3.xml',
    'word/footer1.xml', 'word/footer2.xml', 'word/footer3.xml',
    'word/footnotes.xml', 'word/endnotes.xml', 'word/comments.xml',
  ]
  for (const name of order) {
    const data = zip.read(name)
    if (!data) continue
    const xml = data.toString('utf8')
      .replace(/<w:tab[^>]*\/>/g, '\t')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<w:delText[\s\S]*?<\/w:delText>/g, '')
      .replace(/<\/w:p>\s*<\/w:tc>/g, '\t')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
    parts.push(
      decodeEntities(xml.replace(/<[^>]+>/g, ''))
        .replace(/[ \t]+$/gm, '')
        .replace(/\t\n/g, '\n'),
    )
  }
  return parts.join('\n')
}

function pptxText(zip) {
  const slides = zip
    .names()
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]))
  const parts = []
  for (const name of slides) {
    const data = zip.read(name)
    if (!data) continue
    const xml = data.toString('utf8')
      .replace(/<a:br[^>]*\/>/g, '\n')
      .replace(/<\/a:p>/g, '\n')
    parts.push(decodeEntities(xml.replace(/<[^>]+>/g, '')))
  }
  return parts.join('\n\n')
}

function xlsxText(zip) {
  const shared = []
  const sharedData = zip.read('xl/sharedStrings.xml')
  if (sharedData) {
    const xml = sharedData.toString('utf8')
    for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const runs = [...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1])
      shared.push(decodeEntities(runs.join('')))
    }
  }
  const sheets = zip
    .names()
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]))
  const parts = []
  for (const name of sheets) {
    const data = zip.read(name)
    if (!data) continue
    const xml = data.toString('utf8')
    const rows = []
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = []
      for (const cell of row[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cell[1]
        const body = cell[2]
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1]
        if (type === 's') {
          const index = Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '-1')
          cells.push(shared[index] ?? '')
        } else if (type === 'inlineStr') {
          cells.push(decodeEntities([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join('')))
        } else {
          cells.push(decodeEntities(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''))
        }
      }
      if (cells.some((cell) => cell !== '')) rows.push(cells.join('\t'))
    }
    if (rows.length) parts.push(rows.join('\n'))
  }
  return parts.join('\n\n')
}

function epubText(zip) {
  const docs = zip
    .names()
    .filter((name) => /\.(x?html|htm)$/i.test(name) && !/META-INF/i.test(name))
    .sort()
  const parts = []
  for (const name of docs) {
    const data = zip.read(name)
    if (!data) continue
    const text = htmlToText(data.toString('utf8'))
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * 从文件名 + 字节里抽出纯文本。
 * @returns {{format:string, text:string, warnings:string[]}}
 */
export function extractText({ name, bytes }) {
  const filename = String(name || 'untitled')
  const dot = filename.lastIndexOf('.')
  const extension = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : ''
  const warnings = []
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)

  if (extension === 'pdf') {
    throw new TranslateError('EXTRACT_UNSUPPORTED', '暂不支持 PDF：请另存为 .docx / .txt 后再翻译')
  }
  if (extension === 'doc' || extension === 'xls' || extension === 'ppt') {
    throw new TranslateError('EXTRACT_UNSUPPORTED', `暂不支持旧版 Office 二进制格式（.${extension}）：请另存为 .docx / .xlsx / .pptx`)
  }
  if (TEXT_EXTENSIONS.has(extension) || extension === '') {
    const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
    const isHtml = extension === 'html' || extension === 'htm' || extension === 'xhtml'
    const text = isHtml ? htmlToText(raw) : raw
    return { format: isHtml ? `html` : extension || 'txt', text, warnings }
  }
  if (SUBTITLE_EXTENSIONS.has(extension)) {
    const raw = buf.toString('utf8').replace(/^\uFEFF/, '')
    warnings.push('字幕按行处理：序号与时间轴原样保留，只翻译文本行')
    return { format: extension, text: raw, warnings }
  }
  if (extension === 'ass' || extension === 'lrc') {
    throw new TranslateError('EXTRACT_UNSUPPORTED', `暂不支持 .${extension}：时间轴与文本在同一行，逐行翻译会破坏时间戳`)
  }
  if (ZIP_EXTENSIONS.has(extension)) {
    const zip = readZip(buf)
    const text =
      extension === 'docx' || extension === 'docm'
        ? docxText(zip)
        : extension === 'pptx' || extension === 'pptm'
          ? pptxText(zip)
          : extension === 'epub'
            ? epubText(zip)
            : xlsxText(zip)
    if (extension === 'xlsx' || extension === 'xlsm') warnings.push('表格按行抽取：每个单元格以制表符分隔')
    return { format: extension, text, warnings }
  }
  throw new TranslateError('EXTRACT_UNSUPPORTED', `不支持的文件类型：.${extension || '?'}`)
}

/* ─────────────────────────────── 配置归一 ─────────────────────────────── */

/** 外部划译伴生进程（Windows PowerShell 5.1，零外部依赖）。 */
export const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))

let pdfModulePromise = null
/** 按文件 mtime 做 cache-bust，避免改了 pdf.js 还被 ESM 缓存挡住。 */
function loadPdfModule() {
  if (pdfModulePromise) return pdfModulePromise
  let rev = '0'
  try { rev = String(Math.round(statSync(join(PACKAGE_ROOT, 'pdf.js')).mtimeMs)) } catch { /* 用 0 兜底 */ }
  pdfModulePromise = import(`./pdf.js?rev=${rev}`).catch((error) => {
    pdfModulePromise = null
    throw error
  })
  return pdfModulePromise
}
export const HELPER_FILE = join(PACKAGE_ROOT, 'helper', 'dsh-translate-capture.ps1')
export const HELPER_LOG = join(tmpdir(), 'dsh-translate-capture.log')
/** 客户端把 DSH 的主题 token 写在这里，伴生进程照着画浮窗（跟随亮/暗主题与字体）。 */
export const HELPER_THEME = join(tmpdir(), 'dsh-translate-theme.json')

const THEME_KEYS = ['bgBase', 'bgLayer1', 'bgLayer2', 'bgOverlay', 'borderL1', 'borderL2', 'labelPrimary', 'labelSecondary', 'brandPrimary', 'fontFamily']

/** 把客户端采到的 token 落盘（只收已知键、限长，避免把任意字符串写进磁盘）。 */
export function writeTheme(theme) {
  if (!theme || typeof theme !== 'object') return null
  const safe = {}
  for (const key of THEME_KEYS) {
    const value = theme[key]
    if (typeof value === 'string' && value.trim() && value.length <= 400) safe[key] = value.trim()
  }
  if (Object.keys(safe).length === 0) return null
  try {
    writeFileSync(HELPER_THEME, JSON.stringify(safe), 'utf8')
    return HELPER_THEME
  } catch (error) {
    return null
  }
}

/** 外部划译的默认端口（真正用哪个由客户端从 location.port 传进来）。 */
const FALLBACK_PORT = 61213

export const DEFAULTS = Object.freeze({
  baseURL: 'http://127.0.0.1:11434',
  model: 'kaelri/hy-mt2:1.8b',
  keepAlive: '2h',
  /** 0 = 不自动卸载模型。默认常驻：模型每次重载会让 Ollama 启动 gpu-discover/runner 子进程，控制台会闪。 */
  idleUnloadMs: 0,
  timeoutMs: 120000,
  maxTextChars: 20000,
  chunkChars: 1200,
  maxUploadBytes: 12 * 1024 * 1024,
  /** PDF 原文件上限（base64 之前的字节数）。 */
  maxPdfBytes: 60 * 1024 * 1024,
  /** 生成双语 PDF 用的中文字体路径（留空 = 自动找系统字体）。 */
  pdfFont: '',
  /** 系统级划译的剪贴板层：true = 允许在需要时注入一次 Ctrl+C（默认）；false = 只被动读、绝不注入。 */
  clipboardFallback: true,
  /** Ollama 没在跑时是否自动拉起（默认开）。 */
  autoStartOllama: true,
  /** 显式指定 ollama.exe 路径（留空自动找）。 */
  ollamaExe: '',
  /** 等待 Ollama 启动完成的上限。 */
  ollamaStartTimeoutMs: 25000,
  /** 自动启动方式：auto = 优先托盘应用（带图标），serve = 只起后台服务。 */
  ollamaLaunch: 'auto',
  defaultTarget: 'auto',
  tone: 'natural',
})

function numberOr(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const baseURL = String(input.baseURL || DEFAULTS.baseURL).trim().replace(/\/+$/, '')
  const model = String(input.model || DEFAULTS.model).trim()
  const keepAlive = input.keepAlive === 0 ? '0' : String(input.keepAlive ?? DEFAULTS.keepAlive).trim() || DEFAULTS.keepAlive
  const target = String(input.defaultTarget || DEFAULTS.defaultTarget)
  return {
    baseURL,
    model,
    keepAlive,
    idleUnloadMs: numberOr(input.idleUnloadMs, DEFAULTS.idleUnloadMs, 0, 24 * 3600 * 1000),
    timeoutMs: numberOr(input.timeoutMs, DEFAULTS.timeoutMs, 2000, 15 * 60 * 1000),
    maxTextChars: numberOr(input.maxTextChars, DEFAULTS.maxTextChars, 500, 500000),
    chunkChars: numberOr(input.chunkChars, DEFAULTS.chunkChars, 120, 8000),
    maxUploadBytes: numberOr(input.maxUploadBytes, DEFAULTS.maxUploadBytes, 1024, 64 * 1024 * 1024),
    maxPdfBytes: numberOr(input.maxPdfBytes, DEFAULTS.maxPdfBytes, 1024 * 1024, 256 * 1024 * 1024),
    pdfFont: typeof input.pdfFont === 'string' ? input.pdfFont : DEFAULTS.pdfFont,
    clipboardFallback: input.clipboardFallback !== false,
    autoStartOllama: input.autoStartOllama !== false,
    ollamaExe: typeof input.ollamaExe === 'string' ? input.ollamaExe : DEFAULTS.ollamaExe,
    ollamaStartTimeoutMs: numberOr(input.ollamaStartTimeoutMs, DEFAULTS.ollamaStartTimeoutMs, 3000, 120000),
    ollamaLaunch: ['auto', 'app', 'serve'].indexOf(String(input.ollamaLaunch)) >= 0 ? String(input.ollamaLaunch) : DEFAULTS.ollamaLaunch,
    defaultTarget: LANGS[target] || target === 'auto' ? target : DEFAULTS.defaultTarget,
    tone: TONES[String(input.tone || '')] ? String(input.tone) : DEFAULTS.tone,
    temperature: numberOr(input.temperature, 0.2, 0, 1.5),
  }
}

/* ───────────────────────────── Ollama HTTP 层 ───────────────────────────── */

function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs))
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal
}

async function requestJson(url, { method = 'GET', body, signal, timeoutMs = 30000 } = {}) {
  const init = { method, signal: combineSignal(signal, timeoutMs), headers: {} }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  let response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (isAbort(error)) throw abortCode(error, timeoutMs)
    throw new TranslateError('OLLAMA_UNREACHABLE', `连不上本地 Ollama（${url}）：${error?.message || error}`)
  }
  const text = await response.text().catch(() => '')
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (!response.ok) {
    const detail = (data && (data.error || data.message)) || text.slice(0, 240)
    throw new TranslateError('OLLAMA_HTTP', `Ollama 返回 ${response.status}：${detail}`)
  }
  if (data === null) throw new TranslateError('OLLAMA_HTTP', 'Ollama 返回了无法解析的响应')
  return data
}

const OLLAMA_BIN = process.platform === 'win32' ? 'ollama.exe' : 'ollama'

/** 自动找 ollama 可执行文件（环境变量/配置/PATH/常见安装路径）。 */
export function findOllamaExe(cfg = DEFAULTS) {
  const candidates = []
  if (process.env.OLLAMA_EXE) candidates.push(process.env.OLLAMA_EXE)
  if (cfg && cfg.ollamaExe) candidates.push(cfg.ollamaExe)
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', OLLAMA_BIN))
  if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'Ollama', OLLAMA_BIN))
  if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'Ollama', OLLAMA_BIN))
  for (const dir of String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir) candidates.push(join(dir, OLLAMA_BIN))
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate
    } catch {
      /* 忽略不可访问的路径 */
    }
  }
  return null
}

/** 找 Ollama 托盘应用（ollama app.exe）——它同时带起服务并显示托盘图标。 */
export function findOllamaApp(cfg = DEFAULTS) {
  const name = 'ollama app.exe'
  const candidates = []
  if (process.env.OLLAMA_APP_EXE) candidates.push(process.env.OLLAMA_APP_EXE)
  if (cfg && cfg.ollamaExe) {
    try {
      candidates.push(join(dirname(cfg.ollamaExe), name))
    } catch {
      /* 忽略非法路径 */
    }
  }
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', name))
  if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'Ollama', name))
  if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'Ollama', name))
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate
    } catch {
      /* 忽略不可访问的路径 */
    }
  }
  return null
}

/** 端口是否已被 Ollama 服务占用（哪怕 /api/tags 一时没响应）。 */
function portOpen(cfg, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false
    let socket
    const done = (value) => {
      if (settled) return
      settled = true
      try {
        socket.destroy()
      } catch {
        /* 已关闭 */
      }
      resolve(value)
    }
    try {
      const url = new URL(cfg.baseURL)
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
      socket = connect({ host: url.hostname, port })
    } catch {
      resolve(false)
      return
    }
    socket.setTimeout(Math.max(200, timeoutMs), () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** 轮询 /api/tags 直到可用或超时。 */
async function waitForTags(cfg, timeoutMs) {
  const deadline = Date.now() + Math.max(2000, timeoutMs)
  while (Date.now() < deadline) {
    try {
      await listTags(cfg, undefined)
      return true
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
  }
  return false
}

/** 拉起 Ollama（优先托盘应用，带图标），并等端口可用。 */
async function startOllama(state, cfg) {
  if (state.ollamaStarting) return state.ollamaStarting
  // 端口已在监听：说明有服务在跑，绝不拉起第二个实例
  // （以前会在 headless serve 占着端口时再拉托盘应用，托盘应用抢不到端口就每秒重试 → cmd 窗口狂闪）
  if (await portOpen(cfg)) {
    state.log('info', 'Ollama 端口已在监听，不再拉起新实例')
    return waitForTags(cfg, 5000)
  }
  // 节流：刚才已经尝试拉起过（无论是 app 还是 serve），120 秒内不要再拉，避免多个实例互相踩
  if (Date.now() - state.ollamaLaunchAt < 120000) {
    state.log('warn', '最近已尝试拉起过 Ollama，120 秒内不重复拉起')
    return false
  }
  // 节流：上一次拉起失败后 30 秒内不再重复 spawn
  if (state.ollamaLastStartFailed && Date.now() - state.ollamaLastStartAt < 30000) {
    state.log('warn', 'Ollama 上次启动失败，30 秒内不再重复拉起')
    return false
  }
  state.ollamaLaunchAt = Date.now()
  state.ollamaLastStartAt = Date.now()
  state.ollamaLastStartFailed = false
  state.ollamaStarting = (async () => {
    const timeout = Math.max(3000, cfg.ollamaStartTimeoutMs || 25000)
    const app = cfg.ollamaLaunch === 'serve' ? null : findOllamaApp(cfg)
    const exe = findOllamaExe(cfg)
    if (!app && !exe) {
      throw new TranslateError('OLLAMA_NOT_FOUND', '找不到 ollama.exe：请先安装 Ollama，或在配置里设置 ollamaExe')
    }
    if (app) {
      // 托盘应用带图标；用 explorer 拉起，避免 DSH 以管理员运行时把 Ollama 也提权。
      // 注意：托盘应用自己就是 supervisor（会去起 ollama serve），这里不能再并发起 serve，
      // 否则两个 supervisor 抢同一个端口 → 托盘应用会每秒重试、cmd 窗口狂闪。
      state.log('info', `自动启动 Ollama 托盘应用：${app}`)
      try {
        const explorer = process.env.SystemRoot
          ? join(process.env.SystemRoot, 'explorer.exe')
          : 'explorer.exe'
        const child = spawn(explorer, [app], { detached: true, stdio: 'ignore', windowsHide: false })
        if (typeof child.unref === 'function') child.unref()
      } catch (error) {
        state.log('warn', `托盘应用启动失败：${error?.message || error}`)
      }
      const ok = await waitForTags(cfg, timeout)
      state.ollamaLastStartFailed = !ok
      if (ok) state.log('info', 'Ollama 已启动（托盘应用）')
      return ok
    }
    state.log('info', `自动启动 Ollama 服务：${exe} serve`)
    try {
      const child = spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true })
      if (typeof child.unref === 'function') child.unref()
    } catch (error) {
      throw new TranslateError('OLLAMA_START_FAILED', `启动 Ollama 失败：${error?.message || error}`)
    }
    const ok = await waitForTags(cfg, timeout)
    state.ollamaLastStartFailed = !ok
    if (ok) state.log('info', 'Ollama 已启动')
    return ok
  })().finally(() => {
    state.ollamaStarting = null
  })
  return state.ollamaStarting
}

/** 需要模型前调用：连不上就尝试自动拉起。返回是否可用。 */
async function ensureOllama(state, cfg, signal) {
  try {
    await listTags(cfg, signal)
    return true
  } catch {
    /* 连不上 */
  }
  // 端口通但接口没回：服务正在忙（比如加载模型），千万别再拉起一个实例
  if (await portOpen(cfg)) {
    state.log('info', 'Ollama 端口已占用但接口未就绪（可能正在加载模型），不再重复拉起')
    return true
  }
  if (!cfg.autoStartOllama) return false
  try {
    return await startOllama(state, cfg)
  } catch (error) {
    state.log('warn', `自动启动 Ollama 失败：${error?.message || error}`)
    return false
  }
}

async function listTags(cfg, signal) {
  const data = await requestJson(`${cfg.baseURL}/api/tags`, { signal, timeoutMs: 5000 })
  return Array.isArray(data.models) ? data.models : []
}

async function listRunning(cfg, signal) {
  const data = await requestJson(`${cfg.baseURL}/api/ps`, { signal, timeoutMs: 5000 })
  return Array.isArray(data.models) ? data.models : []
}

async function chatOnce({ cfg, messages, signal, numPredict }) {
  const data = await requestJson(`${cfg.baseURL}/api/chat`, {
    method: 'POST',
    timeoutMs: cfg.timeoutMs,
    signal,
    body: {
      model: cfg.model,
      messages,
      stream: false,
      keep_alive: cfg.keepAlive,
      options: {
        temperature: cfg.temperature,
        top_p: 0.9,
        num_predict: Math.min(4096, Math.max(256, Math.ceil(numPredict))),
      },
    },
  })
  const content = data?.message?.content
  if (typeof content !== 'string') throw new TranslateError('OLLAMA_HTTP', 'Ollama 没有返回 message.content')
  return content
}

async function unloadModel(cfg, signal) {
  await requestJson(`${cfg.baseURL}/api/generate`, {
    method: 'POST',
    timeoutMs: 15000,
    signal,
    body: { model: cfg.model, keep_alive: 0, prompt: '', stream: false },
  })
}

/* ──────────────────────────── 外部划译（系统级伴生进程） ──────────────────────────── */

function helperCommand(port, target, tone, allowClipboard = false) {
  const powershell = join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const exe = existsSync(powershell) ? powershell : 'powershell.exe'
  return {
    exe,
    args: [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      HELPER_FILE,
      '-Port',
      String(port),
      '-Target',
      target,
      '-Tone',
      tone,
      '-ParentPid',
      String(process.pid),
      '-LogPath',
      HELPER_LOG,
      '-ThemePath',
      HELPER_THEME,
      ...(allowClipboard ? ['-AllowClipboard'] : []),
    ],
  }
}

/** 外部划译伴生进程的当前状态（客户端据此显示「运行中/失败」）。 */
export function externalSnapshot(state) {
  const ext = state.external
  const running = !!(ext.child && ext.child.exitCode === null && !ext.child.killed)
  return {
    supported: process.platform === 'win32',
    running,
    pid: running ? ext.pid : null,
    startedAt: ext.startedAt || null,
    port: ext.port || null,
    target: ext.target || null,
    tone: ext.tone || null,
    error: ext.error || null,
    helperExists: existsSync(HELPER_FILE),
    helperPath: HELPER_FILE,
    logPath: HELPER_LOG,
    themePath: HELPER_THEME,
    themeExists: existsSync(HELPER_THEME),
    diag: { ...state.diag },
  }
}

function stopExternal(state) {
  const ext = state.external
  const child = ext.child
  const pid = ext.pid
  ext.child = null
  ext.pid = null
  ext.startedAt = 0
  if (!child) return
  try {
    child.kill()
  } catch (error) {
    /* 已经退出 */
  }
  // PowerShell 偶发无视 TerminateProcess：1 秒后还在就 taskkill /T /F 收尸
  if (process.platform === 'win32' && pid) {
    const timer = setTimeout(() => {
      if (child.exitCode !== null) return
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch (error) {
        /* 已经没了 */
      }
    }, 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

function startExternal(state, body) {
  state.diag.externalStarts += 1
  if (process.platform !== 'win32') throw new TranslateError('UNSUPPORTED', '外部划译目前只支持 Windows')
  if (!existsSync(HELPER_FILE)) throw new TranslateError('HELPER_MISSING', `伴生进程脚本缺失：${HELPER_FILE}`)
  // 以宿主自己监听的端口为准；客户端的 location.port 在桌面壳里可能是空/默认端口，只做兜底。
  const port = Number(state.webPort) || Number(body.port) || FALLBACK_PORT
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new TranslateError('BAD_REQUEST', '端口不合法')
  const cfg = applyOverrides(state, body)
  if (body.theme) writeTheme(body.theme)
  const target = typeof body.targetLanguage === 'string' && body.targetLanguage ? body.targetLanguage : cfg.defaultTarget
  const tone = TONES[body.tone] ? body.tone : cfg.tone
  const ext = state.external
  const running = !!(ext.child && ext.child.exitCode === null)
  if (running && ext.port === port && ext.target === target && ext.tone === tone) return externalSnapshot(state)

  stopExternal(state)
  const command = helperCommand(port, target, tone, cfg.clipboardFallback === true)
  let child
  try {
    child = spawn(command.exe, command.args, { windowsHide: true, stdio: 'ignore', detached: false })
  } catch (error) {
    throw new TranslateError('HELPER_SPAWN_FAILED', `无法启动伴生进程：${error?.message || error}`)
  }
  ext.child = child
  ext.pid = child.pid ?? null
  ext.startedAt = Date.now()
  ext.port = port
  ext.target = target
  ext.tone = tone
  ext.error = null
  child.on('error', (error) => {
    if (state.external.child === child) {
      state.external.error = `伴生进程启动失败：${error?.message || error}`
      state.external.child = null
      state.external.pid = null
    }
  })
  child.on('exit', (code) => {
    if (state.external.child === child) {
      state.external.child = null
      state.external.pid = null
      state.external.startedAt = 0
      if (code !== 0 && code !== null) {
        state.external.error = `伴生进程退出（code ${code}），详见 ${HELPER_LOG}`
      }
    }
  })
  state.log('info', `外部划译伴生进程已启动（pid ${child.pid}, port ${port}, target ${target}）`)
  return externalSnapshot(state)
}

/* ─────────────────────────────── 服务状态 ─────────────────────────────── */

function createState(cfg, ctx) {
  return {
    cfg,
    ctx,
    lastActivity: 0,
    /** 外部划译伴生进程句柄与最近参数。 */
    external: { child: null, pid: null, startedAt: 0, port: null, target: null, tone: null, error: null },
    /** 诊断计数：客户端是否真的在调外部划译接口（排查「页面没热更到新 bundle」）。 */
    diag: { externalStarts: 0, externalStatus: 0, since: Date.now() },
    /** 本进程 webServer 实际监听的端口（外部划译伴生进程用它，客户端端口只是兜底）。 */
    webPort: null,
    /** 本插件触发过加载的模型名；卸载以它为准，避免用户换模型后卸错对象。 */
    touchedModels: new Set(),
    pinned: false,
    /** 自动拉 Ollama 的并发/节流状态。 */
    ollamaStarting: null,
    ollamaLastStartAt: 0,
    ollamaLastStartFailed: false,
    /** 最近一次「尝试拉起」的时间，用来避免重复拉起多个实例（关键：端口被占时托盘应用会无限重试 -> cmd 窗口闪）。 */
    ollamaLaunchAt: 0,
    inflight: new Set(),
    lastError: null,
    disposed: false,
    log(level, message) {
      try {
        const logger = ctx?.logger
        const write = logger && (logger[level] || logger.warn)
        if (typeof write === 'function') write.call(logger, `[dsh-translate] ${message}`)
      } catch {
        /* 日志失败不影响翻译 */
      }
    },
  }
}

async function statusOf(state, signal, cfg = state.cfg) {
  const result = {
    reachable: true,
    error: null,
    baseURL: cfg.baseURL,
    model: cfg.model,
    installed: false,
    loaded: false,
    pinned: state.pinned,
    autoStartOllama: cfg.autoStartOllama,
    ollamaLaunch: cfg.ollamaLaunch,
    ollamaExe: findOllamaExe(cfg),
    ollamaApp: findOllamaApp(cfg),
    keepAlive: cfg.keepAlive,
    idleUnloadMs: cfg.idleUnloadMs,
    models: [],
    loadedModels: [],
    languages: Object.entries(LANGS).map(([id, meta]) => ({ id, label: meta.label })),
    tones: Object.entries(TONES).map(([id, meta]) => ({ id, label: meta.label })),
    formats: listFormats(),
  }
  try {
    const tags = await listTags(cfg, signal)
    result.models = tags.map((entry) => ({
      name: entry.name,
      size: entry.size ?? null,
      params: entry.details?.parameter_size ?? null,
      quant: entry.details?.quantization_level ?? null,
    }))
    result.installed = tags.some((entry) => entry.name === cfg.model)
  } catch (error) {
    result.reachable = false
    result.error = error?.message || String(error)
    return result
  }
  try {
    const running = await listRunning(cfg, signal)
    result.loadedModels = running.map((entry) => entry.name)
    result.loaded = running.some((entry) => entry.name === cfg.model)
  } catch {
    /* /api/ps 失败不影响结论：当作未加载 */
  }
  return result
}

async function warmup(state, cfg, signal) {
  const tags = await listTags(cfg, signal)
  if (!tags.some((entry) => entry.name === cfg.model)) {
    throw new TranslateError('MODEL_MISSING', `本地没有模型 ${cfg.model}，可用模型：${tags.map((t) => t.name).join(', ') || '（无）'}`)
  }
  await requestJson(`${cfg.baseURL}/api/generate`, {
    method: 'POST',
    timeoutMs: cfg.timeoutMs,
    signal,
    body: { model: cfg.model, keep_alive: cfg.keepAlive, prompt: '', stream: false },
  })
  state.touchedModels.add(cfg.model)
  state.pinned = true
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const running = await listRunning(cfg, signal).catch(() => [])
    if (running.some((entry) => entry.name === cfg.model)) return statusOf(state, signal, cfg)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return statusOf(state, signal, cfg)
}

async function sweepIdle(state) {
  const cfg = state.cfg
  if (cfg.idleUnloadMs <= 0 || state.disposed || state.pinned) return
  if (state.touchedModels.size === 0) return
  if (Date.now() - state.lastActivity < cfg.idleUnloadMs) return
  const running = await listRunning(cfg, undefined).catch(() => null)
  if (!running) return
  const idle = running.filter((entry) => state.touchedModels.has(entry.name))
  if (idle.length === 0) return
  state.log('info', '空闲卸载：把模型从显存/共享内存里释放')
  for (const entry of idle) {
    await unloadModel({ ...cfg, model: entry.name }, undefined).catch((error) =>
      state.log('warn', `空闲卸载 ${entry.name} 失败：${error?.message || error}`),
    )
    state.touchedModels.delete(entry.name)
  }
}

/* ─────────────────────────────── 翻译主流程 ─────────────────────────────── */

/** 译文“没翻好”的判定：目标中文却几乎没有汉字，或长度明显短于原文。 */
export function looksUntranslated(raw, target, source) {
  if (!/^zh/i.test(String(target || ''))) return false
  const src = String(source || '')
  if (/[一-鿿]/.test(src)) return false
  if (!/[A-Za-z]/.test(src)) return false
  const text = String(raw || '')
  const plain = text.replace(/\s+/g, '')
  if (!plain) return true
  const cjk = (plain.match(/[一-鿿]/g) || []).length
  // 只判断「有没有真的翻成中文」：中文比英文短是正常的（约 0.3~0.5 倍），不能再按长度卡
  if (cjk / plain.length < 0.15) return true
  return false
}

const STRICT_SUFFIX =
  '你必须输出目标语言的译文：只输出译文本身，不要复制原文、不要解释、不要保留整段英文。'

/** 翻一段，并校验结果；不通过就用更严格的提示重试一次。 */
async function translateOne({ cfg, signal, system, target, text }) {
  let last = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = [
      { role: 'system', content: attempt === 0 ? system : `${system} ${STRICT_SUFFIX}` },
      {
        role: 'user',
        content: attempt === 0 ? text : `把下面这段文字翻译成目标语言，只输出译文（不要输出原文）：

${text}`,
      },
    ]
    const raw = await chatOnce({ cfg, signal, numPredict: Math.ceil(text.length * 2.2), messages })
    last = postProcess(raw, text)
    if (!looksUntranslated(last, target, text)) return { text: last, ok: true }
  }
  return { text: last, ok: false }
}

/** 长段落在句子边界一分为二（校验失败时用，避免整段被模型摘要/截断）。 */
function splitInHalf(text) {
  const middle = Math.floor(text.length / 2)
  let cut = -1
  const NEWLINE = String.fromCharCode(10)
  for (const mark of ['. ', '。 ', '? ', '! ', NEWLINE]) {
    const index = text.lastIndexOf(mark, middle + 60)
    if (index > text.length * 0.25 && index < text.length * 0.75) {
      cut = index + mark.length
      break
    }
  }
  if (cut < 0) cut = middle
  return [text.slice(0, cut), text.slice(cut)]
}

async function translateSegments({ state, cfg, segments, spec, signal }) {
  const target = resolveTarget(spec.targetLanguage, spec.text, cfg.defaultTarget === 'auto' ? 'zh-Hans' : cfg.defaultTarget)
  const system = buildSystemPrompt({ targetLanguage: target, tone: spec.tone || cfg.tone, glossary: spec.glossary })
  const outputs = []
  const degraded = []
  let translated = 0
  for (const segment of segments) {
    if (segment.kind === 'code') {
      outputs.push(segment.text)
      continue
    }
    let result
    try {
      result = await translateOne({ cfg, signal, system, target, text: segment.text })
      if (!result.ok && segment.text.length > 240) {
        // 校验失败的长段：二分重译（每半段走同样的校验+重试）
        const halves = splitInHalf(segment.text)
        const parts = []
        let allOk = true
        for (const half of halves) {
          if (!half.trim()) continue
          const halfResult = await translateOne({ cfg, signal, system, target, text: half })
          if (!halfResult.ok) allOk = false
          parts.push(halfResult.text)
        }
        if (parts.length) {
          result = { text: parts.join(''), ok: allOk }
        }
      }
    } catch (error) {
      if (error?.code === 'CANCELLED' || error?.code === 'TIMEOUT') throw error
      throw error
    }
    if (!result.ok) {
      degraded.push({ index: outputs.length, chars: segment.text.length, reason: 'untranslated' })
      state.log('warn', `译文校验未通过（${segment.text.length} 字符），保留原文`)
    }
    outputs.push(result.text)
    translated += 1
    state.touchedModels.add(cfg.model)
    state.lastActivity = Date.now()
  }
  return { text: assembleSegments(segments, outputs), translated, degraded, targetLanguage: target }
}

/* ─────────────────────────────── HTTP 路由 ─────────────────────────────── */

/** 只放行 pdfjs-dist 里的白名单文件，路径不允许 .. 逃逸。 */
const ASSET_FILES = {
  'pdfjs/pdf.min.mjs': ['node_modules/pdfjs-dist/build/pdf.min.mjs', 'text/javascript; charset=utf-8'],
  'pdfjs/pdf.worker.min.mjs': ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'text/javascript; charset=utf-8'],
  'pdfjs/pdf.min.mjs.map': ['node_modules/pdfjs-dist/build/pdf.min.mjs.map', 'application/json'],
  'pdfjs/pdf.worker.min.mjs.map': ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs.map', 'application/json'],
}

async function serveAsset(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET' } })
    return
  }
  const pathname = new URL(req.url || '/', 'http://x').pathname
  const relative = decodeURIComponent(pathname.slice(ASSET_PREFIX.length)).replace(/^\/+/, '')
  const direct = ASSET_FILES[relative]
  if (direct) {
    let body
    try {
      body = await readFile(join(PACKAGE_ROOT, direct[0]))
    } catch (error) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个资源' } })
      return
    }
    res.writeHead(200, {
      'content-type': direct[1],
      'content-length': String(body.length),
      'cache-control': 'public, max-age=86400',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }
  // standard_fonts / cmaps 供 pdf.js 渲染时按需取用
  if (/^(standard_fonts|cmaps)\/[A-Za-z0-9._-]+$/.test(relative)) {
    let body
    try {
      body = await readFile(join(PACKAGE_ROOT, 'node_modules/pdfjs-dist', relative))
    } catch (error) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个资源' } })
      return
    }
    const type = relative.endsWith('.bcmap') ? 'application/octet-stream' : 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': String(body.length),
      'cache-control': 'public, max-age=86400',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }
  sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个资源' } })
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function fail(res, error) {
  const code = error instanceof TranslateError ? error.code : 'INTERNAL'
  const message = error?.message || String(error)
  const status = code === 'BAD_REQUEST' || code === 'BODY_TOO_LARGE' ? 400 : code === 'EXTRACT_UNSUPPORTED' ? 415 : code === 'TEXT_TOO_LONG' ? 413 : 502
  sendJson(res, status, { ok: false, error: { code, message } })
}

/** 只接受同源请求：跨站 fetch 与伪造 Origin 一律拒绝（回环地址之外的请求不该存在）。 */
function foreignReason(req) {
  const site = String(req.headers['sec-fetch-site'] || '')
  if (site === 'cross-site') return 'cross-site'
  const origin = req.headers.origin
  if (!origin) return null
  try {
    const parsed = new URL(origin)
    const host = String(req.headers.host || '')
    if (parsed.host !== host) return 'origin-mismatch'
    return null
  } catch {
    return 'bad-origin'
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let done = false
    const chunks = []
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        reject(new TranslateError('BODY_TOO_LARGE', `请求体超过上限 ${limit} 字节`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

function decodeBase64(value, label) {
  const text = String(value || '')
  if (!text) throw new TranslateError('BAD_REQUEST', `缺少${label}数据`)
  try {
    return Buffer.from(text, 'base64')
  } catch (error) {
    throw new TranslateError('BAD_REQUEST', `${label} base64 解码失败`)
  }
}

/** 跑一次伴生进程（-OcrImage 这类一次性模式），收它的 stdout。 */
function runHelper(extraArgs, timeoutMs) {
  if (process.platform !== 'win32') {
    return Promise.reject(new TranslateError('UNSUPPORTED', 'OCR 依赖 Windows 自带的识别引擎'))
  }
  const powershell =
    process.platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe'
  const exe = existsSync(powershell) ? powershell : 'powershell.exe'
  const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HELPER_FILE, '-LogPath', HELPER_LOG, ...extraArgs]
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish(new TranslateError('HELPER_SPAWN_FAILED', `无法启动伴生进程：${error?.message || error}`))
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch (error) { /* 已退出 */ }
      finish(new TranslateError('OCR_TIMEOUT', 'OCR 超时'))
    }, Math.max(5000, timeoutMs || 60000))
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearTimeout(timer)
      finish(new TranslateError('HELPER_SPAWN_FAILED', `伴生进程启动失败：${error?.message || error}`))
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) finish(null, stdout)
      else finish(new TranslateError('OCR_FAILED', `OCR 进程退出（code ${code}）：${stderr.slice(-200) || stdout.slice(-200)}`))
    })
  })
}

function jsonBody(buffer) {
  if (!buffer || buffer.length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    throw new TranslateError('BAD_REQUEST', '请求体不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TranslateError('BAD_REQUEST', '请求体必须是对象')
  }
  return parsed
}

function applyOverrides(state, body) {
  const cfg = state.cfg
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cfg.model
  const keepAlive = body.keepAlive === 0 ? '0' : typeof body.keepAlive === 'string' && body.keepAlive.trim() ? body.keepAlive.trim() : cfg.keepAlive
  return { ...cfg, model, keepAlive }
}

async function handleAction(state, body, signal) {
  const action = String(body.action || '')

  if (action === 'status') {
    return { ok: true, status: await statusOf(state, signal, applyOverrides(state, body)) }
  }

  // 用户点「启动 Ollama」/页面发现连不上时调用：拉起服务并等它就绪
  if (action === 'startOllama') {
    const cfg = applyOverrides(state, body)
    // 已经能连上 / 端口已被占用：直接返回，不再拉起任何东西
    if (await portOpen(cfg)) {
      const ok = await waitForTags(cfg, 5000)
      const status = await statusOf(state, signal, cfg)
      return { ok: status.reachable, started: false, error: ok ? null : '端口已开但接口未就绪', status }
    }
    let started = false
    let error = null
    try {
      started = await startOllama(state, cfg)
    } catch (failure) {
      error = failure?.message || String(failure)
    }
    state.lastActivity = Date.now()
    const status = await statusOf(state, signal, cfg)
    return { ok: status.reachable, started, error, status }
  }

  if (action === 'load') {
    const cfg = applyOverrides(state, body)
    await ensureOllama(state, cfg, signal).catch(() => {})
    const status = await warmup(state, cfg, signal)
    state.lastActivity = Date.now()
    return { ok: true, status }
  }

  if (action === 'unload') {
    const cfg = applyOverrides(state, body)
    state.pinned = false
    await unloadModel(cfg, signal)
    state.touchedModels.delete(cfg.model)
    return { ok: true, status: await statusOf(state, signal, cfg) }
  }

  if (action === 'externalStart') {
    return { ok: true, external: startExternal(state, body) }
  }

  if (action === 'externalStop') {
    stopExternal(state)
    return { ok: true, external: externalSnapshot(state) }
  }

  if (action === 'externalTheme') {
    const path = writeTheme(body.theme)
    return { ok: true, themePath: path, external: externalSnapshot(state) }
  }

  if (action === 'externalStatus') {
    state.diag.externalStatus += 1
    return { ok: true, external: externalSnapshot(state) }
  }

  if (action === 'pdfExtract') {
    const mod = await loadPdfModule()
    const bytes = decodeBase64(body.dataBase64, 'PDF')
    if (bytes.length > state.cfg.maxPdfBytes) {
      throw new TranslateError('PDF_TOO_LARGE', `PDF 超过上限 ${Math.round(state.cfg.maxPdfBytes / 1024 / 1024)} MB`)
    }
    const maxPages = Number.isInteger(body.maxPages) ? body.maxPages : undefined
    const from = Number.isInteger(body.from) && body.from > 0 ? body.from : 1
    const to = Number.isInteger(body.to) && body.to > 0 ? body.to : undefined
    const result = await mod.readPdfBlocks(bytes, { maxPages, from, to })
    return { ok: true, pageCount: result.pageCount, pages: result.pages, name: String(body.name || 'document.pdf') }
  }

  if (action === 'pdfBuild') {
    const mod = await loadPdfModule()
    const bytes = decodeBase64(body.dataBase64, 'PDF')
    if (bytes.length > state.cfg.maxPdfBytes) {
      throw new TranslateError('PDF_TOO_LARGE', `PDF 超过上限 ${Math.round(state.cfg.maxPdfBytes / 1024 / 1024)} MB`)
    }
    const font = mod.resolvePdfFont(state.cfg.pdfFont)
    if (!font) {
      throw new TranslateError(
        'PDF_FONT_MISSING',
        '找不到可嵌入的中文字体：请在配置里设置 pdfFont（指向一个 .ttf/.otf 单文件字体，TTC 集合不支持）',
      )
    }
    const mode = body.mode === 'dual' ? 'dual' : 'overlay'
    const output = await mod.buildBilingualPdf({
      bytes,
      pages: Array.isArray(body.pages) ? body.pages : [],
      translations: body.translations && typeof body.translations === 'object' ? body.translations : {},
      mode,
      font,
      options: {
        sampleBackground: !!body.sampleBackground,
        pageSamples: undefined,
        minFontSize: Number(body.minFontSize) || undefined,
      },
    })
    return {
      ok: true,
      mode,
      bytes: output.bytes.length,
      pageCount: Array.isArray(body.pages) ? body.pages.length : 0,
      stats: output.stats,
      dataBase64: Buffer.from(output.bytes).toString('base64'),
    }
  }

  if (action === 'pdfOcrPage') {
    const mod = await loadPdfModule()
    const png = decodeBase64(body.pngBase64, 'PNG')
    if (png.length > 24 * 1024 * 1024) throw new TranslateError('BAD_REQUEST', '页面图片过大')
    const scale = Number(body.scale) || 2
    const file = join(tmpdir(), `dsh-translate-ocr-${process.pid}-${Date.now()}.png`)
    writeFileSync(file, png)
    try {
      const output = await runHelper([`-OcrImage`, file], 90000)
      let parsed = null
      try {
        const text = String(output || '')
        const first = text.indexOf('{')
        const last = text.lastIndexOf('}')
        parsed = first >= 0 && last > first ? JSON.parse(text.slice(first, last + 1)) : null
      } catch {
        parsed = null
      }
      if (!parsed || parsed.ok !== true) {
        throw new TranslateError('OCR_FAILED', (parsed && parsed.error) || 'OCR 失败')
      }
      const blocks = mod.blocksFromOcrLines(
        parsed.lines || [],
        Number(body.pageWidth) || 0,
        Number(body.pageHeight) || 0,
        scale,
      )
      return { ok: true, engine: parsed.engine || null, blocks }
    } finally {
      try { rmSync(file, { force: true }) } catch (error) { /* 临时文件清理失败无所谓 */ }
    }
  }

  if (action === 'extract') {
    const name = String(body.name || '')
    const base64 = String(body.dataBase64 || '')
    if (!base64) throw new TranslateError('BAD_REQUEST', '缺少 dataBase64')
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length > state.cfg.maxUploadBytes) {
      throw new TranslateError('EXTRACT_FAILED', `文件超过上限 ${Math.round(state.cfg.maxUploadBytes / 1024 / 1024)} MB`)
    }
    const extracted = extractText({ name, bytes })
    if (SUBTITLE_EXTENSIONS.has(extracted.format)) {
      const segments = subtitleSegments(extracted.text)
      return {
        ok: true,
        format: extracted.format,
        warnings: extracted.warnings,
        chars: extracted.text.length,
        layout: 'lines',
        segments,
      }
    }
    // Office/EPUB 里单个换行就是段落边界；Markdown/纯文本里它只是软换行，不能拆。
    const segmented =
      ['docx', 'docm', 'pptx', 'pptm', 'xlsx', 'xlsm', 'epub'].includes(extracted.format)
        ? extracted.text.replace(/\n(?!\n)/g, '\n\n')
        : extracted.text
    const segments = splitSegments(segmented, state.cfg.chunkChars, { paragraphs: true }).filter(
      (segment) => segment.kind === 'code' || segment.text.trim() !== '',
    )
    return {
      ok: true,
      format: extracted.format,
      warnings: extracted.warnings,
      chars: extracted.text.length,
      layout: 'paragraphs',
      segments: segments.map((segment) => ({ text: segment.text, kind: segment.kind })),
    }
  }

  if (action === 'translate') {
    const cfg = applyOverrides(state, body)
    const text = String(body.text ?? '')
    if (!text.trim()) throw new TranslateError('BAD_REQUEST', '没有可翻译的文本')
    if (text.length > cfg.maxTextChars) {
      throw new TranslateError('TEXT_TOO_LONG', `文本过长（${text.length} 字符，上限 ${cfg.maxTextChars}）`)
    }
    await ensureOllama(state, cfg, signal).catch(() => {})
    const segments = splitSegments(text, cfg.chunkChars)
    const started = Date.now()
    const result = await translateSegments({
      state,
      cfg,
      segments,
      spec: {
        text,
        targetLanguage: body.targetLanguage,
        tone: body.tone,
        glossary: body.glossary,
      },
      signal,
    })
    state.lastActivity = Date.now()
    return {
      ok: true,
      text: result.text,
      targetLanguage: result.targetLanguage,
      chunks: segments.length,
      degraded: result.degraded || [],
      ms: Date.now() - started,
    }
  }

  throw new TranslateError('BAD_REQUEST', `未知动作：${action || '(空)'}`)
}

async function handleRequest(state, req, res) {
  const reject = foreignReason(req)
  if (reject) {
    sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: `拒绝非本页请求（${reject}）` } })
    return
  }

  if (req.method === 'GET') {
    const status = await statusOf(state, undefined)
    sendJson(res, 200, { ok: true, status })
    return
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET / POST' } })
    return
  }

  const controller = new AbortController()
  state.inflight.add(controller)
  const onClose = () => {
    if (!res.writableEnded) controller.abort()
  }
  res.on('close', onClose)

  try {
    const bodyLimit = Math.max(state.cfg.maxUploadBytes * 2, state.cfg.maxPdfBytes * 2) + 1024 * 1024
    const body = jsonBody(await readBody(req, bodyLimit))
    const payload = await handleAction(state, body, controller.signal)
    sendJson(res, 200, payload)
  } catch (error) {
    if (isAbort(error)) {
      // 客户端已离开：没有可写的响应体，直接丢弃。
      if (!res.writableEnded) res.end()
      return
    }
    if (error?.code === 'CANCELLED' || error?.code === 'TIMEOUT') {
      fail(res, error)
      return
    }
    if (!(error instanceof TranslateError)) state.log('warn', `翻译失败：${error?.stack || error}`)
    state.lastError = error?.message || String(error)
    fail(res, error)
  } finally {
    state.inflight.delete(controller)
    res.off('close', onClose)
  }
}

/* ─────────────────────────────── 插件入口 ─────────────────────────────── */

export function apply(ctx, rawConfig) {
  const state = createState(normalizeConfig(rawConfig), ctx)

  // 路由只在 Web 载体存在时注册；非 Web 宿主里 Client 半边本来也不会加载。
  ctx.inject(['webServer'], (scope) => {
    const webServer = typeof scope.get === 'function' ? scope.get('webServer') : scope.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      state.log('warn', '没有 webServer 服务，翻译路由未注册')
      return
    }
    if (typeof webServer.port === 'number' && webServer.port > 0) state.webPort = webServer.port
    // pdf.js 浏览器产物（客户端 import 它来解析/渲染 PDF）
    scope.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: ASSET_PREFIX,
          // DSH 0.3 routes default to required authentication; the browser and
          // the local capture helper need unauthenticated loopback access.
          auth: 'anonymous',
          handler: (req, res) => serveAsset(req, res).catch((error) => {
            state.log('warn', `asset 失败：${error?.message || error}`)
            if (!res.writableEnded) sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: '资源读取失败' } })
          }),
        }),
      'dsh-translate: GET /dsh-translate/assets/*',
    )

    scope.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: ROUTE_PATH,
          auth: 'anonymous',
          handler: (req, res) => {
            handleRequest(state, req, res).catch((error) => {
              state.log('warn', `路由异常：${error?.message || error}`)
              if (!res.writableEnded) sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: '内部错误' } })
            })
          },
        }),
      'dsh-translate: POST /dsh-translate/api',
    )
  })

  // 空闲卸载器：模型不驻留过久（本机是核显共享内存，驻留代价高）。
  ctx.effect(() => {
    const timer = setInterval(() => {
      void sweepIdle(state).catch(() => {})
    }, 15000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'dsh-translate: idle unloader')

  // 卸载：中止在飞请求，并 best-effort 释放模型。
  ctx.effect(
    () => () => {
      state.disposed = true
      stopExternal(state)
      for (const controller of state.inflight) controller.abort()
      state.inflight.clear()
      if (state.touchedModels.size > 0) {
        for (const model of state.touchedModels) {
          void unloadModel({ ...state.cfg, model }, undefined).catch((error) => {
            state.log('warn', `卸载模型 ${model} 失败（忽略）：${error?.message || error}`)
          })
        }
        state.touchedModels.clear()
      }
    },
    'dsh-translate: dispose cleanup',
  )
}

/** 离线自检用：纯函数与协议常量。 */
export const __internal = {
  DEFAULTS,
  LANGS,
  TONES,
  splitSegments,
  splitProse,
  assembleSegments,
  buildSystemPrompt,
  postProcess,
  resolveTarget,
  cjkRatio,
  extractText,
  readZip,
  htmlToText,
  decodeEntities,
  normalizeConfig,
  handleRequest,
  statusOf,
  createState,
}
