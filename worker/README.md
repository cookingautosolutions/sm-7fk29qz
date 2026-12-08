# repressurizer Worker

Cloudflare Worker `repressurizer` (https://repressurizer.cooking-auto-solutions.workers.dev).

- Deployed automatically by Cloudflare Workers Builds when `main` changes (root directory: `worker`).
- `public/` holds the static zh-TW shop pages.
- Never touches the venue's Cloudflare resources (`cookingtennis-portal`, `cooking-group.com`, Tunnel).
