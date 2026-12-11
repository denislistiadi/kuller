/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * End-to-end OTP flow (PRD T18).
 *
 * Drives the REAL `app` (global middleware, auth, routes, services, D1 repos)
 * through HTTP and then the REAL queue consumer (`handleQueueBatch`) with the
 * real `SENDER_PACER` Durable Object and the real provider adapters, against a
 * local D1 database migrated by `applyD1Migrations`.
 *
 * Only three seams are replaced, all at the edge of the system:
 * - `DISPATCH_QUEUE`: a thin wrapper over the real namespace whose stubs
 *   intercept `POST /enqueue` and only record it, so no `DispatchQueueDO` row
 *   is written and no alarm is armed. Miniflare therefore never runs the
 *   consumer in the background while this test runs it explicitly
 *   (deterministic, no race).
 * - `METRICS`: a recording Analytics Engine dataset.
 * - `globalThis.fetch`: answers ONLY the two `email_webhook` receivers
 *   (`POST https://hooks.example.com/email-down` -> `503`,
 *   `POST https://hooks.example.com/email` -> `200`) and rejects any other
 *   outbound call.
 *
 * The OTP goes to an email address while the OTP route order is
 * `[mock_wa, email_webhook (down), email_webhook (ok)]`, so one run proves the
 * recipient channel guard (the WhatsApp primary is skipped, never attempted),
 * provider failover between the two email senders, and final delivery.
 *
 * The file also guards the committed `openapi.json` against drift.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import committedOpenApi from '../openapi.json'
import { app, openApiConfig, routes } from '../src/app'
import {
  OTP_QUEUE_NAME,
  type DispatchQueueDO,
} from '../src/durable-objects/dispatch-queue.do'
import { handleQueueBatch } from '../src/queue'
import type { Permission } from '../src/shared/authz'
import { sha256Hex } from '../src/shared/crypto'

const ISO_NOW = '2026-12-07T00:00:00.000Z'

const TENANT_ID = 'tenant-e2e-otp'
const API_KEY_ID = 'key-e2e-otp'
const API_KEY = `klr_live_${'e2'.repeat(32)}`
const API_KEY_PERMISSIONS: readonly Permission[] = [
  'ledger:topup',
  'ledger:read',
  'channel:write',
  'channel:read',
  'message:send',
  'message:read',
]

/** First entry of `ALLOWED_ORIGINS` in `wrangler.jsonc`. */
const ALLOWED_ORIGIN = 'http://localhost:3000'

const TOPUP_IDEMPOTENCY_KEY = 'idem-e2e-topup-1'
const OTP_IDEMPOTENCY_KEY = 'idem-e2e-otp-1'

/** Sent untrimmed and mixed-case; the API stores and delivers it normalized. */
const OTP_RECIPIENT_INPUT = '  Budi.Santoso@Example.co.id '
const OTP_RECIPIENT = 'budi.santoso@example.co.id'
const OTP_RECIPIENT_MASKED = 'bu***@example.co.id'
const OTP_CODE = '482910'

const PRIMARY_SENDER_IDENTIFIER = '+6281100000001'
const DOWN_SENDER_IDENTIFIER = 'otp-down@hooks.example.com'
const FALLBACK_SENDER_IDENTIFIER = 'otp-sender@hooks.example.com'
const EMAIL_WEBHOOK_DOWN_URL = 'https://hooks.example.com/email-down'
const EMAIL_WEBHOOK_URL = 'https://hooks.example.com/email'
const EMAIL_WEBHOOK_BEARER = 'e2e-webhook-bearer-secret'
const EMAIL_PROVIDER_MESSAGE_ID = 'email_e2e_ok_1'

const DISPATCH_QUEUE_ENQUEUE_URL = 'https://dispatch-queue.internal/enqueue'

/** Values that must never appear in logs, metrics or queue payloads. */
const SECRET_VALUES = [
  OTP_CODE,
  OTP_RECIPIENT,
  'budi.santoso',
  'Budi.Santoso',
  API_KEY,
  EMAIL_WEBHOOK_BEARER,
] as const

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

interface WalletBalance {
  readonly availableCredits: number
  readonly reservedCredits: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonRecord(
  response: Response,
): Promise<Record<string, unknown>> {
  const body: unknown = await response.json()
  if (!isRecord(body)) throw new Error('Expected a JSON object body')
  return body
}

function readStringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') {
    throw new Error(`Expected string field "${key}"`)
  }
  return value
}

function stringifyLogArgument(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function expectNoSecrets(label: string, haystack: string): void {
  for (const secret of SECRET_VALUES) {
    expect(haystack, `${label} leaked "${secret}"`).not.toContain(secret)
  }
}

// ---------------------------------------------------------------------------
// Seeding (tenant + API key are seeded directly, PRD §1 Non-Goals)
// ---------------------------------------------------------------------------

async function seedTenantAndApiKey(): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  )
    .bind(TENANT_ID, 'E2E OTP tenant', 'active', ISO_NOW)
    .run()

  await env.DB.prepare(
    'INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, permissions_json, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
  )
    .bind(
      API_KEY_ID,
      TENANT_ID,
      'E2E full-access key',
      API_KEY.slice(0, 17),
      await sha256Hex(API_KEY),
      JSON.stringify(API_KEY_PERMISSIONS),
      ISO_NOW,
    )
    .run()
}

// ---------------------------------------------------------------------------
// Edge recorders (created per test, never at module scope)
// ---------------------------------------------------------------------------

interface RecordedEnqueue {
  readonly stubName: string
  readonly method: string
  readonly url: string
  readonly body: unknown
}

interface DispatchQueueRecorder {
  readonly namespace: DurableObjectNamespace<DispatchQueueDO>
  readonly enqueued: RecordedEnqueue[]
}

/**
 * Wraps the real `DISPATCH_QUEUE` namespace. `getByName()` still resolves the
 * real stub, but that stub's `fetch` answers `POST /enqueue` itself with the
 * DO's `202 { id, scheduledAtMs }` receipt and records the parsed body; any
 * other call fails loudly. `Proxy<T>` keeps the binding type without a cast.
 */
function createDispatchQueueRecorder(
  real: DurableObjectNamespace<DispatchQueueDO>,
): DispatchQueueRecorder {
  const enqueued: RecordedEnqueue[] = []

  const interceptFor =
    (stubName: string) =>
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init)
      if (request.method !== 'POST' || request.url !== DISPATCH_QUEUE_ENQUEUE_URL) {
        throw new Error(
          `Unexpected DISPATCH_QUEUE call: ${request.method} ${request.url}`,
        )
      }

      const body: unknown = await request.json()
      enqueued.push({ stubName, method: request.method, url: request.url, body })

      return new Response(
        JSON.stringify({ id: crypto.randomUUID(), scheduledAtMs: Date.now() }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      )
    }

  const wrapStub = (
    stub: DurableObjectStub<DispatchQueueDO>,
    stubName: string,
  ): DurableObjectStub<DispatchQueueDO> =>
    new Proxy(stub, {
      get: (target, property) =>
        property === 'fetch' ? interceptFor(stubName) : Reflect.get(target, property),
    })

  const namespace = new Proxy(real, {
    get: (target, property) => {
      if (property === 'getByName') {
        return (name: string): DurableObjectStub<DispatchQueueDO> =>
          wrapStub(target.getByName(name), name)
      }

      const value: unknown = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return { namespace, enqueued }
}

interface MetricsRecorder {
  readonly dataset: AnalyticsEngineDataset
  readonly points: AnalyticsEngineDataPoint[]
}

function createMetricsRecorder(): MetricsRecorder {
  const points: AnalyticsEngineDataPoint[] = []
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint: (event?: AnalyticsEngineDataPoint): void => {
      if (event !== undefined) points.push(event)
    },
  }
  return { dataset, points }
}

/** Every console level, captured verbatim (structured JSON or not). */
function captureConsole(): string[] {
  const lines: string[] = []
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(stringifyLogArgument).join(' '))
  }

  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(capture)
  }

  return lines
}

interface WebhookCall {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: unknown
}

interface FetchInterceptor {
  readonly webhookCalls: WebhookCall[]
  readonly unexpectedCalls: string[]
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

/**
 * Only the two email webhook receivers are reachable: the "down" one answers
 * `503` (retryable, so the queue fails over), the other accepts. Anything else
 * is recorded and rejected so an accidental real network call fails loudly.
 */
function interceptOutboundFetch(): FetchInterceptor {
  const webhookCalls: WebhookCall[] = []
  const unexpectedCalls: string[] = []

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = requestUrl(input)
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase()

    if (
      method !== 'POST' ||
      (url !== EMAIL_WEBHOOK_URL && url !== EMAIL_WEBHOOK_DOWN_URL)
    ) {
      unexpectedCalls.push(`${method} ${url}`)
      throw new Error(`Unexpected outbound fetch: ${method} ${url}`)
    }

    const rawBody = init?.body
    webhookCalls.push({
      url,
      method,
      headers: new Headers(init?.headers),
      body: typeof rawBody === 'string' ? JSON.parse(rawBody) : null,
    })

    if (url === EMAIL_WEBHOOK_DOWN_URL) {
      return new Response('upstream unavailable', { status: 503 })
    }

    return new Response(JSON.stringify({ id: EMAIL_PROVIDER_MESSAGE_ID }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  return { webhookCalls, unexpectedCalls }
}

interface FakeMessageState {
  acked: boolean
  retryOptions: QueueRetryOptions | null
}

function createQueueMessage(body: unknown): {
  readonly message: Message<unknown>
  readonly state: FakeMessageState
} {
  const state: FakeMessageState = { acked: false, retryOptions: null }
  const message: Message<unknown> = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts: 1,
    ack: (): void => {
      state.acked = true
    },
    retry: (options?: QueueRetryOptions): void => {
      state.retryOptions = options ?? {}
    },
  }
  return { message, state }
}

function createBatch(messages: readonly Message<unknown>[]): MessageBatch<unknown> {
  return {
    messages,
    queue: OTP_QUEUE_NAME,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: (): void => {},
    ackAll: (): void => {},
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers (real `app`, per-test env)
// ---------------------------------------------------------------------------

async function apiRequest(
  testEnv: Env,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<Response> {
  const headers = new Headers({ 'x-api-key': API_KEY, ...extraHeaders })
  if (body !== undefined) headers.set('content-type', 'application/json')

  return await app.request(
    path,
    {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    testEnv,
  )
}

async function expectBalance(
  testEnv: Env,
  expected: WalletBalance,
): Promise<void> {
  const response = await apiRequest(testEnv, 'GET', '/v1/ledger/balance')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(expected)
}

async function createSender(testEnv: Env, input: unknown): Promise<string> {
  const response = await apiRequest(testEnv, 'POST', '/v1/channels/senders', input)
  const text = await response.text()

  expect(response.status, text).toBe(201)
  // `toSenderDto()` never exposes credentials.
  expect(text).not.toContain(EMAIL_WEBHOOK_BEARER)
  expect(text).not.toContain(EMAIL_WEBHOOK_URL)
  expect(text).not.toContain(EMAIL_WEBHOOK_DOWN_URL)

  const body: unknown = JSON.parse(text)
  if (!isRecord(body)) throw new Error('Expected a sender object')
  return readStringField(body, 'id')
}

function sendOtp(testEnv: Env): Promise<Response> {
  return apiRequest(
    testEnv,
    'POST',
    '/v1/otp/send',
    { to: OTP_RECIPIENT_INPUT, code: OTP_CODE },
    { 'idempotency-key': OTP_IDEMPOTENCY_KEY, origin: ALLOWED_ORIGIN },
  )
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// E2E flow
// ---------------------------------------------------------------------------

describe('E2E: OTP send -> idempotent replay -> queue failover -> settle', () => {
  it('delivers an email OTP through the fallback email provider, skipping the WhatsApp route, with zero plaintext leakage', async () => {
    const logLines = captureConsole()
    const outbound = interceptOutboundFetch()
    const dispatchQueue = createDispatchQueueRecorder(env.DISPATCH_QUEUE)
    const metrics = createMetricsRecorder()

    // Real D1, SENDER_PACER, OTP_ENC_KEY and ALLOWED_ORIGINS; only the
    // dispatch queue enqueue and the metrics dataset are recorders.
    const testEnv: Env = {
      ...env,
      DISPATCH_QUEUE: dispatchQueue.namespace,
      METRICS: metrics.dataset,
    }

    // 1) Seed one active tenant + one full-access API key.
    await seedTenantAndApiKey()

    // 2) Top up 5 credits.
    const topUp = await apiRequest(
      testEnv,
      'POST',
      '/v1/ledger/topup',
      { amount: 5 },
      { 'idempotency-key': TOPUP_IDEMPOTENCY_KEY },
    )
    expect(topUp.status).toBe(201)
    await expectBalance(testEnv, { availableCredits: 5, reservedCredits: 0 })

    // 3) Three senders and the OTP failover order
    //    [mock_wa, email_webhook (down), email_webhook (ok)].
    const primarySenderId = await createSender(testEnv, {
      name: 'E2E primary WhatsApp',
      providerType: 'mock_wa',
      senderIdentifier: PRIMARY_SENDER_IDENTIFIER,
      baseDelayMs: 0,
      jitterMs: 0,
      credentials: {},
    })
    const downSenderId = await createSender(testEnv, {
      name: 'E2E email (down)',
      providerType: 'email_webhook',
      senderIdentifier: DOWN_SENDER_IDENTIFIER,
      baseDelayMs: 0,
      jitterMs: 0,
      credentials: {
        url: EMAIL_WEBHOOK_DOWN_URL,
        bearerToken: EMAIL_WEBHOOK_BEARER,
      },
    })
    const fallbackSenderId = await createSender(testEnv, {
      name: 'E2E email fallback',
      providerType: 'email_webhook',
      senderIdentifier: FALLBACK_SENDER_IDENTIFIER,
      baseDelayMs: 0,
      jitterMs: 0,
      credentials: { url: EMAIL_WEBHOOK_URL, bearerToken: EMAIL_WEBHOOK_BEARER },
    })

    const setRoutes = await apiRequest(testEnv, 'PUT', '/v1/channels/routes', {
      purpose: 'otp',
      routes: [
        { senderId: primarySenderId },
        { senderId: downSenderId },
        { senderId: fallbackSenderId },
      ],
    })
    expect(setRoutes.status).toBe(200)
    expect(await setRoutes.json()).toMatchObject({
      purpose: 'otp',
      routes: [
        { priority: 1, senderId: primarySenderId, enabled: true },
        { priority: 2, senderId: downSenderId, enabled: true },
        { priority: 3, senderId: fallbackSenderId, enabled: true },
      ],
    })

    // 4) First OTP send: 202, one credit reserved, exactly one queued job.
    const accepted = await sendOtp(testEnv)
    expect(accepted.status).toBe(202)
    expect(accepted.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
    expect(accepted.headers.get('access-control-expose-headers')).toContain(
      'Idempotency-Replayed',
    )
    expect(accepted.headers.get('idempotency-replayed')).toBeNull()

    const acceptedBody = await readJsonRecord(accepted)
    const messageId = readStringField(acceptedBody, 'id')
    expect(acceptedBody).toMatchObject({
      status: 'QUEUED',
      recipientMasked: OTP_RECIPIENT_MASKED,
    })
    expectNoSecrets('202 body', JSON.stringify(acceptedBody))

    await expectBalance(testEnv, { availableCredits: 4, reservedCredits: 1 })

    expect(dispatchQueue.enqueued).toHaveLength(1)
    const enqueue = dispatchQueue.enqueued[0]
    if (enqueue === undefined) throw new Error('Job was not enqueued')
    expect(enqueue).toMatchObject({
      stubName: OTP_QUEUE_NAME,
      method: 'POST',
      url: DISPATCH_QUEUE_ENQUEUE_URL,
    })
    // Ids and failover metadata only: no recipient, code or ciphertext.
    expect(enqueue.body).toEqual({
      queueName: OTP_QUEUE_NAME,
      job: {
        tenantId: TENANT_ID,
        messageId,
        purpose: 'otp',
        routeIndex: 0,
        requestId: expect.any(String),
      },
    })
    if (!isRecord(enqueue.body)) throw new Error('Enqueue body must be JSON')
    const job = enqueue.body['job']
    expectNoSecrets('queued job', JSON.stringify(dispatchQueue.enqueued))

    // 5) Identical retry: stored 202 replayed, no new reservation or job.
    const replay = await sendOtp(testEnv)
    expect(replay.status).toBe(202)
    expect(replay.headers.get('idempotency-replayed')).toBe('true')
    expect(await replay.json()).toEqual(acceptedBody)

    await expectBalance(testEnv, { availableCredits: 4, reservedCredits: 1 })
    expect(dispatchQueue.enqueued).toHaveLength(1)

    // 6) Run the real consumer on the recorded job.
    const { message, state } = createQueueMessage(job)
    await handleQueueBatch(createBatch([message]), testEnv)

    expect(state.acked).toBe(true)
    expect(state.retryOptions).toBeNull()
    expect(outbound.unexpectedCalls).toEqual([])
    // The WhatsApp primary is skipped by the channel guard; only the two
    // email receivers are called, in route order.
    expect(outbound.webhookCalls.map((call) => call.url)).toEqual([
      EMAIL_WEBHOOK_DOWN_URL,
      EMAIL_WEBHOOK_URL,
    ])

    const downCall = outbound.webhookCalls[0]
    if (downCall === undefined) throw new Error('Down webhook was not called')
    expect(downCall.headers.get('idempotency-key')).toBe(`${messageId}:1`)
    expect(downCall.body).toMatchObject({
      to: OTP_RECIPIENT,
      from: DOWN_SENDER_IDENTIFIER,
    })

    const webhookCall = outbound.webhookCalls[1]
    if (webhookCall === undefined) throw new Error('Webhook was not called')
    expect(webhookCall.url).toBe(EMAIL_WEBHOOK_URL)
    expect(webhookCall.method).toBe('POST')
    expect(webhookCall.headers.get('authorization')).toBe(
      `Bearer ${EMAIL_WEBHOOK_BEARER}`,
    )
    // Attempt 1 was the failed down receiver, so the fallback sees attempt 2.
    expect(webhookCall.headers.get('idempotency-key')).toBe(`${messageId}:2`)
    // Delivered normalized: trimmed and lowercased.
    expect(webhookCall.body).toMatchObject({
      to: OTP_RECIPIENT,
      from: FALLBACK_SENDER_IDENTIFIER,
    })
    if (!isRecord(webhookCall.body)) throw new Error('Webhook body must be JSON')
    expect(readStringField(webhookCall.body, 'message')).toContain(OTP_CODE)

    // 7) Final state through the API, the ledger, D1 and Analytics Engine.
    const detailResponse = await apiRequest(
      testEnv,
      'GET',
      `/v1/messages/${messageId}`,
    )
    expect(detailResponse.status).toBe(200)
    const detailText = await detailResponse.text()
    expectNoSecrets('message detail', detailText)

    const detail: unknown = JSON.parse(detailText)
    expect(detail).toMatchObject({
      id: messageId,
      purpose: 'otp',
      status: 'SENT',
      recipientMasked: OTP_RECIPIENT_MASKED,
      providerMessageId: EMAIL_PROVIDER_MESSAGE_ID,
      costCredits: 1,
      failureCode: null,
      // No attempt for the skipped WhatsApp primary.
      attempts: [
        {
          attemptNo: 1,
          senderId: downSenderId,
          providerType: 'email_webhook',
          status: 'FAILED_PROVIDER',
          errorSummary: 'PROVIDER_SERVER_ERROR',
        },
        {
          attemptNo: 2,
          senderId: fallbackSenderId,
          providerType: 'email_webhook',
          status: 'SUCCESS',
          errorSummary: null,
        },
      ],
    })
    if (!isRecord(detail) || !Array.isArray(detail['attempts'])) {
      throw new Error('Expected a message detail with attempts')
    }
    expect(detail['attempts']).toHaveLength(2)

    await expectBalance(testEnv, { availableCredits: 4, reservedCredits: 0 })

    const row = await env.DB.prepare(
      'SELECT status, provider_message_id, payload_enc, recipient_enc FROM messages WHERE tenant_id = ? AND id = ?',
    )
      .bind(TENANT_ID, messageId)
      .first<{
        status: string
        provider_message_id: string | null
        payload_enc: string | null
        recipient_enc: string | null
      }>()
    expect(row).toEqual({
      status: 'SENT',
      provider_message_id: EMAIL_PROVIDER_MESSAGE_ID,
      payload_enc: null,
      recipient_enc: null,
    })

    expect(metrics.points).toHaveLength(1)
    expect(metrics.points[0]).toEqual({
      blobs: [TENANT_ID, 'otp', 'email_webhook', 'SENT'],
      doubles: [expect.any(Number), 2],
      indexes: [TENANT_ID],
    })

    // 8) Zero-leak: console output, metrics and queue payloads.
    expect(logLines.some((line) => line.includes('queue.message.sent'))).toBe(true)
    expect(
      logLines.some((line) => line.includes('queue.message.provider_failed')),
    ).toBe(true)
    const skippedLine = logLines.find((line) =>
      line.includes('queue.message.channel_routes_skipped'),
    )
    expect(skippedLine).toBeDefined()
    expect(skippedLine).toContain(primarySenderId)
    expect(skippedLine).toContain('"recipient_channel":"email"')
    expectNoSecrets('console output', logLines.join('\n'))
    expectNoSecrets('metrics', JSON.stringify(metrics.points))
    expectNoSecrets('queue payloads', JSON.stringify(dispatchQueue.enqueued))
  })
})

// ---------------------------------------------------------------------------
// OpenAPI artifact drift guard
// ---------------------------------------------------------------------------

describe('openapi.json artifact', () => {
  it('matches the document generated from the route tree', () => {
    expect(committedOpenApi).toEqual(routes.getOpenAPI31Document(openApiConfig))
  })
})
