// TXT and PDF support, plus one entry point that picks the parser by file type.
import { parseEpub, type Book, type Chapter } from './epub'

// The Claude API takes at most 32 MB per request; base64 grows a file by a third.
export const MAX_PDF_BYTES = 22 * 1024 * 1024

function read(file: File, as: 'buffer' | 'dataurl'): Promise<string | ArrayBuffer> {
  // FileReader rather than File.arrayBuffer()/text(): those need newer browsers than e-readers ship.
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(r.result as string | ArrayBuffer)
    r.onerror = () => rej(r.error)
    if (as === 'buffer') r.readAsArrayBuffer(file)
    else r.readAsDataURL(file)
  })
}

const baseName = (file: File) => file.name.replace(/\.[^.]+$/, '')

/** Chinese TXT books are often Big5 or GB18030 rather than UTF-8; pick the decoding with the fewest broken characters. */
function decodeText(buf: ArrayBuffer): string {
  const bad = (s: string) => (s.match(/�/g) ?? []).length
  let best = new TextDecoder('utf-8').decode(buf)
  if (bad(best) === 0) return best
  for (const enc of ['big5', 'gb18030', 'utf-16le']) {
    try {
      const t = new TextDecoder(enc).decode(buf)
      if (bad(t) < bad(best)) best = t
    } catch {
      // encoding not supported by this browser
    }
  }
  return best
}

// Lines that start a chapter: 第十二章 / 第3回 / 卷一 / Chapter 4 / PART TWO …
const HEADING =
  /^\s*(第[0-9０-９零〇一二三四五六七八九十百千兩]+[章回節卷部篇集]|卷[0-9零〇一二三四五六七八九十百千]+|(chapter|part|book)\s+[0-9ivxlcdm]+\b|(chapter|part)\s+[a-z]+\b|序章|序言|楔子|前言|後記|尾聲|終章)/i

function splitChapters(text: string): Chapter[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const chapters: Chapter[] = []
  let title = ''
  let body: string[] = []
  const flush = () => {
    const t = body.join('\n').trim()
    if (t) chapters.push({ title: title || (chapters.length ? `第 ${chapters.length + 1} 段` : "開頭"), text: t })
    body = []
  }
  for (const line of lines) {
    if (line.trim().length <= 40 && HEADING.test(line)) {
      flush()
      title = line.trim()
    } else {
      body.push(line)
    }
  }
  flush()
  if (chapters.length >= 2) return chapters

  // No usable headings: cut into ~8,000-character parts on paragraph breaks.
  const out: Chapter[] = []
  let buf = ''
  for (const para of text.split(/\n\s*\n/)) {
    if (buf.length + para.length > 8000 && buf) {
      out.push({ title: `第 ${out.length + 1} 段`, text: buf.trim() })
      buf = ''
    }
    buf += para + '\n\n'
  }
  if (buf.trim()) out.push({ title: `第 ${out.length + 1} 段`, text: buf.trim() })
  return out
}

async function parseTxt(file: File): Promise<Book> {
  const text = decodeText((await read(file, 'buffer')) as ArrayBuffer)
  const chapters = splitChapters(text)
  if (chapters.length === 0) throw new Error('這個 TXT 檔裡讀不到文字內容')
  return { title: baseName(file), author: '', chapters }
}

async function parsePdf(file: File): Promise<Book> {
  if (file.size > MAX_PDF_BYTES) {
    throw new Error(`PDF 太大（${(file.size / 1024 / 1024).toFixed(1)} MB），上限約 22 MB。`)
  }
  const dataUrl = (await read(file, 'dataurl')) as string
  return { title: baseName(file), author: '', chapters: [], pdfBase64: dataUrl.slice(dataUrl.indexOf(',') + 1) }
}

export type Format = 'epub' | 'txt' | 'pdf'

export function formatOf(file: File): Format | null {
  const ext = file.name.toLowerCase().split('.').pop()
  if (ext === 'epub' || file.type === 'application/epub+zip') return 'epub'
  if (ext === 'txt' || file.type === 'text/plain') return 'txt'
  if (ext === 'pdf' || file.type === 'application/pdf') return 'pdf'
  return null
}

export async function parseBook(file: File): Promise<Book> {
  const f = formatOf(file)
  if (f === 'epub') return parseEpub(file)
  if (f === 'txt') return parseTxt(file)
  if (f === 'pdf') return parsePdf(file)
  throw new Error('只支援 EPUB、TXT、PDF 檔')
}
