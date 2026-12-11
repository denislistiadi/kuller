/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * T15 — Queue consumer & failover orchestrator (PRD §5.2).
 *
 * Every scenario runs inside `@cloudflare/vitest-pool-workers` against the real
 * local D1 database (`applyD1Migrations`) and the real `SENDER_PACER` Durable
 * Object. Drizzle, D1 and the pacer are never mocked; the only injected seams
 * are the provider adapter and the clock, which production never supplies.
 *
 * Messages and batches are small structural fakes so `ack()` / `retry()` can be
 * asserted directly, while all persistence, encryption, pacing and failover
 * flow through the production modules.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildServices } from './container'
import { encryptAesGcm, sha256Hex } from './shared/crypto'
import type { Principal } from './shared/authz'
import {
  dispatchPayloadAad,
  dispatchRecipientAad,
} from './modules/dispatch'
import {
  createProviderAdapter,
  type ProviderAdapter,
  type ProviderMessageRequest,
  type ProviderSendResult,
  type ProviderType,
} from './modules/channels'
import {
  handleQueueBatch,
  type QueueHandlerOptions,
} from './queue'
import type { FetchImplementation } from './shared/http'
import type { Logger } from './shared/log'

const OTP_TO = '+628123456789'
const OTP_CODE = '654321'
const NOTIF_TO = '+628987654321'
const NOTIF_TEXT = 'Pesanan Anda sedang dikirim'
const SENDER_IDENTIFIER = '+628111111111'
const SENDER_SECRET = 'sender-super-secret-token'
const REQUEST_ID = 'req_queue_test'
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
const PACER_STATUS_URL = 'https://pacer.internal/status'
const PACER_ACQUIRE_URL = 'https://pacer.internal/acquire'
const PACER_COOLDOWN_URL = 'https://pacer.internal/cooldown'
const JSON_HEADERS = { 'content-type': 'application/json' }

// ---------------------------------------------------------------------------
// Logger / principal / encryption helpers
// ---------------------------------------------------------------------------

function createSilentLogger(): Logger {
  const noop = (): void => {}
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => createSilentLogger(),
  }
}

function testPrincipal(tenantId: string): Principal {
  return {
    tenantId,
    apiKeyId: 'key_queue_test',
    permissions: ['message:send', 'message:read'],
  }
}

function senderAad(tenantId: string, senderId: string): string {
  return `channels:sender:${tenantId}:${senderId}`
}

// ---------------------------------------------------------------------------
// Metrics recorder
// ---------------------------------------------------------------------------

interface MetricsRecorder {
  readonly env: Env
  readonly points: AnalyticsEngineDataPoint[]
}

/**
 * Clone the real `env` with a recording `METRICS` binding. Every other binding
 * (D1, queues, pacer) stays the genuine workerd object.
 */
function withMetricsRecorder(): MetricsRecorder {
  const points: AnalyticsEngineDataPoint[] = []
  const metrics: AnalyticsEngineDataset = {
    writeDataPoint: (event?: AnalyticsEngineDataPoint): void => {
      if (event !== undefined) points.push(event)
    },
  }

  return { env: { ...env, METRICS: metrics }, points }
}

// ---------------------------------------------------------------------------
// Fake Queue messages
// ---------------------------------------------------------------------------

interface FakeMessageState {
  acked: boolean
  retryOptions: QueueRetryOptions | null
}

function createFakeMessage(
  body: unknown,
  attempts = 1,
): { message: Message<unknown>; state: FakeMessageState } {
  const state: FakeMessageState = { acked: false, retryOptions: null }

  const message: Message<unknown> = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts,
    ack: (): void => {
      state.acked = true
    },
    retry: (options?: QueueRetryOptions): void => {
      state.retryOptions = options ?? {}
    },
  }

  return { message, state }
}

function createBatch(
  messages: readonly Message<unknown>[],
  queueName = 'kuller-otp-queue',
): MessageBatch<unknown> {
  return {
    messages,
    queue: queueName,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: (): void => {},
    ackAll: (): void => {},
  }
}

function assertAcked(state: FakeMessageState): void {
  expect(state.acked).toBe(true)
  expect(state.retryOptions).toBeNull()
}

function assertRetried(state: FakeMessageState): number {
  expect(state.acked).toBe(false)
  expect(state.retryOptions).not.toBeNull()
  const delaySeconds = state.retryOptions?.delaySeconds
  expect(typeof delaySeconds).toBe('number')
  if (typeof delaySeconds !== 'number') throw new Error('Expected a retry delay')
  expect(delaySeconds).toBeGreaterThanOrEqual(1)
  return delaySeconds
}

// ---------------------------------------------------------------------------
// D1 seeding / reading
// ---------------------------------------------------------------------------

interface MessageRow {
  readonly id: string
  readonly status: string
  readonly provider_message_id: string | null
  readonly active_sender_id: string | null
  readonly payload_enc: string | null
  readonly recipient_enc: string | null
  readonly failure_code: string | null
  readonly is_sensitive: number
}

interface WalletRow {
  readonly available_credits: number
  readonly reserved_credits: number
}

interface AttemptRow {
  readonly attempt_no: number
  readonly sender_id: string
  readonly provider_type: string
  readonly status: string
  readonly latency_ms: number
  readonly error_summary: string | null
}

interface LedgerRow {
  readonly entry_type: string
  readonly amount: number
  readonly request_id: string
}

async function seedTenant(
  tenantId: string,
  availableCredits = 5,
): Promise<void> {
  const nowIso = new Date().toISOString()

  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  )
    .bind(tenantId, `Tenant ${tenantId}`, 'active', nowIso)
    .run()

  await env.DB.prepare(
    'INSERT INTO tenant_wallets (tenant_id, available_credits, reserved_credits, updated_at) VALUES (?, ?, 0, ?)',
  )
    .bind(tenantId, availableCredits, nowIso)
    .run()
}

interface SeedSenderInput {
  readonly id: string
  readonly tenantId: string
  readonly credentials: unknown
  readonly providerType?: 'mock_wa' | 'waha' | 'email_webhook' | 'resend'
  readonly senderIdentifier?: string
  readonly baseDelayMs?: number
  readonly jitterMs?: number
  readonly dailyCap?: number
}

async function seedSender(input: SeedSenderInput): Promise<void> {
  const credentialsEnc = await encryptAesGcm(
    JSON.stringify(input.credentials ?? { simulate: 'success' }),
    env.OTP_ENC_KEY,
    senderAad(input.tenantId, input.id),
  )

  await env.DB.prepare(
    'INSERT INTO senders (id, tenant_id, name, provider_type, sender_identifier, credentials_enc, base_delay_ms, jitter_ms, daily_cap, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      `Sender ${input.id}`,
      input.providerType ?? 'mock_wa',
      input.senderIdentifier ?? SENDER_IDENTIFIER,
      credentialsEnc,
      input.baseDelayMs ?? 0,
      input.jitterMs ?? 0,
      input.dailyCap ?? 100,
      'active',
      new Date().toISOString(),
    )
    .run()
}

interface SeedRouteInput {
  readonly id: string
  readonly tenantId: string
  readonly purpose: 'otp' | 'notification'
  readonly priority: number
  readonly senderId: string
}

async function seedRoute(input: SeedRouteInput): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO channel_routes (id, tenant_id, purpose, priority, sender_id, enabled) VALUES (?, ?, ?, ?, ?, 1)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.purpose,
      input.priority,
      input.senderId,
    )
    .run()
}

interface SeedMessageOptions {
  readonly messageId: string
  readonly tenantId: string
  readonly purpose: 'otp' | 'notification'
  readonly recipient: string
  readonly payload: unknown
  readonly isSensitive: boolean
  readonly costCredits?: number
  readonly status?: string
  readonly reserveCredits?: boolean
  /** Skip encryption to simulate a corrupt / missing ciphertext column. */
  readonly corrupt?: 'missing' | 'invalid'
}

interface SeededCiphertext {
  readonly recipientEnc: string
  readonly payloadEnc: string
}

async function seedMessage(
  options: SeedMessageOptions,
): Promise<SeededCiphertext> {
  const nowIso = new Date().toISOString()
  const costCredits = options.costCredits ?? 1
  const recipientHash = await sha256Hex(options.recipient)

  const recipientEnc = await encryptAesGcm(
    options.recipient,
    env.OTP_ENC_KEY,
    dispatchRecipientAad(options.tenantId, options.messageId),
  )
  const payloadEnc = await encryptAesGcm(
    JSON.stringify(options.payload),
    env.OTP_ENC_KEY,
    dispatchPayloadAad(options.tenantId, options.messageId),
  )

  // Mirrors the DB check constraint: a sensitive row in a terminal state can
  // never keep ciphertext, so already-terminal seeds store NULL columns.
  const terminalStatus =
    options.status === 'SENT' ||
    options.status === 'DELIVERED' ||
    options.status === 'FAILED'

  const storedRecipientEnc =
    options.corrupt === 'missing' || (terminalStatus && options.isSensitive)
      ? null
      : options.corrupt === 'invalid'
        ? 'not-a-ciphertext'
        : recipientEnc
  const storedPayloadEnc =
    options.corrupt === 'missing' || (terminalStatus && options.isSensitive)
      ? null
      : options.corrupt === 'invalid'
        ? 'not-a-ciphertext'
        : payloadEnc

  await env.DB.prepare(
    'INSERT INTO messages (id, tenant_id, purpose, recipient_hash, recipient_masked, recipient_enc, payload_enc, is_sensitive, status, provider_message_id, active_sender_id, cost_credits, failure_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)',
  )
    .bind(
      options.messageId,
      options.tenantId,
      options.purpose,
      recipientHash,
      '+62812****789',
      storedRecipientEnc,
      storedPayloadEnc,
      options.isSensitive ? 1 : 0,
      options.status ?? 'QUEUED',
      costCredits,
      nowIso,
      nowIso,
    )
    .run()

  if (options.reserveCredits !== false && costCredits > 0) {
    const services = buildServices(env, createSilentLogger())
    await services.ledger.reserve(testPrincipal(options.tenantId), {
      messageId: options.messageId,
      amount: costCredits,
      requestId: REQUEST_ID,
    })
  }

  return { recipientEnc, payloadEnc }
}

async function readMessage(messageId: string): Promise<MessageRow | null> {
  return env.DB.prepare(
    'SELECT id, status, provider_message_id, active_sender_id, payload_enc, recipient_enc, failure_code, is_sensitive FROM messages WHERE id = ?',
  )
    .bind(messageId)
    .first<MessageRow>()
}

async function readWallet(tenantId: string): Promise<WalletRow | null> {
  return env.DB.prepare(
    'SELECT available_credits, reserved_credits FROM tenant_wallets WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<WalletRow>()
}

async function readAttempts(messageId: string): Promise<AttemptRow[]> {
  const result = await env.DB.prepare(
    'SELECT attempt_no, sender_id, provider_type, status, latency_ms, error_summary FROM delivery_attempts WHERE message_id = ? ORDER BY attempt_no ASC, created_at ASC',
  )
    .bind(messageId)
    .all<AttemptRow>()
  return result.results
}

async function readLedger(messageId: string): Promise<LedgerRow[]> {
  const result = await env.DB.prepare(
    'SELECT entry_type, amount, request_id FROM ledger_entries WHERE message_id = ? ORDER BY created_at ASC, id ASC',
  )
    .bind(messageId)
    .all<LedgerRow>()
  return result.results
}

function messageJob(input: {
  readonly tenantId: string
  readonly messageId: string
  readonly purpose?: 'otp' | 'notification'
  readonly routeIndex?: number
  readonly traceparent?: string
}): Record<string, unknown> {
  const job: Record<string, unknown> = {
    tenantId: input.tenantId,
    messageId: input.messageId,
    purpose: input.purpose ?? 'otp',
    routeIndex: input.routeIndex ?? 0,
    requestId: REQUEST_ID,
  }

  if (input.traceparent !== undefined) job['traceparent'] = input.traceparent
  return job
}

// ---------------------------------------------------------------------------
// SenderPacerDO probes
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readFiniteNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected a finite number, received ${String(value)}`)
  }
  return value
}

async function acquirePacerSlot(
  senderId: string,
  input: { baseDelayMs: number; jitterMs: number; dailyCap: number },
): Promise<void> {
  const stub = env.SENDER_PACER.getByName(senderId)
  const response = await stub.fetch(
    new Request(PACER_ACQUIRE_URL, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
    }),
  )
  expect(response.status).toBe(200)
  const value: unknown = await response.json()
  if (!isRecord(value) || value['allowed'] !== true) {
    throw new Error('Expected the pacer to allow a bootstrap slot')
  }
}

async function putPacerOnCooldown(
  senderId: string,
  durationMs: number,
): Promise<void> {
  const stub = env.SENDER_PACER.getByName(senderId)
  const response = await stub.fetch(
    new Request(PACER_COOLDOWN_URL, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ durationMs }),
    }),
  )
  expect(response.status).toBe(200)
  // Drain the response so the DO write completes before the test moves on.
  await response.text()
}

async function readPacerStatus(
  senderId: string,
): Promise<{ cooldownUntilMs: number; nextAvailableAtMs: number; dailySentCount: number }> {
  const stub = env.SENDER_PACER.getByName(senderId)
  const response = await stub.fetch(new Request(PACER_STATUS_URL))
  expect(response.status).toBe(200)
  const value: unknown = await response.json()
  if (!isRecord(value)) throw new Error('Expected a JSON status object')
  return {
    cooldownUntilMs: readFiniteNumber(value['cooldownUntilMs']),
    nextAvailableAtMs: readFiniteNumber(value['nextAvailableAtMs']),
    dailySentCount: readFiniteNumber(value['dailySentCount']),
  }
}

// ---------------------------------------------------------------------------
// SenderPacerDO interception (test-only wrapper around the REAL binding)
// ---------------------------------------------------------------------------

/**
 * Decides what the consumer sees for one `/acquire` call. It may delegate to
 * the genuine Durable Object (`realAcquire()`), run a side effect right after
 * the slot was granted, or simulate an outage by never calling the DO.
 */
type PacerAcquireInterceptor = (
  realAcquire: () => Promise<Response>,
) => Promise<Response>

function bindIfFunction(value: unknown, target: object): unknown {
  return typeof value === 'function' ? value.bind(target) : value
}

/**
 * Clone `baseEnv` with a `SENDER_PACER` whose stubs route `/acquire` through
 * `interceptor`. Every other path (`/cooldown`, `/status`) and every other
 * binding stays the genuine workerd object.
 */
function withPacerAcquireInterceptor(
  baseEnv: Env,
  interceptor: PacerAcquireInterceptor,
): Env {
  const wrapStub = (stub: DurableObjectStub): DurableObjectStub =>
    new Proxy(stub, {
      get(target, property) {
        if (property !== 'fetch') {
          return bindIfFunction(Reflect.get(target, property, target), target)
        }

        return async (
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> => {
          const request = new Request(input, init)
          if (new URL(request.url).pathname !== '/acquire') {
            return target.fetch(request)
          }
          return interceptor(() => target.fetch(request))
        }
      },
    })

  const namespace = new Proxy(baseEnv.SENDER_PACER, {
    get(target, property) {
      if (property !== 'getByName') {
        return bindIfFunction(Reflect.get(target, property, target), target)
      }
      return (name: string): DurableObjectStub =>
        wrapStub(target.getByName(name))
    },
  })

  return { ...baseEnv, SENDER_PACER: namespace }
}

/** The pacer is down: the consumer receives a 5xx and never reaches the DO. */
const pacerOutage: PacerAcquireInterceptor = async () =>
  new Response('pacer unavailable', { status: 503 })

// ---------------------------------------------------------------------------
// Structured log capture
// ---------------------------------------------------------------------------

interface CapturedLogLine {
  readonly msg: string
  readonly fields: Record<string, unknown>
}

/** Spy on every console level and keep the parsed JSON log lines. */
function captureStructuredLogs(): CapturedLogLine[] {
  const lines: CapturedLogLine[] = []
  const capture = (...args: unknown[]): void => {
    const first = args[0]
    if (typeof first !== 'string') return
    try {
      const parsed: unknown = JSON.parse(first)
      if (!isRecord(parsed)) return
      const msg = parsed['msg']
      if (typeof msg === 'string') lines.push({ msg, fields: parsed })
    } catch {
      // Non-JSON console output is not a structured log line.
    }
  }

  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(capture)
  }

  return lines
}

function findLog(
  lines: readonly CapturedLogLine[],
  msg: string,
): CapturedLogLine | undefined {
  return lines.find((line) => line.msg === msg)
}

/** Adapter seam that counts calls and must never be reached. */
function countingAdapterOptions(calls: { count: number }): QueueHandlerOptions {
  return {
    createAdapter: (): ProviderAdapter => ({
      send: async (): Promise<ProviderSendResult> => {
        calls.count += 1
        return {
          ok: true,
          providerMessageId: 'should-not-be-sent',
          latencyMs: 0,
        }
      },
    }),
  }
}

/** Simulates another consumer finalizing the message concurrently. */
async function finalizeConcurrently(
  tenantId: string,
  messageId: string,
): Promise<void> {
  const services = buildServices(env, createSilentLogger())
  const updated = await services.dispatch.markTerminalAndScrubSensitive(
    tenantId,
    messageId,
    'FAILED',
    null,
    'CONCURRENT_FINALIZE',
  )
  if (updated === null) throw new Error('Expected the concurrent finalize to win')
}

// ---------------------------------------------------------------------------
// Shared test setup
// ---------------------------------------------------------------------------

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('queue consumer (T15)', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  })

  // -------------------------------------------------------------------------
  // 1. Primary success
  // -------------------------------------------------------------------------

  it('sends an OTP through the primary route, settles credits and scrubs ciphertext', async () => {
    const tenantId = 'ten_queue_success'
    const senderId = 'sender-queue-success'
    const messageId = 'msg-queue-success'
    const metrics = withMetricsRecorder()

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success', token: SENDER_SECRET },
    })
    await seedRoute({
      id: 'route-queue-success',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, traceparent: TRACEPARENT }),
    )

    await handleQueueBatch(createBatch([message]), metrics.env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored).not.toBeNull()
    expect(stored?.status).toBe('SENT')
    expect(stored?.provider_message_id).toMatch(/^mock_/)
    expect(stored?.active_sender_id).toBe(senderId)
    expect(stored?.payload_enc).toBeNull()
    expect(stored?.recipient_enc).toBeNull()
    expect(stored?.failure_code).toBeNull()

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 0 })

    const ledger = await readLedger(messageId)
    expect(ledger.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'SETTLE',
    ])
    expect(ledger.every((entry) => entry.amount === 1)).toBe(true)
    expect(ledger.every((entry) => entry.request_id === REQUEST_ID)).toBe(true)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: senderId,
      provider_type: 'mock_wa',
      status: 'SUCCESS',
      error_summary: null,
    })

    expect(metrics.points).toHaveLength(1)
    expect(metrics.points[0]?.blobs).toEqual([
      tenantId,
      'otp',
      'mock_wa',
      'SENT',
    ])
    expect(metrics.points[0]?.doubles?.[1]).toBe(1)
    expect(metrics.points[0]?.indexes).toEqual([tenantId])
  })

  // -------------------------------------------------------------------------
  // 2. Failover
  // -------------------------------------------------------------------------

  it('fails over from a failing primary to a succeeding secondary', async () => {
    const tenantId = 'ten_queue_failover'
    const primaryId = 'sender-queue-failover-primary'
    const secondaryId = 'sender-queue-failover-secondary'
    const messageId = 'msg-queue-failover'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: primaryId,
      tenantId,
      credentials: { simulate: 'failure' },
    })
    await seedSender({
      id: secondaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-failover-1',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId: primaryId,
    })
    await seedRoute({
      id: 'route-queue-failover-2',
      tenantId,
      purpose: 'otp',
      priority: 2,
      senderId: secondaryId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.active_sender_id).toBe(secondaryId)
    expect(stored?.provider_message_id).toMatch(/^mock_/)

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 0 })

    const ledger = await readLedger(messageId)
    expect(ledger.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'SETTLE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: primaryId,
      status: 'FAILED_PROVIDER',
      error_summary: 'SIMULATED_FAILURE',
    })
    expect(attempts[1]).toMatchObject({
      attempt_no: 2,
      sender_id: secondaryId,
      status: 'SUCCESS',
      error_summary: null,
    })
  })

  it('starts at routeIndex 1 without touching the primary route', async () => {
    const tenantId = 'ten_queue_route_index'
    const primaryId = 'sender-queue-route-index-primary'
    const secondaryId = 'sender-queue-route-index-secondary'
    const messageId = 'msg-queue-route-index'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: primaryId,
      tenantId,
      credentials: { simulate: 'failure' },
    })
    await seedSender({
      id: secondaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-route-index-1',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId: primaryId,
    })
    await seedRoute({
      id: 'route-queue-route-index-2',
      tenantId,
      purpose: 'otp',
      priority: 2,
      senderId: secondaryId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, routeIndex: 1 }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.active_sender_id).toBe(secondaryId)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: secondaryId,
      status: 'SUCCESS',
    })

    // The skipped primary never acquired a pacer slot.
    const primaryPacer = await readPacerStatus(primaryId)
    expect(primaryPacer.dailySentCount).toBe(0)
  })

  it('falls back to the primary route when routeIndex is out of range', async () => {
    const tenantId = 'ten_queue_route_index_fallback'
    const primaryId = 'sender-queue-route-fallback-primary'
    const secondaryId = 'sender-queue-route-fallback-secondary'
    const messageId = 'msg-queue-route-fallback'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: primaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedSender({
      id: secondaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-route-fallback-1',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId: primaryId,
    })
    await seedRoute({
      id: 'route-queue-route-fallback-2',
      tenantId,
      purpose: 'otp',
      priority: 2,
      senderId: secondaryId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, routeIndex: 99 }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.active_sender_id).toBe(primaryId)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: primaryId,
      status: 'SUCCESS',
    })
  })

  it('passes the rendered OTP and trace context to the provider adapter', async () => {
    const tenantId = 'ten_queue_adapter_args'
    const senderId = 'sender-queue-adapter-args'
    const messageId = 'msg-queue-adapter-args'
    const captured: ProviderMessageRequest[] = []

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-adapter-args',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const options: QueueHandlerOptions = {
      createAdapter: (): ProviderAdapter => ({
        send: async (
          input: ProviderMessageRequest,
        ): Promise<ProviderSendResult> => {
          captured.push(input)
          return {
            ok: true,
            providerMessageId: 'mock_adapter_args',
            latencyMs: 0,
          }
        },
      }),
    }

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, traceparent: TRACEPARENT }),
    )

    await handleQueueBatch(createBatch([message]), env, options)

    assertAcked(state)
    expect(captured).toHaveLength(1)

    const request = captured[0]
    if (request === undefined) throw new Error('Expected one adapter call')

    expect(request.to).toBe(OTP_TO)
    expect(request.text).toContain(OTP_CODE)
    expect(request.sender).toBe(SENDER_IDENTIFIER)
    expect(request.requestId).toBe(REQUEST_ID)
    expect(request.traceparent).toBe(TRACEPARENT)
    expect(request.idempotencyKey).toBe(`${messageId}:1`)
    expect(request.timeoutMs).toBe(4000)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.provider_message_id).toBe('mock_adapter_args')
  })

  it('treats a thrown adapter error as NETWORK_ERROR and fails over', async () => {
    const tenantId = 'ten_queue_adapter_crash'
    const primaryId = 'sender-queue-adapter-crash-primary'
    const secondaryId = 'sender-queue-adapter-crash-secondary'
    const messageId = 'msg-queue-adapter-crash'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: primaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedSender({
      id: secondaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-adapter-crash-1',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId: primaryId,
    })
    await seedRoute({
      id: 'route-queue-adapter-crash-2',
      tenantId,
      purpose: 'otp',
      priority: 2,
      senderId: secondaryId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    let calls = 0
    const options: QueueHandlerOptions = {
      createAdapter: (): ProviderAdapter => ({
        send: async (): Promise<ProviderSendResult> => {
          calls += 1
          if (calls === 1) throw new Error('unexpected crash')
          return {
            ok: true,
            providerMessageId: 'mock_after_crash',
            latencyMs: 0,
          }
        },
      }),
    }

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env, options)

    assertAcked(state)
    expect(calls).toBe(2)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.active_sender_id).toBe(secondaryId)
    expect(stored?.provider_message_id).toBe('mock_after_crash')

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: primaryId,
      status: 'FAILED_PROVIDER',
      error_summary: 'NETWORK_ERROR',
    })
    expect(attempts[1]).toMatchObject({
      attempt_no: 2,
      sender_id: secondaryId,
      status: 'SUCCESS',
      error_summary: null,
    })

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 0 })
  })

  it('puts a rate-limited primary into cooldown and fails over', async () => {
    const tenantId = 'ten_queue_rate_limit'
    const primaryId = 'sender-queue-rate-limit-primary'
    const secondaryId = 'sender-queue-rate-limit-secondary'
    const messageId = 'msg-queue-rate-limit'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: primaryId,
      tenantId,
      credentials: { simulate: 'rate_limit' },
    })
    await seedSender({
      id: secondaryId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-rate-limit-1',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId: primaryId,
    })
    await seedRoute({
      id: 'route-queue-rate-limit-2',
      tenantId,
      purpose: 'otp',
      priority: 2,
      senderId: secondaryId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')
    expect(stored?.active_sender_id).toBe(secondaryId)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({
      sender_id: primaryId,
      status: 'FAILED_PROVIDER',
      error_summary: 'RATE_LIMITED',
    })

    // The 429 cooldown is applied to the primary sender's DO.
    const primaryStatus = await readPacerStatus(primaryId)
    expect(primaryStatus.cooldownUntilMs).toBeGreaterThan(0)
    expect(primaryStatus.cooldownUntilMs).toBeGreaterThan(Date.now())
  })

  // -------------------------------------------------------------------------
  // 2b. WAHA provider (real adapter, mocked HTTP)
  // -------------------------------------------------------------------------

  describe('waha sender', () => {
    const WAHA_API_KEY = 'waha-queue-secret-api-key'
    const WAHA_CREDENTIALS = {
      baseUrl: 'https://waha.example.com/',
      apiKey: WAHA_API_KEY,
    }

    interface WahaCall {
      readonly url: string
      readonly apiKey: string | null
      readonly body: Record<string, unknown>
    }

    /**
     * Production adapters from the real registry; only WAHA's outbound HTTP is
     * replaced. `mock_wa` routes keep the in-memory adapter.
     */
    function wahaHttp(responder: () => Response | Promise<Response>): {
      readonly options: QueueHandlerOptions
      readonly calls: WahaCall[]
    } {
      const calls: WahaCall[] = []
      const fetchImpl: FetchImplementation = async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const parsed: unknown = JSON.parse(rawBody)
        calls.push({
          url,
          apiKey: new Headers(init?.headers).get('x-api-key'),
          body: isRecord(parsed) ? parsed : {},
        })
        return responder()
      }

      return {
        options: {
          createAdapter: (providerType) =>
            createProviderAdapter(providerType, { fetchImpl }),
        },
        calls,
      }
    }

    async function seedWahaFailoverPair(input: {
      readonly tenantId: string
      readonly wahaId: string
      readonly fallbackId: string
      readonly messageId: string
    }): Promise<void> {
      await seedTenant(input.tenantId, 5)
      await seedSender({
        id: input.wahaId,
        tenantId: input.tenantId,
        providerType: 'waha',
        credentials: WAHA_CREDENTIALS,
      })
      await seedSender({
        id: input.fallbackId,
        tenantId: input.tenantId,
        credentials: { simulate: 'success' },
      })
      await seedRoute({
        id: `${input.wahaId}-route`,
        tenantId: input.tenantId,
        purpose: 'otp',
        priority: 1,
        senderId: input.wahaId,
      })
      await seedRoute({
        id: `${input.fallbackId}-route`,
        tenantId: input.tenantId,
        purpose: 'otp',
        priority: 2,
        senderId: input.fallbackId,
      })
      await seedMessage({
        messageId: input.messageId,
        tenantId: input.tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })
    }

    function expectNoSecretsInLogs(lines: readonly CapturedLogLine[]): void {
      const serialized = JSON.stringify(lines)
      expect(serialized).not.toContain(WAHA_API_KEY)
      expect(serialized).not.toContain('waha.example.com')
      expect(serialized).not.toContain(OTP_TO)
      expect(serialized).not.toContain('628123456789')
      expect(serialized).not.toContain(OTP_CODE)
    }

    it('delivers an OTP through a waha primary and records provider_type waha', async () => {
      const tenantId = 'ten_queue_waha_success'
      const senderId = 'sender-queue-waha-success'
      const messageId = 'msg-queue-waha-success'
      const metrics = withMetricsRecorder()
      const lines = captureStructuredLogs()
      const http = wahaHttp(
        () =>
          new Response(
            JSON.stringify({
              id: { _serialized: 'true_628123456789@c.us_3EB0QUEUE0001' },
            }),
            { status: 201, headers: JSON_HEADERS },
          ),
      )

      await seedTenant(tenantId, 5)
      await seedSender({
        id: senderId,
        tenantId,
        providerType: 'waha',
        credentials: WAHA_CREDENTIALS,
      })
      await seedRoute({
        id: 'route-queue-waha-success',
        tenantId,
        purpose: 'otp',
        priority: 1,
        senderId,
      })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )

      await handleQueueBatch(createBatch([message]), metrics.env, http.options)

      assertAcked(state)

      expect(http.calls).toHaveLength(1)
      const call = http.calls[0]
      expect(call?.url).toBe('https://waha.example.com/api/sendText')
      expect(call?.apiKey).toBe(WAHA_API_KEY)
      expect(call?.body['session']).toBe('default')
      expect(call?.body['chatId']).toBe('628123456789@c.us')
      expect(String(call?.body['text'])).toContain(OTP_CODE)

      const stored = await readMessage(messageId)
      expect(stored?.status).toBe('SENT')
      // No PII at rest: the serialized id's recipient JID is never persisted.
      expect(stored?.provider_message_id).toBe('3EB0QUEUE0001')
      expect(stored?.active_sender_id).toBe(senderId)
      expect(stored?.payload_enc).toBeNull()
      expect(stored?.recipient_enc).toBeNull()

      const attempts = await readAttempts(messageId)
      expect(attempts).toHaveLength(1)
      expect(attempts[0]).toMatchObject({
        attempt_no: 1,
        sender_id: senderId,
        provider_type: 'waha',
        status: 'SUCCESS',
        error_summary: null,
      })

      expect(await readWallet(tenantId)).toEqual({
        available_credits: 4,
        reserved_credits: 0,
      })
      expect(metrics.points[0]?.blobs).toEqual([tenantId, 'otp', 'waha', 'SENT'])
      expectNoSecretsInLogs(lines)
    })

    it.each([
      { status: 401, reason: 'INVALID_CREDENTIALS', label: 'wrong API key' },
      { status: 422, reason: 'PROVIDER_REJECTED', label: 'session not WORKING' },
      { status: 404, reason: 'PROVIDER_REJECTED', label: 'unknown session' },
    ])(
      'fails over from a waha primary answering $status ($label) without cooldown',
      async ({ status, reason }) => {
        const tenantId = `ten_queue_waha_${status}`
        const wahaId = `sender-queue-waha-${status}`
        const fallbackId = `sender-queue-waha-${status}-fallback`
        const messageId = `msg-queue-waha-${status}`
        const lines = captureStructuredLogs()
        const http = wahaHttp(
          () =>
            new Response(
              JSON.stringify({
                error: `rejected key=${WAHA_API_KEY} chat=628123456789@c.us`,
              }),
              { status, headers: JSON_HEADERS },
            ),
        )

        await seedWahaFailoverPair({ tenantId, wahaId, fallbackId, messageId })

        const { message, state } = createFakeMessage(
          messageJob({ tenantId, messageId }),
        )

        await handleQueueBatch(createBatch([message]), env, http.options)

        assertAcked(state)
        expect(http.calls).toHaveLength(1)

        const stored = await readMessage(messageId)
        expect(stored?.status).toBe('SENT')
        expect(stored?.active_sender_id).toBe(fallbackId)
        expect(stored?.provider_message_id).toMatch(/^mock_/)

        const attempts = await readAttempts(messageId)
        expect(attempts).toHaveLength(2)
        expect(attempts[0]).toMatchObject({
          attempt_no: 1,
          sender_id: wahaId,
          provider_type: 'waha',
          status: 'FAILED_PROVIDER',
          error_summary: reason,
        })
        expect(attempts[1]).toMatchObject({
          attempt_no: 2,
          sender_id: fallbackId,
          provider_type: 'mock_wa',
          status: 'SUCCESS',
        })

        // A permanent rejection is not a rate limit: no pacer cooldown.
        const wahaPacer = await readPacerStatus(wahaId)
        expect(wahaPacer.cooldownUntilMs).toBe(0)

        expect(await readWallet(tenantId)).toEqual({
          available_credits: 4,
          reserved_credits: 0,
        })
        expectNoSecretsInLogs(lines)
      },
    )

    it('puts a waha sender answering 429 into cooldown and fails over', async () => {
      const tenantId = 'ten_queue_waha_429'
      const wahaId = 'sender-queue-waha-429'
      const fallbackId = 'sender-queue-waha-429-fallback'
      const messageId = 'msg-queue-waha-429'
      const http = wahaHttp(
        () =>
          new Response('too many requests', {
            status: 429,
            headers: { 'retry-after': '30' },
          }),
      )

      await seedWahaFailoverPair({ tenantId, wahaId, fallbackId, messageId })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )

      await handleQueueBatch(createBatch([message]), env, http.options)

      assertAcked(state)

      const stored = await readMessage(messageId)
      expect(stored?.status).toBe('SENT')
      expect(stored?.active_sender_id).toBe(fallbackId)

      const attempts = await readAttempts(messageId)
      expect(attempts[0]).toMatchObject({
        sender_id: wahaId,
        provider_type: 'waha',
        status: 'FAILED_PROVIDER',
        error_summary: 'RATE_LIMITED',
      })

      const wahaPacer = await readPacerStatus(wahaId)
      expect(wahaPacer.cooldownUntilMs).toBeGreaterThan(Date.now())
    })

    it.each([
      {
        label: '503',
        respond: (): Response => new Response('unavailable', { status: 503 }),
        attemptStatus: 'FAILED_PROVIDER',
        reason: 'PROVIDER_SERVER_ERROR',
      },
      {
        label: 'network timeout',
        respond: (): Response => {
          throw new DOMException('The operation timed out', 'TimeoutError')
        },
        attemptStatus: 'TIMEOUT',
        reason: 'TIMEOUT',
      },
    ])(
      'fails over from a waha primary on a retryable $label',
      async ({ label, respond, attemptStatus, reason }) => {
        const slug = label.replace(/\W+/g, '-')
        const tenantId = `ten_queue_waha_${slug}`
        const wahaId = `sender-queue-waha-${slug}`
        const fallbackId = `sender-queue-waha-${slug}-fallback`
        const messageId = `msg-queue-waha-${slug}`
        const http = wahaHttp(respond)

        await seedWahaFailoverPair({ tenantId, wahaId, fallbackId, messageId })

        const { message, state } = createFakeMessage(
          messageJob({ tenantId, messageId }),
        )

        await handleQueueBatch(createBatch([message]), env, http.options)

        assertAcked(state)

        const stored = await readMessage(messageId)
        expect(stored?.status).toBe('SENT')
        expect(stored?.active_sender_id).toBe(fallbackId)

        const attempts = await readAttempts(messageId)
        expect(attempts).toHaveLength(2)
        expect(attempts[0]).toMatchObject({
          sender_id: wahaId,
          provider_type: 'waha',
          status: attemptStatus,
          error_summary: reason,
        })

        const wahaPacer = await readPacerStatus(wahaId)
        expect(wahaPacer.cooldownUntilMs).toBe(0)
      },
    )
  })

  // -------------------------------------------------------------------------
  // 2c. Resend provider (real adapter, mocked HTTP)
  // -------------------------------------------------------------------------

  describe('resend sender', () => {
    const RESEND_API_KEY = 're_queue_secret_api_key'
    const RESEND_FROM = 'Kuller OTP <otp@mail.example.com>'
    const RESEND_EMAIL_TO = 'budi.santoso@example.co.id'
    const RESEND_ID = '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794'
    const FALLBACK_WEBHOOK_URL = 'https://hooks.example.com/email'

    interface ResendHttpCall {
      readonly url: string
      readonly authorization: string | null
      readonly userAgent: string | null
      readonly idempotencyKey: string | null
      readonly body: Record<string, unknown>
    }

    /**
     * Production adapters from the real registry with outbound HTTP replaced:
     * `api.resend.com` answers through `resend`, any other URL (the
     * `email_webhook` fallback receiver) answers `200 { id: "webhook_ok" }`.
     */
    function resendHttp(resend: () => Response | Promise<Response>): {
      readonly options: QueueHandlerOptions
      readonly calls: ResendHttpCall[]
    } {
      const calls: ResendHttpCall[] = []
      const fetchImpl: FetchImplementation = async (input, init) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        const headers = new Headers(init?.headers)
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const parsed: unknown = JSON.parse(rawBody)
        calls.push({
          url,
          authorization: headers.get('authorization'),
          userAgent: headers.get('user-agent'),
          idempotencyKey: headers.get('idempotency-key'),
          body: isRecord(parsed) ? parsed : {},
        })

        if (url === 'https://api.resend.com/emails') return resend()
        return new Response(JSON.stringify({ id: 'webhook_ok' }), {
          status: 200,
          headers: JSON_HEADERS,
        })
      }

      return {
        options: {
          createAdapter: (providerType) =>
            createProviderAdapter(providerType, { fetchImpl }),
        },
        calls,
      }
    }

    async function seedResendRoutes(input: {
      readonly tenantId: string
      readonly purpose: 'otp' | 'notification'
      readonly resendId: string
      readonly fallbackId?: string
    }): Promise<void> {
      await seedTenant(input.tenantId, 5)
      await seedSender({
        id: input.resendId,
        tenantId: input.tenantId,
        providerType: 'resend',
        senderIdentifier: RESEND_FROM,
        credentials: { apiKey: RESEND_API_KEY },
      })
      await seedRoute({
        id: `${input.resendId}-route`,
        tenantId: input.tenantId,
        purpose: input.purpose,
        priority: 1,
        senderId: input.resendId,
      })

      if (input.fallbackId !== undefined) {
        await seedSender({
          id: input.fallbackId,
          tenantId: input.tenantId,
          providerType: 'email_webhook',
          senderIdentifier: 'otp@hooks.example.com',
          credentials: { url: FALLBACK_WEBHOOK_URL, bearerToken: SENDER_SECRET },
        })
        await seedRoute({
          id: `${input.fallbackId}-route`,
          tenantId: input.tenantId,
          purpose: input.purpose,
          priority: 2,
          senderId: input.fallbackId,
        })
      }
    }

    function expectNoSecretsInLogs(lines: readonly CapturedLogLine[]): void {
      const serialized = JSON.stringify(lines)
      for (const secret of [
        RESEND_API_KEY,
        RESEND_EMAIL_TO,
        'budi.santoso',
        OTP_CODE,
        NOTIF_TEXT,
        SENDER_SECRET,
      ]) {
        expect(serialized).not.toContain(secret)
      }
    }

    it.each([
      {
        purpose: 'otp',
        queueName: 'kuller-otp-queue',
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
        subject: 'Kode Verifikasi OTP',
      },
      {
        purpose: 'notification',
        queueName: 'kuller-notif-queue',
        payload: { text: NOTIF_TEXT },
        isSensitive: false,
        subject: 'Notifikasi',
      },
    ] as const)(
      'delivers an email $purpose through Resend and records provider_type resend',
      async ({ purpose, queueName, payload, isSensitive, subject }) => {
        const tenantId = `ten_queue_resend_${purpose}`
        const resendId = `sender-queue-resend-${purpose}`
        const messageId = `msg-queue-resend-${purpose}`
        const metrics = withMetricsRecorder()
        const lines = captureStructuredLogs()
        const http = resendHttp(
          () =>
            new Response(JSON.stringify({ id: RESEND_ID }), {
              status: 200,
              headers: JSON_HEADERS,
            }),
        )

        await seedResendRoutes({ tenantId, purpose, resendId })
        await seedMessage({
          messageId,
          tenantId,
          purpose,
          recipient: RESEND_EMAIL_TO,
          payload,
          isSensitive,
        })

        const { message, state } = createFakeMessage(
          messageJob({ tenantId, messageId, purpose }),
        )
        await handleQueueBatch(
          createBatch([message], queueName),
          metrics.env,
          http.options,
        )

        assertAcked(state)

        expect(http.calls).toHaveLength(1)
        const call = http.calls[0]
        expect(call?.url).toBe('https://api.resend.com/emails')
        expect(call?.authorization).toBe(`Bearer ${RESEND_API_KEY}`)
        expect(call?.userAgent).toBeTruthy()
        expect(call?.idempotencyKey).toBe(`${messageId}:1`)
        expect(call?.body['from']).toBe(RESEND_FROM)
        expect(call?.body['to']).toEqual([RESEND_EMAIL_TO])
        expect(call?.body['subject']).toBe(subject)
        expect(String(call?.body['text'])).toContain(
          purpose === 'otp' ? OTP_CODE : NOTIF_TEXT,
        )

        const stored = await readMessage(messageId)
        expect(stored).toMatchObject({
          status: 'SENT',
          provider_message_id: RESEND_ID,
          active_sender_id: resendId,
          failure_code: null,
        })
        if (isSensitive) {
          expect(stored?.recipient_enc).toBeNull()
          expect(stored?.payload_enc).toBeNull()
        }

        // `delivery_attempts.provider_type` CHECK accepts `resend` (0007).
        expect(await readAttempts(messageId)).toEqual([
          expect.objectContaining({
            attempt_no: 1,
            sender_id: resendId,
            provider_type: 'resend',
            status: 'SUCCESS',
            error_summary: null,
          }),
        ])
        expect(await readWallet(tenantId)).toEqual({
          available_credits: 4,
          reserved_credits: 0,
        })
        expect(metrics.points[0]?.blobs).toEqual([
          tenantId,
          purpose,
          'resend',
          'SENT',
        ])
        expectNoSecretsInLogs(lines)
        expect(JSON.stringify(metrics.points)).not.toContain(RESEND_EMAIL_TO)
      },
    )

    it('puts a resend sender answering 429 into cooldown and fails over to an email_webhook fallback', async () => {
      const tenantId = 'ten_queue_resend_429'
      const resendId = 'sender-queue-resend-429'
      const fallbackId = 'sender-queue-resend-429-fallback'
      const messageId = 'msg-queue-resend-429'
      const lines = captureStructuredLogs()
      const http = resendHttp(
        () =>
          new Response(
            JSON.stringify({
              statusCode: 429,
              name: 'daily_quota_exceeded',
              message: `quota exceeded for ${RESEND_EMAIL_TO} key=${RESEND_API_KEY}`,
            }),
            { status: 429, headers: { ...JSON_HEADERS, 'retry-after': '30' } },
          ),
      )

      await seedResendRoutes({ tenantId, purpose: 'otp', resendId, fallbackId })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: RESEND_EMAIL_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )
      await handleQueueBatch(createBatch([message]), env, http.options)

      assertAcked(state)
      expect(http.calls.map((call) => call.url)).toEqual([
        'https://api.resend.com/emails',
        FALLBACK_WEBHOOK_URL,
      ])

      expect(await readMessage(messageId)).toMatchObject({
        status: 'SENT',
        active_sender_id: fallbackId,
        provider_message_id: 'webhook_ok',
      })

      const attempts = await readAttempts(messageId)
      expect(attempts).toHaveLength(2)
      expect(attempts[0]).toMatchObject({
        attempt_no: 1,
        sender_id: resendId,
        provider_type: 'resend',
        status: 'FAILED_PROVIDER',
        error_summary: 'RATE_LIMITED',
      })
      expect(attempts[1]).toMatchObject({
        attempt_no: 2,
        sender_id: fallbackId,
        provider_type: 'email_webhook',
        status: 'SUCCESS',
      })

      expect((await readPacerStatus(resendId)).cooldownUntilMs).toBeGreaterThan(
        Date.now(),
      )
      expect(await readWallet(tenantId)).toEqual({
        available_credits: 4,
        reserved_credits: 0,
      })
      expectNoSecretsInLogs(lines)
      expect(JSON.stringify(lines)).not.toContain('daily_quota_exceeded')
    })

    it('fails over without cooldown when Resend rejects the sender domain with 403', async () => {
      const tenantId = 'ten_queue_resend_403'
      const resendId = 'sender-queue-resend-403'
      const fallbackId = 'sender-queue-resend-403-fallback'
      const messageId = 'msg-queue-resend-403'
      const lines = captureStructuredLogs()
      const http = resendHttp(
        () =>
          new Response(
            JSON.stringify({
              statusCode: 403,
              name: 'validation_error',
              message: 'The mail.example.com domain is not verified.',
            }),
            { status: 403, headers: JSON_HEADERS },
          ),
      )

      await seedResendRoutes({ tenantId, purpose: 'otp', resendId, fallbackId })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: RESEND_EMAIL_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )
      await handleQueueBatch(createBatch([message]), env, http.options)

      assertAcked(state)
      expect(await readMessage(messageId)).toMatchObject({
        status: 'SENT',
        active_sender_id: fallbackId,
      })
      expect((await readAttempts(messageId))[0]).toMatchObject({
        sender_id: resendId,
        provider_type: 'resend',
        status: 'FAILED_PROVIDER',
        error_summary: 'INVALID_CREDENTIALS',
      })
      // A permanent rejection is not a rate limit: no pacer cooldown.
      expect((await readPacerStatus(resendId)).cooldownUntilMs).toBe(0)
      expectNoSecretsInLogs(lines)
      expect(JSON.stringify(lines)).not.toContain('not verified')
    })
  })

  // -------------------------------------------------------------------------
  // 3. Every route fails
  // -------------------------------------------------------------------------

  it('marks an OTP FAILED and releases credits after every route fails', async () => {
    const tenantId = 'ten_queue_failed_otp'
    const senderId = 'sender-queue-failed-otp'
    const messageId = 'msg-queue-failed-otp'
    const metrics = withMetricsRecorder()

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'failure' },
    })
    await seedRoute({
      id: 'route-queue-failed-otp',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), metrics.env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('SIMULATED_FAILURE')
    expect(stored?.active_sender_id).toBe(senderId)
    expect(stored?.payload_enc).toBeNull()
    expect(stored?.recipient_enc).toBeNull()

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 5, reserved_credits: 0 })

    const ledger = await readLedger(messageId)
    expect(ledger.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'RELEASE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      status: 'FAILED_PROVIDER',
      error_summary: 'SIMULATED_FAILURE',
    })

    expect(metrics.points).toHaveLength(1)
    expect(metrics.points[0]?.blobs).toEqual([
      tenantId,
      'otp',
      'mock_wa',
      'FAILED',
    ])
  })

  it('marks a notification FAILED, releases credits and keeps non-sensitive ciphertext', async () => {
    const tenantId = 'ten_queue_failed_notif'
    const senderId = 'sender-queue-failed-notif'
    const messageId = 'msg-queue-failed-notif'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'timeout' },
    })
    await seedRoute({
      id: 'route-queue-failed-notif',
      tenantId,
      purpose: 'notification',
      priority: 1,
      senderId,
    })
    const ciphered = await seedMessage({
      messageId,
      tenantId,
      purpose: 'notification',
      recipient: NOTIF_TO,
      payload: { text: NOTIF_TEXT },
      isSensitive: false,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, purpose: 'notification' }),
    )

    await handleQueueBatch(createBatch([message], 'kuller-notif-queue'), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('TIMEOUT')
    // Non-sensitive rows keep their ciphertext for later inspection.
    expect(stored?.payload_enc).toBe(ciphered.payloadEnc)
    expect(stored?.recipient_enc).toBe(ciphered.recipientEnc)

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 5, reserved_credits: 0 })

    const ledger = await readLedger(messageId)
    expect(ledger.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'RELEASE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      status: 'TIMEOUT',
      error_summary: 'TIMEOUT',
    })
  })

  // -------------------------------------------------------------------------
  // Recipient channel guard (email <-> email_webhook, WhatsApp <-> WA)
  // -------------------------------------------------------------------------

  describe('recipient channel guard', () => {
    const EMAIL_TO = 'budi.santoso@example.co.id'
    const EMAIL_LOCAL_PART = 'budi.santoso'
    const EMAIL_SENDER_IDENTIFIER = 'otp@hooks.example.com'

    interface RecordedSend {
      readonly providerType: ProviderType
      readonly to: string
      readonly sender: string
    }

    /**
     * Adapter seam recording which provider received which recipient. Types in
     * `failing` answer a retryable `SIMULATED_FAILURE`; all others succeed.
     */
    function recordingAdapters(failing: readonly ProviderType[] = []): {
      readonly options: QueueHandlerOptions
      readonly sends: RecordedSend[]
    } {
      const sends: RecordedSend[] = []
      return {
        sends,
        options: {
          createAdapter: (providerType): ProviderAdapter => ({
            send: async (
              request: ProviderMessageRequest,
            ): Promise<ProviderSendResult> => {
              sends.push({
                providerType,
                to: request.to,
                sender: request.sender,
              })
              return failing.includes(providerType)
                ? {
                    ok: false,
                    retryable: true,
                    reason: 'SIMULATED_FAILURE',
                    latencyMs: 1,
                  }
                : {
                    ok: true,
                    providerMessageId: `${providerType}_ok`,
                    latencyMs: 1,
                  }
            },
          }),
        },
      }
    }

    /** Route order: WhatsApp (`mock_wa`) first, then `email_webhook`. */
    async function seedMixedRoutes(input: {
      readonly tenantId: string
      readonly purpose: 'otp' | 'notification'
      readonly whatsAppId?: string
      readonly emailId?: string
    }): Promise<void> {
      await seedTenant(input.tenantId, 5)
      let priority = 1

      if (input.whatsAppId !== undefined) {
        await seedSender({
          id: input.whatsAppId,
          tenantId: input.tenantId,
          credentials: { simulate: 'success' },
        })
        await seedRoute({
          id: `${input.whatsAppId}-route`,
          tenantId: input.tenantId,
          purpose: input.purpose,
          priority,
          senderId: input.whatsAppId,
        })
        priority += 1
      }

      if (input.emailId !== undefined) {
        await seedSender({
          id: input.emailId,
          tenantId: input.tenantId,
          providerType: 'email_webhook',
          senderIdentifier: EMAIL_SENDER_IDENTIFIER,
          credentials: {
            url: 'https://hooks.example.com/email',
            bearerToken: SENDER_SECRET,
          },
        })
        await seedRoute({
          id: `${input.emailId}-route`,
          tenantId: input.tenantId,
          purpose: input.purpose,
          priority,
          senderId: input.emailId,
        })
      }
    }

    it.each([
      {
        purpose: 'otp',
        queueName: 'kuller-otp-queue',
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      },
      {
        purpose: 'notification',
        queueName: 'kuller-notif-queue',
        payload: { text: NOTIF_TEXT },
        isSensitive: false,
      },
    ] as const)(
      'delivers an email $purpose only through email_webhook and skips WhatsApp routes without an attempt or pacer slot',
      async ({ purpose, queueName, payload, isSensitive }) => {
        const tenantId = `ten_queue_email_${purpose}`
        const whatsAppId = `sender-queue-email-${purpose}-wa`
        const emailId = `sender-queue-email-${purpose}-email`
        const messageId = `msg-queue-email-${purpose}`
        const metrics = withMetricsRecorder()
        const logs = captureStructuredLogs()
        const adapters = recordingAdapters()

        await seedMixedRoutes({ tenantId, purpose, whatsAppId, emailId })
        await seedMessage({
          messageId,
          tenantId,
          purpose,
          recipient: EMAIL_TO,
          payload,
          isSensitive,
        })

        const { message, state } = createFakeMessage(
          messageJob({ tenantId, messageId, purpose }),
        )
        await handleQueueBatch(
          createBatch([message], queueName),
          metrics.env,
          adapters.options,
        )

        assertAcked(state)
        expect(adapters.sends).toEqual([
          {
            providerType: 'email_webhook',
            to: EMAIL_TO,
            sender: EMAIL_SENDER_IDENTIFIER,
          },
        ])

        const stored = await readMessage(messageId)
        expect(stored).toMatchObject({
          status: 'SENT',
          provider_message_id: 'email_webhook_ok',
          active_sender_id: emailId,
          failure_code: null,
        })
        if (isSensitive) {
          expect(stored?.recipient_enc).toBeNull()
          expect(stored?.payload_enc).toBeNull()
        } else {
          expect(stored?.recipient_enc).not.toBeNull()
        }

        // The WhatsApp primary is neither attempted nor paced.
        const attempts = await readAttempts(messageId)
        expect(attempts).toEqual([
          expect.objectContaining({
            attempt_no: 1,
            sender_id: emailId,
            provider_type: 'email_webhook',
            status: 'SUCCESS',
          }),
        ])
        expect((await readPacerStatus(whatsAppId)).dailySentCount).toBe(0)
        expect((await readPacerStatus(emailId)).dailySentCount).toBe(1)

        expect((await readLedger(messageId)).map((e) => e.entry_type)).toEqual([
          'RESERVE',
          'SETTLE',
        ])
        expect(metrics.points[0]?.blobs).toEqual([
          tenantId,
          purpose,
          'email_webhook',
          'SENT',
        ])

        expect(
          findLog(logs, 'queue.message.channel_routes_skipped')?.fields,
        ).toMatchObject({
          recipient_channel: 'email',
          skipped_sender_ids: [whatsAppId],
          skipped_count: 1,
          reason: 'CHANNEL_MISMATCH',
        })
        const serialized = JSON.stringify([logs, metrics.points])
        expect(serialized).not.toContain(EMAIL_TO)
        expect(serialized).not.toContain(EMAIL_LOCAL_PART)
        expect(serialized).not.toContain(SENDER_SECRET)
      },
    )

    it('never hands a WhatsApp number to an email_webhook sender: FAILED with CHANNEL_MISMATCH', async () => {
      const tenantId = 'ten_queue_wa_to_email'
      const emailId = 'sender-queue-wa-to-email'
      const messageId = 'msg-queue-wa-to-email'
      const metrics = withMetricsRecorder()
      const logs = captureStructuredLogs()
      const adapters = recordingAdapters()

      await seedMixedRoutes({ tenantId, purpose: 'otp', emailId })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )
      await handleQueueBatch(createBatch([message]), metrics.env, adapters.options)

      assertAcked(state)
      expect(adapters.sends).toEqual([])

      expect(await readMessage(messageId)).toMatchObject({
        status: 'FAILED',
        failure_code: 'CHANNEL_MISMATCH',
        recipient_enc: null,
        payload_enc: null,
      })
      expect(await readAttempts(messageId)).toEqual([])
      expect((await readPacerStatus(emailId)).dailySentCount).toBe(0)
      expect(await readWallet(tenantId)).toEqual({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect((await readLedger(messageId)).map((e) => e.entry_type)).toEqual([
        'RESERVE',
        'RELEASE',
      ])
      expect(metrics.points[0]?.blobs).toEqual([
        tenantId,
        'otp',
        'unknown',
        'FAILED',
      ])
      expect(
        findLog(logs, 'queue.message.channel_mismatch')?.fields,
      ).toMatchObject({
        error_code: 'CHANNEL_MISMATCH',
        recipient_channel: 'whatsapp',
      })
      expect(JSON.stringify(logs)).not.toContain('628123456789')
    })

    it('does not fail over from a failing WhatsApp primary to an email_webhook fallback', async () => {
      const tenantId = 'ten_queue_wa_no_email_failover'
      const whatsAppId = 'sender-queue-wa-no-email-failover-wa'
      const emailId = 'sender-queue-wa-no-email-failover-email'
      const messageId = 'msg-queue-wa-no-email-failover'
      const adapters = recordingAdapters(['mock_wa'])

      await seedMixedRoutes({ tenantId, purpose: 'otp', whatsAppId, emailId })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )
      await handleQueueBatch(createBatch([message]), env, adapters.options)

      assertAcked(state)
      expect(adapters.sends).toEqual([
        { providerType: 'mock_wa', to: OTP_TO, sender: SENDER_IDENTIFIER },
      ])
      expect(await readMessage(messageId)).toMatchObject({
        status: 'FAILED',
        failure_code: 'SIMULATED_FAILURE',
        active_sender_id: whatsAppId,
      })
      expect(await readAttempts(messageId)).toEqual([
        expect.objectContaining({
          attempt_no: 1,
          sender_id: whatsAppId,
          provider_type: 'mock_wa',
          status: 'FAILED_PROVIDER',
        }),
      ])
      expect(await readWallet(tenantId)).toEqual({
        available_credits: 5,
        reserved_credits: 0,
      })
    })

    it('fails closed with INVALID_RECIPIENT when the stored recipient matches no channel', async () => {
      const tenantId = 'ten_queue_invalid_recipient'
      const messageId = 'msg-queue-invalid-recipient'
      const logs = captureStructuredLogs()
      const adapters = recordingAdapters()

      await seedMixedRoutes({
        tenantId,
        purpose: 'otp',
        whatsAppId: 'sender-queue-invalid-recipient-wa',
        emailId: 'sender-queue-invalid-recipient-email',
      })
      // Un-normalized legacy shape: neither `+628…` nor an email address.
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: '08123456789',
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )
      await handleQueueBatch(createBatch([message]), env, adapters.options)

      assertAcked(state)
      expect(adapters.sends).toEqual([])
      expect(await readMessage(messageId)).toMatchObject({
        status: 'FAILED',
        failure_code: 'INVALID_RECIPIENT',
        recipient_enc: null,
        payload_enc: null,
      })
      expect(await readAttempts(messageId)).toEqual([])
      expect(await readWallet(tenantId)).toEqual({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(findLog(logs, 'queue.message.invalid_recipient')).toBeDefined()
      expect(JSON.stringify(logs)).not.toContain('08123456789')
    })
  })

  it('fails a message with NO_ACTIVE_CHANNEL and releases credits', async () => {
    const tenantId = 'ten_queue_no_channel'
    const messageId = 'msg-queue-no-channel'

    await seedTenant(tenantId, 5)
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('NO_ACTIVE_CHANNEL')
    expect(stored?.payload_enc).toBeNull()
    expect(stored?.recipient_enc).toBeNull()

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 5, reserved_credits: 0 })

    const ledger = await readLedger(messageId)
    expect(ledger.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'RELEASE',
    ])
  })

  it('fails closed with PAYLOAD_UNAVAILABLE when ciphertext is missing', async () => {
    const tenantId = 'ten_queue_payload_unavailable'
    const messageId = 'msg-queue-payload-unavailable'

    await seedTenant(tenantId, 5)
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
      corrupt: 'missing',
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('PAYLOAD_UNAVAILABLE')
    expect(stored?.payload_enc).toBeNull()
    expect(stored?.recipient_enc).toBeNull()

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 5, reserved_credits: 0 })
  })

  it('fails closed with DECRYPT_FAILED on an unreadable payload', async () => {
    const tenantId = 'ten_queue_decrypt_failed'
    const messageId = 'msg-queue-decrypt-failed'

    await seedTenant(tenantId, 5)
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
      corrupt: 'invalid',
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertAcked(state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('DECRYPT_FAILED')

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 5, reserved_credits: 0 })

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(0)
  })

  // -------------------------------------------------------------------------
  // 4. Pacer denial + redelivery
  // -------------------------------------------------------------------------

  it('retries when the pacer denies, then succeeds on a redelivery of the PROCESSING message', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const nowMs = Date.parse('2026-12-07T01:00:00.000Z')
    vi.setSystemTime(new Date(nowMs))

    const tenantId = 'ten_queue_pacing'
    const senderId = 'sender-queue-pacing'
    const messageId = 'msg-queue-pacing'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
      baseDelayMs: 5_000,
      jitterMs: 0,
      dailyCap: 100,
    })
    await seedRoute({
      id: 'route-queue-pacing',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    // Fill the real pacer slot so the consumer's acquire is denied (PACING).
    await acquirePacerSlot(senderId, {
      baseDelayMs: 60_000,
      jitterMs: 0,
      dailyCap: 100,
    })

    const job = messageJob({ tenantId, messageId })
    const first = createFakeMessage(job, 1)

    await handleQueueBatch(createBatch([first.message]), env)

    const delaySeconds = assertRetried(first.state)
    expect(delaySeconds).toBeGreaterThanOrEqual(1)

    const afterDenial = await readMessage(messageId)
    expect(afterDenial?.status).toBe('PROCESSING')

    const walletAfterDenial = await readWallet(tenantId)
    expect(walletAfterDenial).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })

    const ledgerAfterDenial = await readLedger(messageId)
    expect(ledgerAfterDenial.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
    ])

    const pacedAttempts = await readAttempts(messageId)
    expect(pacedAttempts).toHaveLength(1)
    expect(pacedAttempts[0]).toMatchObject({
      attempt_no: 1,
      sender_id: senderId,
      status: 'RETRY_PACED',
      error_summary: 'PACER_PACING',
    })

    // The pacer window has elapsed: redelivery resumes the PROCESSING message
    // instead of being swallowed by the atomic claim guard.
    vi.setSystemTime(new Date(nowMs + 61_000))

    const second = createFakeMessage(job, 2)
    await handleQueueBatch(createBatch([second.message]), env)

    assertAcked(second.state)

    const afterRedelivery = await readMessage(messageId)
    expect(afterRedelivery?.status).toBe('SENT')
    expect(afterRedelivery?.active_sender_id).toBe(senderId)
    expect(afterRedelivery?.payload_enc).toBeNull()
    expect(afterRedelivery?.recipient_enc).toBeNull()

    const walletAfterSuccess = await readWallet(tenantId)
    expect(walletAfterSuccess).toEqual({
      available_credits: 4,
      reserved_credits: 0,
    })

    const ledgerAfterSuccess = await readLedger(messageId)
    expect(ledgerAfterSuccess.map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'SETTLE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({
      attempt_no: 1,
      status: 'RETRY_PACED',
    })
    expect(attempts[1]).toMatchObject({
      attempt_no: 2,
      status: 'SUCCESS',
    })
  })

  it('records RETRY_PACED when the sender is in cooldown', async () => {
    const tenantId = 'ten_queue_cooldown'
    const senderId = 'sender-queue-cooldown'
    const messageId = 'msg-queue-cooldown'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-cooldown',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    await putPacerOnCooldown(senderId, 60_000)

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    assertRetried(state)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      status: 'RETRY_PACED',
      error_summary: 'PACER_COOLDOWN',
    })

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 1 })
  })

  it('records RETRY_PACED when the daily cap is exhausted', async () => {
    const tenantId = 'ten_queue_daily_cap'
    const senderId = 'sender-queue-daily-cap'
    const messageId = 'msg-queue-daily-cap'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
      dailyCap: 1,
    })
    await seedRoute({
      id: 'route-queue-daily-cap',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    // Consume the single daily slot first.
    await acquirePacerSlot(senderId, {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 1,
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env)

    // PRD §5.3: DAILY_CAP asks for exactly 3600 s, which is also the clamp cap.
    const delaySeconds = assertRetried(state)
    expect(delaySeconds).toBe(3600)

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({
      status: 'RETRY_PACED',
      error_summary: 'PACER_DAILY_CAP',
    })

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('PROCESSING')

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 1 })
  })

  // -------------------------------------------------------------------------
  // 5. Idempotency & poison pills
  // -------------------------------------------------------------------------

  it('retries a first-attempt duplicate of a PROCESSING message without sending', async () => {
    const tenantId = 'ten_queue_concurrent_duplicate'
    const senderId = 'sender-queue-concurrent-duplicate'
    const messageId = 'msg-queue-concurrent-duplicate'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-concurrent-duplicate',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
      status: 'PROCESSING',
    })

    const adapterCalls = { count: 0 }
    const options: QueueHandlerOptions = {
      createAdapter: (): ProviderAdapter => ({
        send: async (): Promise<ProviderSendResult> => {
          adapterCalls.count += 1
          return {
            ok: true,
            providerMessageId: 'should-not-be-used',
            latencyMs: 0,
          }
        },
      }),
    }

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
      1,
    )

    await handleQueueBatch(createBatch([message]), env, options)

    const delaySeconds = assertRetried(state)
    expect(delaySeconds).toBe(15)
    expect(adapterCalls.count).toBe(0)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('PROCESSING')

    const wallet = await readWallet(tenantId)
    expect(wallet).toEqual({ available_credits: 4, reserved_credits: 1 })

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(0)
  })

  it('acks a redelivered SENT message without calling a provider or adding attempts', async () => {
    const tenantId = 'ten_queue_idempotent'
    const senderId = 'sender-queue-idempotent'
    const messageId = 'msg-queue-already-sent'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-idempotent',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
      status: 'SENT',
      reserveCredits: false,
    })

    const adapterCalls = { count: 0 }
    const options: QueueHandlerOptions = {
      createAdapter: (): ProviderAdapter => ({
        send: async (): Promise<ProviderSendResult> => {
          adapterCalls.count += 1
          return {
            ok: true,
            providerMessageId: 'should-not-be-used',
            latencyMs: 0,
          }
        },
      }),
    }

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(createBatch([message]), env, options)

    assertAcked(state)
    expect(adapterCalls.count).toBe(0)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(0)

    // Nothing was settled or released again for the already-terminal message.
    const ledger = await readLedger(messageId)
    expect(ledger).toHaveLength(0)
  })

  it('acks poison-pill jobs and keeps processing the rest of the batch', async () => {
    const tenantId = 'ten_queue_poison'
    const senderId = 'sender-queue-poison'
    const messageId = 'msg-queue-poison-valid'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-poison',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    const poisonBodies: readonly unknown[] = [
      null,
      'not-a-json-object',
      { tenantId, messageId: 'msg-missing-fields' },
      {
        tenantId,
        messageId: 'msg-bad-purpose',
        requestId: REQUEST_ID,
        purpose: 'marketing',
        routeIndex: 0,
      },
      {
        tenantId,
        messageId: 'msg-bad-route',
        requestId: REQUEST_ID,
        purpose: 'otp',
        routeIndex: -1,
      },
      {
        tenantId,
        messageId: 'msg-bad-traceparent',
        requestId: REQUEST_ID,
        purpose: 'otp',
        routeIndex: 0,
        traceparent: 'not-w3c',
      },
    ]

    const poisons = poisonBodies.map((body) => createFakeMessage(body))
    const valid = createFakeMessage(messageJob({ tenantId, messageId }))

    await handleQueueBatch(
      createBatch([
        ...poisons.map((poison) => poison.message),
        valid.message,
      ]),
      env,
    )

    for (const poison of poisons) {
      assertAcked(poison.state)
    }

    assertAcked(valid.state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('SENT')

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // 6. Zero-leak
  // -------------------------------------------------------------------------

  it('never writes PII, ciphertext or credentials to logs or metrics', async () => {
    const tenantId = 'ten_queue_zero_leak'
    const senderId = 'sender-queue-zero-leak'
    const otpMessageId = 'msg-queue-zero-leak-otp'
    const notifMessageId = 'msg-queue-zero-leak-notif'
    const metrics = withMetricsRecorder()

    const captured: string[] = []
    const capture = (...args: unknown[]): void => {
      captured.push(
        args
          .map((arg) => {
            if (typeof arg === 'string') return arg
            try {
              return JSON.stringify(arg)
            } catch {
              return '[unserializable]'
            }
          })
          .join(' '),
      )
    }

    vi.spyOn(console, 'debug').mockImplementation(capture)
    vi.spyOn(console, 'info').mockImplementation(capture)
    vi.spyOn(console, 'warn').mockImplementation(capture)
    vi.spyOn(console, 'error').mockImplementation(capture)

    await seedTenant(tenantId, 10)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success', token: SENDER_SECRET },
    })
    await seedRoute({
      id: 'route-queue-zero-leak-otp',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedRoute({
      id: 'route-queue-zero-leak-notif',
      tenantId,
      purpose: 'notification',
      priority: 1,
      senderId,
    })

    const otpCipher = await seedMessage({
      messageId: otpMessageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })
    const notifCipher = await seedMessage({
      messageId: notifMessageId,
      tenantId,
      purpose: 'notification',
      recipient: NOTIF_TO,
      payload: { text: NOTIF_TEXT },
      isSensitive: false,
    })

    const otp = createFakeMessage(
      messageJob({ tenantId, messageId: otpMessageId }),
    )
    const notif = createFakeMessage(
      messageJob({
        tenantId,
        messageId: notifMessageId,
        purpose: 'notification',
      }),
    )

    await handleQueueBatch(
      createBatch([otp.message, notif.message], 'kuller-notif-queue'),
      metrics.env,
    )

    assertAcked(otp.state)
    assertAcked(notif.state)

    const logOutput = captured.join('\n')
    expect(logOutput.length).toBeGreaterThan(0)

    const forbidden = [
      OTP_TO,
      NOTIF_TO,
      OTP_CODE,
      NOTIF_TEXT,
      SENDER_SECRET,
      SENDER_IDENTIFIER,
      otpCipher.recipientEnc,
      otpCipher.payloadEnc,
      notifCipher.recipientEnc,
      notifCipher.payloadEnc,
      'payload_enc',
      'recipient_enc',
    ]

    for (const value of forbidden) {
      expect(logOutput).not.toContain(value)
    }

    const metricsOutput = JSON.stringify(metrics.points)
    for (const value of forbidden) {
      expect(metricsOutput).not.toContain(value)
    }

    expect(metrics.points).toHaveLength(2)
    for (const point of metrics.points) {
      const blobs = point.blobs ?? []
      for (const blob of blobs) {
        if (typeof blob !== 'string') continue
        expect(blob).not.toContain(OTP_TO)
        expect(blob).not.toContain(NOTIF_TO)
        expect(blob).not.toContain(OTP_CODE)
        expect(blob).not.toContain(NOTIF_TEXT)
      }
    }

    // The notification ciphertext survives the SENT scrub (non-sensitive),
    // proving the leak assertions above had real ciphertext to look for.
    const notifRow = await readMessage(notifMessageId)
    expect(notifRow?.payload_enc).toBe(notifCipher.payloadEnc)

    // And the OTP payload is still decryptable right up to the scrub, so the
    // flow does not depend on weakened encryption.
    const otpRow = await readMessage(otpMessageId)
    expect(otpRow?.payload_enc).toBeNull()
  })

  // -------------------------------------------------------------------------
  // 7. Terminal races
  // -------------------------------------------------------------------------

  it('does not send when the message turns terminal between the pacer grant and adapter.send()', async () => {
    const tenantId = 'ten_queue_terminal_before_send'
    const senderId = 'sender-queue-terminal-before-send'
    const messageId = 'msg-queue-terminal-before-send'
    const logs = captureStructuredLogs()
    const adapterCalls = { count: 0 }

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-terminal-before-send',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
    })

    // The real DO grants the slot, then another actor finalizes the message
    // before this consumer reaches `updateActiveSender` / `adapter.send()`.
    const racingEnv = withPacerAcquireInterceptor(env, async (realAcquire) => {
      const granted = await realAcquire()
      await finalizeConcurrently(tenantId, messageId)
      return granted
    })

    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId }),
    )

    await handleQueueBatch(
      createBatch([message]),
      racingEnv,
      countingAdapterOptions(adapterCalls),
    )

    assertAcked(state)
    expect(adapterCalls.count).toBe(0)

    const stored = await readMessage(messageId)
    expect(stored).toMatchObject({
      status: 'FAILED',
      failure_code: 'CONCURRENT_FINALIZE',
      // The no-op guard never recorded this sender as active.
      active_sender_id: null,
      payload_enc: null,
      recipient_enc: null,
    })

    // The winner owns the ledger; this consumer neither settles nor releases.
    expect((await readLedger(messageId)).map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
    ])
    expect(await readAttempts(messageId)).toHaveLength(0)
    expect(findLog(logs, 'queue.message.terminal_before_send')?.fields).toMatchObject({
      sender_id: senderId,
    })
  })

  it.each([
    ['SENT', true],
    ['FAILED', false],
  ] as const)(
    'acks without touching the ledger when another consumer wins the %s race',
    async (targetStatus, providerSucceeds) => {
      const tenantId = `ten_queue_race_${targetStatus.toLowerCase()}`
      const senderId = `sender-queue-race-${targetStatus.toLowerCase()}`
      const messageId = `msg-queue-race-${targetStatus.toLowerCase()}`
      const metrics = withMetricsRecorder()
      const logs = captureStructuredLogs()

      await seedTenant(tenantId, 5)
      await seedSender({
        id: senderId,
        tenantId,
        credentials: { simulate: 'success' },
      })
      await seedRoute({
        id: `route-queue-race-${targetStatus.toLowerCase()}`,
        tenantId,
        purpose: 'otp',
        priority: 1,
        senderId,
      })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
      })

      // While the provider call is in flight, a concurrent consumer finalizes.
      const options: QueueHandlerOptions = {
        createAdapter: (): ProviderAdapter => ({
          send: async (): Promise<ProviderSendResult> => {
            await finalizeConcurrently(tenantId, messageId)
            return providerSucceeds
              ? { ok: true, providerMessageId: 'mock_race', latencyMs: 0 }
              : {
                  ok: false,
                  retryable: false,
                  reason: 'PROVIDER_REJECTED',
                  latencyMs: 0,
                }
          },
        }),
      }

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )

      await handleQueueBatch(createBatch([message]), metrics.env, options)

      assertAcked(state)

      // The winner's terminal write is kept as-is.
      expect(await readMessage(messageId)).toMatchObject({
        status: 'FAILED',
        failure_code: 'CONCURRENT_FINALIZE',
        provider_message_id: null,
      })
      expect((await readLedger(messageId)).map((entry) => entry.entry_type)).toEqual([
        'RESERVE',
      ])
      expect(metrics.points).toHaveLength(0)
      expect(findLog(logs, 'queue.message.terminal_race_lost')?.fields).toMatchObject({
        target_status: targetStatus,
      })
    },
  )

  // -------------------------------------------------------------------------
  // 8. Retry exhaustion
  // -------------------------------------------------------------------------

  it('fails an OTP with PACER_EXHAUSTED when DAILY_CAP denies its 4th (last) delivery', async () => {
    const tenantId = 'ten_queue_exhausted_cap'
    const senderId = 'sender-queue-exhausted-cap'
    const messageId = 'msg-queue-exhausted-cap'
    const metrics = withMetricsRecorder()
    const logs = captureStructuredLogs()
    const adapterCalls = { count: 0 }

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
      dailyCap: 1,
    })
    await seedRoute({
      id: 'route-queue-exhausted-cap',
      tenantId,
      purpose: 'otp',
      priority: 1,
      senderId,
    })
    // Earlier deliveries already claimed the message.
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'otp',
      recipient: OTP_TO,
      payload: { code: OTP_CODE, ttlSeconds: 300 },
      isSensitive: true,
      status: 'PROCESSING',
    })
    await acquirePacerSlot(senderId, {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 1,
    })

    const job = messageJob({ tenantId, messageId })

    // Boundary: the 3rd delivery still has a retry left (max_retries = 3).
    const third = createFakeMessage(job, 3)
    await handleQueueBatch(
      createBatch([third.message], 'kuller-otp-queue'),
      metrics.env,
      countingAdapterOptions(adapterCalls),
    )
    expect(assertRetried(third.state)).toBe(3600)
    expect((await readMessage(messageId))?.status).toBe('PROCESSING')
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })

    // The 4th delivery is the last: a retry would be dropped without a DLQ.
    const fourth = createFakeMessage(job, 4)
    await handleQueueBatch(
      createBatch([fourth.message], 'kuller-otp-queue'),
      metrics.env,
      countingAdapterOptions(adapterCalls),
    )

    assertAcked(fourth.state)
    expect(adapterCalls.count).toBe(0)

    const stored = await readMessage(messageId)
    expect(stored).toMatchObject({
      status: 'FAILED',
      failure_code: 'PACER_EXHAUSTED',
      payload_enc: null,
      recipient_enc: null,
    })

    expect(await readWallet(tenantId)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
    expect((await readLedger(messageId)).map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'RELEASE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts).toHaveLength(2)
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({
        status: 'RETRY_PACED',
        error_summary: 'PACER_DAILY_CAP',
      })
    }

    expect(metrics.points).toHaveLength(1)
    expect(metrics.points[0]?.blobs).toEqual([
      tenantId,
      'otp',
      'unknown',
      'FAILED',
    ])

    expect(findLog(logs, 'queue.message.failed')?.fields).toMatchObject({
      failure_code: 'PACER_EXHAUSTED',
      attempt_count: 2,
    })
  })

  it('retries a PACING-denied notification through its 5th delivery and fails it on the 6th', async () => {
    const tenantId = 'ten_queue_exhausted_pacing'
    const senderId = 'sender-queue-exhausted-pacing'
    const messageId = 'msg-queue-exhausted-pacing'

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-exhausted-pacing',
      tenantId,
      purpose: 'notification',
      priority: 1,
      senderId,
    })
    const ciphered = await seedMessage({
      messageId,
      tenantId,
      purpose: 'notification',
      recipient: NOTIF_TO,
      payload: { text: NOTIF_TEXT },
      isSensitive: false,
      status: 'PROCESSING',
    })
    // Occupy the pacer for a minute so every acquire below is PACING.
    await acquirePacerSlot(senderId, {
      baseDelayMs: 60_000,
      jitterMs: 0,
      dailyCap: 100,
    })

    const job = messageJob({ tenantId, messageId, purpose: 'notification' })

    // `kuller-notif-queue` has max_retries = 5, so the 5th delivery retries.
    const fifth = createFakeMessage(job, 5)
    await handleQueueBatch(createBatch([fifth.message], 'kuller-notif-queue'), env)
    const delaySeconds = assertRetried(fifth.state)
    expect(delaySeconds).toBeLessThanOrEqual(60)
    expect((await readMessage(messageId))?.status).toBe('PROCESSING')

    const sixth = createFakeMessage(job, 6)
    await handleQueueBatch(createBatch([sixth.message], 'kuller-notif-queue'), env)

    assertAcked(sixth.state)

    const stored = await readMessage(messageId)
    expect(stored?.status).toBe('FAILED')
    expect(stored?.failure_code).toBe('PACER_EXHAUSTED')
    // Non-sensitive ciphertext is kept, exactly like every other FAILED path.
    expect(stored?.payload_enc).toBe(ciphered.payloadEnc)
    expect(stored?.recipient_enc).toBe(ciphered.recipientEnc)

    expect(await readWallet(tenantId)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
    expect((await readLedger(messageId)).map((entry) => entry.entry_type)).toEqual([
      'RESERVE',
      'RELEASE',
    ])

    const attempts = await readAttempts(messageId)
    expect(attempts.map((attempt) => attempt.error_summary)).toEqual([
      'PACER_PACING',
      'PACER_PACING',
    ])
  })

  // -------------------------------------------------------------------------
  // 9. Pacer unavailable
  // -------------------------------------------------------------------------

  it('retries in 5 s without touching credits while the pacer is unavailable and deliveries remain', async () => {
    const tenantId = 'ten_queue_pacer_unavailable'
    const senderId = 'sender-queue-pacer-unavailable'
    const messageId = 'msg-queue-pacer-unavailable'
    const logs = captureStructuredLogs()
    const adapterCalls = { count: 0 }

    await seedTenant(tenantId, 5)
    await seedSender({
      id: senderId,
      tenantId,
      credentials: { simulate: 'success' },
    })
    await seedRoute({
      id: 'route-queue-pacer-unavailable',
      tenantId,
      purpose: 'notification',
      priority: 1,
      senderId,
    })
    await seedMessage({
      messageId,
      tenantId,
      purpose: 'notification',
      recipient: NOTIF_TO,
      payload: { text: NOTIF_TEXT },
      isSensitive: false,
      status: 'PROCESSING',
    })

    // 4th delivery: final for the OTP queue, but the notif queue allows 6.
    const { message, state } = createFakeMessage(
      messageJob({ tenantId, messageId, purpose: 'notification' }),
      4,
    )

    await handleQueueBatch(
      createBatch([message], 'kuller-notif-queue'),
      withPacerAcquireInterceptor(env, pacerOutage),
      countingAdapterOptions(adapterCalls),
    )

    expect(assertRetried(state)).toBe(5)
    expect(adapterCalls.count).toBe(0)
    expect((await readMessage(messageId))?.status).toBe('PROCESSING')
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
    expect(await readAttempts(messageId)).toHaveLength(0)
    expect(findLog(logs, 'queue.pacer.unavailable')?.fields).toMatchObject({
      sender_id: senderId,
      error_code: 'PACER_UNAVAILABLE',
      attempt: 4,
      max_attempts: 6,
    })
  })

  it.each(['kuller-otp-queue', 'kuller-preview-queue'])(
    'fails with PACER_UNAVAILABLE on the last delivery of %s (budget 4)',
    async (queueName) => {
      const suffix = queueName.replace(/[^a-z]/g, '-')
      const tenantId = `ten_queue_pacer_down_${suffix}`
      const senderId = `sender-queue-pacer-down-${suffix}`
      const messageId = `msg-queue-pacer-down-${suffix}`
      const adapterCalls = { count: 0 }

      await seedTenant(tenantId, 5)
      await seedSender({
        id: senderId,
        tenantId,
        credentials: { simulate: 'success' },
      })
      await seedRoute({
        id: `route-queue-pacer-down-${suffix}`,
        tenantId,
        purpose: 'otp',
        priority: 1,
        senderId,
      })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
        status: 'PROCESSING',
      })

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
        4,
      )

      await handleQueueBatch(
        createBatch([message], queueName),
        withPacerAcquireInterceptor(env, pacerOutage),
        countingAdapterOptions(adapterCalls),
      )

      assertAcked(state)
      expect(adapterCalls.count).toBe(0)
      expect(await readMessage(messageId)).toMatchObject({
        status: 'FAILED',
        failure_code: 'PACER_UNAVAILABLE',
        payload_enc: null,
        recipient_enc: null,
      })
      expect(await readWallet(tenantId)).toEqual({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(
        (await readLedger(messageId)).map((entry) => entry.entry_type),
      ).toEqual(['RESERVE', 'RELEASE'])
    },
  )

  // -------------------------------------------------------------------------
  // 10. Ledger reconciliation signals
  // -------------------------------------------------------------------------

  it.each([
    ['settle', true, 'SENT'],
    ['release', false, 'FAILED'],
  ] as const)(
    'flags a failed %s for reconciliation with the exact cost_credits',
    async (operation, providerSucceeds, expectedStatus) => {
      const tenantId = `ten_queue_reconcile_${operation}`
      const senderId = `sender-queue-reconcile-${operation}`
      const messageId = `msg-queue-reconcile-${operation}`
      const logs = captureStructuredLogs()

      await seedTenant(tenantId, 5)
      await seedSender({
        id: senderId,
        tenantId,
        credentials: { simulate: 'success' },
      })
      await seedRoute({
        id: `route-queue-reconcile-${operation}`,
        tenantId,
        purpose: 'otp',
        priority: 1,
        senderId,
      })
      await seedMessage({
        messageId,
        tenantId,
        purpose: 'otp',
        recipient: OTP_TO,
        payload: { code: OTP_CODE, ttlSeconds: 300 },
        isSensitive: true,
        costCredits: 2,
      })

      // Simulated ledger drift: the wallet loses the reservation mid-flight,
      // so the settle/release batch trips `reserved_credits >= 0` AFTER the
      // terminal write — exactly the case that needs out-of-band repair.
      const options: QueueHandlerOptions = {
        createAdapter: (): ProviderAdapter => ({
          send: async (): Promise<ProviderSendResult> => {
            await env.DB.prepare(
              'UPDATE tenant_wallets SET reserved_credits = 0 WHERE tenant_id = ?',
            )
              .bind(tenantId)
              .run()
            return providerSucceeds
              ? { ok: true, providerMessageId: 'mock_reconcile', latencyMs: 0 }
              : {
                  ok: false,
                  retryable: false,
                  reason: 'PROVIDER_REJECTED',
                  latencyMs: 0,
                }
          },
        }),
      }

      const { message, state } = createFakeMessage(
        messageJob({ tenantId, messageId }),
      )

      await handleQueueBatch(createBatch([message]), env, options)

      assertAcked(state)
      expect((await readMessage(messageId))?.status).toBe(expectedStatus)

      const failure = findLog(logs, `queue.ledger.${operation}_failed`)
      expect(failure?.fields).toMatchObject({
        level: 'error',
        error_code: `${operation.toUpperCase()}_FAILED`,
        cost_credits: 2,
        needs_reconciliation: true,
        tenant_id: tenantId,
        message_id: messageId,
      })
    },
  )
})
