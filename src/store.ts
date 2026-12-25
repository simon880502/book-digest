import type { Digest } from './claude'

export interface SavedBook {
  id: string
  fileName: string
  createdAt: number
  model: string
  inputTokens: number
  outputTokens: number
  digest: Digest
  /** what the summary actually cost, in USD */
  costUsd?: number
  /** true once this copy is known to be in the cloud bookshelf */
  synced?: boolean
  /** when the upload succeeded; KV lists can lag ~1 minute behind writes */
  syncedAt?: number
  /** named account that added the book (set by the server); missing = main */
  owner?: string
  /** named accounts the main account gave this book to (they can only read it) */
  viewers?: string[]
  /** which bookshelf (passcode account) this local copy belongs to; missing = main */
  account?: string
}

export interface ShelfItem {
  id: string
  createdAt: number
  title: string
  author: string
  one_liner: string
  costUsd?: number
  model?: string
}

const KEY_STORAGE = 'book-digest.passcode'

export const passcode = {
  get: () => localStorage.getItem(KEY_STORAGE) ?? '',
  set: (k: string) => localStorage.setItem(KEY_STORAGE, k.trim()),
  clear: () => localStorage.removeItem(KEY_STORAGE),
}

// Which bookshelf the saved passcode opens. The server says so on every bookshelf
// response (x-account); local copies are tagged so two accounts on one device stay apart.
const ACCOUNT_STORAGE = 'book-digest.account'
export const account = {
  get: () => localStorage.getItem(ACCOUNT_STORAGE) || 'main',
  set: (a: string) => localStorage.setItem(ACCOUNT_STORAGE, a || 'main'),
}
const isMine = (b: SavedBook | undefined) => !!b && (b.account || 'main') === account.get()

function db(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('book-digest', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('books', { keyPath: 'id' })
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db()
  return new Promise((res, rej) => {
    const req = fn(d.transaction('books', mode).objectStore('books'))
    req.onsuccess = () => res(req.result)
    req.onerror = () => rej(req.error)
  })
}

const local = {
  all: async () => (await tx<SavedBook[]>('readonly', (s) => s.getAll())).filter(isMine),
  get: async (id: string) => {
    const b = await tx<SavedBook | undefined>('readonly', (s) => s.get(id))
    return isMine(b) ? b : undefined
  },
  put: (b: SavedBook) => tx('readwrite', (s) => s.put({ ...b, account: b.account || account.get() })),
  remove: (id: string) => tx('readwrite', (s) => s.delete(id)),
}

// Cloud bookshelf behind the same passcode (functions/api/[[path]].ts).
async function cloud(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { 'x-app-passcode': passcode.get() }
  if (init.body) headers['content-type'] = 'application/json'
  const r = await fetch(`/api/books${path}`, { ...init, headers, cache: 'no-store' })
  const acct = r.headers.get('x-account')
  if (acct) account.set(acct)
  if (!r.ok && r.status !== 404) throw new Error(`雲端書櫃錯誤（${r.status}）`)
  return r
}

const toItem = (b: SavedBook): ShelfItem => ({
  id: b.id,
  createdAt: b.createdAt,
  title: b.digest.title,
  author: b.digest.author,
  one_liner: b.digest.one_liner,
  costUsd: b.costUsd,
  model: b.model,
})

async function upload(b: SavedBook): Promise<void> {
  const { synced: _s, syncedAt: _t, account: _a, ...data } = b
  await cloud(`/${b.id}`, { method: 'PUT', body: JSON.stringify(data) })
  await local.put({ ...b, synced: true, syncedAt: Date.now() })
}

export const books = {
  /** Merge the cloud list with this device: upload books not synced yet, drop ones deleted elsewhere. */
  async shelf(): Promise<{ items: ShelfItem[]; offline: boolean }> {
    let remote: ShelfItem[]
    try {
      remote = await (await cloud('')).json() // also refreshes which account this is
    } catch {
      const mine = await local.all()
      return { items: mine.map(toItem).sort((a, b) => b.createdAt - a.createdAt), offline: true }
    }
    const mine = await local.all()
    const remoteIds = new Set(remote.map((r) => r.id))
    const items = remote.slice()
    for (const b of mine) {
      if (remoteIds.has(b.id)) continue
      if (b.synced) {
        // Missing from a list that should have it: deleted on another device.
        // Right after an upload the list may simply not show it yet, so keep it a while.
        if (Date.now() - (b.syncedAt ?? 0) > 5 * 60_000) {
          await local.remove(b.id)
          continue
        }
        items.push(toItem(b))
        continue
      }
      items.push(toItem(b))
      upload(b).catch(() => {}) // retried next time the shelf loads
    }
    return { items: items.sort((a, b) => b.createdAt - a.createdAt), offline: false }
  },

  async get(id: string): Promise<SavedBook | undefined> {
    const b = await local.get(id)
    if (b) return b
    const r = await cloud(`/${id}`)
    if (!r.ok) return undefined
    const fetched: SavedBook = { ...(await r.json()), synced: true }
    await local.put(fetched)
    return fetched
  },

  /** Saves on this device first, then uploads; returns false if the upload has to wait. */
  async put(b: SavedBook): Promise<boolean> {
    await local.put({ ...b, synced: false })
    try {
      await upload(b)
      return true
    } catch {
      return false
    }
  },

  async remove(id: string): Promise<void> {
    await cloud(`/${id}`, { method: 'DELETE' })
    await local.remove(id)
  },
}

/** Public read-only link for one book. */
export const shareLink = {
  async get(id: string): Promise<string | null> {
    return (await (await cloud(`/${id}/share`)).json()).url ?? null
  },
  async create(id: string): Promise<string> {
    const r = await cloud(`/${id}/share`, { method: 'POST' })
    if (r.status === 404) throw new Error('這本書還沒同步到雲端，請連上網路後到書櫃按「立即同步」再試。')
    return (await r.json()).url
  },
  async remove(id: string): Promise<void> {
    await cloud(`/${id}/share`, { method: 'DELETE' })
  },
}

/** Main account only: which named accounts exist, and giving a book to some of them. */
export const giveTo = {
  async accounts(): Promise<string[]> {
    const r = await fetch('/api/accounts', { headers: { 'x-app-passcode': passcode.get() }, cache: 'no-store' })
    if (!r.ok) return []
    return ((await r.json()).accounts ?? []) as string[]
  },
  async set(b: SavedBook, viewers: string[]): Promise<void> {
    const r = await cloud(`/${b.id}/viewers`, { method: 'PUT', body: JSON.stringify({ viewers }) })
    if (r.status === 404) throw new Error('這本書還沒同步到雲端，請先到書櫃按「立即同步」。')
    await local.put({ ...b, viewers: viewers.length ? viewers : undefined })
  },
}

/** The system prompt, shared by every device in the cloud; null means the built-in default. */
export const promptSetting = {
  async get(): Promise<string | null> {
    const r = await fetch('/api/settings/prompt', { headers: { 'x-app-passcode': passcode.get() }, cache: 'no-store' })
    if (!r.ok) throw new Error(`讀取 prompt 失敗（${r.status}）`)
    return (await r.json()).prompt ?? null
  },
  async set(prompt: string): Promise<void> {
    const r = await fetch('/api/settings/prompt', {
      method: 'PUT',
      headers: { 'x-app-passcode': passcode.get(), 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    })
    if (!r.ok) throw new Error(`儲存失敗（${r.status}）`)
  },
  async reset(): Promise<void> {
    const r = await fetch('/api/settings/prompt', { method: 'DELETE', headers: { 'x-app-passcode': passcode.get() } })
    if (!r.ok) throw new Error(`恢復失敗（${r.status}）`)
  },
}
