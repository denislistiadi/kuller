/**
 * Dispatch business rules (PRD §5.1, T13).
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*`,
 * `drizzle-orm`, `node:*`, `Buffer` or `process.env`. Cross-module dependencies
 * come exclusively from the public barrels `../channels` and `../ledger` and
 * are injected through the constructor. No mutable state lives at module scope.
 *
 * Zero-leak invariants:
 * - OTP codes, message bodies, raw recipients and ciphertext are never logged.
 * - Sender credentials obtained from the channels service are never logged,
 *   copied into a message row or placed on a queue job.
 * - Queue jobs contain ids and correlation metadata only. The queue consumer
 *   (T15) decrypts the stored ciphertext itself.
 *
 * Recipient channels:
 * - `to` is either an Indonesian WhatsApp number or an email address
 *   (trimmed + lowercased). Its `DeliveryChannel` is derived here and checked
 *   against the tenant's active routes before any credit is reserved, so an
 *   email cannot be accepted when only WhatsApp senders exist (and vice versa).
 *   The queue consumer re-applies the same guard per route.
 *
 * Credit safety:
 * - A reservation is released when a concurrent idempotency replay wins, when
 *   the atomic message insert fails, or when enqueueing fails. An enqueue
 *   failure also marks the message `FAILED` (scrubbing sensitive ciphertext)
 *   and deletes the stored idempotency envelope so a retry is not told `202`
 *   for a message that never reached a queue.
 */

import type { Principal } from '../../shared/authz'
import {
  decryptAesGcm,
  encryptAesGcm,
  sha256Hex,
} from '../../shared/crypto'
import { AppError } from '../../shared/errors'
import { maskPhone, type Logger } from '../../shared/log'
import type { ChannelsService, DeliveryChannel } from '../channels'
import type { LedgerService } from '../ledger'
import type {
  DeliveryAttemptRecord,
  DeliveryCallbackStatus,
  DispatchMessagePayload,
  DispatchPurpose,
  DispatchRepo,
  IdempotencyKeyRecord,
  MessageRecord,
  RecordDeliveryAttemptInput,
  TerminalMessageStatus,
} from './dispatch.repo'
import type {
  MessageAcceptedDto,
  SendMessageInput,
  SendOtpInput,
} from './dispatch.schemas'

/** Mirrors `INDONESIAN_WHATSAPP_NUMBER_PATTERN` in `dispatch.schemas.ts`. */
const INDONESIAN_WHATSAPP_NUMBER_PATTERN =
  /^\+628[1-9][0-9]{7,11}$/
/** Mirrors `EMAIL_RECIPIENT_PATTERN` in `dispatch.schemas.ts`. */
const EMAIL_RECIPIENT_PATTERN =
  /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])$/
const MAX_EMAIL_RECIPIENT_LENGTH = 254
/** Fixed width, so a masked email never reveals the local-part length. */
const EMAIL_LOCAL_MASK = '***'
const OTP_CODE_PATTERN = /^[0-9]{4,8}$/
const MAX_IDEMPOTENCY_KEY_LENGTH = 256
const MAX_MESSAGE_ID_LENGTH = 128
const MAX_NOTIFICATION_TEXT_LENGTH = 4096
const MESSAGE_COST_CREDITS = 1
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const AAD_PREFIX = 'dispatch:message'
const ACCEPTED_RESPONSE_STATUS = 202

/**
 * Queue job payload for both queues (PRD §5.1/T15).
 *
 * Jobs carry ids and failover metadata only: no recipient, OTP code,
 * plaintext or ciphertext ever enters a queue message.
 */
export interface DispatchQueueJob {
  readonly tenantId: string
  readonly messageId: string
  readonly purpose: DispatchPurpose
  /** Failover position: `0` on the initial HTTP enqueue, then +1 per retry. */
  readonly routeIndex: number
  readonly requestId: string
  /** W3C trace context, forwarded only when the caller supplied one. */
  readonly traceparent?: string
}

export type OtpQueueJob = DispatchQueueJob
export type NotifQueueJob = DispatchQueueJob

/**
 * Producer port. Implemented with Cloudflare `Queue` in `src/container.ts`;
 * services never see the raw binding.
 */
export interface QueuePublisher {
  enqueueOtp(job: OtpQueueJob): Promise<void>
  enqueueNotif(job: NotifQueueJob): Promise<void>
}

/** Result of an idempotent send, including the stored replay envelope. */
export interface DispatchAcceptedResult {
  /** Stored response status (`202` on creation and on a replay). */
  readonly status: number
  /** Stored response body; never contains ciphertext or OTP plaintext. */
  readonly body: MessageAcceptedDto
  /** `true` when an existing `(tenantId, Idempotency-Key)` row was replayed. */
  readonly replayed: boolean
}

/** Tenant-owned message plus its safe delivery attempts. */
export interface DispatchMessageDetail {
  readonly message: MessageRecord
  readonly attempts: readonly DeliveryAttemptRecord[]
}

/** AAD binding the recipient ciphertext to one tenant and one message. */
export function dispatchRecipientAad(
  tenantId: string,
  messageId: string,
): string {
  return `${AAD_PREFIX}:${tenantId}:${messageId}:recipient`
}

/** AAD binding the payload ciphertext to one tenant and one message. */
export function dispatchPayloadAad(
  tenantId: string,
  messageId: string,
): string {
  return `${AAD_PREFIX}:${tenantId}:${messageId}:payload`
}

export interface DecryptDispatchMessageInput {
  readonly tenantId: string
  readonly messageId: string
  readonly recipientEnc: string
  readonly payloadEnc: string
  readonly encryptionKeyBase64: string
}

/** Plaintext envelope returned only inside the queue consumer's memory. */
export interface DecryptedDispatchMessage {
  readonly recipient: string
  readonly payload: string
}

/**
 * Decrypt a stored dispatch envelope for T15's queue consumer.
 *
 * The AAD convention is exported alongside this helper so the consumer cannot
 * drift from the writer. Plaintext is returned to the caller only and is never
 * logged here.
 */
export async function decryptDispatchMessage(
  input: DecryptDispatchMessageInput,
): Promise<DecryptedDispatchMessage> {
  try {
    const recipient = await decryptAesGcm(
      input.recipientEnc,
      input.encryptionKeyBase64,
      dispatchRecipientAad(input.tenantId, input.messageId),
    )
    const payload = await decryptAesGcm(
      input.payloadEnc,
      input.encryptionKeyBase64,
      dispatchPayloadAad(input.tenantId, input.messageId),
    )

    return { recipient, payload }
  } catch {
    throw new AppError(
      'INTERNAL',
      'Message payload could not be decrypted',
    )
  }
}

/**
 * Build the exact provider-bound text from a decrypted payload (T15).
 *
 * Stored payloads are trusted only after an explicit shape check: a corrupt
 * envelope fails closed with `INTERNAL` instead of sending a partial message.
 * The formatter is deterministic so retries produce byte-identical text.
 */
export function renderDispatchText(
  purpose: DispatchPurpose,
  decryptedPayloadJson: string,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(decryptedPayloadJson)
  } catch {
    throw new AppError('INTERNAL', 'Message payload is not valid JSON')
  }

  if (!isRecord(parsed)) {
    throw new AppError('INTERNAL', 'Message payload is invalid')
  }

  if (purpose === 'otp') {
    const code = parsed['code']
    const ttlSeconds = parsed['ttlSeconds']

    if (
      typeof code !== 'string' ||
      code.trim().length === 0 ||
      typeof ttlSeconds !== 'number' ||
      !Number.isFinite(ttlSeconds) ||
      ttlSeconds <= 0
    ) {
      throw new AppError('INTERNAL', 'OTP message payload is invalid')
    }

    const ttlMinutes = Math.max(1, Math.ceil(ttlSeconds / 60))

    return `Kode OTP Anda adalah ${code}. Berlaku selama ${ttlMinutes} menit. Jangan bagikan kode ini kepada siapa pun.`
  }

  if (purpose === 'notification') {
    const text = parsed['text']

    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new AppError('INTERNAL', 'Notification message payload is invalid')
    }

    return text
  }

  throw new AppError('INTERNAL', 'Message purpose is not recognized')
}

/**
 * Mask a recipient for display (`recipient_masked`, `202` bodies, status DTOs).
 *
 * - Phone numbers use the shared `maskPhone` helper (`+62812****789`).
 * - Email addresses keep the domain but reveal at most the first two
 *   characters of the local part, and never more than half of it, followed by
 *   a fixed `***` (`abcdef@domain.com` -> `ab***@domain.com`,
 *   `ab@domain.com` -> `a***@domain.com`, `a@domain.com` -> `***@domain.com`).
 *   The fixed width hides the local-part length.
 */
export function maskRecipient(recipient: string): string {
  const trimmed = recipient.trim()
  const atIndex = trimmed.lastIndexOf('@')

  if (atIndex > 0 && atIndex < trimmed.length - 1) {
    const local = trimmed.slice(0, atIndex).toLowerCase()
    const domain = trimmed.slice(atIndex + 1).toLowerCase()
    const visibleLength = Math.min(2, Math.floor(local.length / 2))
    return `${local.slice(0, visibleLength)}${EMAIL_LOCAL_MASK}@${domain}`
  }

  return maskPhone(trimmed)
}

/**
 * Delivery channel of an already-normalized recipient, or `null` when it is
 * neither an Indonesian WhatsApp number nor an email address.
 *
 * Shared by the send path and the queue consumer so both apply the same
 * recipient <-> provider guard (`whatsapp` -> WhatsApp providers, `email` ->
 * `email_webhook` / `resend`).
 */
export function recipientDeliveryChannel(
  recipient: string,
): DeliveryChannel | null {
  if (INDONESIAN_WHATSAPP_NUMBER_PATTERN.test(recipient)) return 'whatsapp'

  if (
    recipient.length <= MAX_EMAIL_RECIPIENT_LENGTH &&
    EMAIL_RECIPIENT_PATTERN.test(recipient)
  ) {
    return 'email'
  }

  return null
}

function assertIdempotencyKey(idempotencyKey: string): string {
  if (typeof idempotencyKey !== 'string') {
    throw new AppError('VALIDATION', 'Idempotency-Key is required')
  }

  const trimmed = idempotencyKey.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    throw new AppError(
      'VALIDATION',
      `Idempotency-Key must be between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    )
  }

  return trimmed
}

function assertRequestId(requestId: string): string {
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw new AppError('VALIDATION', 'Request id is required')
  }

  return requestId.trim()
}

interface NormalizedRecipient {
  /** Trimmed phone number, or trimmed + lowercased email address. */
  readonly address: string
  readonly channel: DeliveryChannel
}

/**
 * Defense in depth behind the Zod schema: the service may be called without
 * the HTTP layer (tests, future internal callers), so it re-normalizes and
 * re-validates `to` with the same rules.
 */
function normalizeRecipient(value: string): NormalizedRecipient {
  if (typeof value !== 'string') {
    throw new AppError('VALIDATION', 'Recipient is required')
  }

  const trimmed = value.trim()
  const address = trimmed.includes('@') ? trimmed.toLowerCase() : trimmed
  const channel = recipientDeliveryChannel(address)

  if (channel === null) {
    throw new AppError(
      'VALIDATION',
      `Recipient must be an Indonesian WhatsApp number in +628… E.164 format or an email address of at most ${MAX_EMAIL_RECIPIENT_LENGTH} characters`,
    )
  }

  return { address, channel }
}

/** `NO_ACTIVE_CHANNEL` detail naming the recipient channel that has no route. */
function noCompatibleRouteDetail(
  purpose: DispatchPurpose,
  channel: DeliveryChannel,
): string {
  return channel === 'email'
    ? `No active ${purpose} route can deliver to an email address. Route an active email sender (email_webhook or resend) for this purpose.`
    : `No active ${purpose} route can deliver to a WhatsApp number. Route an active WhatsApp sender for this purpose.`
}

function assertOtpCode(value: string): string {
  const trimmed = value.trim()
  if (!OTP_CODE_PATTERN.test(trimmed)) {
    throw new AppError('VALIDATION', 'OTP code must contain 4–8 digits')
  }

  return trimmed
}

function assertOtpTtlSeconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300) {
    throw new AppError('VALIDATION', 'ttlSeconds must be between 1 and 300')
  }

  return value
}

function resolveNotificationText(input: SendMessageInput): string {
  const text = input.text === undefined ? undefined : input.text.trim()
  const message =
    input.message === undefined ? undefined : input.message.trim()

  if (text === undefined && message === undefined) {
    throw new AppError('VALIDATION', 'A notification text is required')
  }

  if (
    text !== undefined &&
    message !== undefined &&
    text !== message
  ) {
    throw new AppError(
      'VALIDATION',
      'text and message must match when both are provided',
    )
  }

  const resolved = text ?? message
  if (
    resolved === undefined ||
    resolved.length === 0 ||
    resolved.length > MAX_NOTIFICATION_TEXT_LENGTH
  ) {
    throw new AppError(
      'VALIDATION',
      `Notification text must be between 1 and ${MAX_NOTIFICATION_TEXT_LENGTH} characters`,
    )
  }

  return resolved
}

function assertMessageId(messageId: string): string {
  if (
    typeof messageId !== 'string' ||
    messageId.trim().length === 0 ||
    messageId.trim().length > MAX_MESSAGE_ID_LENGTH
  ) {
    throw new AppError('VALIDATION', 'Message id is required')
  }

  return messageId.trim()
}

/** W3C Trace Context `traceparent` (version-traceid-parentid-flags). */
const W3C_TRACEPARENT_PATTERN =
  /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i

function normalizeTraceparent(
  traceparent: string | undefined,
): string | undefined {
  if (traceparent === undefined) return undefined

  const trimmed = traceparent.trim()
  if (!W3C_TRACEPARENT_PATTERN.test(trimmed)) return undefined

  return trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse the stored replay envelope. A corrupt row fails closed: returning a
 * partially trusted body could leak data or produce a malformed `202`.
 */
function parseStoredAcceptedResponse(raw: string): MessageAcceptedDto {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AppError(
      'INTERNAL',
      'Stored idempotent response is not valid JSON',
    )
  }

  if (!isRecord(parsed)) {
    throw new AppError('INTERNAL', 'Stored idempotent response is invalid')
  }

  const id = parsed['id']
  const status = parsed['status']
  const recipientMasked = parsed['recipientMasked']
  const createdAt = parsed['createdAt']

  if (
    typeof id !== 'string' ||
    id.trim().length === 0 ||
    status !== 'QUEUED' ||
    typeof recipientMasked !== 'string' ||
    recipientMasked.length === 0 ||
    typeof createdAt !== 'string' ||
    createdAt.length === 0
  ) {
    throw new AppError('INTERNAL', 'Stored idempotent response is invalid')
  }

  return {
    id,
    status: 'QUEUED',
    recipientMasked,
    createdAt,
  }
}

/**
 * Build a replay result from a stored idempotency envelope.
 *
 * A row whose status is not the accepted `202` fails closed: replaying it as
 * success would misrepresent what the original request produced.
 */
function buildReplayResult(
  record: IdempotencyKeyRecord,
): DispatchAcceptedResult {
  if (record.responseStatus !== ACCEPTED_RESPONSE_STATUS) {
    throw new AppError(
      'INTERNAL',
      'Stored idempotent response status is invalid',
    )
  }

  return {
    status: ACCEPTED_RESPONSE_STATUS,
    body: parseStoredAcceptedResponse(record.responseBodyJson),
    replayed: true,
  }
}

export class DispatchService {
  private readonly repo: DispatchRepo
  private readonly channels: Pick<ChannelsService, 'hasActiveRoute'>
  private readonly ledger: Pick<LedgerService, 'reserve' | 'release'>
  private readonly queuePublisher: QueuePublisher
  private readonly encryptionKeyBase64: string
  private readonly log: Logger

  constructor(
    repo: DispatchRepo,
    channels: Pick<ChannelsService, 'hasActiveRoute'>,
    ledger: Pick<LedgerService, 'reserve' | 'release'>,
    queuePublisher: QueuePublisher,
    encryptionKeyBase64: string,
    log: Logger,
  ) {
    this.repo = repo
    this.channels = channels
    this.ledger = ledger
    this.queuePublisher = queuePublisher
    this.encryptionKeyBase64 = encryptionKeyBase64
    this.log = log
  }

  /** `POST /v1/otp/send` (PRD §5.1). */
  async sendOtp(
    principal: Principal,
    idempotencyKey: string,
    input: SendOtpInput,
    requestId: string,
    traceparent?: string,
  ): Promise<DispatchAcceptedResult> {
    const recipient = normalizeRecipient(input.to)
    const code = assertOtpCode(input.code)
    const ttlSeconds = assertOtpTtlSeconds(input.ttlSeconds)
    const canonicalRequest = JSON.stringify({
      endpoint: '/v1/otp/send',
      purpose: 'otp',
      to: recipient.address,
      code,
      ttlSeconds,
    })
    const payload = JSON.stringify({ code, ttlSeconds })
    const requestHash = await sha256Hex(canonicalRequest)

    return this.dispatchMessage(
      principal,
      idempotencyKey,
      'otp',
      recipient,
      requestHash,
      payload,
      requestId,
      normalizeTraceparent(traceparent),
    )
  }

  /** `POST /v1/messages/send`. */
  async sendMessage(
    principal: Principal,
    idempotencyKey: string,
    input: SendMessageInput,
    requestId: string,
    traceparent?: string,
  ): Promise<DispatchAcceptedResult> {
    const recipient = normalizeRecipient(input.to)
    const text = resolveNotificationText(input)
    const canonicalRequest = JSON.stringify({
      endpoint: '/v1/messages/send',
      purpose: 'notification',
      to: recipient.address,
      text,
    })
    const payload = JSON.stringify({ text })
    const requestHash = await sha256Hex(canonicalRequest)

    return this.dispatchMessage(
      principal,
      idempotencyKey,
      'notification',
      recipient,
      requestHash,
      payload,
      requestId,
      normalizeTraceparent(traceparent),
    )
  }

  /** Tenant-scoped `GET /v1/messages/:id`, including safe delivery attempts. */
  async getMessage(
    principal: Principal,
    messageId: string,
  ): Promise<DispatchMessageDetail> {
    const id = assertMessageId(messageId)
    const message = await this.repo.findMessageById(principal.tenantId, id)

    if (message === null) {
      throw new AppError('NOT_FOUND')
    }

    const attempts = await this.repo.listDeliveryAttempts(
      principal.tenantId,
      id,
    )

    return { message, attempts }
  }

  /**
   * Queue-consumer ports. T15 (`src/queue.ts`) orchestrates through these
   * methods instead of touching `D1DispatchRepo` (or Drizzle) directly.
   */

  /** Atomic `QUEUED -> PROCESSING` claim; `null` means another consumer won. */
  async claimForProcessing(
    tenantId: string,
    messageId: string,
  ): Promise<DispatchMessagePayload | null> {
    return this.repo.claimMessageForProcessing(tenantId, messageId)
  }

  /** Queue-consumer lookup including the ciphertext columns. */
  async getForDispatch(
    tenantId: string,
    messageId: string,
  ): Promise<DispatchMessagePayload | null> {
    return this.repo.findMessageForDispatch(tenantId, messageId)
  }

  /** Append one delivery attempt (idempotency is the caller's responsibility). */
  async recordDeliveryAttempt(
    tenantId: string,
    input: RecordDeliveryAttemptInput,
  ): Promise<DeliveryAttemptRecord> {
    return this.repo.recordDeliveryAttempt(tenantId, input)
  }

  /** Terminal transition with ciphertext scrubbing for sensitive messages. */
  async markTerminalAndScrubSensitive(
    tenantId: string,
    messageId: string,
    status: TerminalMessageStatus,
    providerMessageId?: string | null,
    failureCode?: string | null,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null> {
    return this.repo.markTerminalAndScrubSensitive(
      tenantId,
      messageId,
      status,
      providerMessageId ?? null,
      failureCode ?? null,
      undefined,
      activeSenderId ?? null,
    )
  }

  /**
   * Records the sender currently handling the message (failover pointer).
   * `null` means the message is missing or already terminal, so the caller
   * must not send it.
   */
  async updateActiveSender(
    tenantId: string,
    messageId: string,
    activeSenderId: string,
  ): Promise<MessageRecord | null> {
    return this.repo.updateMessageStatus(
      tenantId,
      messageId,
      'PROCESSING',
      undefined,
      activeSenderId,
    )
  }

  /**
   * Provider-callback ports. The inbound webhook handler
   * (`POST /webhooks/inbound/:provider`) correlates and finalizes messages
   * only through these methods.
   */

  /**
   * Resolve a provider message id to its HTTP-safe message summary.
   *
   * Not tenant-scoped on purpose: the webhook only knows the provider id and
   * must learn the owning tenant before verifying that tenant's HMAC secret.
   * Ambiguous ids fail closed with `CONFLICT` in the repository.
   */
  async findByProviderMessageId(
    providerMessageId: string,
  ): Promise<MessageRecord | null> {
    if (
      typeof providerMessageId !== 'string' ||
      providerMessageId.trim().length === 0
    ) {
      throw new AppError('VALIDATION', 'Provider message id is required')
    }

    return this.repo.findMessageByProviderMessageId(providerMessageId)
  }

  /**
   * Apply a provider delivery report: `SENT -> DELIVERED | FAILED` only.
   *
   * Returns `null` (no-op) when the message is not `SENT`: still queued or
   * processing (a callback can never overtake the queue consumer), already
   * final, or owned by another tenant.
   */
  async applyDeliveryCallback(
    tenantId: string,
    messageId: string,
    status: DeliveryCallbackStatus,
    failureCode?: string | null,
  ): Promise<MessageRecord | null> {
    const updated = await this.repo.applyDeliveryCallback(
      tenantId,
      messageId,
      status,
      failureCode ?? null,
    )

    if (updated === null) {
      this.log.info('dispatch.message.callback_ignored', {
        tenant_id: tenantId,
        message_id: messageId,
        target_status: status,
      })
      return null
    }

    // Ids and closed status codes only: no recipient, payload or provider body.
    this.log.info('dispatch.message.callback_applied', {
      tenant_id: tenantId,
      message_id: messageId,
      status: updated.status,
      failure_code: updated.failureCode,
    })

    return updated
  }

  private async dispatchMessage(
    principal: Principal,
    idempotencyKey: string,
    purpose: DispatchPurpose,
    recipient: NormalizedRecipient,
    requestHash: string,
    payload: string,
    requestId: string,
    traceparent: string | undefined,
  ): Promise<DispatchAcceptedResult> {
    const key = assertIdempotencyKey(idempotencyKey)
    const correlationId = assertRequestId(requestId)
    const nowMs = Date.now()

    // 1. Replay/conflict check happens before any billable work.
    const existing = await this.repo.findIdempotencyKey(
      principal.tenantId,
      key,
      nowMs,
    )

    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        throw new AppError(
          'CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        )
      }

      return buildReplayResult(existing)
    }

    // 2. A tenant without an active route for the recipient's channel must not
    // be charged: an email needs an `email_webhook` / `resend` route, a
    // WhatsApp number a WhatsApp route. The light `hasActiveRoute` check never
    // reads or decrypts sender credentials.
    const hasActiveRoute = await this.channels.hasActiveRoute(
      principal.tenantId,
      purpose,
      recipient.channel,
    )

    if (!hasActiveRoute) {
      this.log.warn('dispatch.message.no_active_channel', {
        tenant_id: principal.tenantId,
        purpose,
        recipient_channel: recipient.channel,
      })
      throw new AppError(
        'NO_ACTIVE_CHANNEL',
        noCompatibleRouteDetail(purpose, recipient.channel),
      )
    }

    // 3. Reserve before persisting the message. `reserve` is atomic.
    const messageId = crypto.randomUUID()
    const costCredits = MESSAGE_COST_CREDITS
    await this.ledger.reserve(principal, {
      messageId,
      amount: costCredits,
      requestId: correlationId,
    })

    const createdAt = new Date(nowMs).toISOString()
    const recipientMasked = maskRecipient(recipient.address)
    const accepted: MessageAcceptedDto = {
      id: messageId,
      status: 'QUEUED',
      recipientMasked,
      createdAt,
    }

    let messageStored = false

    try {
      // 4. Encrypt with explicit per-field AAD and persist atomically.
      const recipientHash = await sha256Hex(recipient.address)
      const recipientEnc = await encryptAesGcm(
        recipient.address,
        this.encryptionKeyBase64,
        dispatchRecipientAad(principal.tenantId, messageId),
      )
      const payloadEnc = await encryptAesGcm(
        payload,
        this.encryptionKeyBase64,
        dispatchPayloadAad(principal.tenantId, messageId),
      )

      const result = await this.repo.createMessageWithIdempotency(
        principal.tenantId,
        {
          message: {
            id: messageId,
            purpose,
            recipientHash,
            recipientMasked,
            recipientEnc,
            payloadEnc,
            // PRD §4.2/§3.4: OTP is always sensitive; notifications are not.
            isSensitive: purpose === 'otp',
            activeSenderId: null,
            costCredits,
            createdAt,
            updatedAt: createdAt,
          },
          idempotency: {
            key,
            requestHash,
            responseStatus: ACCEPTED_RESPONSE_STATUS,
            responseBodyJson: JSON.stringify(accepted),
            expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
            createdAt,
          },
        },
        nowMs,
      )

      if (!result.applied) {
        // Another request won the race. The message was never inserted under
        // this reservation, so the freshly reserved credits must go back.
        await this.releaseReservation(
          principal.tenantId,
          messageId,
          costCredits,
          correlationId,
          'idempotency_race',
        )

        return buildReplayResult(result.idempotency)
      }

      messageStored = true

      // 5. Enqueue only ids: the queue consumer decrypts the stored payload.
      const job: DispatchQueueJob =
        traceparent === undefined
          ? {
              tenantId: principal.tenantId,
              messageId,
              purpose,
              routeIndex: 0,
              requestId: correlationId,
            }
          : {
              tenantId: principal.tenantId,
              messageId,
              purpose,
              routeIndex: 0,
              requestId: correlationId,
              traceparent,
            }

      try {
        if (purpose === 'otp') {
          await this.queuePublisher.enqueueOtp(job)
        } else {
          await this.queuePublisher.enqueueNotif(job)
        }
      } catch {
        await this.rollbackEnqueueFailure(
          principal.tenantId,
          messageId,
          costCredits,
          correlationId,
          key,
        )
        this.log.error('dispatch.message.enqueue_failed', {
          tenant_id: principal.tenantId,
          message_id: messageId,
          purpose,
          error_code: 'ENQUEUE_FAILED',
        })
        throw new AppError('INTERNAL', 'Message could not be queued')
      }

      this.log.info('dispatch.message.queued', {
        tenant_id: principal.tenantId,
        message_id: messageId,
        purpose,
        cost_credits: costCredits,
      })

      return {
        status: ACCEPTED_RESPONSE_STATUS,
        body: {
          id: result.message.id,
          status: result.message.status,
          recipientMasked: result.message.recipientMasked,
          createdAt: result.message.createdAt,
        },
        replayed: false,
      }
    } catch (error) {
      // Any failure between reserve and a committed message row must refund.
      // The enqueue branch already compensated itself, hence the guard.
      if (!messageStored) {
        await this.releaseReservation(
          principal.tenantId,
          messageId,
          costCredits,
          correlationId,
          'post_reserve_failure',
        )
      }

      throw error
    }
  }

  /** Best-effort refund; a cleanup failure must not hide the original error. */
  private async releaseReservation(
    tenantId: string,
    messageId: string,
    amount: number,
    requestId: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.ledger.release(tenantId, {
        messageId,
        amount,
        requestId,
      })
    } catch {
      this.log.warn('dispatch.ledger.release_failed', {
        tenant_id: tenantId,
        message_id: messageId,
        reason,
      })
    }
  }

  /**
   * Compensation for a failed enqueue: refund credits, mark the message
   * `FAILED` with ciphertext scrubbed, and drop the idempotency envelope so a
   * retry can create a new message instead of replaying a false `202`.
   */
  private async rollbackEnqueueFailure(
    tenantId: string,
    messageId: string,
    amount: number,
    requestId: string,
    idempotencyKey: string,
  ): Promise<void> {
    await this.releaseReservation(
      tenantId,
      messageId,
      amount,
      requestId,
      'enqueue_failed',
    )

    try {
      const marked = await this.repo.markTerminalAndScrubSensitive(
        tenantId,
        messageId,
        'FAILED',
        null,
        'ENQUEUE_FAILED',
      )

      if (marked === null) {
        this.log.warn('dispatch.message.mark_failed_noop', {
          tenant_id: tenantId,
          message_id: messageId,
        })
      }
    } catch {
      this.log.warn('dispatch.message.mark_failed_failed', {
        tenant_id: tenantId,
        message_id: messageId,
      })
    }

    try {
      await this.repo.deleteIdempotencyKey(tenantId, idempotencyKey)
    } catch {
      this.log.warn('dispatch.message.idempotency_cleanup_failed', {
        tenant_id: tenantId,
        message_id: messageId,
      })
    }
  }
}
