# Kuller Console (`dashboard/`)

Admin and developer console for the Kuller API: sender management, failover routing, a send/poll playground and message logs. It is a static Vue 3 SPA deployed to **Cloudflare Pages**. It is fully isolated from the Worker at the repository root, with its own `package.json`, lockfile and `tsconfig`.

- **Stack:** Vue 3 (`<script setup lang="ts">`), Vite, TypeScript strict, Tailwind CSS v4, Vue Router.
- **Contract-first:** `src/api/schema.d.ts` is generated from [`../openapi.json`](../openapi.json) by `openapi-typescript`. Every request and response type in `src/api/` derives from it, so a contract change becomes a `vue-tsc` error.
- **BYOK:** the API base URL and `X-Api-Key` are entered at runtime and kept only in this tab's `sessionStorage`. Disconnect wipes all dashboard keys. There is no `VITE_API_KEY`, and no key in code.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server on `http://localhost:5173` (already in the Worker's local `ALLOWED_ORIGINS`). |
| `npm run gen:api` | Regenerate `src/api/schema.d.ts` from `../openapi.json`. Commit the result. |
| `npm run typecheck` | `vue-tsc --noEmit` for the app and for `vite.config.ts`. |
| `npm run build` | Typecheck, then `vite build` to `dist/`. |
| `npm run preview` | Serve `dist/` locally. |

Local end-to-end run:

```sh
# terminal 1: repository root
npm run dev                # Worker on http://localhost:8787

# terminal 2
cd dashboard
npm install
npm run dev                # open http://localhost:5173 → preset "Local"
```

After `npm run openapi:generate` changes `../openapi.json` at the root, run `npm run gen:api` here as well. The `Dashboard` GitHub workflow fails on drift.

## Cloudflare Pages

| Setting | Value |
|---|---|
| Root directory | `dashboard` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | `.node-version` (22), or env `NODE_VERSION=22` |
| Optional env | `VITE_PROD_API_BASE_URL`: public override for the **Production** preset (default `https://kuller-api.denislistiadi24.workers.dev`). Never put secrets in `VITE_*`. |

**SPA routing.** The build output has no top-level `404.html`. In that case Pages serves `index.html` for unknown paths, so a refresh on `/senders` or `/messages/<id>` does not 404. Do not add a `404.html`, and do not add `_redirects` with `/* /index.html 200`: Pages rejects that rule as an infinite loop (it strips `/index.html` and re-matches `/*`) and ignores it. The Dashboard workflow asserts that `dist/404.html` does not exist.

**Security headers.** `public/_headers` sets a CSP, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. `connect-src` allows `https:` plus `http://localhost:*` and `http://127.0.0.1:*`, because the API base URL is user-supplied.

**CORS (required).** The Worker only answers browsers whose origin is listed exactly in `ALLOWED_ORIGINS`, with no wildcards. Add the Pages origin (for example `https://<project>.pages.dev`, plus any custom domain) to **both** `vars` blocks of `wrangler.prod.jsonc` and redeploy the Worker. Preview deployments (`https://<hash>.<project>.pages.dev`) are blocked unless each one is listed. If the origin is missing, the browser reports the failure as a network error, and the dashboard shows a CORS hint with the current origin.

## Pages and API usage

| Page | Endpoints | Permission |
|---|---|---|
| Connect | `GET /health`, then `GET /v1/channels/senders?limit=1` (401 = bad key, 403 = valid key with limited scope) | – / `channel:read` |
| Senders | `GET`/`POST /v1/channels/senders` (cursor pagination, credentials per `providerType`) | `channel:read` / `channel:write` |
| Routing | `PUT /v1/channels/routes` (array order = priority) | `channel:write` |
| Playground | `POST /v1/otp/send`, `POST /v1/messages/send` (auto or manual `Idempotency-Key`), polling `GET /v1/messages/{id}`, `GET /v1/ledger/balance` (optional) | `message:send`, `message:read`, `ledger:read` |
| Messages | `GET /v1/ledger/entries` (list), `GET /v1/messages/{id}` (detail) | `ledger:read`, `message:read` |
| Top Up (slide-over from the balance pill in the top bar or Playground) | `POST /v1/ledger/topup` with the session `X-Api-Key` and an `Idempotency-Key` that is regenerated on every open and after every `201` | `ledger:topup` |

Without `ledger:read`, the balance chip and the ledger-based list show a short notice instead of an error. Sending, polling and lookup by ID keep working.

Top Up sends only `amount` (integer, 1–1,000,000,000), the single property of `Ledger.TopUpRequest`. A `201` updates the shared balance from the response body and reloads the ledger list on Messages. A `403` shows a notice that the key lacks `ledger:topup` and keeps the session connected. `409`, `422` and `429` problems appear inline, and `422` field errors (`amount`, `idempotency-key`) highlight the matching input.

Polling stops at `SENT`, `DELIVERED` or `FAILED` (`PROCESSING` is not final). It backs off from 1 s to 5 s, honours `Retry-After`, and times out after 2 minutes. The API rate limit is 100 requests per minute per IP and per tenant.

## Known backend gaps (follow-up tasks, not in this package)

1. **No `GET /v1/channels/routes`.** The active route order cannot be read back, so the Routing page is replace-only. It shows the last order saved from the current tab (cached from the `PUT` response).
2. **No `PATCH`/`DELETE` for senders.** Senders can only be created.
3. **No `GET /v1/messages` list.** The Messages page derives its list from ledger entries: every dispatch writes `RESERVE` with the `messageId`, followed by `SETTLE` (delivered) or `RELEASE` (failed or cancelled).
4. CORS `allowMethods` in `src/app.ts` omits `PATCH`. That only matters once a `PATCH` endpoint exists.

## Notes

- Do not add `*.test.ts` or `*.spec.ts` files under `dashboard/`. The root Vitest config (workerd pool) would pick them up.
- Secrets (the API key and provider credentials) only go through masked inputs. They are never logged, and the sender form wipes them after submit, on provider switch and on unmount.
