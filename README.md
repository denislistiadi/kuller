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
| `npm run types` | `wrangler types` (regenerates `worker-configuration.d.ts`; run after every `wrangler.jsonc` change) |
| `npm run typecheck` | `tsc -b && tsc -p tsconfig.test.json --noEmit` (production declarations + tests, scripts, configs) |
| `npm run openapi:generate` | `tsx scripts/generate-openapi.ts` (rewrites `openapi.json` deterministically) |
| `npm run db:generate` | `drizzle-kit generate` (SQL migrations from `src/modules/*/*.tables.ts` into `migrations/`) |
| `npm run db:migrate:local` | `wrangler d1 migrations apply kuller-db --local` |
| `npm run db:migrate:remote` | `wrangler d1 migrations apply kuller-db --remote` |
| `npm test` / `npx vitest run` | Vitest on `@cloudflare/vitest-pool-workers` (real `workerd`, local D1, Durable Objects) |
| `npm run check` | typecheck + `npx vitest run` + `wrangler deploy --dry-run` for both profiles |
| `npm run deploy` | `wrangler deploy` (`do-alarm` profile) |
| `npm run deploy:queues` | `wrangler deploy --env queues` (`cf-queues` profile) |

Tests apply the real D1 migrations through `applyD1Migrations`, and `vitest.config.ts` injects a fixed test
`OTP_ENC_KEY` binding.

**CI** (`.github/workflows/ci.yml`, on `push` and `pull_request` to `main`): `npm ci` → `npm run typecheck`
plus `tsc -p tsconfig.test.json --noEmit --noUnusedLocals --noUnusedParameters` → OpenAPI drift check
(`npm run openapi:generate` + `git diff --exit-code openapi.json`) → ephemeral `.dev.vars` → `npx vitest run`
→ `wrangler deploy --dry-run` for `--env=""` and `--env queues`. CI does not run `wrangler types`; the
committed `worker-configuration.d.ts` is used as-is.

## Deployment

Requires an authenticated Wrangler (`npx wrangler login` or `CLOUDFLARE_API_TOKEN`).

1. **Provision D1:**
   ```sh
   npx wrangler d1 create kuller-db
   ```
   Put the returned `database_id` into **both** `d1_databases` blocks of `wrangler.jsonc` (top level and
   `env.queues`), then apply the migrations:
   ```sh
   npm run db:migrate:remote
   ```
2. **Set `ALLOWED_ORIGINS`** in both `vars` blocks of `wrangler.jsonc` (comma-separated exact origins), then
   run `npx wrangler types` and commit the regenerated `worker-configuration.d.ts`.
3. **Upload the encryption key:**
   ```sh
   npx wrangler secret put OTP_ENC_KEY
   ```
4. **Deploy one profile:**
   - `do-alarm` (default, self-contained):
     ```sh
     npm run deploy
     ```
   - `cf-queues` (managed Cloudflare Queues):
     ```sh
     npx wrangler queues create kuller-otp-queue
     npx wrangler queues create kuller-notif-queue
     npx wrangler secret put OTP_ENC_KEY --env queues
     npm run deploy:queues
     ```
     `--env queues` is a separate Worker with its own secrets. Both profiles share `kuller-db`, so use the
     same `OTP_ENC_KEY` value for both; otherwise existing ciphertext cannot be decrypted.
