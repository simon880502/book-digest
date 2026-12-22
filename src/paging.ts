// Page-turn mode for e-ink readers: instead of scrolling (which makes e-paper
// redraw constantly), jump one screen at a time. Tap the right side or press a
// page/volume key for the next screen, the left side for the previous one.
// A bar at the bottom has 上一頁 / 最上面 / 下一頁 buttons and the page number.
// The choice is stored per device.

const KEY = 'book-digest.paging'

export const pagingSetting = {
  get: () => localStorage.getItem(KEY) === 'on',
  set: (on: boolean) => {
    localStorage.setItem(KEY, on ? 'on' : 'off')
    apply()
  },
}

const NEXT_KEYS = ['PageDown', 'ArrowDown', 'ArrowRight', ' ', 'AudioVolumeDown', 'VolumeDown']
const PREV_KEYS = ['PageUp', 'ArrowUp', 'ArrowLeft', 'AudioVolumeUp', 'VolumeUp']

let indicator: HTMLElement | null = null

/** One page = the visible area below the sticky header, keeping two lines of overlap for context. */
function step(): number {
  const header = document.querySelector('.bar') as HTMLElement | null
  const pageBar = document.querySelector('.page-bar') as HTMLElement | null
  const headerH = (header ? header.offsetHeight : 0) + (pageBar ? pageBar.offsetHeight : 0)
  const line = parseFloat(getComputedStyle(document.documentElement).lineHeight) || 32
  return Math.max(200, window.innerHeight - headerH - line * 2)
}

function maxScroll(): number {
  return Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
}

function updateIndicator() {
  if (!indicator) return
  const s = step()
  const total = Math.max(1, Math.ceil(maxScroll() / s) + 1)
  const atEnd = window.scrollY >= maxScroll() - 2
  const page = atEnd ? total : Math.min(total, Math.floor(window.scrollY / s + 0.5) + 1)
  indicator.textContent = `${page} / ${total}`
}

function turn(dir: 1 | -1) {
  window.scrollTo(0, Math.min(maxScroll(), Math.max(0, window.scrollY + dir * step())))
  updateIndicator()
}

function toTop() {
  window.scrollTo(0, 0)
  updateIndicator()
}

const INTERACTIVE = 'a, button, input, textarea, select, label, summary, details > *:not(summary) a'

function onClick(e: MouseEvent) {
  if (!pagingSetting.get()) return
  const target = e.target as Element | null
  if (target?.closest(INTERACTIVE) || target?.closest('.page-bar')) return
  if (window.getSelection()?.toString()) return
  const x = e.clientX / window.innerWidth
  if (x > 0.6) turn(1)
  else if (x < 0.4) turn(-1)
}

function onKey(e: KeyboardEvent) {
  if (!pagingSetting.get()) return
  const t = e.target
  if (t instanceof Element && t.closest('input, textarea, select')) return
  if (e.key === 'Home') {
    e.preventDefault()
    toTop()
  } else if (NEXT_KEYS.includes(e.key)) {
    e.preventDefault()
    turn(1)
  } else if (PREV_KEYS.includes(e.key)) {
    e.preventDefault()
    turn(-1)
  }
}

function apply() {
  const on = pagingSetting.get()
  document.documentElement.classList.toggle('paging', on)
  const existing = document.querySelector('.page-bar')
  if (on && !existing) {
    const bar = document.createElement('div')
    bar.className = 'page-bar'
    bar.innerHTML = `<button type="button" data-p="prev">▲ 上一頁</button>
      <button type="button" data-p="top">⌂ 最上面</button>
      <span class="page-no"></span>
      <button type="button" data-p="next">下一頁 ▼</button>`
    bar.addEventListener('click', (e) => {
      const b = (e.target as Element).closest('button')
      if (!b) return
      if (b.dataset.p === 'prev') turn(-1)
      else if (b.dataset.p === 'next') turn(1)
      else toTop()
    })
    document.body.appendChild(bar)
    indicator = bar.querySelector('.page-no')
  } else if (!on && existing) {
    existing.remove()
    indicator = null
  }
  updateIndicator()
}

export function initPaging() {
  document.addEventListener('click', onClick)
  document.addEventListener('keydown', onKey)
  window.addEventListener('scroll', updateIndicator)
  window.addEventListener('resize', updateIndicator)
  // Page content changes on every route; recount pages after it settles.
  new MutationObserver(() => updateIndicator()).observe(document.getElementById('app')!, { childList: true, subtree: true })
  apply()
}

// ---------- Font size, per device ----------
const FONT_KEY = 'book-digest.font'
export const FONT_SIZES = [
  { id: 'small', label: '小', px: 16 },
  { id: 'medium', label: '中', px: 19 },
  { id: 'large', label: '大', px: 23 },
] as const
export type FontSize = (typeof FONT_SIZES)[number]['id']

export const fontSetting = {
  get: (): FontSize => {
    const v = localStorage.getItem(FONT_KEY)
    return FONT_SIZES.some((f) => f.id === v) ? (v as FontSize) : 'medium'
  },
  set: (f: FontSize) => {
    localStorage.setItem(FONT_KEY, f)
    applyFont()
  },
}

export function applyFont() {
  const f = FONT_SIZES.find((x) => x.id === fontSetting.get())!
  document.documentElement.style.fontSize = `${f.px}px`
  updateIndicator()
}
