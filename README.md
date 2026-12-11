# Kuller

WhatsApp OTP & notification orchestrator API built with Hono on Cloudflare Workers
(D1 + Drizzle, SQLite-backed Durable Objects, optional Cloudflare Queues).

## Overview & Architecture

Kuller is a **modular monolith** deployed as one Worker (`kuller-api`, entrypoint `src/index.ts`).
It is made of five domain modules under `src/modules/<name>/`:

| Module | Responsibility | Drizzle tables (`<name>.tables.ts`) |
| --- | --- | --- |
| `identity` | Tenants, SHA-256-hashed API keys, encrypted tenant webhook secret | `tenants`, `api_keys` |
| `channels` | Senders with encrypted provider credentials, failover route order, provider adapters | `senders`, `channel_routes` |
| `ledger` | Tenant wallet, credit reserve/settle/release, append-only audit trail | `tenant_wallets`, `ledger_entries`, `audit_logs` |
| `dispatch` | OTP & notification messages, delivery attempts, idempotency keys | `messages`, `delivery_attempts`, `idempotency_keys` |
| `webhooks` | Inbound provider delivery callbacks, deduplicated per provider event | `webhook_events` |

- **Module boundaries:** each module owns its tables exclusively. There are no cross-module SQL joins and
  no module imports another module's repo or tables; cross-module calls go through the public barrel
  `src/modules/<name>/index.ts` and the service interfaces wired in the composition root.
- **Composition root:** `src/container.ts` (`buildServices`) is the only place that instantiates repos and
  services. HTTP requests (`src/middleware/services.ts`), the queue consumer (`src/queue.ts`) and the tests
  all reuse it.
- **HTTP API:** Hono + `@hono/zod-openapi` (`src/app.ts`). Every error is an RFC 9457 Problem Details body
  (`Content-Type: application/problem+json`, `{ type, title, status, detail, instance, code, requestId }`).
  The OpenAPI 3.1 document is served at `GET /openapi.json` and committed as `openapi.json`
  (regenerated with `npm run openapi:generate`).
- **Typed RPC client:** `src/client.ts` exports `hcWithType`. `tsc -b` (composite, `emitDeclarationOnly`)
  emits pre-compiled declarations to `dist/types/`, so TypeScript consumers import `client.d.ts` instead of
  re-inferring the whole route tree.
- **Per-sender anti-ban pacing:** `SenderPacerDO` (SQLite-backed Durable Object, one instance per sender)
  enforces a base delay plus cryptographic jitter (`crypto.getRandomValues`, never `Math.random`), a daily
  cap (day boundary in WIB, UTC+7) and a cooldown that the queue consumer applies when a provider answers
  `429`.
- **Security & zero-leak:**
  - AES-256-GCM with an explicit per-field AAD (key: `OTP_ENC_KEY`) encrypts message recipients and
    payloads, sender credentials and tenant webhook secrets. The AAD binds each ciphertext to its tenant
    and owning record.
  - OTP ciphertext is scrubbed automatically: when an OTP message reaches a terminal status (`SENT`,
    `DELIVERED`, `FAILED`), the same SQL statement sets `payload_enc = NULL` and `recipient_enc = NULL`,
    and a D1 `CHECK` constraint rejects any terminal OTP row that still holds ciphertext.
  - Queue jobs carry ids and failover metadata only. Recipients, OTP codes, message text, ciphertext and
    credentials are never logged, enqueued, written to `delivery_attempts` or sent to Analytics Engine.
  - API keys are stored as SHA-256 hex digests only; inbound webhooks are verified with HMAC-SHA256 over the
    raw body and a constant-time comparison.
  - Global middleware order: request context (`X-Request-Id`) → secure headers → CORS allowlist
    (`ALLOWED_ORIGINS`, never `*`) → 100 KiB body limit → IP rate limit (`CF-Connecting-IP`) → services
    (`/v1/*`, `/webhooks/*`) → API key authentication (`/v1/*`) → per-principal rate limit (`/v1/*`).

### Provider adapters

`POST /v1/channels/senders` accepts six `providerType` values. Credentials are validated per provider,
encrypted before storage, and never returned by the API.

| Provider | Credentials | Outbound behavior |
| --- | --- | --- |
| `mock_wa` | `{ simulate?: 'success' \| 'failure' \| 'rate_limit' \| 'timeout' }` | In-memory simulation; no network call. |
| `fonnte` | `{ token }` | `POST https://api.fonnte.com/send` with the token as `Authorization`. |
| `email_webhook` | `{ url, bearerToken? }` | JSON payload to a public HTTPS endpoint, optional bearer token. |
| `waha` | `{ baseUrl, apiKey, session? }` | `POST {baseUrl}/api/sendText` with `X-Api-Key`; `baseUrl` must be public HTTPS, `session` defaults to `default`. |
| `resend` | `{ apiKey }` | `POST https://api.resend.com/emails` with `Authorization: Bearer <apiKey>`; body `{ from, to: [to], subject, text }`. No relay Worker needed. |
| `waba` | Any JSON object | No adapter yet: `PROVIDER_NOT_IMPLEMENTED` (non-retryable, fails over). |

WAHA recipients may be a phone number (`+62812...`, normalized to `<digits>@c.us`) or a supported JID
(`@c.us`, `@s.whatsapp.net`, `@lid`). `429` puts the sender in cooldown and fails over; `401`/`403` are
permanent `INVALID_CREDENTIALS`; `5xx`, timeouts and network errors are retryable.

`resend` serves the email channel like `email_webhook`: email recipients are only delivered through these
two providers, and WhatsApp numbers never reach them. The sender identifier is the `from` address
(`noreply@example.com` or `Name <noreply@example.com>`) and must belong to a domain verified in Resend.
The subject is `Kode Verifikasi OTP` when the text contains an OTP keyword plus a 4–8 digit code, otherwise
`Notifikasi`. Every request sends a fixed `User-Agent` (Resend answers `403` without one) and forwards the
per-attempt idempotency key as `Idempotency-Key` (up to 256 characters). `429` (rate limit or quota) puts
the sender in cooldown and fails over; `401`/`403` (invalid key, unverified domain) are permanent
`INVALID_CREDENTIALS`; other `4xx` (`409` idempotency conflict, `422`) are `PROVIDER_REJECTED`; `5xx`,
timeouts and network errors are retryable. Resend error bodies are never read, so the key, recipient and
text cannot leak into logs.

Inbound WAHA and Resend webhooks are not wired: `/webhooks/inbound/{provider}` still covers `mock_wa`,
`fonnte`, `waba` and `email_webhook` only.

## Pluggable Queue Driver (`QUEUE_DRIVER`)

The dispatch transport is selected by the `QUEUE_DRIVER` var through `resolveQueuePublisher()` in
`src/container.ts`, which fails closed on an unknown value or a missing binding.

| | `do-alarm` (default) | `cf-queues` |
| --- | --- | --- |
| Wrangler profile | top level of `wrangler.jsonc` | `--env queues` (deployed as `kuller-api-queues`) |
| Producer port | `DoQueuePublisher` → `DISPATCH_QUEUE` binding | `CloudflareQueuePublisher` → `OTP_QUEUE` / `NOTIF_QUEUE` bindings |
| Broker | `DispatchQueueDO`: SQLite Durable Object + Alarms, self-contained | Cloudflare Queues `kuller-otp-queue` / `kuller-notif-queue` |
| Isolation | one DO instance per queue name (`getByName('kuller-otp-queue')`, `getByName('kuller-notif-queue')`) | one managed queue per purpose |
| Consumer entry | `DispatchQueueDO.alarm()` → `handleQueueBatch` | `src/index.ts#queue` → `handleQueueBatch` |
| Batch size | `MAX_BATCH_SIZE = 3` per alarm (keeps each invocation within the 50-subrequest budget) | `max_batch_size: 5` |
| In-flight protection | 60 s lease (`LEASE_MS`): a crash mid-alarm redelivers the job after the lease | managed Queues redelivery |
| Delivery budget | OTP 4, notification 6 deliveries | `max_retries`: OTP 3, notification 5 |
| Scheduling | alarm preemption: `POST /enqueue` only ever moves the alarm earlier; a due backlog re-arms after 50 ms | `max_batch_timeout`: OTP 1 s, notification 5 s |
| Extra provisioning | none | two `wrangler queues create` calls |

Driver-agnostic by design:

- The five domain modules only see the `QueuePublisher` port. `SenderPacerDO` and the shared consumer
  `handleQueueBatch` (`src/queue.ts`) run unchanged under both profiles; `DispatchQueueDO` wraps its SQLite
  rows in a regular `MessageBatch` with Cloudflare Queues `ack()` / `retry()` semantics.
- `DispatchQueueDO` stays bound (`DISPATCH_QUEUE`) in `--env queues` as well, and the Durable Object
  `migrations` (`v1` → `SenderPacerDO`, `v2` → `DispatchQueueDO`) live only at the top level. Switching
  between profiles therefore never needs a `deleted_classes` migration, and any leftover alarm can still
  drain.

## API Surface

All 13 operations below are exactly the ones in `openapi.json`; the document itself is served at
`GET /openapi.json`.

| Method | Path | Authentication | Permission (RBAC) | Success |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | none | — | `200` |
| `POST` | `/v1/identity/api-keys` | `X-Api-Key` | `identity:manage` | `201` |
| `DELETE` | `/v1/identity/api-keys/{id}` | `X-Api-Key` | `identity:manage` | `200` |
| `POST` | `/v1/channels/senders` | `X-Api-Key` | `channel:write` | `201` |
| `GET` | `/v1/channels/senders` | `X-Api-Key` | `channel:read` | `200` |
| `PUT` | `/v1/channels/routes` | `X-Api-Key` | `channel:write` | `200` |
| `GET` | `/v1/ledger/balance` | `X-Api-Key` | `ledger:read` | `200` |
| `POST` | `/v1/ledger/topup` | `X-Api-Key` + `Idempotency-Key` | `ledger:topup` | `201` |
| `GET` | `/v1/ledger/entries` | `X-Api-Key` | `ledger:read` | `200` |
| `POST` | `/v1/otp/send` | `X-Api-Key` + `Idempotency-Key` | `message:send` | `202` |
| `POST` | `/v1/messages/send` | `X-Api-Key` + `Idempotency-Key` | `message:send` | `202` |
| `GET` | `/v1/messages/{id}` | `X-Api-Key` | `message:read` | `200` |
| `POST` | `/webhooks/inbound/{provider}` | HMAC-SHA256 `X-Signature-256` | — | `200` |

- Every `/v1/*` operation declares the `ApiKeyAuth` security scheme and a `can()` permission check.
  A missing or invalid key returns `401`, a missing permission `403`, and another tenant's resource `404`.
- `X-Signature-256` accepts `<64 hex>` or `sha256=<64 hex>`; an invalid signature returns
  `401 INVALID_SIGNATURE`.

## Admin Console (`dashboard/`)

`dashboard/` is an isolated Vue 3 SPA (Vite, TypeScript strict, Tailwind CSS v4) for sender
management, failover routing, a send/poll playground and message inspection. It deploys to
Cloudflare Pages and shares no build with the Worker: it has its own `package.json`, lockfile
and `tsconfig`.

- **BYOK:** the API base URL and `X-Api-Key` are entered on the Connect page and kept only in
  the tab's `sessionStorage`. No key is baked into the bundle, and Disconnect wipes all
  dashboard state.
- **Contract-first:** `src/api/schema.d.ts` is generated from `openapi.json`. After
  `npm run openapi:generate` at the root, run `npm run gen:api` in `dashboard/` and commit the
  result.
- **Scripts:** `npm run dev` (port 5173, already in the local `ALLOWED_ORIGINS`),
  `npm run typecheck`, and `npm run build` (typecheck plus static output in `dashboard/dist/`).
- **CI:** `.github/workflows/dashboard.yml` runs only when the dashboard or contract changes,
  and checks generated-type drift, typecheck and build.

See [`dashboard/README.md`](dashboard/README.md) for Cloudflare Pages settings, security
headers, CORS requirements and current backend gaps.

## Local Development

**Prerequisites:** Node.js 24+ and npm.

```sh
npm ci
```

Create a local `.dev.vars` (gitignored; `.dev.vars.example` shows the format):

```dotenv
# Base64 of 32 random bytes (AES-256-GCM key)
OTP_ENC_KEY="<base64-32-bytes>"
# Any local placeholder value
ADMIN_BOOTSTRAP_KEY="<local-placeholder>"
```

Generate the key with either command:

```sh
openssl rand -base64 32
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

`ADMIN_BOOTSTRAP_KEY` is part of the generated `Env` type (`worker-configuration.d.ts`), so keep it in
`.dev.vars` to make `npx wrangler types` reproducible; no runtime code path reads it at the moment.

Apply the D1 migrations to the local database and start the Worker:

```sh
npm run db:migrate:local
npx wrangler dev
```

There is no HTTP bootstrap endpoint: the first tenant and API key are seeded directly into D1
(`tenants`, `api_keys` with a SHA-256 hex `key_hash`). `seedTenantAndApiKey()` in
`test/e2e-otp-flow.test.ts` shows the exact columns.

## Scripts & Verification

| Command | What it runs |
| --- | --- |
| `npm run dev` | `wrangler dev` |
| `npm run types` | `wrangler types` (regenerates `worker-configuration.d.ts` from `wrangler.jsonc`; run after every `wrangler.jsonc` change) |
| `npm run typecheck` | `tsc -b && tsc -p tsconfig.test.json --noEmit` (production declarations + tests, scripts, configs) |
| `npm run openapi:generate` | `tsx scripts/generate-openapi.ts` (rewrites `openapi.json` deterministically) |
| `npm run db:generate` | `drizzle-kit generate` (SQL migrations from `src/modules/*/*.tables.ts` into `migrations/`) |
| `npm run db:migrate:local` | `wrangler d1 migrations apply kuller-db --local` |
| `npm run db:migrate:remote` | `wrangler d1 migrations apply kuller-db --remote` (reads `wrangler.jsonc`, i.e. the placeholder `database_id`) |
| `npm run db:migrate:prod` | `wrangler d1 migrations apply kuller-db --remote -c wrangler.prod.jsonc` (production D1) |
| `npm test` / `npx vitest run` | Vitest on `@cloudflare/vitest-pool-workers` (real `workerd`, local D1, Durable Objects) |
| `npm run check` | typecheck + `npx vitest run` + `wrangler deploy --dry-run` for both profiles |
| `npm run deploy` | `wrangler deploy` (`do-alarm` profile, `wrangler.jsonc`) |
| `npm run deploy:queues` | `wrangler deploy --env queues` (`cf-queues` profile, `wrangler.jsonc`) |
| `npm run deploy:prod` | `wrangler deploy -c wrangler.prod.jsonc --env=""` (`do-alarm` profile, production config) |
| `npm run deploy:prod:queues` | `wrangler deploy -c wrangler.prod.jsonc --env queues` (`cf-queues` profile, production config) |

Tests apply the real D1 migrations through `applyD1Migrations`, and `vitest.config.ts` injects a fixed test
`OTP_ENC_KEY` binding.

**CI** (`.github/workflows/ci.yml`, on `push` and `pull_request` to `main`): `npm ci` → `npm run typecheck`
plus `tsc -p tsconfig.test.json --noEmit --noUnusedLocals --noUnusedParameters` → OpenAPI drift check
(`npm run openapi:generate` + `git diff --exit-code openapi.json`) → ephemeral `.dev.vars` → `npx vitest run`
→ `wrangler deploy --dry-run` for `--env=""` and `--env queues`. CI does not run `wrangler types`; the
committed `worker-configuration.d.ts` is used as-is.

## Deployment

Requires an authenticated Wrangler (`npx wrangler login` or `CLOUDFLARE_API_TOKEN`).

**Two Wrangler configs.** `wrangler.jsonc` is the committed, clean template: it keeps the placeholder
`database_id` (`00000000-0000-0000-0000-000000000000`) and localhost `ALLOWED_ORIGINS`, and it is the config
used by local dev, Vitest, `npm run types` and the CI dry-runs. Production values live only in
`wrangler.prod.jsonc`, a gitignored copy of the template that every `*:prod` script passes through
`-c wrangler.prod.jsonc`. Never put real IDs or origins into `wrangler.jsonc`.

1. **Create the production config** from the template:
   ```sh
   cp wrangler.jsonc wrangler.prod.jsonc
   ```
   (PowerShell: `Copy-Item wrangler.jsonc wrangler.prod.jsonc`.)
2. **Provision D1:**
   ```sh
   npx wrangler d1 create kuller-db
   ```
   Put the returned `database_id` into **both** `d1_databases` blocks of `wrangler.prod.jsonc` (top level and
   `env.queues`), then apply the migrations to the remote database:
   ```sh
   npm run db:migrate:prod
   ```
3. **Set `ALLOWED_ORIGINS`** in both `vars` blocks of `wrangler.prod.jsonc` (comma-separated exact origins).
   `worker-configuration.d.ts` stays generated from `wrangler.jsonc`; do not run `wrangler types` against
   `wrangler.prod.jsonc` and do not commit types generated from it.
4. **Upload the encryption key** to the `do-alarm` Worker:
   ```sh
   npx wrangler secret put OTP_ENC_KEY -c wrangler.prod.jsonc --env=""
   ```
5. **Deploy one profile:**
   - `do-alarm` (default, self-contained):
     ```sh
     npm run deploy:prod
     ```
   - `cf-queues` (managed Cloudflare Queues):
     ```sh
     npx wrangler queues create kuller-otp-queue
     npx wrangler queues create kuller-notif-queue
     npx wrangler secret put OTP_ENC_KEY -c wrangler.prod.jsonc --env queues
     npm run deploy:prod:queues
     ```
     `--env queues` is a separate Worker (`kuller-api-queues`) with its own secrets. Both profiles share
     `kuller-db`, so use the same `OTP_ENC_KEY` value for both; otherwise existing ciphertext cannot be
     decrypted.
6. **Bootstrap the first tenant:** there is no HTTP bootstrap endpoint, so seed `tenants` and `api_keys`
   (SHA-256 hex `key_hash`) directly into the remote D1, e.g. with
   `npx wrangler d1 execute kuller-db --remote -c wrangler.prod.jsonc --file seed.sql`
   (see `seedTenantAndApiKey()` in `test/e2e-otp-flow.test.ts` for the columns). `ADMIN_BOOTSTRAP_KEY` is not
   read by any runtime code path, so production needs no secret for it.

**Keeping the configs aligned.** `wrangler.prod.jsonc` is not tracked, so every structural change committed to
`wrangler.jsonc` (bindings, `vars` keys, `compatibility_date`, queue settings, Durable Object `migrations`)
must be mirrored into `wrangler.prod.jsonc` before the next production deploy; only `database_id` and
`ALLOWED_ORIGINS` values should differ. Keep the Durable Object `migrations` list identical and append-only in
both files: `DispatchQueueDO` stays bound in both profiles and its `v2` migration stays top-level, so switching
between `npm run deploy:prod` and `npm run deploy:prod:queues` never needs a `deleted_classes` migration and any
leftover alarm can still drain.
