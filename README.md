# rePressurizer shop — COOKING Tennis

Live site: https://shop.cooking-group.com (中文) · `/en/` (English). The workers.dev address still works as a backup.

| Path | What it is |
|---|---|
| `public/` | Website: zh-TW pages, `en/` English page, `assets/` images and videos |
| `src/` | Worker code: checkout (藍新金流), order API |
| `wrangler.jsonc` | Cloudflare Worker `repressurizer` settings (D1 `repressurizer-db`) |
| `docs/` | Old GitHub Pages address — only redirects to the new site |

- Cloudflare Workers Builds deploys automatically when `main` changes (root directory: repo root).
- Secrets (藍新 HashKey/HashIV) live in Cloudflare, never in this repo.
- Never touches the venue's Cloudflare resources (`cookingtennis-portal`, `cooking-group.com`, Tunnel).
