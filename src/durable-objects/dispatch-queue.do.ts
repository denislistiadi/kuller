/**
 * `DispatchQueueDO` — SQLite Durable Object queue driven by Alarms.
 *
 * Self-contained transport for the default `QUEUE_DRIVER=do-alarm` profile: it
 * keeps dispatch independent of the managed `OTP_QUEUE` / `NOTIF_QUEUE` broker
 * while staying inside the strict edge subrequest budget (<= 50 subrequests per
 * invocation). One instance is addressed per queue name
 * (`getByName('kuller-otp-queue')` / `getByName('kuller-notif-queue')`); each
 * owns a `queued_jobs` table in its private SQLite storage and drains it from
 * `alarm()` by handing at most `MAX_BATCH_SIZE` due jobs to the unchanged
 * consumer `handleQueueBatch` (`src/queue.ts`) as a regular `MessageBatch`.
 *
 * Delivery contract (at-least-once, mirrors the Queues consumer config):
 * - A job is leased before the consumer runs: `attempts` is incremented and
 *   `run_after_ms` pushed `LEASE_MS` ahead, so a crash mid-alarm redelivers it
 *   after the lease instead of losing it or running it twice concurrently.
 * - `ack()` deletes the row. `retry({ delaySeconds })` (or no disposition at
 *   all) reschedules it, until the queue's delivery budget is exhausted
 *   (`kuller-otp-queue`: 4, `kuller-notif-queue`: 6 deliveries), at which
 *   point the row is dropped with a PII-free structured error log.
 * - The alarm is always re-armed for the earliest remaining job; a backlog of
 *   due jobs continues after `CONTINUATION_DELAY_MS`, and `POST /enqueue`
 *   only ever moves the alarm earlier.
 *
 * Contract:
 *   POST /enqueue { queueName, job, delaySeconds? } -> 202 { id, scheduledAtMs }
 *   GET  /status                                   -> 200 { pendingCount, nextRunAfterMs }
 *
 * Jobs carry ids and failover metadata only (`DispatchQueueJob`); unknown keys
 * are rejected so a recipient, OTP code or ciphertext can never be persisted
 * here by mistake.
 */

import { DurableObject } from 'cloudflare:workers'

import type { DispatchPurpose, DispatchQueueJob } from '../modules/dispatch'
import { handleQueueBatch } from '../queue'
import { createLogger } from '../shared/log'

export const OTP_QUEUE_NAME = 'kuller-otp-queue'
export const NOTIF_QUEUE_NAME = 'kuller-notif-queue'

export type DispatchQueueName = 'kuller-otp-queue' | 'kuller-notif-queue'

/** Jobs handed to the consumer per alarm: keeps subrequests < 50/invocation. */
export const MAX_BATCH_SIZE = 3
/** Lease on in-flight jobs; protects against a crash in the middle of an alarm. */
export const LEASE_MS = 60_000
/** Re-arm delay while due jobs are still waiting in the backlog. */
export const CONTINUATION_DELAY_MS = 50
/** Retry delay when the consumer retries without a delay or never disposes. */
export const DEFAULT_RETRY_DELAY_SECONDS = 5
export const MAX_RETRY_DELAY_SECONDS = 3_600

/** Upper bound for `POST /enqueue` `delaySeconds`. */
const MAX_ENQUEUE_DELAY_SECONDS = 3_600

/**
 * Total deliveries per job = former `max_retries + 1` of the Queues consumers.
 * Kept in sync with `maxAttemptsForQueue` in `src/queue.ts`, which uses the
 * same budget to finalize a message on its last delivery.
 */
const OTP_QUEUE_MAX_ATTEMPTS = 4
const NOTIF_QUEUE_MAX_ATTEMPTS = 6
/** Unknown queue names fall back to the stricter OTP budget. */
const DEFAULT_QUEUE_MAX_ATTEMPTS = 4

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'

/** W3C Trace Context `traceparent` (version-traceid-parentid-flags). */
const W3C_TRACEPARENT_PATTERN =
  /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i

const ENQUEUE_REQUIRED_KEYS: readonly string[] = ['queueName', 'job']
const ENQUEUE_OPTIONAL_KEYS: readonly string[] = ['delaySeconds']
const JOB_REQUIRED_KEYS: readonly string[] = [
  'tenantId',
  'messageId',
  'purpose',
  'routeIndex',
  'requestId',
]
const JOB_OPTIONAL_KEYS: readonly string[] = ['traceparent']

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS queued_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  queue_name TEXT NOT NULL,
  body_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
)`

const CREATE_DUE_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS queued_jobs_due_idx ON queued_jobs (run_after_ms, created_at_ms, id)'

const INSERT_JOB_SQL =
  'INSERT INTO queued_jobs (id, queue_name, body_json, attempts, run_after_ms, created_at_ms) VALUES (?, ?, ?, 0, ?, ?)'

const SELECT_DUE_JOBS_SQL =
  'SELECT id, queue_name, body_json, attempts, run_after_ms, created_at_ms FROM queued_jobs WHERE run_after_ms <= ? ORDER BY run_after_ms ASC, created_at_ms ASC, id ASC LIMIT ?'

const LEASE_JOB_SQL =
  'UPDATE queued_jobs SET attempts = ?, run_after_ms = ? WHERE id = ?'

const RESCHEDULE_JOB_SQL = 'UPDATE queued_jobs SET run_after_ms = ? WHERE id = ?'

const DELETE_JOB_SQL = 'DELETE FROM queued_jobs WHERE id = ?'

const SELECT_STATUS_SQL =
  'SELECT COUNT(*) AS pending_count, MIN(run_after_ms) AS next_run_after_ms FROM queued_jobs'

const SELECT_BACKLOG_SQL =
  'SELECT COUNT(*) AS backlog_count, COALESCE(SUM(LENGTH(CAST(body_json AS BLOB))), 0) AS backlog_bytes FROM queued_jobs'

const SELECT_NEXT_RUN_SQL =
  'SELECT MIN(run_after_ms) AS next_ms FROM queued_jobs'

export interface EnqueueRequest {
  readonly queueName: DispatchQueueName
  readonly job: DispatchQueueJob
  readonly delaySeconds?: number
}

export interface EnqueueResponse {
  readonly id: string
  readonly scheduledAtMs: number
}

export interface DispatchQueueStatus {
  readonly pendingCount: number
  readonly nextRunAfterMs: number | null
}

type SqlRow = Record<string, SqlStorageValue>

interface QueuedJobRow {
  readonly id: string
  readonly queueName: string
  readonly bodyJson: string
  readonly attempts: number
  readonly runAfterMs: number
  readonly createdAtMs: number
}

/** A due row after its lease: `attempts` is the current delivery number. */
interface LeasedJob {
  readonly id: string
  readonly queueName: string
  readonly bodyJson: string
  readonly attempts: number
  readonly createdAtMs: number
}

type Disposition =
  | { readonly action: 'ack' }
  | { readonly action: 'retry'; readonly delaySeconds: number | undefined }

const ACK: Disposition = { action: 'ack' }

type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false }

// ---------------------------------------------------------------------------
// Validation helpers (no `as` casts)
// ---------------------------------------------------------------------------

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isBoundedInteger(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return isNonNegativeSafeInteger(value) && value >= min && value <= max
}

function hasAllowedKeys(
  value: Record<string, unknown>,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[],
): boolean {
  return (
    requiredKeys.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every(
      (key) => requiredKeys.includes(key) || optionalKeys.includes(key),
    )
  )
}

function isDispatchQueueName(value: unknown): value is DispatchQueueName {
  return value === OTP_QUEUE_NAME || value === NOTIF_QUEUE_NAME
}

function isDispatchPurpose(value: unknown): value is DispatchPurpose {
  return value === 'otp' || value === 'notification'
}

/** Same rules the consumer applies in `parseQueueJob` (`src/queue.ts`). */
function parseDispatchQueueJob(value: unknown): DispatchQueueJob | null {
  if (!isJsonObject(value)) return null
  if (!hasAllowedKeys(value, JOB_REQUIRED_KEYS, JOB_OPTIONAL_KEYS)) return null

  const tenantId = value.tenantId
  const messageId = value.messageId
  const purpose = value.purpose
  const routeIndex = value.routeIndex
  const requestId = value.requestId
  const traceparent = value.traceparent

  if (!isNonEmptyString(tenantId)) return null
  if (!isNonEmptyString(messageId)) return null
  if (!isDispatchPurpose(purpose)) return null
  if (!isNonNegativeSafeInteger(routeIndex)) return null
  if (!isNonEmptyString(requestId)) return null

  if (traceparent === undefined) {
    return { tenantId, messageId, purpose, routeIndex, requestId }
  }

  if (
    typeof traceparent !== 'string' ||
    !W3C_TRACEPARENT_PATTERN.test(traceparent)
  ) {
    return null
  }

  return { tenantId, messageId, purpose, routeIndex, requestId, traceparent }
}

function parseEnqueueRequest(value: unknown): EnqueueRequest | null {
  if (!isJsonObject(value)) return null
  if (!hasAllowedKeys(value, ENQUEUE_REQUIRED_KEYS, ENQUEUE_OPTIONAL_KEYS)) {
    return null
  }

  const queueName = value.queueName
  if (!isDispatchQueueName(queueName)) return null

  const job = parseDispatchQueueJob(value.job)
  if (job === null) return null

  const delaySeconds = value.delaySeconds
  if (delaySeconds === undefined) return { queueName, job }
  if (!isBoundedInteger(delaySeconds, 0, MAX_ENQUEUE_DELAY_SECONDS)) {
    return null
  }

  return { queueName, job, delaySeconds }
}

function readSqlString(row: SqlRow, column: string): string | null {
  const value = row[column]
  return typeof value === 'string' ? value : null
}

function readSqlInteger(row: SqlRow, column: string): number | null {
  const value = row[column]
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

function toQueuedJobRow(row: SqlRow): QueuedJobRow | null {
  const id = readSqlString(row, 'id')
  const queueName = readSqlString(row, 'queue_name')
  const bodyJson = readSqlString(row, 'body_json')
  const attempts = readSqlInteger(row, 'attempts')
  const runAfterMs = readSqlInteger(row, 'run_after_ms')
  const createdAtMs = readSqlInteger(row, 'created_at_ms')

  if (
    id === null ||
    queueName === null ||
    bodyJson === null ||
    attempts === null ||
    runAfterMs === null ||
    createdAtMs === null
  ) {
    return null
  }

  return { id, queueName, bodyJson, attempts, runAfterMs, createdAtMs }
}

// ---------------------------------------------------------------------------
// Queue semantics
// ---------------------------------------------------------------------------

/**
 * Delivery budget per queue. A `switch` (not an object lookup) so names such
 * as `constructor` can never resolve to an inherited property.
 */
function maxAttemptsForQueue(queueName: string): number {
  switch (queueName) {
    case OTP_QUEUE_NAME:
      return OTP_QUEUE_MAX_ATTEMPTS
    case NOTIF_QUEUE_NAME:
      return NOTIF_QUEUE_MAX_ATTEMPTS
    default:
      return DEFAULT_QUEUE_MAX_ATTEMPTS
  }
}

/** Integer seconds in `[0, MAX_RETRY_DELAY_SECONDS]`, never earlier than asked. */
function clampRetryDelaySeconds(delaySeconds: number | undefined): number {
  if (delaySeconds === undefined || !Number.isFinite(delaySeconds)) {
    return DEFAULT_RETRY_DELAY_SECONDS
  }

  return Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(0, Math.ceil(delaySeconds)))
}

/**
 * A corrupt body is passed through raw: the consumer's `parseQueueJob`
 * rejects it as a poison pill and acks, so it never loops.
 */
function decodeJobBody(bodyJson: string): unknown {
  try {
    const parsed: unknown = JSON.parse(bodyJson)
    return parsed
  } catch {
    return bodyJson
  }
}

function groupByQueueName(
  jobs: readonly LeasedJob[],
): Map<string, LeasedJob[]> {
  const groups = new Map<string, LeasedJob[]>()

  for (const job of jobs) {
    const group = groups.get(job.queueName)
    if (group === undefined) {
      groups.set(job.queueName, [job])
    } else {
      group.push(job)
    }
  }

  return groups
}

/**
 * Wrap leased rows into a `MessageBatch`. `ack()` / `retry()` only record a
 * disposition (first call wins, like Cloudflare Queues); the alarm applies
 * them to SQLite once the consumer returns.
 */
function createMessageBatch(
  queueName: string,
  jobs: readonly LeasedJob[],
  dispositions: Map<string, Disposition>,
  metrics: MessageBatchMetrics,
): MessageBatch<unknown> {
  const dispose = (jobId: string, disposition: Disposition): void => {
    if (!dispositions.has(jobId)) dispositions.set(jobId, disposition)
  }

  const retryDisposition = (options?: QueueRetryOptions): Disposition => ({
    action: 'retry',
    delaySeconds: options?.delaySeconds,
  })

  const messages: Message<unknown>[] = jobs.map((job) => ({
    id: job.id,
    timestamp: new Date(job.createdAtMs),
    body: decodeJobBody(job.bodyJson),
    attempts: job.attempts,
    ack: (): void => {
      dispose(job.id, ACK)
    },
    retry: (options?: QueueRetryOptions): void => {
      dispose(job.id, retryDisposition(options))
    },
  }))

  return {
    messages,
    queue: queueName,
    metadata: { metrics },
    ackAll: (): void => {
      for (const job of jobs) dispose(job.id, ACK)
    },
    retryAll: (options?: QueueRetryOptions): void => {
      for (const job of jobs) dispose(job.id, retryDisposition(options))
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers (same wire format as `SenderPacerDO`)
// ---------------------------------------------------------------------------

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value)
  // Every caller passes a plain object, so this is a programmer guard.
  if (encoded === undefined) throw new TypeError('Value is not JSON serializable')
  return encoded
}

async function readJsonBody(request: Request): Promise<JsonParseResult> {
  try {
    const value: unknown = await request.json()
    return { ok: true, value }
  } catch {
    return { ok: false }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(encodeJson(body), {
    status,
    headers: { 'content-type': JSON_CONTENT_TYPE },
  })
}

function invalidJsonResponse(): Response {
  return jsonResponse({ error: 'INVALID_JSON' }, 400)
}

function invalidInputResponse(): Response {
  return jsonResponse({ error: 'INVALID_INPUT' }, 400)
}

function notFoundResponse(): Response {
  return jsonResponse({ error: 'NOT_FOUND' }, 404)
}

function methodNotAllowedResponse(allow: 'POST' | 'GET'): Response {
  return new Response(encodeJson({ error: 'METHOD_NOT_ALLOWED' }), {
    status: 405,
    headers: {
      'content-type': JSON_CONTENT_TYPE,
      allow,
    },
  })
}

// ---------------------------------------------------------------------------
// Durable Object
// ---------------------------------------------------------------------------

export class DispatchQueueDO extends DurableObject<Env> {
  private readonly sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    // Synchronous and idempotent: runs before any event reaches the object.
    this.sql.exec(CREATE_TABLE_SQL)
    this.sql.exec(CREATE_DUE_INDEX_SQL)
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)

    if (pathname === '/enqueue') {
      if (request.method !== 'POST') return methodNotAllowedResponse('POST')
      return this.handleEnqueue(request)
    }

    if (pathname === '/status') {
      if (request.method !== 'GET') return methodNotAllowedResponse('GET')
      return jsonResponse(this.readStatus())
    }

    return notFoundResponse()
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now()
    const dueRows = this.selectDueRows(nowMs)

    if (dueRows.length === 0) {
      await this.rescheduleRemainingAlarm(nowMs)
      return
    }

    // Lease first: the write is durable before any consumer subrequest leaves
    // the object (output gate), so a crash here only delays redelivery.
    const leased = dueRows.map((row) => this.leaseJob(row, nowMs))
    const metrics = this.readBacklogMetrics()
    const dispositions = new Map<string, Disposition>()

    for (const [queueName, jobs] of groupByQueueName(leased)) {
      const batch = createMessageBatch(queueName, jobs, dispositions, metrics)

      try {
        await handleQueueBatch(batch, this.env)
      } catch {
        // The consumer isolates per-message failures already; anything that
        // still escapes falls back to the default retry below so the alarm
        // always re-arms instead of being retried blindly by the runtime.
        createLogger({ queue_name: queueName }).error(
          'dispatch_queue.batch.unhandled_error',
          { error_code: 'BATCH_HANDLER_FAILED', batch_size: jobs.length },
        )
      }
    }

    const settledAtMs = Date.now()
    for (const job of leased) {
      this.applyDisposition(job, dispositions.get(job.id), settledAtMs)
    }

    await this.rescheduleRemainingAlarm(Date.now())
  }

  private async handleEnqueue(request: Request): Promise<Response> {
    const parsed = await readJsonBody(request)
    if (!parsed.ok) return invalidJsonResponse()

    const input = parseEnqueueRequest(parsed.value)
    if (input === null) return invalidInputResponse()

    const nowMs = Date.now()
    const id = crypto.randomUUID()
    const runAfterMs = nowMs + (input.delaySeconds ?? 0) * 1000

    this.sql.exec(
      INSERT_JOB_SQL,
      id,
      input.queueName,
      encodeJson(input.job),
      runAfterMs,
      nowMs,
    )
    await this.scheduleAlarmIfEarlier(runAfterMs)

    const accepted: EnqueueResponse = { id, scheduledAtMs: runAfterMs }
    return jsonResponse(accepted, 202)
  }

  private readStatus(): DispatchQueueStatus {
    const row = this.sql.exec(SELECT_STATUS_SQL).one()
    const pendingCount = readSqlInteger(row, 'pending_count') ?? 0
    const nextRunAfterMs = readSqlInteger(row, 'next_run_after_ms')
    return { pendingCount, nextRunAfterMs }
  }

  private readBacklogMetrics(): MessageBatchMetrics {
    const row = this.sql.exec(SELECT_BACKLOG_SQL).one()
    return {
      backlogCount: readSqlInteger(row, 'backlog_count') ?? 0,
      backlogBytes: readSqlInteger(row, 'backlog_bytes') ?? 0,
    }
  }

  private selectDueRows(nowMs: number): QueuedJobRow[] {
    const rows: QueuedJobRow[] = []
    // Materialized first so a corrupt-row DELETE never mutates a live cursor.
    const rawRows = this.sql
      .exec(SELECT_DUE_JOBS_SQL, nowMs, MAX_BATCH_SIZE)
      .toArray()

    for (const raw of rawRows) {
      const row = toQueuedJobRow(raw)
      if (row !== null) {
        rows.push(row)
        continue
      }

      // Never written by this class; drop it so it cannot pin the alarm to a
      // hot loop. Only the row id is logged.
      const id = readSqlString(raw, 'id')
      if (id !== null) this.sql.exec(DELETE_JOB_SQL, id)
      createLogger().error('dispatch_queue.job.corrupt_row', {
        job_id: id,
        error_code: 'CORRUPT_QUEUE_ROW',
      })
    }

    return rows
  }

  private leaseJob(row: QueuedJobRow, nowMs: number): LeasedJob {
    const nextAttempts = row.attempts + 1
    this.sql.exec(LEASE_JOB_SQL, nextAttempts, nowMs + LEASE_MS, row.id)

    return {
      id: row.id,
      queueName: row.queueName,
      bodyJson: row.bodyJson,
      attempts: nextAttempts,
      createdAtMs: row.createdAtMs,
    }
  }

  private applyDisposition(
    job: LeasedJob,
    disposition: Disposition | undefined,
    nowMs: number,
  ): void {
    if (disposition?.action === 'ack') {
      this.sql.exec(DELETE_JOB_SQL, job.id)
      return
    }

    if (disposition === undefined) {
      createLogger().warn('dispatch_queue.job.no_disposition', {
        queue_name: job.queueName,
        job_id: job.id,
        attempts: job.attempts,
      })
    }

    if (job.attempts >= maxAttemptsForQueue(job.queueName)) {
      this.sql.exec(DELETE_JOB_SQL, job.id)
      // PII-free on purpose: no tenant, message id or body.
      createLogger().error('dispatch_queue.job.max_retries_exhausted', {
        queue_name: job.queueName,
        job_id: job.id,
        attempts: job.attempts,
      })
      return
    }

    const delaySeconds = clampRetryDelaySeconds(disposition?.delaySeconds)
    this.sql.exec(RESCHEDULE_JOB_SQL, nowMs + delaySeconds * 1000, job.id)
  }

  private async scheduleAlarmIfEarlier(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm()
    if (existing === null || targetMs < existing) {
      await this.ctx.storage.setAlarm(targetMs)
    }
  }

  private async rescheduleRemainingAlarm(nowMs: number): Promise<void> {
    const row = this.sql.exec(SELECT_NEXT_RUN_SQL).one()
    const nextMs = readSqlInteger(row, 'next_ms')
    if (nextMs === null) return

    await this.ctx.storage.setAlarm(
      Math.max(nowMs + CONTINUATION_DELAY_MS, nextMs),
    )
  }
}
