// Minimal EPUB reader: unzip with fflate (works on old e-reader WebViews), read the
// OPF spine in order, and turn each XHTML file into plain text.

import { inflateSync } from 'fflate'

export interface Chapter {
  title: string
  text: string
}

export interface Book {
  title: string
  author: string
  chapters: Chapter[]
  /** PDFs go to Claude as a document instead of extracted chapters. */
  pdfBase64?: string
}

type ZipEntry = { name: string; method: number; compSize: number; offset: number }

function readEntries(buf: ArrayBuffer): Map<string, ZipEntry> {
  const v = new DataView(buf)
  // End of central directory record: scan back from the end.
  let eocd = -1
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB（ZIP）檔案')
  const count = v.getUint16(eocd + 10, true)
  let p = v.getUint32(eocd + 16, true)
  const dec = new TextDecoder()
  const out = new Map<string, ZipEntry>()
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break
    const method = v.getUint16(p + 10, true)
    const compSize = v.getUint32(p + 20, true)
    const nameLen = v.getUint16(p + 28, true)
    const extraLen = v.getUint16(p + 30, true)
    const commentLen = v.getUint16(p + 32, true)
    const offset = v.getUint32(p + 42, true)
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen))
    out.set(name, { name, method, compSize, offset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

async function readFile(buf: ArrayBuffer, e: ZipEntry): Promise<string> {
  const v = new DataView(buf)
  const nameLen = v.getUint16(e.offset + 26, true)
  const extraLen = v.getUint16(e.offset + 28, true)
  const start = e.offset + 30 + nameLen + extraLen
  const raw = new Uint8Array(buf, start, e.compSize)
  if (e.method === 0) return new TextDecoder().decode(raw)
  if (e.method !== 8) throw new Error(`不支援的壓縮格式：${e.name}`)
  return new TextDecoder().decode(inflateSync(raw))
}

// File.arrayBuffer() needs Chrome 76+; FileReader works everywhere.
function readAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(r.result as ArrayBuffer)
    r.onerror = () => rej(r.error)
    r.readAsArrayBuffer(file)
  })
}

function resolve(base: string, href: string): string {
  const parts = (base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '') + decodeURIComponent(href.split('#')[0])
  const stack: string[] = []
  for (const seg of parts.split('/')) {
    if (seg === '..') stack.pop()
    else if (seg && seg !== '.') stack.push(seg)
  }
  return stack.join('/')
}

function htmlToText(doc: Document): string {
  doc.querySelectorAll('script,style,nav[epub\\:type="toc"]').forEach((n) => n.remove())
  const blocks = doc.body?.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,div') ?? []
  const lines: string[] = []
  blocks.forEach((b) => {
    // Only take leaf-ish blocks so nested divs don't duplicate text.
    if (b.querySelector('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,div')) return
    const t = (b.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (t) lines.push(t)
  })
  if (lines.length === 0) return (doc.body?.textContent ?? '').replace(/\s+/g, ' ').trim()
  return lines.join('\n')
}

export async function parseEpub(file: File): Promise<Book> {
  const buf = await readAsArrayBuffer(file)
  const entries = readEntries(buf)
  const get = async (path: string) => {
    const e = entries.get(path)
    if (!e) throw new Error(`EPUB 缺少檔案：${path}`)
    return readFile(buf, e)
  }
  const parser = new DOMParser()

  const container = parser.parseFromString(await get('META-INF/container.xml'), 'application/xml')
  const opfPath = container.querySelector('rootfile')?.getAttribute('full-path')
  if (!opfPath) throw new Error('找不到 EPUB 的 OPF 檔')
  const opf = parser.parseFromString(await get(opfPath), 'application/xml')

  const meta = (tag: string) => opf.getElementsByTagNameNS('*', tag)[0]?.textContent?.trim() ?? ''
  const title = meta('title') || file.name.replace(/\.epub$/i, '')
  const author = meta('creator')

  const manifest = new Map<string, { href: string; type: string; props: string }>()
  opf.querySelectorAll('manifest > item').forEach((it) => {
    manifest.set(it.getAttribute('id') ?? '', {
      href: it.getAttribute('href') ?? '',
      type: it.getAttribute('media-type') ?? '',
      props: it.getAttribute('properties') ?? '',
    })
  })

  // Chapter titles from the table of contents (EPUB3 nav or EPUB2 NCX), keyed by file path.
  const tocTitles = new Map<string, string>()
  try {
    const navItem = [...manifest.values()].find((m) => m.props.split(' ').includes('nav'))
    const ncxId = opf.querySelector('spine')?.getAttribute('toc')
    if (navItem) {
      const navPath = resolve(opfPath, navItem.href)
      const nav = parser.parseFromString(await get(navPath), 'application/xhtml+xml')
      nav.querySelectorAll('nav a[href]').forEach((a) => {
        const p = resolve(navPath, a.getAttribute('href') ?? '')
        if (!tocTitles.has(p)) tocTitles.set(p, (a.textContent ?? '').trim())
      })
    } else if (ncxId && manifest.get(ncxId)) {
      const ncxPath = resolve(opfPath, manifest.get(ncxId)!.href)
      const ncx = parser.parseFromString(await get(ncxPath), 'application/xml')
      ncx.querySelectorAll('navPoint').forEach((np) => {
        const src = np.querySelector('content')?.getAttribute('src') ?? ''
        const label = np.querySelector('navLabel text')?.textContent?.trim() ?? ''
        const p = resolve(ncxPath, src)
        if (!tocTitles.has(p)) tocTitles.set(p, label)
      })
    }
  } catch {
    // TOC is optional; fall back to headings.
  }

  const chapters: Chapter[] = []
  for (const ref of opf.querySelectorAll('spine > itemref')) {
    const item = manifest.get(ref.getAttribute('idref') ?? '')
    if (!item || !/html/.test(item.type)) continue
    const path = resolve(opfPath, item.href)
    let html: string
    try { html = await get(path) } catch { continue }
    let doc = parser.parseFromString(html, 'application/xhtml+xml')
    if (doc.querySelector('parsererror')) doc = parser.parseFromString(html, 'text/html')
    const text = htmlToText(doc)
    if (text.length < 40) continue // cover pages, blank separators
    const heading = doc.querySelector('h1,h2,h3')?.textContent?.replace(/\s+/g, ' ').trim()
    chapters.push({ title: tocTitles.get(path) || heading || `第 ${chapters.length + 1} 段`, text })
  }
  if (chapters.length === 0) throw new Error('這本 EPUB 裡讀不到文字內容（可能是純圖片或有 DRM）')
  return { title, author, chapters }
}
