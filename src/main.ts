// AbortController arrived in Chrome 66; the Anthropic SDK needs it.
import 'abortcontroller-polyfill/dist/polyfill-patch-fetch'
import './style.css'
import type { Book } from './epub'
import { parseBook } from './formats'
import { estimate, summarize, explainError, checkPasscode, costOf, DEFAULT_SYSTEM, MODELS, preferredModel, modelLabel, type ModelId, type Digest } from './claude'
import { passcode, account, books, shareLink, promptSetting, giveTo, type SavedBook } from './store'
import { initPaging, pagingSetting, applyFont, fontSetting, FONT_SIZES, type FontSize } from './paging'

const app = document.getElementById('app')!

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const fmtDate = (t: number) => new Date(t).toLocaleDateString('zh-TW', { year: 'numeric', month: 'short', day: 'numeric' })

const usd = (n: number) => `US$${n.toFixed(n < 1 ? 3 : 2)}`

function nav(active: string) {
  const link = (href: string, label: string) =>
    `<a href="${href}" class="${active === href ? 'on' : ''}">${label}</a>`
  return `<header class="bar"><a class="brand" href="#/">書摘</a><nav>${link('#/', '書櫃')}${link('#/new', '新增')}${link('#/costs', '花費')}${link('#/settings', '設定')}</nav></header>`
}

// ---------- Library ----------
async function renderLibrary() {
  app.innerHTML = `${nav('#/')}<main><h1>我的書櫃</h1><p class="muted">同步中…</p></main>`
  const { items: list, offline } = passcode.get() ? await books.shelf() : { items: [], offline: true }
  if (location.hash && location.hash !== '#/') return // navigated away while loading
  app.innerHTML = `${nav('#/')}
  <main>
    <h1>我的書櫃</h1>
    <div id="jobs"></div>
    ${passcode.get() ? '<div class="row"><button class="btn ghost" id="sync">立即同步</button></div>' : ''}
    ${!passcode.get() ? '<p>先到「設定」輸入密碼，就能看到雲端書櫃。</p>' : offline ? '<p class="muted small">目前離線，只顯示這台裝置上的書。</p>' : ''}
    ${
      list.length === 0
        ? `<p class="muted">還沒有書。到「新增」上傳一本 EPUB、TXT 或 PDF，就會產生章節摘要和核心概念。</p>
           <p><a class="btn" href="#/new">上傳書</a></p>`
        : `<ul class="shelf">${list
            .map(
              (b) => `<li><a href="#/book/${b.id}">
                <strong>${esc(b.title)}${b.model ? ` <span class="badge">${esc(modelLabel(b.model))}</span>` : ''}</strong>
                <span class="muted">${esc(b.author)}${b.author ? ' · ' : ''}${fmtDate(b.createdAt)}</span>
                <span>${esc(b.one_liner)}</span></a></li>`,
            )
            .join('')}</ul>`
    }
  </main>`
  document.getElementById('sync')?.addEventListener('click', () => renderLibrary())
  refreshJobs()
}

// ---------- Costs ----------
async function renderCosts() {
  app.innerHTML = `${nav('#/costs')}<main><h1>花費</h1><p class="muted">計算中…</p></main>`
  if (!passcode.get()) {
    app.innerHTML = `${nav('#/costs')}<main><h1>花費</h1><p>先到「設定」輸入密碼。</p></main>`
    return
  }
  const { items, offline } = await books.shelf()
  // Books saved before cost tracking: work it out from their recorded token usage.
  const rows: { id: string; title: string; createdAt: number; model: string; cost: number | null }[] = []
  for (const it of items) {
    let cost = it.costUsd ?? null
    let model = it.model ?? ''
    if (cost === null) {
      try {
        const b = await books.get(it.id)
        if (b) {
          model = b.model
          cost = b.costUsd ?? costOf(b.model, b.inputTokens, b.outputTokens)
        }
      } catch {
        // offline and not on this device
      }
    }
    rows.push({ id: it.id, title: it.title, createdAt: it.createdAt, model, cost })
  }
  if (location.hash !== '#/costs') return

  const month = (t: number) => {
    const d = new Date(t)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }
  const thisMonth = month(Date.now())
  const byMonth = new Map<string, { n: number; cost: number }>()
  let total = 0
  for (const r of rows) {
    const m = month(r.createdAt)
    const e = byMonth.get(m) ?? { n: 0, cost: 0 }
    e.n++
    e.cost += r.cost ?? 0
    byMonth.set(m, e)
    total += r.cost ?? 0
  }
  const months = [...byMonth.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  const unknown = rows.filter((r) => r.cost === null).length

  app.innerHTML = `${nav('#/costs')}
  <main>
    <h1>花費</h1>
    ${offline ? '<p class="muted small">目前離線，只算這台裝置上的書。</p>' : ''}
    <div class="card">
      <p>本月（${thisMonth}）：<b>${usd(byMonth.get(thisMonth)?.cost ?? 0)}</b>，${byMonth.get(thisMonth)?.n ?? 0} 本</p>
      <p>全部：<b>${usd(total)}</b>，${rows.length} 本</p>
    </div>
    <h2>每月</h2>
    <table class="costs"><tr><th>月份</th><th>本數</th><th>花費</th></tr>
      ${months.map(([m, e]) => `<tr><td>${m}</td><td>${e.n}</td><td>${usd(e.cost)}</td></tr>`).join('')}
    </table>
    <h2>每本書</h2>
    <table class="costs"><tr><th>書</th><th>日期</th><th>花費</th></tr>
      ${rows
        .map(
          (r) => `<tr><td><a href="#/book/${r.id}">${esc(r.title)}</a><br><span class="muted small">${esc(r.model)}</span></td>
          <td>${fmtDate(r.createdAt)}</td><td>${r.cost === null ? '—' : usd(r.cost)}</td></tr>`,
        )
        .join('')}
    </table>
    <p class="muted small">依 Claude 回報的實際 token 用量計算（含思考），不含估算費用的呼叫，也不含中途取消或失敗的整理。${unknown ? `有 ${unknown} 本暫時算不出來（離線）。` : ''}</p>
  </main>`
}

// ---------- Settings ----------
function renderSettings() {
  const has = !!passcode.get()
  app.innerHTML = `${nav('#/settings')}
  <main>
    <h1>設定</h1>
    <form id="f" class="stack">
      <label>密碼（6 位數字）
        <input id="k" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="${has ? '已設定，可重新輸入' : '••••••'}">
      </label>
      <p class="muted small">只要在這台裝置輸入一次就會記住。API key 存在伺服器，不會出現在這台裝置上。${has ? `目前書櫃：${account.get() === 'main' ? '主書櫃' : esc(account.get())}。` : ''}</p>
      <div class="row"><button class="btn" type="submit">儲存</button>
      ${has ? '<button class="btn ghost" type="button" id="clr">登出</button>' : ''}</div>
      <p id="msg" class="small"></p>
    </form>
    <h2>閱讀方式（這台裝置）</h2>
    <p>字體大小：${FONT_SIZES.map((f) => `<label class="choice inline"><input type="radio" name="font" value="${f.id}" ${fontSetting.get() === f.id ? 'checked' : ''}> ${f.label}</label>`).join('')}</p>
    <label class="choice"><input type="checkbox" id="paging" ${pagingSetting.get() ? 'checked' : ''}> 翻頁模式（適合電子閱讀器）</label>
    <p class="muted small">開啟後一次跳一整個畫面：點螢幕右側或按翻頁鍵到下一頁、點左側回上一頁，右下角的小圓鈕可以回到最上面。只影響這台裝置。</p>
    <h2>預設模型</h2>
    <p>${MODELS.map((m) => `<label class="choice"><input type="radio" name="model" value="${m.id}" ${preferredModel.get() === m.id ? 'checked' : ''}> ${m.label}</label>`).join('')}</p>
    <p class="muted small">上傳時也可以針對單本改用另一個模型。</p>
    ${has ? `<h2>整理用的 prompt</h2>
    <p class="muted small">同一個書櫃的所有裝置共用。輸出的欄位（one_liner、overview、core_concepts、chapters、takeaways）是固定的，改寫時請保留對這些欄位的說明。改了只影響之後整理的書。</p>
    <textarea id="prompt" rows="16">載入中…</textarea>
    <div class="row"><button class="btn" type="button" id="psave">儲存 prompt</button><button class="btn ghost" type="button" id="preset">恢復預設</button></div>
    <p id="pmsg" class="small"></p>` : ''}
    <p class="muted small">版本：${__BUILD__}</p>
  </main>`
  const msg = document.getElementById('msg')!
  document.getElementById('f')!.addEventListener('submit', async (e) => {
    e.preventDefault()
    const v = (document.getElementById('k') as HTMLInputElement).value.trim()
    if (!/^\d{6}$/.test(v)) { msg.textContent = '請輸入 6 位數字。'; return }
    msg.textContent = '確認中…'
    const { result: r, account: acct } = await checkPasscode(v)
    if (r === 'ok') {
      passcode.set(v)
      account.set(acct ?? 'main')
      msg.textContent = `密碼正確，已記住。目前書櫃：${acct === 'main' ? '主書櫃' : acct}。`
    } else {
      msg.textContent =
        r === 'wrong' ? '密碼錯誤。' : r === 'locked' ? '錯誤太多次，已暫時鎖住，請一小時後再試。' : '連不上伺服器，請稍後再試。'
    }
  })
  document.getElementById('clr')?.addEventListener('click', () => {
    passcode.clear()
    localStorage.removeItem('book-digest.account')
    renderSettings()
  })
  const ta = document.getElementById('prompt') as HTMLTextAreaElement | null
  if (ta) {
    const pmsg = document.getElementById('pmsg')!
    let custom = false
    promptSetting
      .get()
      .then((p) => {
        custom = p !== null
        ta.value = p ?? DEFAULT_SYSTEM
        pmsg.textContent = custom ? '目前使用自訂 prompt。' : '目前使用預設 prompt。'
      })
      .catch(() => {
        ta.value = DEFAULT_SYSTEM
        pmsg.textContent = '連不上雲端，顯示的是預設 prompt。'
      })
    document.getElementById('psave')!.addEventListener('click', async () => {
      pmsg.textContent = '儲存中…'
      try {
        await promptSetting.set(ta.value)
        pmsg.textContent = '已儲存，之後整理的書會用這個 prompt。'
      } catch (e) {
        pmsg.textContent = e instanceof Error ? e.message : '儲存失敗'
      }
    })
    document.getElementById('preset')!.addEventListener('click', async () => {
      if (!confirm('確定恢復成預設 prompt？目前的自訂內容會被清掉。')) return
      try {
        await promptSetting.reset()
        ta.value = DEFAULT_SYSTEM
        pmsg.textContent = '已恢復預設。'
      } catch (e) {
        pmsg.textContent = e instanceof Error ? e.message : '恢復失敗'
      }
    })
  }
  app.querySelectorAll<HTMLInputElement>('input[name=font]').forEach((el) =>
    el.addEventListener('change', () => fontSetting.set(el.value as FontSize)),
  )
  document.getElementById('paging')?.addEventListener('change', (e) => pagingSetting.set((e.target as HTMLInputElement).checked))
  app.querySelectorAll<HTMLInputElement>('input[name=model]').forEach((el) =>
    el.addEventListener('change', () => preferredModel.set(el.value as ModelId)),
  )
}

// ---------- Jobs: summaries run in the background so you can keep using the app ----------
interface Job {
  id: number
  title: string
  started: number
  chars: number
  error?: string
  controller: AbortController
}
const jobs: Job[] = []
let jobSeq = 0
const jobsActive = () => jobs.some((j) => !j.error)

function jobsHtml(): string {
  if (jobs.length === 0) return ''
  return `<div class="card"><h2>整理中</h2>${jobs
    .map((j) => {
      const secs = Math.round((Date.now() - j.started) / 1000)
      const state = j.error
        ? `<span class="err">${esc(j.error)}</span>`
        : j.chars
          ? `正在寫摘要… 已產生 ${j.chars.toLocaleString()} 字元`
          : `Claude 正在讀整本書… 已經過 ${secs} 秒（通常 1–5 分鐘）`
      return `<div class="job"><p><b>${esc(j.title)}</b><br>${state}</p>
        <button class="btn ghost" data-job="${j.id}">${j.error ? '移除' : '取消'}</button></div>`
    })
    .join('')}
    <p class="muted small">整理期間請不要關掉這個 App 或讓裝置休眠，可以切到別頁或再上傳別本。</p></div>`
}

/** Redraws the job list on whichever page shows it. */
function refreshJobs() {
  const box = document.getElementById('jobs')
  if (!box) return
  box.innerHTML = jobsHtml()
  box.querySelectorAll<HTMLButtonElement>('button[data-job]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const j = jobs.find((x) => x.id === Number(btn.dataset.job))
      if (!j) return
      if (j.error) jobs.splice(jobs.indexOf(j), 1)
      else j.controller.abort()
      refreshJobs()
    })
  })
}
setInterval(() => {
  if (jobsActive()) refreshJobs()
}, 2000)

window.addEventListener('beforeunload', (e) => {
  if (jobsActive()) {
    e.preventDefault()
    e.returnValue = ''
  }
})

async function runJob(fileName: string, book: Book, model: ModelId, system: string) {
  const job: Job = { id: ++jobSeq, title: `${book.title}（${modelLabel(model)}）`, started: Date.now(), chars: 0, controller: new AbortController() }
  jobs.push(job)
  refreshJobs()
  try {
    const r = await summarize(passcode.get(), book, model, system, (c) => { job.chars = c }, job.controller.signal)
    const saved: SavedBook = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      fileName,
      createdAt: Date.now(),
      model: r.model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: costOf(r.model, r.inputTokens, r.outputTokens),
      digest: { ...r.digest, title: r.digest.title || book.title, author: r.digest.author || book.author },
    }
    await books.put(saved)
    jobs.splice(jobs.indexOf(job), 1)
    if (!location.hash || location.hash === '#/') renderLibrary()
    else refreshJobs()
  } catch (err) {
    if (job.controller.signal.aborted) jobs.splice(jobs.indexOf(job), 1)
    else job.error = explainError(err)
    refreshJobs()
  }
}

// ---------- New ----------
function renderNew() {
  if (!passcode.get()) {
    app.innerHTML = `${nav('#/new')}<main><h1>新增</h1>
      <p>先到「設定」輸入密碼。</p><p><a class="btn" href="#/settings">前往設定</a></p></main>`
    return
  }
  app.innerHTML = `${nav('#/new')}
  <main>
    <h1>上傳書</h1>
    <div id="jobs"></div>
    <label class="drop"><input id="file" type="file" accept=".epub,.txt,.pdf,application/epub+zip,text/plain,application/pdf">
      <span>點這裡選擇 EPUB、TXT 或 PDF 檔</span></label>
    <div id="status"></div>
  </main>`
  refreshJobs()
  const status = document.getElementById('status')!
  const fileInput = document.getElementById('file') as HTMLInputElement
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0]
    if (!file) return
    status.innerHTML = '<p>讀取檔案中…</p>'
    let book: Book
    try {
      book = await parseBook(file)
    } catch (err) {
      status.innerHTML = `<p class="err">${esc(explainError(err))}</p>`
      return
    }
    const chars = book.chapters.reduce((n, c) => n + c.text.length, 0)
    status.innerHTML = `<div class="card"><h2>${esc(book.title)}</h2>
      <p class="muted">${esc(book.author)}</p>
      <p>${book.pdfBase64 ? `PDF，${(file.size / 1024 / 1024).toFixed(1)} MB（章節由 Claude 從 PDF 判斷）` : `${book.chapters.length} 個段落，約 ${chars.toLocaleString()} 字`}</p>
      <p id="est">估算費用中…</p></div>`
    const est = document.getElementById('est')!
    let model = preferredModel.get()
    let system = DEFAULT_SYSTEM
    try {
      system = (await promptSetting.get()) ?? DEFAULT_SYSTEM
    } catch {
      // offline: the estimate below will report the connection problem
    }
    const showEstimate = async () => {
      est.innerHTML = '估算費用中…'
      try {
        const r = await estimate(passcode.get(), book, model, system)
        if (r.tooLong) {
          est.innerHTML = `<span class="err">這本書約 ${r.inputTokens.toLocaleString()} tokens，超過模型一次能讀的長度，目前無法處理。</span>`
          return
        }
        est.innerHTML = `<p>${MODELS.map((m) => `<label class="choice"><input type="radio" name="bm" value="${m.id}" ${m.id === model ? 'checked' : ''}> ${m.label}</label>`).join('')}</p>
          約 ${r.inputTokens.toLocaleString()} 個輸入 tokens，用 ${modelLabel(model)} 預估花費 US$${r.usdLow.toFixed(2)}–${r.usdHigh.toFixed(2)}。
          <div class="row"><button class="btn" id="go">開始整理</button></div>`
        est.querySelectorAll<HTMLInputElement>('input[name=bm]').forEach((el) =>
          el.addEventListener('change', () => {
            model = el.value as ModelId
            showEstimate()
          }),
        )
        document.getElementById('go')!.addEventListener('click', () => {
          runJob(file.name, book, model, system)
          fileInput.value = ''
          status.innerHTML = '<p>已加入「整理中」。可以再上傳下一本，或到書櫃等它完成。</p>'
        })
      } catch (err) {
        est.innerHTML = `<span class="err">${esc(explainError(err))}</span>`
      }
    }
    showEstimate()
  })
}

// ---------- Book ----------
function digestHtml(d: Digest): string {
  return `
  <article class="digest">
    <h1>${esc(d.title)}</h1>
    ${d.author ? `<p class="muted">${esc(d.author)}</p>` : ''}
    <p class="lede">${esc(d.one_liner)}</p>
    <nav class="toc">
      <a href="#ov">總覽</a> · <a href="#cc">核心概念</a> · <a href="#ch">章節摘要</a> · <a href="#tk">帶走的重點</a>
    </nav>
    <section id="ov"><h2>總覽</h2>${d.overview.split(/\n+/).map((p) => `<p>${esc(p)}</p>`).join('')}</section>
    <section id="cc"><h2>核心概念</h2>
      ${d.core_concepts
        .map(
          (c, i) => `<div class="concept"><h3>${i + 1}. ${esc(c.name)}</h3>
          <p>${esc(c.explanation)}</p>
          <p><b>為什麼重要：</b>${esc(c.why_it_matters)}</p>
          <p><b>書中例子：</b>${esc(c.example)}</p></div>`,
        )
        .join('')}
    </section>
    <section id="ch"><h2>章節摘要</h2>
      ${d.chapters
        .map(
          (c) => `<details><summary>${esc(c.title)}</summary>
          <p>${esc(c.summary)}</p>
          <ul>${c.key_points.map((k) => `<li>${esc(k)}</li>`).join('')}</ul></details>`,
        )
        .join('')}
    </section>
    <section id="tk"><h2>帶走的重點</h2><ol>${d.takeaways.map((t) => `<li>${esc(t)}</li>`).join('')}</ol></section>
  </article>`
}

async function renderBook(id: string) {
  let b: SavedBook | undefined
  try {
    b = await books.get(id)
  } catch {
    app.innerHTML = `${nav('')}<main><p class="err">這本書還沒下載到這台裝置，目前又連不上雲端書櫃。</p></main>`
    return
  }
  if (!b) { location.hash = '#/'; return }
  const me = account.get()
  // A book the main account gave to this named account: read-only here.
  const given = me !== 'main' && (b.owner || 'main') !== me
  app.innerHTML = `${nav('')}
  <main>
    <p class="small"><span class="badge">${esc(modelLabel(b.model))}</span> 整理</p>
    ${digestHtml(b.digest)}
    <footer class="meta">
      <p class="muted small">${esc(b.fileName)} · ${fmtDate(b.createdAt)} · ${esc(b.model)} · ${b.inputTokens.toLocaleString()} in / ${b.outputTokens.toLocaleString()} out tokens · 花費 ${usd(b.costUsd ?? costOf(b.model, b.inputTokens, b.outputTokens))}</p>
      <div class="row">
        <button class="btn" id="top">回到最上面</button>
        ${given ? '' : '<button class="btn ghost" id="share">分享連結</button>'}
        <button class="btn ghost" id="expand">全部展開</button>
        <button class="btn ghost" id="export">匯出 HTML</button>
        ${given ? '' : '<button class="btn ghost" id="del">刪除</button>'}
      </div>
      ${given ? '<p class="muted small">這本是管理員給你的，只能看。</p>' : ''}
      ${b.owner && me === 'main' ? `<p class="muted small">由帳號「${esc(b.owner)}」新增。</p>` : ''}
      <div id="givebox"></div>
      <div id="sharebox"></div>
    </footer>
  </main>`
  const sharebox = document.getElementById('sharebox')!
  const showShare = (url: string | null) => {
    if (!url) { sharebox.innerHTML = ''; return }
    sharebox.innerHTML = `<div class="card"><p>任何拿到這個連結的人都能看這本書摘（不用密碼，只能看）：</p>
      <input id="shareurl" type="text" readonly value="${esc(url)}">
      <div class="row"><button class="btn" id="copy">複製連結</button><button class="btn ghost" id="unshare">停止分享</button></div>
      <p id="sharemsg" class="small"></p></div>`
    const input = document.getElementById('shareurl') as HTMLInputElement
    const msg = document.getElementById('sharemsg')!
    document.getElementById('copy')!.addEventListener('click', async () => {
      input.select()
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(url)
        else document.execCommand('copy')
        msg.textContent = '已複製。'
      } catch {
        msg.textContent = '請長按上面的連結手動複製。'
      }
    })
    document.getElementById('unshare')!.addEventListener('click', async () => {
      if (!confirm('停止分享後，這個連結就打不開了。確定？')) return
      try {
        await shareLink.remove(b!.id)
        showShare(null)
      } catch {
        msg.textContent = '連不上雲端，沒有停止分享。'
      }
    })
  }
  if (me === 'main') {
    giveTo.accounts().then((names) => {
      const others = names.filter((n) => n !== b!.owner)
      if (!others.length) return
      const box = document.getElementById('givebox')!
      const has = new Set(b!.viewers ?? [])
      box.innerHTML = `<p>給其他帳號看（對方只能看，不能改或刪）：${others
        .map((n) => `<label class="choice inline"><input type="checkbox" name="give" value="${esc(n)}" ${has.has(n) ? 'checked' : ''}> ${esc(n)}</label>`)
        .join('')}</p><p id="givemsg" class="small"></p>`
      box.addEventListener('change', async () => {
        const picked = Array.from(box.querySelectorAll<HTMLInputElement>('input[name=give]:checked')).map((i) => i.value)
        const gmsg = document.getElementById('givemsg')!
        gmsg.textContent = '儲存中…'
        try {
          await giveTo.set(b!, picked)
          b!.viewers = picked.length ? picked : undefined
          gmsg.textContent = picked.length ? `已給：${picked.join('、')}` : '沒有給任何帳號。'
        } catch (err) {
          gmsg.textContent = err instanceof Error && !/雲端書櫃錯誤/.test(err.message) ? err.message : '連不上雲端，沒有儲存。'
        }
      })
    }).catch(() => {})
  }
  if (!given) shareLink.get(b.id).then(showShare).catch(() => {})
  document.getElementById('share')?.addEventListener('click', async () => {
    sharebox.innerHTML = '<p class="small">產生連結中…</p>'
    try {
      showShare(await shareLink.create(b!.id))
    } catch (err) {
      sharebox.innerHTML = `<p class="err">${esc(err instanceof Error && !/雲端書櫃錯誤/.test(err.message) ? err.message : '連不上雲端，請稍後再試。')}</p>`
    }
  })
  document.getElementById('top')!.addEventListener('click', () => window.scrollTo(0, 0))
  document.getElementById('expand')!.addEventListener('click', () => {
    app.querySelectorAll('details').forEach((d) => (d.open = true))
  })
  document.getElementById('export')!.addEventListener('click', () => {
    const css = [...document.styleSheets]
      .map((s) => { try { return [...s.cssRules].map((r) => r.cssText).join('\n') } catch { return '' } })
      .join('\n')
    const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(b.digest.title)} — 書摘</title>
<style>${css}</style></head><body><main>${digestHtml(b.digest)}</main></body></html>`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    a.download = `${b.digest.title.replace(/[\\/:*?"<>|]/g, '_')}-書摘.html`
    a.click()
    URL.revokeObjectURL(a.href)
  })
  document.getElementById('del')?.addEventListener('click', async () => {
    if (!confirm(`確定刪除「${b.digest.title}」的書摘？所有裝置上都會一起刪掉。`)) return
    try {
      await books.remove(b.id)
    } catch {
      alert('連不上雲端書櫃，沒有刪除。請連上網路再試。')
      return
    }
    location.hash = '#/'
  })
}

// ---------- Router ----------
function route() {
  const h = location.hash || '#/'
  window.scrollTo(0, 0)
  if (h.startsWith('#/book/')) return renderBook(h.slice(7))
  if (h === '#/new') return renderNew()
  if (h === '#/costs') return renderCosts()
  if (h === '#/settings') return renderSettings()
  return renderLibrary()
}

// In-page anchors (#ov, #cc…) shouldn't trigger routing.
window.addEventListener('hashchange', (e) => {
  const to = new URL(e.newURL).hash
  if (!to.startsWith('#/')) {
    history.replaceState(null, '', e.oldURL)
    document.getElementById(to.slice(1))?.scrollIntoView()
    return
  }
  route()
})
applyFont()
route()
initPaging()

// Keep every device on the latest version: when a new service worker takes over,
// reload once so the page runs the new code (e-readers often resume old pages).
declare const __BUILD__: string
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller
  let reloaded = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || jobsActive()) return
    reloaded = true
    location.reload()
  })
  const checkUpdate = () => navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {})
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkUpdate()
      if (!location.hash || location.hash === '#/') renderLibrary()
    }
  })
}
