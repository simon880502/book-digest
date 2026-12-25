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
  // APP_PASSCODE holds comma-separated entries. A bare code opens the main bookshelf;
  // "name:code" opens a separate bookshelf called name (letters and digits only).
  const entries = env.APP_PASSCODE.split(',').map(parseEntry).filter((e): e is Entry => !!e)
  const matches = await Promise.all(entries.map((e) => sameSecret(passcode, e.code)))
  const hit = entries.find((_, i) => matches[i])
  if (!hit) {
    await Promise.all([
      env.GUARD.put(ipKey, String(Number(ipFails) + 1), { expirationTtl: 3600 }),
      env.GUARD.put(dayKey, String(Number(dayFails) + 1), { expirationTtl: 2 * 86400 }),
    ])
    return json(401, '密碼錯誤')
  }

  const path = (params.path ?? []).join('/')
  const acct = hit.account
  const tag = (r: Response) => {
    r.headers.set('x-account', acct || MAIN)
    return r
  }
  if (path === 'check') return tag(ok({ account: acct || MAIN }))
  if (path === 'accounts') {
    // Only the main account may see which named accounts exist (to give them books).
    if (acct) return json(403, '只有管理員可以看')
    return tag(ok({ accounts: [...new Set(entries.map((e) => e.account).filter(Boolean))] }))
  }
  if (path === 'books' || path.startsWith('books/')) return tag(await books(request, env, acct, path.slice(6)))
  if (path === 'settings/prompt') return tag(await promptSetting(request, env, acct))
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

// ---------- Accounts ----------
// Bare codes are the main account: they see every book. A "name:code" account sees and
// changes only the books it added itself; its books still show up for the main account.
// All books live under book:<id>; a book added by account x carries owner "x" (in the
// stored JSON and in the list metadata). Each named account has its own prompt.

interface Entry { account: string; code: string }
const MAIN = 'main'
const ACCOUNT = /^[a-z0-9]{1,20}$/

function parseEntry(raw: string): Entry | null {
  const s = raw.trim()
  if (!s) return null
  const i = s.indexOf(':')
  if (i < 0) return { account: '', code: s }
  const account = s.slice(0, i).trim().toLowerCase()
  const code = s.slice(i + 1).trim()
  if (!ACCOUNT.test(account) || account === MAIN || !code) return null
  return { account, code }
}

const ns = (acct: string) => (acct ? `acct:${acct}:` : '')

// ---------- Cloud bookshelf: digests stored in KV under book:<id> ----------
// List metadata is kept on each key so the shelf loads with one list call
// (KV caps metadata at 1024 bytes, so the text fields are trimmed).

const ID = /^[a-z0-9-]{6,40}$/
const MAX_BOOK_BYTES = 2_000_000

const ok = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const ownerOf = (raw: string | null): string => {
  if (!raw) return ''
  try { return String((JSON.parse(raw) as { owner?: unknown }).owner ?? '') } catch { return '' }
}

const viewersOf = (raw: string | null): string[] => {
  if (!raw) return []
  try {
    const v = (JSON.parse(raw) as { viewers?: unknown }).viewers
    return Array.isArray(v) ? v.map(String) : []
  } catch { return [] }
}

/** May this account change (or delete, or share) the stored book? Main may touch every book. */
const mayTouch = (acct: string, raw: string | null) => !acct || ownerOf(raw) === acct
/** May it read the book? Also true when the main account gave the book to it. */
const mayRead = (acct: string, raw: string | null) => mayTouch(acct, raw) || viewersOf(raw).includes(acct)

async function books(request: Request, env: Env, acct: string, rest: string): Promise<Response> {
  const [id, sub] = rest.split('/')
  if (sub === 'viewers' && ID.test(id)) return setViewers(request, env, acct, id)
  if (sub === 'share' && ID.test(id)) {
    if (!mayTouch(acct, await env.GUARD.get(`book:${id}`))) return json(404, '找不到這本書')
    return share(request, env, id)
  }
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
        const viewers = Array.isArray(meta.viewers) ? (meta.viewers as string[]) : []
        if (acct && meta.owner !== acct && !viewers.includes(acct)) continue
        items.push({ id: k.name.slice(5), ...meta })
      }
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
    return ok(items)
  }
  if (!ID.test(id)) return json(400, '書的編號格式不對')
  const key = `book:${id}`
  const existing = await env.GUARD.get(key)

  if (request.method === 'GET') {
    return existing && mayRead(acct, existing)
      ? new Response(existing, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
      : json(404, '找不到這本書')
  }
  if (request.method === 'DELETE') {
    if (existing && !mayTouch(acct, existing)) return json(404, '找不到這本書')
    await Promise.all([env.GUARD.delete(key), unshare(env, id)])
    return ok({ deleted: id })
  }
  if (request.method === 'PUT') {
    const text = await request.text()
    if (text.length > MAX_BOOK_BYTES) return json(413, '書摘太大')
    let b: { id?: string; owner?: string; viewers?: string[]; createdAt?: number; costUsd?: number; model?: string; digest?: { title?: string; author?: string; one_liner?: string } }
    try { b = JSON.parse(text) } catch { return json(400, '不是有效的 JSON') }
    if (b.id !== id || !b.digest) return json(400, '書摘資料不完整')
    if (existing && !mayTouch(acct, existing)) return json(409, '這個編號已經有別的書')
    // A named account always owns what it saves; main keeps whatever owner the book already had.
    const owner = acct || ownerOf(existing) || undefined
    b.owner = owner
    // Who else may read it is the main account's call; keep what is stored.
    const viewers = viewersOf(existing)
    b.viewers = viewers.length ? viewers : undefined
    await env.GUARD.put(key, JSON.stringify(b), {
      metadata: {
        owner,
        viewers: b.viewers,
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

// ---------- Giving a book to named accounts (main account only): read-only for them ----------
async function setViewers(request: Request, env: Env, acct: string, id: string): Promise<Response> {
  if (acct) return json(403, '只有管理員可以把書給別的帳號')
  if (request.method !== 'PUT') return json(405, '不支援的方法')
  const key = `book:${id}`
  const raw = await env.GUARD.get(key)
  if (!raw) return json(404, '找不到這本書（可能還沒同步到雲端）')
  let body: { viewers?: unknown }
  try { body = await request.json() } catch { return json(400, '不是有效的 JSON') }
  const known = new Set(
    env.APP_PASSCODE.split(',').map(parseEntry).filter((e): e is Entry => !!e).map((e) => e.account).filter(Boolean),
  )
  const viewers = Array.isArray(body.viewers) ? [...new Set(body.viewers.map(String))].filter((v) => known.has(v)) : []
  const b = JSON.parse(raw) as Record<string, unknown> & { digest: { title?: string; author?: string; one_liner?: string } }
  b.viewers = viewers.length ? viewers : undefined
  await env.GUARD.put(key, JSON.stringify(b), {
    metadata: {
      owner: b.owner,
      viewers: b.viewers,
      createdAt: b.createdAt ?? 0,
      costUsd: typeof b.costUsd === 'number' ? b.costUsd : undefined,
      model: String(b.model ?? '').slice(0, 40),
      title: String(b.digest?.title ?? '').slice(0, 80),
      author: String(b.digest?.author ?? '').slice(0, 40),
      one_liner: String(b.digest?.one_liner ?? '').slice(0, 120),
    },
  })
  return ok({ viewers })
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
  const forKey = `sharefor:${id}`
  const token = await env.GUARD.get(forKey)
  if (token) await Promise.all([env.GUARD.delete(`share:${token}`), env.GUARD.delete(forKey)])
}

async function share(request: Request, env: Env, id: string): Promise<Response> {
  const origin = new URL(request.url).origin
  const forKey = `sharefor:${id}`
  if (request.method === 'GET') {
    const token = await env.GUARD.get(forKey)
    return ok({ url: token ? `${origin}/s/${token}` : null })
  }
  if (request.method === 'POST') {
    if (!(await env.GUARD.get(`book:${id}`))) return json(404, '找不到這本書（可能還沒同步到雲端）')
    let token = await env.GUARD.get(forKey)
    if (!token) {
      token = newToken()
      await Promise.all([env.GUARD.put(`share:${token}`, id), env.GUARD.put(forKey, token)])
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

async function promptSetting(request: Request, env: Env, acct: string): Promise<Response> {
  const key = `${ns(acct)}settings:prompt`
  if (request.method === 'GET') return ok({ prompt: await env.GUARD.get(key) })
  if (request.method === 'DELETE') {
    await env.GUARD.delete(key)
    return ok({ prompt: null })
  }
  if (request.method === 'PUT') {
    let body: { prompt?: unknown }
    try { body = await request.json() } catch { return json(400, '不是有效的 JSON') }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    if (!prompt) return json(400, 'prompt 不能是空的')
    if (prompt.length > MAX_PROMPT_CHARS) return json(413, 'prompt 太長')
    await env.GUARD.put(key, prompt)
    return ok({ prompt })
  }
  return json(405, '不支援的方法')
}
