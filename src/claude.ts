import Anthropic from '@anthropic-ai/sdk'
import type { Book } from './epub'

// Models you can pick per book. Sonnet is the default: cheaper, and good enough for most books.
export const MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Sonnet（預設，較便宜）' },
  { id: 'claude-opus-5-5', label: 'Opus（品質最好，約貴一倍）' },
] as const
export type ModelId = (typeof MODELS)[number]['id']
export const DEFAULT_MODEL: ModelId = 'claude-sonnet-5-5'
const MODEL_KEY = 'book-digest.model'
export const preferredModel = {
  get: (): ModelId => {
    const v = localStorage.getItem(MODEL_KEY)
    return MODELS.some((m) => m.id === v) ? (v as ModelId) : DEFAULT_MODEL
  },
  set: (m: ModelId) => localStorage.setItem(MODEL_KEY, m),
}
export const modelLabel = (id: string) => (id.includes('opus') ? 'Opus' : id.includes('sonnet') ? 'Sonnet' : id)

// USD per million tokens [input, output]. Fallbacks can route a refused request to another model.
const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
}

/** Actual cost of a finished run, from the usage the API reported (thinking is billed as output). */
export function costOf(model: string, inputTokens: number, outputTokens: number): number {
  const key = Object.keys(PRICES).find((k) => model === k || model.startsWith(`${k}-`)) ?? DEFAULT_MODEL
  const [inP, outP] = PRICES[key]
  return (inputTokens / 1e6) * inP + (outputTokens / 1e6) * outP
}
const CONTEXT_LIMIT = 1_000_000
const MAX_OUTPUT = 64_000

export interface Concept {
  name: string
  explanation: string
  why_it_matters: string
  example: string
}

export interface ChapterSummary {
  title: string
  summary: string
  key_points: string[]
}

export interface Digest {
  title: string
  author: string
  one_liner: string
  overview: string
  core_concepts: Concept[]
  chapters: ChapterSummary[]
  takeaways: string[]
}

const str = { type: 'string' }
const strArr = { type: 'array', items: str }
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'author', 'one_liner', 'overview', 'core_concepts', 'chapters', 'takeaways'],
  properties: {
    title: str,
    author: str,
    one_liner: str,
    overview: str,
    core_concepts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'explanation', 'why_it_matters', 'example'],
        properties: { name: str, explanation: str, why_it_matters: str, example: str },
      },
    },
    chapters: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'summary', 'key_points'],
        properties: { title: str, summary: str, key_points: strArr },
      },
    },
    takeaways: strArr,
  },
}

export const DEFAULT_SYSTEM = `你是一位擅長替讀者整理書籍重點的編輯。使用者會給你一整本書的全文，依章節分段。
請用「繁體中文（台灣用語）」撰寫，即使原書是英文或其他語言也一樣；專有名詞第一次出現時可在括號附上原文。

要產出的內容：
- one_liner：一句話說出這本書在講什麼。
- overview：200–400 字的全書總覽，說明作者的核心主張與整體脈絡。
- core_concepts：全書最重要的 5–12 個核心概念。每個概念寫清楚：是什麼（explanation）、為什麼重要（why_it_matters）、書中的具體例子或應用（example）。
- chapters：依書的實際章節順序，每個正文章節一筆。title 用該章標題（可翻成中文）；summary 寫 3–6 句的章節摘要；key_points 列 2–5 個重點。略過版權頁、目錄、致謝、索引、參考文獻這類非正文段落；很短又屬於同一章的段落可以合併。
- takeaways：讀者讀完後可以帶走、實際應用的 3–8 點。

如果書是以 PDF 提供，請依 PDF 裡實際的章節標題分章；書名、作者以書中寫的為準。
只根據書的內容寫，不要捏造書中沒有的例子。`

function client(passcode: string) {
  // Requests go to this site's /api proxy (functions/api), which checks the passcode
  // and adds the real API key on the server. The browser never sees the key.
  return new Anthropic({
    apiKey: 'held-by-proxy',
    baseURL: `${location.origin}/api`,
    defaultHeaders: { 'x-app-passcode': passcode },
    dangerouslyAllowBrowser: true,
  })
}

export async function checkPasscode(
  passcode: string,
): Promise<{ result: 'ok' | 'wrong' | 'locked' | 'error'; account?: string }> {
  try {
    const r = await fetch('/api/check', { headers: { 'x-app-passcode': passcode }, cache: 'no-store' })
    if (r.ok) {
      const body = (await r.json().catch(() => ({}))) as { account?: string }
      return { result: 'ok', account: body.account || 'main' }
    }
    if (r.status === 401) return { result: 'wrong' }
    if (r.status === 429) return { result: 'locked' }
    return { result: 'error' }
  } catch {
    return { result: 'error' }
  }
}

function bookToPrompt(book: Book): string {
  const parts = book.chapters.map(
    (c, i) => `<section index="${i + 1}" title="${c.title.replace(/"/g, "'")}">\n${c.text}\n</section>`,
  )
  return `書名：${book.title}\n作者：${book.author || '（未知）'}\n\n<book>\n${parts.join('\n\n')}\n</book>\n\n請整理這本書。`
}

function request(book: Book, model: ModelId, system: string) {
  const content: Anthropic.ContentBlockParam[] | string = book.pdfBase64
    ? [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: book.pdfBase64 } },
        { type: 'text', text: `檔名：${book.title}\n\n請整理這本書。` },
      ]
    : bookToPrompt(book)
  return {
    model,
    system,
    messages: [{ role: 'user' as const, content }],
  }
}

export interface Estimate {
  inputTokens: number
  tooLong: boolean
  usdLow: number
  usdHigh: number
}

export async function estimate(passcode: string, book: Book, model: ModelId, system: string): Promise<Estimate> {
  const { input_tokens } = await client(passcode).messages.countTokens(request(book, model, system))
  return {
    inputTokens: input_tokens,
    tooLong: input_tokens > CONTEXT_LIMIT - MAX_OUTPUT,
    // Output (with thinking) for a digest is usually 8k–30k tokens.
    usdLow: costOf(model, input_tokens, 8_000),
    usdHigh: costOf(model, input_tokens, 30_000),
  }
}

export interface RunResult {
  digest: Digest
  inputTokens: number
  outputTokens: number
  model: string
}

export async function summarize(
  passcode: string,
  book: Book,
  model: ModelId,
  system: string,
  onProgress: (chars: number) => void,
  signal?: AbortSignal,
): Promise<RunResult> {
  const stream = client(passcode).beta.messages.stream(
    {
      ...request(book, model, system),
      max_tokens: MAX_OUTPUT,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    },
    { signal },
  )
  let chars = 0
  stream.on('text', (t) => {
    chars += t.length
    onProgress(chars)
  })
  const msg = await stream.finalMessage()

  if (msg.stop_reason === 'refusal') {
    throw new Error('Claude 拒絕處理這本書的內容。')
  }
  if (msg.stop_reason === 'max_tokens') {
    throw new Error('輸出超過長度上限，摘要被截斷了。')
  }
  const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  let digest: Digest
  try {
    digest = JSON.parse(text) as Digest
  } catch {
    throw new Error('回傳的內容不是有效的 JSON。')
  }
  return {
    digest,
    inputTokens: msg.usage.input_tokens,
    outputTokens: msg.usage.output_tokens,
    model: msg.model,
  }
}

export function explainError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return '密碼錯誤，請到「設定」重新輸入。'
  if (e instanceof Anthropic.PermissionDeniedError) return 'API key 沒有權限使用這個模型。'
  if (e instanceof Anthropic.PaymentRequiredError) return 'API 帳戶餘額不足，請到 Anthropic Console 儲值。'
  if (e instanceof Anthropic.OverloadedError) return 'Anthropic 目前忙碌，請稍後再試。'
  if (e instanceof Anthropic.RateLimitError) return '請求太頻繁，或密碼錯太多次被暫時鎖住，稍後再試。'
  if (e instanceof Anthropic.BadRequestError) return `請求被拒絕：${e.message}`
  if (e instanceof Anthropic.APIUserAbortError) return '已取消。'
  if (e instanceof Anthropic.APIConnectionError) return '連不上 Anthropic，請檢查網路。'
  if (e instanceof Anthropic.APIError) return `API 錯誤（${e.status}）：${e.message}`
  return e instanceof Error ? e.message : String(e)
}
