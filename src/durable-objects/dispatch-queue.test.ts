/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * `DispatchQueueDO` against the real `DISPATCH_QUEUE` binding.
 *
 * Every scenario talks to an actual SQLite Durable Object through
 * `@cloudflare/vitest-pool-workers`, drains it with `runDurableObjectAlarm`,
 * and lets the unchanged consumer (`handleQueueBatch`) run against the real
 * local D1 database (`applyD1Migrations`), the real `SENDER_PACER` Durable
 * Object and the real `mock_wa` adapter. Nothing is mocked.
 *
 * Clock: Durable Objects share the test isolate, so a fake `Date` drives
 * `run_after_ms`, pacing windows and retries deterministically. The fake clock
 * starts a week AHEAD of the wall clock so workerd's real-time alarm scheduler
 * never fires a job in the background while a test drives the alarm itself.
 */

import {
  applyD1Migrations,
  env,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildServices } from '../container'
import { dispatchPayloadAad, dispatchRecipientAad } from '../modules/dispatch'
import type { Principal } from '../shared/authz'
import { encryptAesGcm, sha256Hex } from '../shared/crypto'
import type { Logger } from '../shared/log'
import {
  CONTINUATION_DELAY_MS,
  MAX_BATCH_SIZE,
  NOTIF_QUEUE_NAME,
  OTP_QUEUE_NAME,
  type DispatchQueueDO,
} from './dispatch-queue.do'

const QUEUE_ORIGIN = 'https://dispatch-queue.internal'
const PACER_ACQUIRE_URL = 'https://pacer.internal/acquire'
const JSON_HEADERS = { 'content-type': 'application/json' }

const OTP_TO = '+628123456789'
const OTP_CODE = '135790'
const SENDER_IDENTIFIER = '+628111111111'
const REQUEST_ID = 'req_dispatch_queue_test'
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

/** One week ahead of the wall clock: background alarms can never be due. */
const FAKE_CLOCK_LEAD_MS = 7 * 24 * 60 * 60 * 1000
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

type DispatchQueueStub = DurableObjectStub<DispatchQueueDO>

interface QueueStatus {
  readonly pendingCount: number
  readonly nextRunAfterMs: number | null
}

interface EnqueueReceipt {
  readonly id: string
  readonly scheduledAtMs: number
}

interface QueuedJobSnapshot {
  readonly id: string
  readonly attempts: number
  readonly runAfterMs: number
  readonly body: unknown
}

interface CapturedLogLine {
  readonly msg: string
  readonly raw: string
  readonly fields: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected a finite number, received ${String(value)}`)
  }
  return value
}

function readString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected a string, received ${String(value)}`)
  }
  return value
}

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('Value is not JSON serializable')
  return encoded
}

async function readJsonObject(
  response: Response,
): Promise<Record<string, unknown>> {
  const value: unknown = await response.json()
  if (!isRecord(value)) throw new Error('Expected a JSON object response')
  return value
}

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

/** Fake `Date` only (timers stay real); returns the starting epoch ms. */
function startFakeClock(): number {
  const startMs =
    Math.floor((Date.now() + FAKE_CLOCK_LEAD_MS) / 1000) * 1000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(startMs)
  return startMs
}

function setClock(ms: number): void {
  vi.setSystemTime(ms)
}

/** Structured JSON log lines from every console level (DO included). */
function captureStructuredLogs(): CapturedLogLine[] {
  const lines: CapturedLogLine[] = []
  const capture = (...args: unknown[]): void => {
    const first = args[0]
    if (typeof first !== 'string') return
    try {
      const parsed: unknown = JSON.parse(first)
      if (!isRecord(parsed)) return
      const msg = parsed['msg']
      if (typeof msg === 'string') lines.push({ msg, raw: first, fields: parsed })
    } catch {
      // Non-JSON console output is not a structured log line.
    }
  }

  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(capture)
  }

  return lines
}

function findLogs(
  lines: readonly CapturedLogLine[],
  msg: string,
): CapturedLogLine[] {
  return lines.filter((line) => line.msg === msg)
}

// ---------------------------------------------------------------------------
// DispatchQueueDO wire helpers
// ---------------------------------------------------------------------------

function queueFor(name: string): DispatchQueueStub {
  return env.DISPATCH_QUEUE.getByName(name)
}

function postEnqueue(stub: DispatchQueueStub, body: unknown): Promise<Response> {
  return stub.fetch(`${QUEUE_ORIGIN}/enqueue`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: encodeJson(body),
  })
}

async function enqueueJob(
  stub: DispatchQueueStub,
  body: unknown,
): Promise<EnqueueReceipt> {
  const response = await postEnqueue(stub, body)
  expect(response.status).toBe(202)

  const receipt = await readJsonObject(response)
  expect(Object.keys(receipt).sort()).toEqual(['id', 'scheduledAtMs'])
  return {
    id: readString(receipt['id']),
    scheduledAtMs: readNumber(receipt['scheduledAtMs']),
  }
}

async function readStatus(stub: DispatchQueueStub): Promise<QueueStatus> {
  const response = await stub.fetch(`${QUEUE_ORIGIN}/status`)
  expect(response.status).toBe(200)

  const body = await readJsonObject(response)
  const next = body['nextRunAfterMs']
  return {
    pendingCount: readNumber(body['pendingCount']),
    nextRunAfterMs: next === null ? null : readNumber(next),
  }
}

function readAlarm(stub: DispatchQueueStub): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
}

function readQueuedJobs(stub: DispatchQueueStub): Promise<QueuedJobSnapshot[]> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec(
        'SELECT id, attempts, run_after_ms, body_json FROM queued_jobs ORDER BY run_after_ms ASC, created_at_ms ASC, id ASC',
      )
      .toArray()
      .map((row) => ({
        id: readString(row['id']),
        attempts: readNumber(row['attempts']),
        runAfterMs: readNumber(row['run_after_ms']),
        body: JSON.parse(readString(row['body_json'])),
      })),
  )
}

function otpJob(
  tenantId: string,
  messageId: string,
): Record<string, unknown> {
  return {
    tenantId,
    messageId,
    purpose: 'otp',
    routeIndex: 0,
    requestId: REQUEST_ID,
  }
}

// ---------------------------------------------------------------------------
// D1 seeding / reading (same shapes as `src/queue.test.ts`)
// ---------------------------------------------------------------------------

interface MessageRow {
  readonly status: string
  readonly provider_message_id: string | null
  readonly payload_enc: string | null
  readonly recipient_enc: string | null
}

interface WalletRow {
  readonly available_credits: number
  readonly reserved_credits: number
}

interface AttemptRow {
  readonly attempt_no: number
  readonly status: string
  readonly error_summary: string | null
}

interface LedgerRow {
  readonly entry_type: string
  readonly amount: number
}

function testPrincipal(tenantId: string): Principal {
  return {
    tenantId,
    apiKeyId: 'key_dispatch_queue_test',
    permissions: ['message:send', 'message:read'],
  }
}

async function seedTenant(tenantId: string, availableCredits: number): Promise<void> {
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

/**
 * Active `mock_wa` sender (always succeeds) wired as the only OTP route.
 * `corruptCredentials` stores an undecryptable blob, a real infrastructure
 * fault that makes every delivery throw inside the consumer.
 */
async function seedOtpSenderAndRoute(input: {
  readonly tenantId: string
  readonly senderId: string
  readonly corruptCredentials?: boolean
}): Promise<void> {
  const credentialsEnc =
    input.corruptCredentials === true
      ? 'not-a-ciphertext'
      : await encryptAesGcm(
          JSON.stringify({ simulate: 'success' }),
          env.OTP_ENC_KEY,
          `channels:sender:${input.tenantId}:${input.senderId}`,
        )

  await env.DB.prepare(
    'INSERT INTO senders (id, tenant_id, name, provider_type, sender_identifier, credentials_enc, base_delay_ms, jitter_ms, daily_cap, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.senderId,
      input.tenantId,
      `Sender ${input.senderId}`,
      'mock_wa',
      SENDER_IDENTIFIER,
      credentialsEnc,
      0,
      0,
      100,
      'active',
      new Date().toISOString(),
    )
    .run()

  await env.DB.prepare(
    'INSERT INTO channel_routes (id, tenant_id, purpose, priority, sender_id, enabled) VALUES (?, ?, ?, ?, ?, 1)',
  )
    .bind(`route-${input.senderId}`, input.tenantId, 'otp', 1, input.senderId)
    .run()
}

/** A `QUEUED` OTP message with real ciphertext and a 1-credit reservation. */
async function seedQueuedOtpMessage(
  tenantId: string,
  messageId: string,
): Promise<void> {
  const nowIso = new Date().toISOString()

  const recipientEnc = await encryptAesGcm(
    OTP_TO,
    env.OTP_ENC_KEY,
    dispatchRecipientAad(tenantId, messageId),
  )
  const payloadEnc = await encryptAesGcm(
    JSON.stringify({ code: OTP_CODE, ttlSeconds: 300 }),
    env.OTP_ENC_KEY,
    dispatchPayloadAad(tenantId, messageId),
  )

  await env.DB.prepare(
    'INSERT INTO messages (id, tenant_id, purpose, recipient_hash, recipient_masked, recipient_enc, payload_enc, is_sensitive, status, provider_message_id, active_sender_id, cost_credits, failure_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, 1, NULL, ?, ?)',
  )
    .bind(
      messageId,
      tenantId,
      'otp',
      await sha256Hex(OTP_TO),
      '+62812****789',
      recipientEnc,
      payloadEnc,
      'QUEUED',
      nowIso,
      nowIso,
    )
    .run()

  const services = buildServices(env, createSilentLogger())
  await services.ledger.reserve(testPrincipal(tenantId), {
    messageId,
    amount: 1,
    requestId: REQUEST_ID,
  })
}

async function readMessage(messageId: string): Promise<MessageRow | null> {
  return env.DB.prepare(
    'SELECT status, provider_message_id, payload_enc, recipient_enc FROM messages WHERE id = ?',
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
    'SELECT attempt_no, status, error_summary FROM delivery_attempts WHERE message_id = ? ORDER BY attempt_no ASC, created_at ASC',
  )
    .bind(messageId)
    .all<AttemptRow>()
  return result.results
}

async function readLedger(messageId: string): Promise<LedgerRow[]> {
  const result = await env.DB.prepare(
    // The fake clock gives RESERVE and SETTLE the same `created_at`.
    'SELECT entry_type, amount FROM ledger_entries WHERE message_id = ? ORDER BY entry_type ASC',
  )
    .bind(messageId)
    .all<LedgerRow>()
  return result.results
}

async function expectSentAndScrubbed(messageId: string): Promise<void> {
  const row = await readMessage(messageId)
  expect(row).toMatchObject({
    status: 'SENT',
    payload_enc: null,
    recipient_enc: null,
  })
  expect(row?.provider_message_id).toMatch(/^mock_/)
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

afterEach(async () => {
  // Alarms are not covered by isolated storage: never leave one scheduled.
  for (const id of await listDurableObjectIds(env.DISPATCH_QUEUE)) {
    await runInDurableObject(env.DISPATCH_QUEUE.get(id), (_instance, state) =>
      state.storage.deleteAlarm(),
    )
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

describe('DispatchQueueDO', () => {
  it('accepts valid jobs, reports status and fails closed on invalid input, paths and methods', async () => {
    const nowMs = startFakeClock()
    const stub = queueFor(OTP_QUEUE_NAME)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })

    const malformed = await stub.fetch(`${QUEUE_ORIGIN}/enqueue`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{"queueName":',
    })
    expect(malformed.status).toBe(400)
    expect((await readJsonObject(malformed)).error).toBe('INVALID_JSON')

    const validJob = otpJob('ten_dq_contract', 'msg-dq-contract')
    const invalidBodies: readonly unknown[] = [
      null,
      [],
      {},
      { queueName: OTP_QUEUE_NAME },
      { job: validJob },
      { queueName: 'kuller-preview-queue', job: validJob },
      { queueName: OTP_QUEUE_NAME, job: [] },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, tenantId: '   ' } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, messageId: 42 } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, purpose: 'sms' } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, routeIndex: -1 } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, routeIndex: 1.5 } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, requestId: '' } },
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, traceparent: 'not-w3c' } },
      // PII must never reach the queue: unknown job keys are rejected.
      { queueName: OTP_QUEUE_NAME, job: { ...validJob, to: OTP_TO } },
      { queueName: OTP_QUEUE_NAME, job: validJob, delaySeconds: -1 },
      { queueName: OTP_QUEUE_NAME, job: validJob, delaySeconds: 3601 },
      { queueName: OTP_QUEUE_NAME, job: validJob, delaySeconds: 1.5 },
      { queueName: OTP_QUEUE_NAME, job: validJob, delaySeconds: '5' },
      { queueName: OTP_QUEUE_NAME, job: validJob, extra: true },
    ]

    for (const body of invalidBodies) {
      const response = await postEnqueue(stub, body)
      expect(response.status, encodeJson(body)).toBe(400)
      expect((await readJsonObject(response)).error).toBe('INVALID_INPUT')
    }

    // Rejected input never touched storage or the alarm.
    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(await readAlarm(stub)).toBeNull()

    const immediate = await enqueueJob(stub, { queueName: OTP_QUEUE_NAME, job: validJob })
    expect(immediate.id).toMatch(UUID_PATTERN)
    expect(immediate.scheduledAtMs).toBe(nowMs)
    expect(await readStatus(stub)).toEqual({ pendingCount: 1, nextRunAfterMs: nowMs })
    expect(await readAlarm(stub)).toBe(nowMs)

    const tracedJob = { ...validJob, traceparent: TRACEPARENT }
    const delayed = await enqueueJob(stub, {
      queueName: OTP_QUEUE_NAME,
      job: tracedJob,
      delaySeconds: 30,
    })
    expect(delayed.scheduledAtMs).toBe(nowMs + 30_000)
    expect(await readStatus(stub)).toEqual({ pendingCount: 2, nextRunAfterMs: nowMs })
    // A later job never pushes an earlier alarm back.
    expect(await readAlarm(stub)).toBe(nowMs)

    // Only the validated job is persisted, with a fresh delivery counter.
    expect(await readQueuedJobs(stub)).toEqual([
      { id: immediate.id, attempts: 0, runAfterMs: nowMs, body: validJob },
      { id: delayed.id, attempts: 0, runAfterMs: nowMs + 30_000, body: tracedJob },
    ])

    const unknownPath = await stub.fetch(`${QUEUE_ORIGIN}/unknown`)
    expect(unknownPath.status).toBe(404)
    expect((await readJsonObject(unknownPath)).error).toBe('NOT_FOUND')

    const wrongEnqueueMethod = await stub.fetch(`${QUEUE_ORIGIN}/enqueue`)
    expect(wrongEnqueueMethod.status).toBe(405)
    expect(wrongEnqueueMethod.headers.get('allow')).toBe('POST')
    expect((await readJsonObject(wrongEnqueueMethod)).error).toBe('METHOD_NOT_ALLOWED')

    const wrongStatusMethod = await stub.fetch(`${QUEUE_ORIGIN}/status`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    })
    expect(wrongStatusMethod.status).toBe(405)
    expect(wrongStatusMethod.headers.get('allow')).toBe('GET')
    expect((await readJsonObject(wrongStatusMethod)).error).toBe('METHOD_NOT_ALLOWED')
  })

  it('delivers an enqueued OTP job end-to-end from a real alarm and acks it', async () => {
    startFakeClock()
    const tenantId = 'ten_dq_full_flow'
    const senderId = 'sender-dq-full-flow'
    const messageId = 'msg-dq-full-flow'

    await seedTenant(tenantId, 5)
    await seedOtpSenderAndRoute({ tenantId, senderId })
    await seedQueuedOtpMessage(tenantId, messageId)
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })

    const stub = queueFor(OTP_QUEUE_NAME)
    await enqueueJob(stub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob(tenantId, messageId),
    })

    expect(await runDurableObjectAlarm(stub)).toBe(true)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(await readAlarm(stub)).toBeNull()

    await expectSentAndScrubbed(messageId)
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 4,
      reserved_credits: 0,
    })
    expect(await readLedger(messageId)).toEqual([
      { entry_type: 'RESERVE', amount: 1 },
      { entry_type: 'SETTLE', amount: 1 },
    ])
    expect(await readAttempts(messageId)).toEqual([
      { attempt_no: 1, status: 'SUCCESS', error_summary: null },
    ])

    // Nothing left to run.
    expect(await runDurableObjectAlarm(stub)).toBe(false)
  })

  it('delays a paced job, lets a due enqueue preempt the alarm, then redelivers with attempts 2', async () => {
    const t0 = startFakeClock()
    const logs = captureStructuredLogs()
    const tenantId = 'ten_dq_paced'
    const senderId = 'sender-dq-paced'
    const pacedMessageId = 'msg-dq-paced-1'
    const urgentMessageId = 'msg-dq-paced-2'

    await seedTenant(tenantId, 5)
    await seedOtpSenderAndRoute({ tenantId, senderId })
    await seedQueuedOtpMessage(tenantId, pacedMessageId)
    await seedQueuedOtpMessage(tenantId, urgentMessageId)

    // Occupy the sender slot for 10 s so the consumer's acquire is denied.
    const occupied = await env.SENDER_PACER.getByName(senderId).fetch(
      PACER_ACQUIRE_URL,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: encodeJson({ baseDelayMs: 10_000, jitterMs: 0, dailyCap: 100 }),
      },
    )
    expect(await occupied.json()).toEqual({ allowed: true })

    const stub = queueFor(OTP_QUEUE_NAME)
    const paced = await enqueueJob(stub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob(tenantId, pacedMessageId),
    })

    // (a) Pacer denial -> retry after the pacer's 10 s window.
    expect(await runDurableObjectAlarm(stub)).toBe(true)

    const afterDenial = await readStatus(stub)
    expect(afterDenial).toEqual({ pendingCount: 1, nextRunAfterMs: t0 + 10_000 })
    expect(afterDenial.nextRunAfterMs).toBeGreaterThan(t0)
    expect(await readAlarm(stub)).toBe(t0 + 10_000)
    expect(await readQueuedJobs(stub)).toEqual([
      {
        id: paced.id,
        attempts: 1,
        runAfterMs: t0 + 10_000,
        body: otpJob(tenantId, pacedMessageId),
      },
    ])
    expect((await readMessage(pacedMessageId))?.status).toBe('PROCESSING')
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 3,
      reserved_credits: 2,
    })
    expect(await readAttempts(pacedMessageId)).toEqual([
      { attempt_no: 1, status: 'RETRY_PACED', error_summary: 'PACER_PACING' },
    ])

    // (b) A due job enqueued meanwhile moves the alarm earlier.
    setClock(t0 + 1_000)
    const urgent = await enqueueJob(stub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob(tenantId, urgentMessageId),
      delaySeconds: 0,
    })
    expect(urgent.scheduledAtMs).toBe(t0 + 1_000)

    const preemptedAlarm = await readAlarm(stub)
    expect(preemptedAlarm).toBe(t0 + 1_000)
    expect(preemptedAlarm).toBeLessThan(t0 + 10_000)
    expect(await readStatus(stub)).toEqual({ pendingCount: 2, nextRunAfterMs: t0 + 1_000 })

    // (c) Past the pacing window both jobs drain; the paced one is delivery 2.
    setClock(t0 + 11_000)
    expect(await runDurableObjectAlarm(stub)).toBe(true)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(await readAlarm(stub)).toBeNull()

    await expectSentAndScrubbed(pacedMessageId)
    await expectSentAndScrubbed(urgentMessageId)
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 3,
      reserved_credits: 0,
    })
    expect(await readAttempts(pacedMessageId)).toEqual([
      { attempt_no: 1, status: 'RETRY_PACED', error_summary: 'PACER_PACING' },
      { attempt_no: 2, status: 'SUCCESS', error_summary: null },
    ])

    const resumed = findLogs(logs, 'queue.message.retry_resumed')
    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.fields).toMatchObject({
      message_id: pacedMessageId,
      attempt: 2,
    })
  })

  it(`hands at most ${MAX_BATCH_SIZE} jobs to the consumer per alarm and continues the backlog`, async () => {
    expect(MAX_BATCH_SIZE).toBe(3)

    const t0 = startFakeClock()
    const tenantId = 'ten_dq_batch'
    const senderId = 'sender-dq-batch'
    const messageIds = ['msg-dq-batch-1', 'msg-dq-batch-2', 'msg-dq-batch-3', 'msg-dq-batch-4']

    await seedTenant(tenantId, 5)
    await seedOtpSenderAndRoute({ tenantId, senderId })
    for (const messageId of messageIds) {
      await seedQueuedOtpMessage(tenantId, messageId)
    }

    const stub = queueFor(OTP_QUEUE_NAME)
    const receipts: EnqueueReceipt[] = []
    for (const [index, messageId] of messageIds.entries()) {
      // 1 ms apart so FIFO order (run_after_ms, created_at_ms) is deterministic.
      setClock(t0 + index)
      receipts.push(
        await enqueueJob(stub, {
          queueName: OTP_QUEUE_NAME,
          job: otpJob(tenantId, messageId),
        }),
      )
    }

    const nowMs = t0 + messageIds.length - 1
    expect(await readStatus(stub)).toEqual({ pendingCount: 4, nextRunAfterMs: t0 })

    expect(await runDurableObjectAlarm(stub)).toBe(true)

    const lastReceipt = receipts[3]
    if (lastReceipt === undefined) throw new Error('Missing 4th receipt')
    expect(await readStatus(stub)).toEqual({
      pendingCount: 1,
      nextRunAfterMs: lastReceipt.scheduledAtMs,
    })
    expect(await readQueuedJobs(stub)).toEqual([
      {
        id: lastReceipt.id,
        attempts: 0,
        runAfterMs: nowMs,
        body: otpJob(tenantId, 'msg-dq-batch-4'),
      },
    ])
    // Due backlog re-arms the alarm after the continuation delay.
    expect(await readAlarm(stub)).toBe(nowMs + CONTINUATION_DELAY_MS)

    for (const messageId of messageIds.slice(0, 3)) {
      await expectSentAndScrubbed(messageId)
    }
    expect((await readMessage('msg-dq-batch-4'))?.status).toBe('QUEUED')

    expect(await runDurableObjectAlarm(stub)).toBe(true)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(await readAlarm(stub)).toBeNull()
    await expectSentAndScrubbed('msg-dq-batch-4')
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 1,
      reserved_credits: 0,
    })
  })

  it('isolates kuller-otp-queue from kuller-notif-queue', async () => {
    const t0 = startFakeClock()
    const otpStub = queueFor(OTP_QUEUE_NAME)
    const notifStub = queueFor(NOTIF_QUEUE_NAME)
    expect(otpStub.id.equals(notifStub.id)).toBe(false)

    // Jobs for messages that do not exist: the consumer acks them as not found.
    await enqueueJob(otpStub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob('ten_dq_isolation', 'msg-dq-isolation-otp-1'),
    })
    await enqueueJob(otpStub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob('ten_dq_isolation', 'msg-dq-isolation-otp-2'),
    })
    await enqueueJob(notifStub, {
      queueName: NOTIF_QUEUE_NAME,
      job: {
        ...otpJob('ten_dq_isolation', 'msg-dq-isolation-notif'),
        purpose: 'notification',
      },
      delaySeconds: 60,
    })

    expect(await readStatus(otpStub)).toEqual({ pendingCount: 2, nextRunAfterMs: t0 })
    expect(await readStatus(notifStub)).toEqual({
      pendingCount: 1,
      nextRunAfterMs: t0 + 60_000,
    })
    expect(await readAlarm(otpStub)).toBe(t0)
    expect(await readAlarm(notifStub)).toBe(t0 + 60_000)

    expect(await runDurableObjectAlarm(otpStub)).toBe(true)

    expect(await readStatus(otpStub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(await readStatus(notifStub)).toEqual({
      pendingCount: 1,
      nextRunAfterMs: t0 + 60_000,
    })
    expect(await readAlarm(notifStub)).toBe(t0 + 60_000)
  })

  it('passes a corrupt stored body to the consumer poison-pill path and drops it', async () => {
    const t0 = startFakeClock()
    const logs = captureStructuredLogs()
    const stub = queueFor(NOTIF_QUEUE_NAME)

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO queued_jobs (id, queue_name, body_json, attempts, run_after_ms, created_at_ms) VALUES (?, ?, ?, 0, ?, ?)',
        'job-dq-corrupt-body',
        NOTIF_QUEUE_NAME,
        '{"tenantId":',
        t0,
        t0,
      )
      await state.storage.setAlarm(t0)
    })

    expect(await runDurableObjectAlarm(stub)).toBe(true)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    const invalid = findLogs(logs, 'queue.message.invalid_job')
    expect(invalid).toHaveLength(1)
    expect(invalid[0]?.fields).toMatchObject({
      queue: NOTIF_QUEUE_NAME,
      error_code: 'INVALID_JOB_PAYLOAD',
    })
  })

  it('drops a job that is still retried on its last delivery with a PII-free error log', async () => {
    const t0 = startFakeClock()
    const logs = captureStructuredLogs()
    const tenantId = 'ten_dq_exhausted'
    const senderId = 'sender-dq-exhausted'
    const messageId = 'msg-dq-exhausted'

    await seedTenant(tenantId, 5)
    // Undecryptable sender credentials: every delivery throws in the consumer
    // and is retried after the default 5 s.
    await seedOtpSenderAndRoute({ tenantId, senderId, corruptCredentials: true })
    await seedQueuedOtpMessage(tenantId, messageId)

    const stub = queueFor(OTP_QUEUE_NAME)
    const receipt = await enqueueJob(stub, {
      queueName: OTP_QUEUE_NAME,
      job: otpJob(tenantId, messageId),
    })

    // kuller-otp-queue allows 4 deliveries: 1..3 are rescheduled.
    for (let delivery = 1; delivery <= 3; delivery += 1) {
      const nowMs = t0 + (delivery - 1) * 5_000
      setClock(nowMs)
      expect(await runDurableObjectAlarm(stub)).toBe(true)

      const queued = await readQueuedJobs(stub)
      expect(queued).toHaveLength(1)
      expect(queued[0]).toMatchObject({
        id: receipt.id,
        attempts: delivery,
        runAfterMs: nowMs + 5_000,
      })
    }

    setClock(t0 + 15_000)
    expect(await runDurableObjectAlarm(stub)).toBe(true)

    expect(await readStatus(stub)).toEqual({ pendingCount: 0, nextRunAfterMs: null })
    expect(findLogs(logs, 'queue.message.unhandled_error')).toHaveLength(4)

    const exhausted = findLogs(logs, 'dispatch_queue.job.max_retries_exhausted')
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0]?.fields).toEqual({
      queue_name: OTP_QUEUE_NAME,
      job_id: receipt.id,
      attempts: 4,
      level: 'error',
      msg: 'dispatch_queue.job.max_retries_exhausted',
    })
    for (const secret of [tenantId, messageId, OTP_TO, OTP_CODE]) {
      expect(exhausted[0]?.raw).not.toContain(secret)
    }

    // No dead-letter queue: the message keeps its reservation for reconciliation.
    expect((await readMessage(messageId))?.status).toBe('PROCESSING')
    expect(await readWallet(tenantId)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })
})
