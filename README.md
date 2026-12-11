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

## 7-11 shipping (NewebPay logistics, C2C 店到店, 取貨不付款)

1. Checkout: buyer taps **選擇 7-11 取貨門市** → NewebPay store map → back to `/api/lgs/map` → `checkout.html?pick=...`.
2. Order admin: `https://shop.cooking-group.com/admin/` (Cloudflare Access). **建立寄貨單並取號** calls
   `createShipment` + `getShipmentNo` and shows the ibon drop-off code. **列印寄件單** opens NewebPay's label page.
3. NewebPay posts shipment status to `/api/lgs/notify`; 取貨完成 (RetId 6) sets `picked_up_at`.
