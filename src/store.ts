import type { Digest } from './claude'

export interface SavedBook {
  id: string
  fileName: string
  createdAt: number
  model: string
  inputTokens: number
  outputTokens: number
  digest: Digest
}

const KEY_STORAGE = 'book-digest.passcode'

export const passcode = {
  get: () => localStorage.getItem(KEY_STORAGE) ?? '',
  set: (k: string) => localStorage.setItem(KEY_STORAGE, k.trim()),
  clear: () => localStorage.removeItem(KEY_STORAGE),
}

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

export const books = {
  all: async () => (await tx<SavedBook[]>('readonly', (s) => s.getAll())).sort((a, b) => b.createdAt - a.createdAt),
  get: (id: string) => tx<SavedBook | undefined>('readonly', (s) => s.get(id)),
  put: (b: SavedBook) => tx('readwrite', (s) => s.put(b)),
  remove: (id: string) => tx('readwrite', (s) => s.delete(id)),
}
