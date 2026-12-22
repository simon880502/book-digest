// Cloudflare Pages Function: a passcode-guarded proxy to the Anthropic API.
// The real API key lives only in the Pages secret ANTHROPIC_API_KEY; browsers send
// the passcode (secret APP_PASSCODE) in the x-app-passcode header instead.

interface KV {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>
  delete(key: string): Promise<void>
  list(opts: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string; metadata?: unknown }[]
    list_complete: boolean
    cursor?: string
  }>
}

interface Env {
  ANTHROPIC_API_KEY: string
  APP_PASSCODE: string
  GUARD: KV
}

// Failed-attempt limits. With a 6-digit code (1,000,000 options) and at most
// 100 wrong guesses a day across everyone, even with three valid codes a
// guesser would need years on average.
const PER_IP_PER_HOUR = 10
const GLOBAL_PER_DAY = 100

interface Ctx {
  request: Request
  env: Env
  params: { path?: string[] }
}

const ALLOWED = new Set(['v1/messages', 'v1/messages/count_tokens'])
const FORWARD_HEADERS = ['content-type', 'anthropic-version', 'anthropic-beta', 'accept']

const json = (status: number, message: string) =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })

async function sameSecret(a: string, b: string): Promise<boolean> {
  // Compare hashes so the check takes the same time whatever the input.
  const enc = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const x = new Uint8Array(ha)
  const y = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

export async function onRequest({ request, env, params }: Ctx): Promise<Response> {
  if (!env.ANTHROPIC_API_KEY || !env.APP_PASSCODE) return json(500, '伺服器尚未設定 API key 或密碼')

  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const ipKey = `fail:ip:${ip}`
  const dayKey = `fail:day:${new Date().toISOString().slice(0, 10)}`
  const [ipFails, dayFails] = await Promise.all([env.GUARD.get(ipKey), env.GUARD.get(dayKey)])
  if (Number(ipFails) >= PER_IP_PER_HOUR || Number(dayFails) >= GLOBAL_PER_DAY) {
    return json(429, '密碼錯誤太多次，已暫時鎖住，請稍後再試')
  }

  const passcode = request.headers.get('x-app-passcode') ?? ''
  // APP_PASSCODE may hold several codes separated by commas; all share one bookshelf.
  const codes = env.APP_PASSCODE.split(',').map((c) => c.trim()).filter(Boolean)
  const matches = await Promise.all(codes.map((c) => sameSecret(passcode, c)))
  if (!matches.some(Boolean)) {
    await Promise.all([
      env.GUARD.put(ipKey, String(Number(ipFails) + 1), { expirationTtl: 3600 }),
      env.GUARD.put(dayKey, String(Number(dayFails) + 1), { expirationTtl: 2 * 86400 }),
    ])
    return json(401, '密碼錯誤')
  }

  const path = (params.path ?? []).join('/')
  if (path === 'check') return json(200, 'ok')
  if (path === 'books' || path.startsWith('books/')) return books(request, env, path.slice(6))
  if (path === 'settings/prompt') return promptSetting(request, env)
  if (request.method !== 'POST' || !ALLOWED.has(path)) return json(404, '不支援的路徑')

  const headers = new Headers({ 'x-api-key': env.ANTHROPIC_API_KEY })
  for (const h of FORWARD_HEADERS) {
    const v = request.headers.get(h)
    if (v) headers.set(h, v)
  }
  const upstream = await fetch(`https://api.anthropic.com/${path}`, {
    method: 'POST',
    headers,
    body: request.body,
  })
  // Keep 401 meaning "wrong passcode" for the app; a bad server key is a server problem.
  if (upstream.status === 401) return json(502, '伺服器上的 Anthropic API key 無效，請重新設定 ANTHROPIC_API_KEY')
  // Stream the response straight back (needed for the streamed summary).
  const out = new Headers()
  for (const h of ['content-type', 'request-id', 'retry-after']) {
    const v = upstream.headers.get(h)
    if (v) out.set(h, v)
  }
  return new Response(upstream.body, { status: upstream.status, headers: out })
}

// ---------- Cloud bookshelf: digests stored in KV under book:<id> ----------
// List metadata is kept on each key so the shelf loads with one list call
// (KV caps metadata at 1024 bytes, so the text fields are trimmed).

const ID = /^[a-z0-9-]{6,40}$/
const MAX_BOOK_BYTES = 2_000_000

const ok = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

async function books(request: Request, env: Env, rest: string): Promise<Response> {
  const [id, sub] = rest.split('/')
  if (sub === 'share' && ID.test(id)) return share(request, env, id)
  if (sub !== undefined) return json(404, '不支援的路徑')
  if (!id) {
    if (request.method !== 'GET') return json(405, '不支援的方法')
    const items: unknown[] = []
    let cursor: string | undefined
    do {
      const page = await env.GUARD.list({ prefix: 'book:', cursor })
      for (const k of page.keys) {
        let meta = (k.metadata ?? {}) as Record<string, unknown>
        if (!meta.model) {
          // Saved before the model was kept in the list: read it once and store it alongside.
          const raw = await env.GUARD.get(k.name)
          if (raw) {
            const b = JSON.parse(raw) as { model?: string; createdAt?: number; digest?: { title?: string; author?: string; one_liner?: string } }
            meta = {
              ...meta,
              model: String(b.model ?? '').slice(0, 40),
              createdAt: meta.createdAt ?? b.createdAt ?? 0,
              title: meta.title ?? String(b.digest?.title ?? '').slice(0, 80),
              author: meta.author ?? String(b.digest?.author ?? '').slice(0, 40),
              one_liner: meta.one_liner ?? String(b.digest?.one_liner ?? '').slice(0, 120),
            }
            await env.GUARD.put(k.name, raw, { metadata: meta })
          }
        }
        items.push({ id: k.name.slice(5), ...meta })
      }
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
    return ok(items)
  }
  if (!ID.test(id)) return json(400, '書的編號格式不對')
  const key = `book:${id}`

  if (request.method === 'GET') {
    const v = await env.GUARD.get(key)
    return v ? new Response(v, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }) : json(404, '找不到這本書')
  }
  if (request.method === 'DELETE') {
    await Promise.all([env.GUARD.delete(key), unshare(env, id)])
    return ok({ deleted: id })
  }
  if (request.method === 'PUT') {
    const text = await request.text()
    if (text.length > MAX_BOOK_BYTES) return json(413, '書摘太大')
    let b: { id?: string; createdAt?: number; costUsd?: number; model?: string; digest?: { title?: string; author?: string; one_liner?: string } }
    try { b = JSON.parse(text) } catch { return json(400, '不是有效的 JSON') }
    if (b.id !== id || !b.digest) return json(400, '書摘資料不完整')
    await env.GUARD.put(key, text, {
      metadata: {
        createdAt: b.createdAt ?? 0,
        costUsd: typeof b.costUsd === 'number' ? b.costUsd : undefined,
        model: String(b.model ?? '').slice(0, 40),
        title: String(b.digest.title ?? '').slice(0, 80),
        author: String(b.digest.author ?? '').slice(0, 40),
        one_liner: String(b.digest.one_liner ?? '').slice(0, 120),
      },
    })
    return ok({ saved: id })
  }
  return json(405, '不支援的方法')
}

// ---------- Share links: share:<token> -> book id, sharefor:<id> -> token ----------
// The token is 10 random base62 characters (~60 bits), so a link can't be guessed; /s/<token> shows the
// book read-only without the passcode (functions/s/[token].ts).

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function newToken(): string {
  // 10 characters from 62 → about 8×10^17 possible links. Rejection sampling keeps it uniform.
  let out = ''
  while (out.length < 10) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && out.length < 10) out += ALPHABET[b % 62]
    }
  }
  return out
}

async function unshare(env: Env, id: string): Promise<void> {
  const token = await env.GUARD.get(`sharefor:${id}`)
  if (token) await Promise.all([env.GUARD.delete(`share:${token}`), env.GUARD.delete(`sharefor:${id}`)])
}

async function share(request: Request, env: Env, id: string): Promise<Response> {
  const origin = new URL(request.url).origin
  if (request.method === 'GET') {
    const token = await env.GUARD.get(`sharefor:${id}`)
    return ok({ url: token ? `${origin}/s/${token}` : null })
  }
  if (request.method === 'POST') {
    if (!(await env.GUARD.get(`book:${id}`))) return json(404, '找不到這本書（可能還沒同步到雲端）')
    let token = await env.GUARD.get(`sharefor:${id}`)
    if (!token) {
      token = newToken()
      await Promise.all([env.GUARD.put(`share:${token}`, id), env.GUARD.put(`sharefor:${id}`, token)])
    }
    return ok({ url: `${origin}/s/${token}` })
  }
  if (request.method === 'DELETE') {
    await unshare(env, id)
    return ok({ url: null })
  }
  return json(405, '不支援的方法')
}

// ---------- Editable system prompt (empty = use the one built into the app) ----------
const MAX_PROMPT_CHARS = 20_000

async function promptSetting(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') return ok({ prompt: await env.GUARD.get('settings:prompt') })
  if (request.method === 'DELETE') {
    await env.GUARD.delete('settings:prompt')
    return ok({ prompt: null })
  }
  if (request.method === 'PUT') {
    let body: { prompt?: unknown }
    try { body = await request.json() } catch { return json(400, '不是有效的 JSON') }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    if (!prompt) return json(400, 'prompt 不能是空的')
    if (prompt.length > MAX_PROMPT_CHARS) return json(413, 'prompt 太長')
    await env.GUARD.put('settings:prompt', prompt)
    return ok({ prompt })
  }
  return json(405, '不支援的方法')
}
