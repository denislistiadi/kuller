/**
 * Dispatch queue consumer (T15, PRD §5.2) for `kuller-otp-queue` and
 * `kuller-notif-queue`. Batches are delivered by `DispatchQueueDO.alarm()`
 * (`src/durable-objects/dispatch-queue.do.ts`), which wraps its SQLite rows in
 * a regular `MessageBatch` with Cloudflare Queues `ack()` / `retry()` semantics.
 *
 * Orchestration only: this module reuses `buildServices()` from the
 * composition root and talks to the modules exclusively through their public
 * barrels. There is no HTTP framework, no SQL builder, no `D1*Repo`, no
 * ambient environment access and no runtime-specific import here.
 *
 * Delivery contract (at-least-once):
 * - `claimForProcessing` is the atomic `QUEUED -> PROCESSING` gate. A duplicate
 *   initial delivery loses the race and is retried with a short delay instead
 *   of double-sending; a legitimate redelivery of a `PROCESSING` message
 *   (`attempts > 1`) resumes the failover loop.
 * - The terminal status is written (and sensitive ciphertext scrubbed) before
 *   credits settle, so a duplicate queue message can never send again.
 * - Pacing follows PRD §5.2 literally: when the `SenderPacerDO` denies, the
 *   attempt is recorded as `RETRY_PACED` and the message is retried with the
 *   pacer's `retryAfterSec`. Other active routes are NOT tried in that case;
 *   the message keeps its reservation and is redelivered later.
 * - Retry exhaustion: there is no dead-letter queue, so a `retry()` on the
 *   last delivery allowed by the queue's budget would drop the message while
 *   it is still `PROCESSING` with credits reserved. On that last
 *   attempt a pacer denial (`PACER_EXHAUSTED`) or an unavailable pacer
 *   (`PACER_UNAVAILABLE`) finalizes the message as `FAILED` instead (scrub +
 *   release + ack).
 * - Provider failures and timeouts fail over to the next active route in the
 *   same invocation (inline failover keeps OTP latency low). When every route
 *   has failed, the message is terminal `FAILED` and the reservation is
 *   released.
 * - Right before `adapter.send()` the active-sender write doubles as a status
 *   guard: if the message became terminal meanwhile, nothing is sent.
 * - Channel guard: a recipient is only handed to providers of its own channel
 *   (WhatsApp numbers -> WhatsApp providers, email addresses ->
 *   `email_webhook` / `resend`). Incompatible routes are skipped before pacing: no pacer
 *   slot, no provider call and no `delivery_attempts` row. When no compatible
 *   route is left the message is `FAILED` with `CHANNEL_MISMATCH`; a stored
 *   recipient that matches neither channel fails closed with
 *   `INVALID_RECIPIENT`. `routeIndex` indexes the compatible routes.
 *
 * Zero-leak invariants: recipients, OTP codes, message text, ciphertext and
 * sender credentials are never logged, never written to `delivery_attempts`
 * and never sent to Analytics Engine. Attempt summaries are closed provider
 * reason codes such as `TIMEOUT` or `SIMULATED_FAILURE`.
 */

import { buildServices } from './container'
import {
  NOTIF_QUEUE_NAME,
  OTP_QUEUE_NAME,
} from './durable-objects/dispatch-queue.contract'
import type {
  AcquireDenialReason,
  AcquireResponse,
} from './durable-objects/sender-pacer.do'
import type { Services } from './env'
import {
  createProviderAdapter,
  providerDeliveryChannel,
  type ActiveRouteWithCredentials,
  type DeliveryChannel,
  type ProviderAdapter,
  type ProviderSendResult,
  type ProviderType,
} from './modules/channels'
import {
  decryptDispatchMessage,
  recipientDeliveryChannel,
  renderDispatchText,
  type DispatchMessagePayload,
  type DispatchPurpose,
  type MessageStatus,
  type RecordDeliveryAttemptInput,
} from './modules/dispatch'
import type { Principal } from './shared/authz'
import { AppError } from './shared/errors'
import { createLogger, type Logger } from './shared/log'

const PACER_ACQUIRE_URL = 'https://pacer.internal/acquire'
const PACER_COOLDOWN_URL = 'https://pacer.internal/cooldown'
const PACER_TIMEOUT_MS = 2_000
/** PRD §5.2: provider calls carry a hard 4 s budget. */
const PROVIDER_TIMEOUT_MS = 4_000
/** Queue `retry()` cap; `DAILY_CAP` itself asks for 3600 s. */
const MAX_RETRY_DELAY_SECONDS = 3_600
/**
 * PRD §5.2 requires a cooldown after a `429` but does not name a duration, so
 * one minute (the conventional `Retry-After` window) is used. It stays inside
 * the DO's accepted 1 ms – 24 h range.
 */
const RATE_LIMIT_COOLDOWN_MS = 60_000
/**
 * A duplicate first delivery lost the `QUEUED -> PROCESSING` race. Five
 * seconds is enough for the winning consumer to finish while still leaving a
 * safe redelivery path if that consumer crashes mid-flight.
 */
const CONCURRENT_DUPLICATE_RETRY_SECONDS = 15
/** Infrastructure hiccup (pacer/DB) that must not burn a reservation. */
const UNEXPECTED_FAILURE_RETRY_SECONDS = 5
const QUEUE_CONSUMER_PRINCIPAL_API_KEY_ID = 'queue-consumer'

/**
 * Total deliveries per message, mirroring `maxAttemptsForQueue` in
 * `DispatchQueueDO` (`kuller-otp-queue`: 4, `kuller-notif-queue`: 6, i.e. the
 * Queues `max_retries` of 3 / 5 plus the first delivery). Keep both in sync
 * when a budget changes.
 */
const OTP_QUEUE_MAX_ATTEMPTS = 4
const NOTIF_QUEUE_MAX_ATTEMPTS = 6
/** Unknown queue names (preview/staging) use the stricter OTP budget. */
const DEFAULT_QUEUE_MAX_ATTEMPTS = 4

const FAILURE_PAYLOAD_UNAVAILABLE = 'PAYLOAD_UNAVAILABLE'
const FAILURE_DECRYPT = 'DECRYPT_FAILED'
const FAILURE_NO_ACTIVE_CHANNEL = 'NO_ACTIVE_CHANNEL'
const FAILURE_INVALID_RECIPIENT = 'INVALID_RECIPIENT'
const FAILURE_CHANNEL_MISMATCH = 'CHANNEL_MISMATCH'
const FAILURE_PACER_UNAVAILABLE = 'PACER_UNAVAILABLE'
const FAILURE_PACER_EXHAUSTED = 'PACER_EXHAUSTED'
const FAILURE_ALL_ROUTES_FAILED = 'ALL_ROUTES_FAILED'

/** W3C Trace Context `traceparent` (version-traceid-parentid-flags). */
const W3C_TRACEPARENT_PATTERN =
  /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i

const JSON_CONTENT_TYPE = 'application/json'

/**
 * Runtime-validated queue job.
 *
 * Mirrors `DispatchQueueJob` from the dispatch module without importing it, so
 * a corrupt payload is rejected here rather than trusted downstream.
 */
export interface QueueJob {
  readonly tenantId: string
  readonly messageId: string
  readonly purpose: DispatchPurpose
  readonly routeIndex: number
  readonly requestId: string
  readonly traceparent?: string
}

/** Test-only seams; production always calls the handler without options. */
export interface QueueHandlerOptions {
  /** Defaults to `createProviderAdapter` from the channels barrel. */
  readonly createAdapter?: (providerType: ProviderType) => ProviderAdapter
  /** Defaults to `Date.now`; injected for deterministic latency assertions. */
  readonly nowMs?: () => number
}

/** Closed attempt vocabulary, derived from the dispatch port (no cast). */
type DeliveryAttemptStatus = RecordDeliveryAttemptInput['status']

interface ResolvedOptions {
  readonly createAdapter: (providerType: ProviderType) => ProviderAdapter
  readonly nowMs: () => number
}

type QueueDisposition =
  | { readonly action: 'ack' }
  | { readonly action: 'retry'; readonly delaySeconds: number }

const ACK: QueueDisposition = { action: 'ack' }

type PacerDecision =
  | { readonly status: 'allowed' }
  | {
      readonly status: 'denied'
      readonly reason: AcquireDenialReason
      readonly retryAfterSec: number
    }
  | { readonly status: 'unavailable' }

interface DeliveryMetric {
  readonly tenantId: string
  readonly purpose: DispatchPurpose
  readonly providerType: ProviderType | 'unknown'
  readonly outcome: 'SENT' | 'FAILED'
  readonly latencyMs: number
  readonly attemptCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isDispatchPurpose(value: unknown): value is DispatchPurpose {
  return value === 'otp' || value === 'notification'
}

function isTerminalStatus(status: MessageStatus): boolean {
  return status === 'SENT' || status === 'DELIVERED' || status === 'FAILED'
}

/**
 * Fail-closed parser for the queue body. No `as` cast: every field is checked
 * and the caller acks (never retries) a poison pill to avoid an infinite loop.
 */
function parseQueueJob(body: unknown): QueueJob | null {
  if (!isRecord(body)) return null

  const tenantId = body['tenantId']
  const messageId = body['messageId']
  const requestId = body['requestId']
  const purpose = body['purpose']
  const routeIndex = body['routeIndex']
  const traceparent = body['traceparent']

  if (!isNonEmptyString(tenantId)) return null
  if (!isNonEmptyString(messageId)) return null
  if (!isNonEmptyString(requestId)) return null
  if (!isDispatchPurpose(purpose)) return null
  if (!isNonNegativeSafeInteger(routeIndex)) return null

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

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value)
  // Every caller passes an object literal, so this is a programmer guard.
  if (encoded === undefined) throw new TypeError('Value is not JSON serializable')
  return encoded
}

/**
 * Delivery budget for a queue. A `switch` (not an object lookup) so names such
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

function clampRetryDelaySeconds(retryAfterSec: number): number {
  const bounded = Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(1, retryAfterSec))
  return Math.round(bounded)
}

function elapsedMs(startedAtMs: number, nowMs: number): number {
  return Math.max(0, Math.round(nowMs - startedAtMs))
}

function errorCode(error: unknown): string {
  return error instanceof AppError ? error.code : 'INTERNAL'
}

function queueConsumerPrincipal(tenantId: string): Principal {
  return {
    tenantId,
    apiKeyId: QUEUE_CONSUMER_PRINCIPAL_API_KEY_ID,
    permissions: [],
  }
}

// ---------------------------------------------------------------------------
// SenderPacerDO wire calls
// ---------------------------------------------------------------------------

function isAcquireDenialReason(value: unknown): value is AcquireDenialReason {
  return value === 'COOLDOWN' || value === 'DAILY_CAP' || value === 'PACING'
}

/** Type guard for the DO's `AcquireResponse` wire type (PRD §5.3). */
function parseAcquireResponse(value: unknown): AcquireResponse | null {
  if (!isRecord(value)) return null

  const allowed = value['allowed']
  if (allowed === true) return { allowed: true }
  if (allowed !== false) return null

  const reason = value['reason']
  const retryAfterSec = value['retryAfterSec']
  if (!isAcquireDenialReason(reason)) return null
  if (!isNonNegativeSafeInteger(retryAfterSec) || retryAfterSec < 1) return null

  return { allowed: false, reason, retryAfterSec }
}

function pacerRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': JSON_CONTENT_TYPE },
    body: encodeJson(body),
    signal: AbortSignal.timeout(PACER_TIMEOUT_MS),
  })
}

async function acquireSenderSlot(
  env: Env,
  route: ActiveRouteWithCredentials,
): Promise<PacerDecision> {
  const request = pacerRequest(PACER_ACQUIRE_URL, {
    baseDelayMs: route.baseDelayMs,
    jitterMs: route.jitterMs,
    dailyCap: route.dailyCap,
  })

  try {
    const stub = env.SENDER_PACER.getByName(route.senderId)
    const response = await stub.fetch(request)
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { status: 'unavailable' }
    }

    const payload: unknown = await response.json()
    const parsed = parseAcquireResponse(payload)
    if (parsed === null) return { status: 'unavailable' }

    if (parsed.allowed) return { status: 'allowed' }

    return {
      status: 'denied',
      reason: parsed.reason,
      retryAfterSec: parsed.retryAfterSec,
    }
  } catch {
    return { status: 'unavailable' }
  }
}

/** A `429` puts that sender on cooldown; a failure here never blocks acks. */
async function requestSenderCooldown(
  env: Env,
  senderId: string,
  log: Logger,
): Promise<void> {
  try {
    const stub = env.SENDER_PACER.getByName(senderId)
    const response = await stub.fetch(
      pacerRequest(PACER_COOLDOWN_URL, { durationMs: RATE_LIMIT_COOLDOWN_MS }),
    )
    // Drain the tiny status body: the DO write is only guaranteed complete once
    // its response is fully consumed, and the caller ignores the snapshot.
    await response.text()

    if (!response.ok) {
      log.warn('queue.pacer.cooldown_failed', {
        sender_id: senderId,
        error_code: 'PACER_COOLDOWN_FAILED',
      })
    }
  } catch {
    log.warn('queue.pacer.cooldown_failed', {
      sender_id: senderId,
      error_code: 'PACER_COOLDOWN_FAILED',
    })
  }
}

// ---------------------------------------------------------------------------
// Metrics, attempts, ledger
// ---------------------------------------------------------------------------

/**
 * Analytics Engine write is synchronous and deliberately not awaited. A
 * metrics failure must never turn a delivered message into a retry.
 */
function publishDeliveryMetric(
  env: Env,
  log: Logger,
  metric: DeliveryMetric,
): void {
  try {
    env.METRICS?.writeDataPoint({
      // PII-free: tenant, purpose, provider and outcome only.
      blobs: [
        metric.tenantId,
        metric.purpose,
        metric.providerType,
        metric.outcome,
      ],
      doubles: [metric.latencyMs, metric.attemptCount],
      indexes: [metric.tenantId],
    })
  } catch {
    log.warn('queue.metrics.write_failed', {
      error_code: 'METRICS_WRITE_FAILED',
    })
  }
}

/** Total attempts already persisted for the message, used for `attempt_no`. */
async function countPreviousAttempts(
  services: Services,
  job: QueueJob,
  log: Logger,
): Promise<number> {
  try {
    const detail = await services.dispatch.getMessage(
      queueConsumerPrincipal(job.tenantId),
      job.messageId,
    )
    return detail.attempts.length
  } catch {
    log.warn('queue.message.attempt_lookup_failed', {
      error_code: 'ATTEMPT_LOOKUP_FAILED',
    })
    return 0
  }
}

interface DeliveryAttemptContext {
  readonly attemptNo: number
  readonly status: DeliveryAttemptStatus
  readonly latencyMs: number
  readonly errorSummary: string | null
}

async function recordDeliveryAttempt(
  services: Services,
  job: QueueJob,
  route: ActiveRouteWithCredentials,
  attempt: DeliveryAttemptContext,
  log: Logger,
  nowMs: () => number,
): Promise<void> {
  try {
    await services.dispatch.recordDeliveryAttempt(job.tenantId, {
      id: crypto.randomUUID(),
      messageId: job.messageId,
      attemptNo: attempt.attemptNo,
      senderId: route.senderId,
      providerType: route.providerType,
      status: attempt.status,
      latencyMs: attempt.latencyMs,
      errorSummary: attempt.errorSummary,
      createdAt: new Date(nowMs()).toISOString(),
    })
  } catch {
    // The attempt log is observability; a write failure must not duplicate a
    // provider send or strand the credit reservation.
    log.warn('queue.message.attempt_record_failed', {
      sender_id: route.senderId,
      error_code: 'ATTEMPT_RECORD_FAILED',
    })
  }
}

/** Settle is idempotent (unique `(tenant, message, SETTLE)`), so retries are safe. */
async function settleReservation(
  services: Services,
  job: QueueJob,
  costCredits: number,
  log: Logger,
): Promise<void> {
  if (costCredits <= 0) return

  try {
    await services.ledger.settle(job.tenantId, {
      messageId: job.messageId,
      amount: costCredits,
      requestId: job.requestId,
    })
  } catch {
    // The message is already terminal, so no redelivery will retry this
    // settle: flag it for out-of-band reconciliation with the exact amount.
    log.error('queue.ledger.settle_failed', {
      error_code: 'SETTLE_FAILED',
      cost_credits: costCredits,
      needs_reconciliation: true,
    })
  }
}

/** Release is idempotent (unique `(tenant, message, RELEASE)`), so retries are safe. */
async function releaseReservation(
  services: Services,
  job: QueueJob,
  costCredits: number,
  log: Logger,
): Promise<void> {
  if (costCredits <= 0) return

  try {
    await services.ledger.release(job.tenantId, {
      messageId: job.messageId,
      amount: costCredits,
      requestId: job.requestId,
    })
  } catch {
    // Same as settle: the terminal write already happened, so the stranded
    // reservation must be reconciled out of band.
    log.error('queue.ledger.release_failed', {
      error_code: 'RELEASE_FAILED',
      cost_credits: costCredits,
      needs_reconciliation: true,
    })
  }
}

interface FailureContext {
  readonly env: Env
  readonly services: Services
  readonly job: QueueJob
  readonly purpose: DispatchPurpose
  readonly log: Logger
  readonly costCredits: number
  readonly failureCode: string
  readonly senderId: string | null
  readonly providerType: ProviderType | 'unknown'
  readonly attemptCount: number
  readonly latencyMs: number
}

/**
 * Terminal `FAILED`: scrub sensitive ciphertext, release the reservation,
 * publish one safe data point and ack. Used for every pre-provider failure
 * (`PAYLOAD_UNAVAILABLE`, `DECRYPT_FAILED`, `NO_ACTIVE_CHANNEL`) and when all
 * failover routes have been exhausted.
 */
async function finalizeFailedMessage(
  context: FailureContext,
): Promise<QueueDisposition> {
  const { env, services, job, log } = context

  const updated = await services.dispatch.markTerminalAndScrubSensitive(
    job.tenantId,
    job.messageId,
    'FAILED',
    null,
    context.failureCode,
    context.senderId,
  )

  if (updated === null) {
    // Another consumer already moved the message to a terminal state; the
    // credits were settled/released there, so this delivery must not repeat it.
    log.info('queue.message.terminal_race_lost', { target_status: 'FAILED' })
    return ACK
  }

  await releaseReservation(services, job, context.costCredits, log)

  publishDeliveryMetric(env, log, {
    tenantId: job.tenantId,
    purpose: context.purpose,
    providerType: context.providerType,
    outcome: 'FAILED',
    latencyMs: context.latencyMs,
    attemptCount: context.attemptCount,
  })

  log.error('queue.message.failed', {
    failure_code: context.failureCode,
    sender_id: context.senderId,
    attempt_count: context.attemptCount,
    latency_ms: context.latencyMs,
  })

  return ACK
}

// ---------------------------------------------------------------------------
// Per-message orchestration
// ---------------------------------------------------------------------------

function applyDisposition(
  message: Message<unknown>,
  disposition: QueueDisposition,
): void {
  if (disposition.action === 'ack') {
    message.ack()
    return
  }

  message.retry({ delaySeconds: disposition.delaySeconds })
}

/**
 * Resolve the payload to work on and enforce the at-least-once claim rules.
 * Returns either the payload or a disposition when no work must be done.
 */
async function resolveProcessingPayload(
  message: Message<unknown>,
  services: Services,
  job: QueueJob,
  log: Logger,
): Promise<DispatchMessagePayload | QueueDisposition> {
  const claimed = await services.dispatch.claimForProcessing(
    job.tenantId,
    job.messageId,
  )

  if (claimed !== null) return claimed

  const existing = await services.dispatch.getForDispatch(
    job.tenantId,
    job.messageId,
  )

  if (existing === null) {
    log.info('queue.message.not_found', { status: null })
    return ACK
  }

  if (isTerminalStatus(existing.status)) {
    log.info('queue.message.idempotent_skip', { status: existing.status })
    return ACK
  }

  // A redelivery of a message left `PROCESSING` by an earlier consumer is the
  // only safe way to resume; a first-attempt duplicate must not double-send.
  if (existing.status === 'PROCESSING' && message.attempts > 1) {
    log.info('queue.message.retry_resumed', { attempt: message.attempts })
    return existing
  }

  log.info('queue.message.concurrent_duplicate', { attempt: message.attempts })
  return {
    action: 'retry',
    delaySeconds: CONCURRENT_DUPLICATE_RETRY_SECONDS,
  }
}

function isQueueDisposition(
  value: DispatchMessagePayload | QueueDisposition,
): value is QueueDisposition {
  return 'action' in value
}

interface ChannelRoutePartition {
  /** Routes whose provider delivers to the recipient channel, order kept. */
  readonly compatible: readonly ActiveRouteWithCredentials[]
  /** Sender ids skipped because their provider serves another channel. */
  readonly skippedSenderIds: readonly string[]
}

/** Keep only routes whose provider can reach the recipient's channel. */
function partitionRoutesByChannel(
  routes: readonly ActiveRouteWithCredentials[],
  recipientChannel: DeliveryChannel,
): ChannelRoutePartition {
  const compatible: ActiveRouteWithCredentials[] = []
  const skippedSenderIds: string[] = []

  for (const route of routes) {
    if (providerDeliveryChannel(route.providerType) === recipientChannel) {
      compatible.push(route)
    } else {
      skippedSenderIds.push(route.senderId)
    }
  }

  return { compatible, skippedSenderIds }
}

async function orchestrateMessage(
  message: Message<unknown>,
  env: Env,
  services: Services,
  job: QueueJob,
  log: Logger,
  options: ResolvedOptions,
  maxAttempts: number,
): Promise<QueueDisposition> {
  const resolved = await resolveProcessingPayload(message, services, job, log)
  if (isQueueDisposition(resolved)) return resolved

  const payload = resolved
  const previousAttempts = await countPreviousAttempts(services, job, log)
  // A `retry()` on this delivery would exceed `max_retries` and, without a
  // DLQ, drop the message while it is still `PROCESSING` with credits held.
  const isLastDelivery = message.attempts >= maxAttempts

  if (payload.recipientEnc === null || payload.payloadEnc === null) {
    log.error('queue.message.payload_unavailable', {
      error_code: FAILURE_PAYLOAD_UNAVAILABLE,
    })
    return finalizeFailedMessage({
      env,
      services,
      job,
      purpose: payload.purpose,
      log,
      costCredits: payload.costCredits,
      failureCode: FAILURE_PAYLOAD_UNAVAILABLE,
      senderId: payload.activeSenderId,
      providerType: 'unknown',
      attemptCount: previousAttempts,
      latencyMs: 0,
    })
  }

  let decryptedRecipient: string
  let text: string

  try {
    const decrypted = await decryptDispatchMessage({
      tenantId: job.tenantId,
      messageId: job.messageId,
      recipientEnc: payload.recipientEnc,
      payloadEnc: payload.payloadEnc,
      encryptionKeyBase64: env.OTP_ENC_KEY,
    })
    decryptedRecipient = decrypted.recipient
    text = renderDispatchText(payload.purpose, decrypted.payload)
  } catch {
    log.error('queue.message.decrypt_failed', {
      error_code: FAILURE_DECRYPT,
    })
    return finalizeFailedMessage({
      env,
      services,
      job,
      purpose: payload.purpose,
      log,
      costCredits: payload.costCredits,
      failureCode: FAILURE_DECRYPT,
      senderId: payload.activeSenderId,
      providerType: 'unknown',
      attemptCount: previousAttempts,
      latencyMs: 0,
    })
  }

  // The recipient was validated on the send path; anything that matches
  // neither channel now must never reach a provider of either kind.
  const recipientChannel = recipientDeliveryChannel(decryptedRecipient)

  if (recipientChannel === null) {
    log.error('queue.message.invalid_recipient', {
      error_code: FAILURE_INVALID_RECIPIENT,
    })
    return finalizeFailedMessage({
      env,
      services,
      job,
      purpose: payload.purpose,
      log,
      costCredits: payload.costCredits,
      failureCode: FAILURE_INVALID_RECIPIENT,
      senderId: payload.activeSenderId,
      providerType: 'unknown',
      attemptCount: previousAttempts,
      latencyMs: 0,
    })
  }

  const activeRoutes = await services.channels.listActiveRoutesWithCredentials(
    job.tenantId,
    payload.purpose,
  )

  if (activeRoutes.length === 0) {
    log.error('queue.message.no_active_channel', {
      error_code: FAILURE_NO_ACTIVE_CHANNEL,
    })
    return finalizeFailedMessage({
      env,
      services,
      job,
      purpose: payload.purpose,
      log,
      costCredits: payload.costCredits,
      failureCode: FAILURE_NO_ACTIVE_CHANNEL,
      senderId: payload.activeSenderId,
      providerType: 'unknown',
      attemptCount: previousAttempts,
      latencyMs: 0,
    })
  }

  // Channel guard: skipped routes never touch the pacer, the provider or the
  // attempt log, so a WhatsApp number cannot leak to an email webhook (or an
  // email address to a WhatsApp gateway) even during failover.
  const { compatible: routes, skippedSenderIds } = partitionRoutesByChannel(
    activeRoutes,
    recipientChannel,
  )

  if (skippedSenderIds.length > 0) {
    log.info('queue.message.channel_routes_skipped', {
      recipient_channel: recipientChannel,
      skipped_sender_ids: skippedSenderIds,
      skipped_count: skippedSenderIds.length,
      reason: FAILURE_CHANNEL_MISMATCH,
    })
  }

  if (routes.length === 0) {
    log.error('queue.message.channel_mismatch', {
      error_code: FAILURE_CHANNEL_MISMATCH,
      recipient_channel: recipientChannel,
    })
    return finalizeFailedMessage({
      env,
      services,
      job,
      purpose: payload.purpose,
      log,
      costCredits: payload.costCredits,
      failureCode: FAILURE_CHANNEL_MISMATCH,
      senderId: payload.activeSenderId,
      providerType: 'unknown',
      attemptCount: previousAttempts,
      latencyMs: 0,
    })
  }

  // A stale `routeIndex` (routes were reordered or removed) restarts at the
  // primary instead of failing a message that still has usable routes.
  const startIndex = job.routeIndex < routes.length ? job.routeIndex : 0

  let attemptNo = previousAttempts + 1
  let recordedAttempts = previousAttempts
  let lastFailureCode: string | null = null
  let lastSenderId: string | null = payload.activeSenderId
  let lastProviderType: ProviderType | null = null
  let lastLatencyMs = 0

  for (let index = startIndex; index < routes.length; index += 1) {
    const route = routes[index]
    if (route === undefined) continue

    const startedAtMs = options.nowMs()
    const decision = await acquireSenderSlot(env, route)

    if (decision.status === 'unavailable') {
      // No provider call happened, so the reservation is untouched. Retrying
      // the message is safe while the queue still has deliveries left.
      log.error('queue.pacer.unavailable', {
        sender_id: route.senderId,
        error_code: FAILURE_PACER_UNAVAILABLE,
        attempt: message.attempts,
        max_attempts: maxAttempts,
      })

      if (isLastDelivery) {
        return finalizeFailedMessage({
          env,
          services,
          job,
          purpose: payload.purpose,
          log,
          costCredits: payload.costCredits,
          failureCode: FAILURE_PACER_UNAVAILABLE,
          senderId: lastSenderId,
          providerType: lastProviderType ?? 'unknown',
          attemptCount: recordedAttempts,
          latencyMs: elapsedMs(startedAtMs, options.nowMs()),
        })
      }

      return {
        action: 'retry',
        delaySeconds: UNEXPECTED_FAILURE_RETRY_SECONDS,
      }
    }

    if (decision.status === 'denied') {
      const latencyMs = elapsedMs(startedAtMs, options.nowMs())
      await recordDeliveryAttempt(
        services,
        job,
        route,
        {
          attemptNo,
          status: 'RETRY_PACED',
          latencyMs,
          // Safe closed code; the reason never carries sender data.
          errorSummary: `PACER_${decision.reason}`,
        },
        log,
        options.nowMs,
      )

      log.warn('queue.message.paced', {
        sender_id: route.senderId,
        reason: decision.reason,
        retry_after_sec: decision.retryAfterSec,
        attempt_no: attemptNo,
        attempt: message.attempts,
        max_attempts: maxAttempts,
      })

      if (isLastDelivery) {
        return finalizeFailedMessage({
          env,
          services,
          job,
          purpose: payload.purpose,
          log,
          costCredits: payload.costCredits,
          failureCode: FAILURE_PACER_EXHAUSTED,
          senderId: lastSenderId,
          providerType: lastProviderType ?? 'unknown',
          attemptCount: recordedAttempts + 1,
          latencyMs,
        })
      }

      // PRD §5.2 step 4: a pacing denial ends this delivery with a queue retry.
      return {
        action: 'retry',
        delaySeconds: clampRetryDelaySeconds(decision.retryAfterSec),
      }
    }

    // Pacer granted the slot: record the sender now handling the message.
    // The write only matches `QUEUED` / `PROCESSING`, so `null` means another
    // actor already finalized the message: sending now would double-deliver.
    const activeUpdated = await services.dispatch.updateActiveSender(
      job.tenantId,
      job.messageId,
      route.senderId,
    )

    if (activeUpdated === null) {
      log.info('queue.message.terminal_before_send', {
        sender_id: route.senderId,
      })
      return ACK
    }

    const adapter = options.createAdapter(route.providerType)
    let result: ProviderSendResult

    try {
      result = await adapter.send({
        to: decryptedRecipient,
        text,
        sender: route.senderIdentifier,
        credentials: route.credentials,
        requestId: job.requestId,
        traceparent: job.traceparent,
        idempotencyKey: `${job.messageId}:${attemptNo}`,
        timeoutMs: PROVIDER_TIMEOUT_MS,
      })
    } catch {
      // Adapters are expected to return a result, but a thrown error is still
      // a retryable provider failure (never surfaced with its raw message).
      result = {
        ok: false,
        retryable: true,
        reason: 'NETWORK_ERROR',
        latencyMs: elapsedMs(startedAtMs, options.nowMs()),
      }
    }

    const latencyMs = elapsedMs(startedAtMs, options.nowMs())

    if (result.ok) {
      await recordDeliveryAttempt(
        services,
        job,
        route,
        {
          attemptNo,
          status: 'SUCCESS',
          latencyMs,
          errorSummary: null,
        },
        log,
        options.nowMs,
      )
      recordedAttempts += 1

      // Terminal + scrub BEFORE settling: a duplicate queue message can never
      // send again, even if the ledger write fails.
      const updated = await services.dispatch.markTerminalAndScrubSensitive(
        job.tenantId,
        job.messageId,
        'SENT',
        result.providerMessageId,
        null,
        route.senderId,
      )

      if (updated === null) {
        // Another consumer won the terminal race; it owns settle + metrics.
        log.info('queue.message.terminal_race_lost', { target_status: 'SENT' })
        return ACK
      }

      await settleReservation(services, job, payload.costCredits, log)

      publishDeliveryMetric(env, log, {
        tenantId: job.tenantId,
        purpose: payload.purpose,
        providerType: route.providerType,
        outcome: 'SENT',
        latencyMs,
        attemptCount: recordedAttempts,
      })

      log.info('queue.message.sent', {
        sender_id: route.senderId,
        provider_type: route.providerType,
        latency_ms: latencyMs,
        attempt_count: recordedAttempts,
      })

      return ACK
    }

    if (result.reason === 'RATE_LIMITED') {
      await requestSenderCooldown(env, route.senderId, log)
    }

    const attemptStatus: DeliveryAttemptStatus =
      result.reason === 'TIMEOUT' ? 'TIMEOUT' : 'FAILED_PROVIDER'

    await recordDeliveryAttempt(
      services,
      job,
      route,
      {
        attemptNo,
        status: attemptStatus,
        latencyMs,
        // Closed provider reason only: no body, recipient or credential.
        errorSummary: result.reason,
      },
      log,
      options.nowMs,
    )

    recordedAttempts += 1
    attemptNo += 1
    lastFailureCode = result.reason
    lastSenderId = route.senderId
    lastProviderType = route.providerType
    lastLatencyMs = latencyMs

    log.warn('queue.message.provider_failed', {
      sender_id: route.senderId,
      provider_type: route.providerType,
      error_code: result.reason,
      retryable: result.retryable,
      latency_ms: latencyMs,
    })
  }

  return finalizeFailedMessage({
    env,
    services,
    job,
    purpose: payload.purpose,
    log,
    costCredits: payload.costCredits,
    failureCode: lastFailureCode ?? FAILURE_ALL_ROUTES_FAILED,
    senderId: lastSenderId,
    providerType: lastProviderType ?? 'unknown',
    attemptCount: recordedAttempts,
    latencyMs: lastLatencyMs,
  })
}

async function processMessage(
  message: Message<unknown>,
  queueName: string,
  env: Env,
  options: ResolvedOptions,
): Promise<void> {
  const job = parseQueueJob(message.body)

  if (job === null) {
    // Poison pill: fail closed and ack so the batch is not retried forever.
    const log = createLogger({ queue: queueName })
    log.error('queue.message.invalid_job', {
      error_code: 'INVALID_JOB_PAYLOAD',
    })
    message.ack()
    return
  }

  const log = createLogger({
    tenant_id: job.tenantId,
    message_id: job.messageId,
    purpose: job.purpose,
    request_id: job.requestId,
  })

  let disposition: QueueDisposition

  try {
    const services = buildServices(env, log)
    disposition = await orchestrateMessage(
      message,
      env,
      services,
      job,
      log,
      options,
      maxAttemptsForQueue(queueName),
    )
  } catch (error) {
    log.error('queue.message.unhandled_error', {
      error_code: errorCode(error),
    })
    disposition = {
      action: 'retry',
      delaySeconds: UNEXPECTED_FAILURE_RETRY_SECONDS,
    }
  }

  applyDisposition(message, disposition)
}

/**
 * Queue consumer entrypoint (PRD §5.2), called by `DispatchQueueDO.alarm()`.
 *
 * `options` exists only so tests can inject a deterministic adapter/clock;
 * production wiring calls `handleQueueBatch(batch, env)` with two arguments.
 */
export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  options?: QueueHandlerOptions,
): Promise<void> {
  const resolved: ResolvedOptions = {
    createAdapter: options?.createAdapter ?? createProviderAdapter,
    nowMs: options?.nowMs ?? (() => Date.now()),
  }

  for (const message of batch.messages) {
    // One message never aborts the rest of the batch.
    await processMessage(message, batch.queue, env, resolved)
  }
}

/**
 * Cloudflare Queues consumer entrypoint for the managed broker profile
 * (`QUEUE_DRIVER=cf-queues`, deployed with `wrangler deploy --env queues`).
 *
 * The default self-contained profile (`QUEUE_DRIVER=do-alarm`) never receives a
 * Queues event: `DispatchQueueDO.alarm()` calls `handleQueueBatch` directly
 * with the same `MessageBatch` contract. Failover, pacer and metrics logic stay
 * in `handleQueueBatch` and are shared by both entrypoints.
 */
export function queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  return handleQueueBatch(batch, env)
}
