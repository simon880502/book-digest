# 書摘 Book Digest

上傳 EPUB、TXT 或 PDF，用 Claude 產生繁體中文的全書總覽、核心概念、章節摘要與重點，存在瀏覽器的個人書櫃。PWA，適合電子閱讀器。

- 線上版：https://book-digest-437.pages.dev
- API key 存在 Cloudflare Pages 的 secret，瀏覽器只輸入 6 位數密碼；`functions/api` 是代理，檢查密碼後才轉送到 Anthropic。
- 雲端書櫃：書摘存在 Cloudflare KV（`book:<id>`），輸入同一組密碼的裝置都看得到；每台裝置另存一份離線用的副本。刪除會套用到所有裝置。
- 密碼錯誤上限：每個 IP 每小時 10 次、全站每天 100 次（記在 KV），超過就暫時鎖住。

設定 secret（各會提示你輸入值）：

```bash
npx wrangler pages secret put ANTHROPIC_API_KEY --project-name book-digest
npx wrangler pages secret put APP_PASSCODE --project-name book-digest
```

`APP_PASSCODE` 可以放多組 6 位數密碼，用逗號隔開（例如 `111111,222222,333333`），全部共用主書櫃。
寫成 `名字:密碼`（名字只用英文小寫和數字，例如 `111111,222222,amy:333333`）就是一個獨立帳號：它只看得到自己新增的書（也有自己的 prompt），但它新增的書，主書櫃的密碼都看得到。主書櫃的密碼是管理員：可以在書的頁面底下勾選「給其他帳號看」，把書給具名帳號（對方只能看，不能改、刪或分享）。名字之後不要改，改了它就看不到原本自己的書。

本機測試用 `.dev.vars`（已忽略，不進 git）搭配 `npx wrangler pages dev dist`。

```bash
npm install
npm run dev      # 本機開發
npm run deploy   # 建置並部署到 Cloudflare Pages
```
