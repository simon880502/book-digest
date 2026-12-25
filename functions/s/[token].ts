// Public, read-only page for one shared book: /s/<token>. No passcode, no JavaScript,
// so it opens in any browser, including old e-reader ones.

interface Env {
  GUARD: { get(key: string): Promise<string | null> }
}

interface Digest {
  title: string
  author: string
  one_liner: string
  overview: string
  core_concepts: { name: string; explanation: string; why_it_matters: string; example: string }[]
  chapters: { title: string; summary: string; key_points: string[] }[]
  takeaways: string[]
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const CSS = `
body{margin:0;background:#fff;color:#111;font-family:"Noto Serif TC","Songti TC","PMingLiU",Georgia,serif;font-size:19px;line-height:1.75}
main{max-width:42rem;margin:0 auto;padding:1rem 1.1rem 4rem}
a{color:#111}h1{font-size:1.6rem;line-height:1.35;margin:1rem 0 .4rem}
h2{font-size:1.25rem;margin:2.2rem 0 .8rem;padding-bottom:.3rem;border-bottom:2px solid #111}
h3{font-size:1.05rem;margin:1.4rem 0 .3rem}p{margin:.5rem 0}.muted{color:#555}.small{font-size:.85rem}
.lede{font-size:1.1rem;font-weight:bold;margin:.8rem 0}.toc{font-size:.95rem;margin:1rem 0}
.concept{margin-bottom:1.2rem}details{border-bottom:1px solid #111;padding:.3rem 0}
summary{cursor:pointer;font-weight:bold;padding:.5rem 0}details ul{margin:.3rem 0 .8rem;padding-left:1.3rem}
ol{padding-left:1.4rem}li{margin:.3rem 0}footer{margin-top:3rem;border-top:2px solid #111;padding-top:.5rem}
`

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  })
}

function digestHtml(d: Digest): string {
  return `
<h1>${esc(d.title)}</h1>
${d.author ? `<p class="muted">${esc(d.author)}</p>` : ''}
<p class="lede">${esc(d.one_liner)}</p>
<p class="toc"><a href="#ov">總覽</a> · <a href="#cc">核心概念</a> · <a href="#ch">章節摘要</a> · <a href="#tk">帶走的重點</a></p>
<section id="ov"><h2>總覽</h2>${String(d.overview ?? '').split(/\n+/).map((p) => `<p>${esc(p)}</p>`).join('')}</section>
<section id="cc"><h2>核心概念</h2>${(d.core_concepts ?? [])
    .map(
      (c, i) => `<div class="concept"><h3>${i + 1}. ${esc(c.name)}</h3><p>${esc(c.explanation)}</p>
<p><b>為什麼重要：</b>${esc(c.why_it_matters)}</p><p><b>書中例子：</b>${esc(c.example)}</p></div>`,
    )
    .join('')}</section>
<section id="ch"><h2>章節摘要</h2>${(d.chapters ?? [])
    .map(
      (c) => `<details><summary>${esc(c.title)}</summary><p>${esc(c.summary)}</p>
<ul>${(c.key_points ?? []).map((k) => `<li>${esc(k)}</li>`).join('')}</ul></details>`,
    )
    .join('')}</section>
<section id="tk"><h2>帶走的重點</h2><ol>${(d.takeaways ?? []).map((t) => `<li>${esc(t)}</li>`).join('')}</ol></section>
<footer><p><a href="#">回到最上面</a></p><p class="muted small">由「書摘」整理分享</p></footer>`
}

export async function onRequestGet({ env, params }: { env: Env; params: { token: string } }): Promise<Response> {
  const gone = () => page('連結已失效', '<h1>這個分享連結已失效</h1><p class="muted">分享者可能已經停止分享或刪除了這本書。</p>', 404)
  // Short base62 tokens, plus the 32-hex ones from before so old links keep working.
  if (!/^([0-9A-Za-z]{10}|[0-9a-f]{32})$/.test(params.token)) return gone()
  const id = await env.GUARD.get(`share:${params.token}`)
  if (!id) return gone()
  // "<id>" for the main account, "<account>/<id>" for a separate one.
  const slash = id.indexOf('/')
  const raw = await env.GUARD.get(slash < 0 ? `book:${id}` : `acct:${id.slice(0, slash)}:book:${id.slice(slash + 1)}`)
  if (!raw) return gone()
  const { digest } = JSON.parse(raw) as { digest: Digest }
  return page(`${digest.title} — 書摘`, digestHtml(digest))
}
