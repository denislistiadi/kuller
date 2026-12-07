/**
 * Dispatch repository: Drizzle queries over the module's own tables.
 *
 * Every method is tenant-scoped (`tenantId` comes from the verified principal)
 * and returns explicit domain types. The single exception is
 * `findMessageByProviderMessageId`: an inbound provider callback only
 * knows the provider's message id, so it resolves the owning tenant first and
 * fails closed on ambiguity. The repository never exposes raw ORM rows and
 * never returns ciphertext on the HTTP-facing `MessageRecord`; only
 * `DispatchMessagePayload` (queue consumer) carries `recipientEnc` /
 * `payloadEnc`.
 *
 * Atomicity strategy:
 * - `createMessageWithIdempotency` first deletes a TTL-expired key, then writes
 *   the `idempotency_keys` row and the `messages` row in ONE
 *   `db.batch([...])`. A live duplicate `(tenant_id, idem_key)` aborts the
 *   transaction before any message row is committed. The failed batch is then
 *   inspected: the same `request_hash` is an idempotent replay, a different one
 *   is `CONFLICT`.
 * - `claimMessageForProcessing` is a single compare-and-set `UPDATE ... WHERE
 *   status = 'QUEUED' RETURNING ...`, so exactly one duplicate queue consumer
 *   can transition a message into `PROCESSING`.
 * - `markTerminalAndScrubSensitive` nulls both ciphertext columns in the same
 *   SQL `UPDATE` that writes the terminal status, using
 *   `CASE WHEN is_sensitive = 1`. The `WHERE` clause also restricts legal
 *   source states, so a terminal row can never be downgraded.
 * - `applyDeliveryCallback` is a compare-and-set on `status = 'SENT'` only, so
 *   a provider webhook can never overtake the queue consumer's
 *   `PROCESSING -> SENT` write, nor rewrite an already final message.
 */

import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'

import { AppError } from '../../shared/errors'
import {
  ACTIVE_MESSAGE_STATUSES,
  DELIVERY_ATTEMPT_STATUSES,
  DISPATCH_PROVIDER_TYPES,
  DISPATCH_PURPOSES,
  MESSAGE_STATUSES,
  TERMINAL_MESSAGE_STATUSES,
  deliveryAttempts,
  idempotencyKeys,
  messages,
  type ActiveMessageStatus,
  type DeliveryAttemptStatus,
  type DispatchProviderType,
  type DispatchPurpose,
  type MessageStatus,
  type TerminalMessageStatus,
} from './dispatch.tables'

export type {
  ActiveMessageStatus,
  DeliveryAttemptStatus,
  DispatchProviderType,
  DispatchPurpose,
  MessageStatus,
  TerminalMessageStatus,
}

/** Final statuses a provider delivery callback may write. */
const DELIVERY_CALLBACK_STATUSES = ['DELIVERED', 'FAILED'] as const
export type DeliveryCallbackStatus = (typeof DELIVERY_CALLBACK_STATUSES)[number]

/** HTTP-safe message summary. Ciphertext is intentionally absent. */
export interface MessageRecord {
  readonly id: string
  readonly tenantId: string
  readonly purpose: DispatchPurpose
  readonly recipientMasked: string
  readonly isSensitive: boolean
  readonly status: MessageStatus
  readonly providerMessageId: string | null
  readonly activeSenderId: string | null
  readonly costCredits: number
  readonly failureCode: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Queue-consumer view of a message, including the AES-GCM ciphertext needed to
 * dispatch. Never hand this record to an HTTP DTO.
 */
export interface DispatchMessagePayload {
  readonly id: string
  readonly tenantId: string
  readonly purpose: DispatchPurpose
  readonly recipientEnc: string | null
  readonly payloadEnc: string | null
  readonly isSensitive: boolean
  readonly status: MessageStatus
  readonly providerMessageId: string | null
  readonly activeSenderId: string | null
  readonly costCredits: number
  readonly failureCode: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface DeliveryAttemptRecord {
  readonly id: string
  readonly tenantId: string
  readonly messageId: string
  readonly attemptNo: number
  readonly senderId: string
  readonly providerType: DispatchProviderType
  readonly status: DeliveryAttemptStatus
  readonly latencyMs: number
  readonly errorSummary: string | null
  readonly createdAt: string
}

/** Stored replay envelope for one `(tenant_id, Idempotency-Key)` pair. */
export interface IdempotencyKeyRecord {
  readonly tenantId: string
  readonly key: string
  readonly requestHash: string
  readonly responseStatus: number
  /** Raw stored JSON body, replayed verbatim by the service. */
  readonly responseBodyJson: string
  readonly expiresAtMs: number
  readonly createdAt: string
}

/** Message fields supplied by the service; `status` is always `QUEUED`. */
export interface MessageCreateInput {
  readonly id: string
  readonly purpose: DispatchPurpose
  readonly recipientHash: string
  readonly recipientMasked: string
  readonly recipientEnc: string
  readonly payloadEnc: string
  readonly isSensitive: boolean
  readonly activeSenderId: string | null
  readonly costCredits: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface IdempotencyKeyCreateInput {
  readonly key: string
  readonly requestHash: string
  readonly responseStatus: number
  readonly responseBodyJson: string
  readonly expiresAtMs: number
  readonly createdAt: string
}

export interface CreateMessageWithIdempotencyInput {
  readonly message: MessageCreateInput
  readonly idempotency: IdempotencyKeyCreateInput
}

export interface CreateMessageApplied {
  readonly applied: true
  readonly message: MessageRecord
  readonly idempotency: IdempotencyKeyRecord
}

/**
 * The `(tenantId, key)` pair already existed with the same `requestHash`.
 * The service must replay `responseStatus` / `responseBodyJson` verbatim.
 */
export interface CreateMessageReplay {
  readonly applied: false
  readonly idempotency: IdempotencyKeyRecord
}

export type CreateMessageWithIdempotencyResult =
  | CreateMessageApplied
  | CreateMessageReplay

export interface RecordDeliveryAttemptInput {
  readonly id: string
  readonly messageId: string
  readonly attemptNo: number
  readonly senderId: string
  readonly providerType: DispatchProviderType
  readonly status: DeliveryAttemptStatus
  readonly latencyMs: number
  readonly errorSummary: string | null
  readonly createdAt: string
}

export interface DispatchRepo {
  /**
   * Tenant-scoped idempotency lookup used before doing any billable work.
   * Keys whose `expires_at_ms <= nowMs` are treated as absent.
   */
  findIdempotencyKey(
    tenantId: string,
    key: string,
    nowMs?: number,
  ): Promise<IdempotencyKeyRecord | null>

  /**
   * Removes one `(tenantId, Idempotency-Key)` row.
   *
   * Used only as part of the enqueue-failure compensation: the message was
   * persisted together with its `202` replay envelope, but never reached a
   * queue. Deleting the key lets the client retry instead of receiving a false
   * `202` for a message that can never be delivered.
   */
  deleteIdempotencyKey(tenantId: string, key: string): Promise<void>

  /**
   * Atomically replaces an expired key, then inserts the idempotency row and
   * the queued message in ONE `db.batch([...])`. A same-hash collision is
   * returned as `applied: false`; a different-hash collision throws
   * `AppError('CONFLICT')`.
   */
  createMessageWithIdempotency(
    tenantId: string,
    input: CreateMessageWithIdempotencyInput,
    nowMs?: number,
  ): Promise<CreateMessageWithIdempotencyResult>

  /** HTTP-safe lookup (`GET /v1/messages/:id`); never returns ciphertext. */
  findMessageById(
    tenantId: string,
    messageId: string,
  ): Promise<MessageRecord | null>

  /**
   * Provider-callback correlation. Deliberately NOT tenant-scoped: an
   * inbound webhook only carries the provider's message id, so this lookup
   * resolves the owning tenant. Returns the HTTP-safe summary (never
   * ciphertext), `null` when unknown, and fails closed with `CONFLICT` when
   * the id matches more than one message.
   */
  findMessageByProviderMessageId(
    providerMessageId: string,
  ): Promise<MessageRecord | null>

  /** Queue-consumer lookup including `recipientEnc` / `payloadEnc`. */
  findMessageForDispatch(
    tenantId: string,
    messageId: string,
  ): Promise<DispatchMessagePayload | null>

  /**
   * Atomic compare-and-set claim for the queue consumer: only a `QUEUED`
   * message can become `PROCESSING`. A duplicate consumer receives `null`
   * and must ack without doing work.
   */
  claimMessageForProcessing(
    tenantId: string,
    messageId: string,
    updatedAt?: string,
  ): Promise<DispatchMessagePayload | null>

  /** Appends one delivery attempt; rejects a cross-tenant `messageId`. */
  recordDeliveryAttempt(
    tenantId: string,
    input: RecordDeliveryAttemptInput,
  ): Promise<DeliveryAttemptRecord>

  /**
   * Writes a terminal status and, in the same SQL statement, scrubs
   * `payload_enc` / `recipient_enc` when `is_sensitive = 1`. Illegal state
   * transitions update no row and return `null`.
   */
  markTerminalAndScrubSensitive(
    tenantId: string,
    messageId: string,
    status: TerminalMessageStatus,
    providerMessageId?: string | null,
    failureCode?: string | null,
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null>

  /**
   * Provider delivery callback: `SENT -> DELIVERED | FAILED` only.
   *
   * The compare-and-set `WHERE tenant_id = ? AND id = ? AND status = 'SENT'`
   * means a callback that arrives while the message is still `QUEUED` /
   * `PROCESSING`, or after it is already `DELIVERED` / `FAILED`, updates no
   * row and returns `null`. The same statement re-applies the sensitive
   * ciphertext scrub, so the terminal-state CHECK constraint always holds.
   */
  applyDeliveryCallback(
    tenantId: string,
    messageId: string,
    status: DeliveryCallbackStatus,
    failureCode?: string | null,
    updatedAt?: string,
  ): Promise<MessageRecord | null>

  /**
   * Non-terminal transition (`QUEUED` / `PROCESSING`). Terminal statuses are
   * rejected so no caller can bypass the scrubbing path.
   */
  updateMessageStatus(
    tenantId: string,
    messageId: string,
    status: ActiveMessageStatus,
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null>

  /** Attempts for one tenant-owned message, ordered `attempt_no ASC`. */
  listDeliveryAttempts(
    tenantId: string,
    messageId: string,
  ): Promise<DeliveryAttemptRecord[]>
}

type MessageRow = typeof messages.$inferSelect
type MessageSummaryRow = Omit<
  MessageRow,
  'recipientHash' | 'recipientEnc' | 'payloadEnc'
>
type DeliveryAttemptRow = typeof deliveryAttempts.$inferSelect
type IdempotencyKeyRow = typeof idempotencyKeys.$inferSelect

const MAX_DELIVERY_ATTEMPTS = 100
const MAX_IDEMPOTENCY_KEY_LENGTH = 256
const MAX_PROVIDER_MESSAGE_ID_LENGTH = 256
const MAX_FAILURE_CODE_LENGTH = 64
const MAX_ERROR_CHAIN_DEPTH = 6
const MIN_RESPONSE_STATUS = 100
const MAX_RESPONSE_STATUS = 599

/**
 * Selects the HTTP-safe columns only. Used for every read and every
 * `RETURNING`, so ciphertext never enters a `MessageRecord` code path.
 */
function messageSummarySelection() {
  return {
    id: messages.id,
    tenantId: messages.tenantId,
    purpose: messages.purpose,
    recipientMasked: messages.recipientMasked,
    isSensitive: messages.isSensitive,
    status: messages.status,
    providerMessageId: messages.providerMessageId,
    activeSenderId: messages.activeSenderId,
    costCredits: messages.costCredits,
    failureCode: messages.failureCode,
    createdAt: messages.createdAt,
    updatedAt: messages.updatedAt,
  }
}

/** Fail-closed runtime parser for every text enum read from D1. */
function parseStoredEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof raw === 'string') {
    for (const candidate of allowed) {
      if (candidate === raw) return candidate
    }
  }

  throw new AppError('INTERNAL', `Stored ${field} is not recognized`)
}

/**
 * Validate an enum supplied by the caller. Unlike `parseStoredEnum`, this is
 * an input-contract failure (422), never evidence of database corruption.
 */
function assertValidEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof raw === 'string') {
    for (const candidate of allowed) {
      if (candidate === raw) return candidate
    }
  }

  throw new AppError('VALIDATION', `${field} is not recognized`)
}

/**
 * Legal source states for a terminal transition on the queue/compensation
 * path (`markTerminalAndScrubSensitive`):
 * - `DELIVERED` may follow `QUEUED` / `PROCESSING` / `SENT`.
 * - `FAILED` may only follow an active message (`QUEUED` / `PROCESSING`). A
 *   `SENT` message is never failed here, so a consumer that lost a race can
 *   never overwrite another consumer's successful `SENT` write.
 * - `SENT` may only follow an active message, never another terminal state.
 * In particular `SENT -> FAILED`, `FAILED -> SENT/DELIVERED` and
 * `DELIVERED -> *` are illegal on this path.
 *
 * Provider callbacks must NOT use this path: `SENT -> DELIVERED | FAILED` is
 * owned exclusively by `applyDeliveryCallback`, which only accepts `SENT` as
 * the source state.
 */
function terminalTransitionSources(
  status: TerminalMessageStatus,
): readonly MessageStatus[] {
  if (status === 'DELIVERED') {
    return ['QUEUED', 'PROCESSING', 'SENT']
  }

  return ['QUEUED', 'PROCESSING']
}

/** Fail-closed runtime parser for `is_sensitive` (`integer` 0 | 1). */
function parseStoredFlag(raw: unknown, field: string): boolean {
  if (raw === 1) return true
  if (raw === 0) return false

  throw new AppError('INTERNAL', `Stored ${field} is not a valid 0/1 flag`)
}

/** Fail-closed runtime parser for integer columns read from D1. */
function parseStoredInteger(
  raw: unknown,
  field: string,
  minimum: number,
  maximum: number = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof raw === 'number' &&
    Number.isSafeInteger(raw) &&
    raw >= minimum &&
    raw <= maximum
  ) {
    return raw
  }

  throw new AppError('INTERNAL', `Stored ${field} is not a valid integer`)
}

/** Fail-closed runtime parser for non-empty text columns read from D1. */
function parseStoredText(raw: unknown, field: string): string {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw

  throw new AppError('INTERNAL', `Stored ${field} is not valid text`)
}

function assertNonEmptyText(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError('VALIDATION', `${field} is required`)
  }

  return value
}

function assertBoundedText(
  value: string,
  field: string,
  maximumLength: number,
): string {
  const validated = assertNonEmptyText(value, field)
  if (validated.length > maximumLength) {
    throw new AppError(
      'VALIDATION',
      `${field} must be at most ${maximumLength} characters`,
    )
  }

  return validated
}

/** `null` / `undefined` stay `null`; any provided code must be short and non-empty. */
function normalizeOptionalFailureCode(
  failureCode: string | null | undefined,
): string | null {
  if (failureCode === null || failureCode === undefined) return null
  return assertBoundedText(failureCode, 'Failure code', MAX_FAILURE_CODE_LENGTH)
}

function assertSafeInteger(
  value: number,
  field: string,
  minimum: number,
  maximum: number = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new AppError(
      'VALIDATION',
      `${field} must be an integer between ${minimum} and ${maximum}`,
    )
  }

  return value
}

function parsePurpose(raw: unknown): DispatchPurpose {
  return parseStoredEnum(raw, DISPATCH_PURPOSES, 'message purpose')
}

function parseMessageStatus(raw: unknown): MessageStatus {
  return parseStoredEnum(raw, MESSAGE_STATUSES, 'message status')
}

function parseDeliveryAttemptStatus(raw: unknown): DeliveryAttemptStatus {
  return parseStoredEnum(
    raw,
    DELIVERY_ATTEMPT_STATUSES,
    'delivery attempt status',
  )
}

function parseDispatchProviderType(raw: unknown): DispatchProviderType {
  return parseStoredEnum(
    raw,
    DISPATCH_PROVIDER_TYPES,
    'delivery attempt provider type',
  )
}

function toMessageRecord(row: MessageSummaryRow): MessageRecord {
  return {
    id: parseStoredText(row.id, 'message id'),
    tenantId: parseStoredText(row.tenantId, 'message tenant id'),
    purpose: parsePurpose(row.purpose),
    recipientMasked: parseStoredText(
      row.recipientMasked,
      'message recipient mask',
    ),
    isSensitive: parseStoredFlag(row.isSensitive, 'message is_sensitive'),
    status: parseMessageStatus(row.status),
    providerMessageId: row.providerMessageId,
    activeSenderId: row.activeSenderId,
    costCredits: parseStoredInteger(
      row.costCredits,
      'message cost_credits',
      0,
    ),
    failureCode: row.failureCode,
    createdAt: parseStoredText(row.createdAt, 'message created_at'),
    updatedAt: parseStoredText(row.updatedAt, 'message updated_at'),
  }
}

function toDispatchMessagePayload(row: MessageRow): DispatchMessagePayload {
  return {
    id: parseStoredText(row.id, 'message id'),
    tenantId: parseStoredText(row.tenantId, 'message tenant id'),
    purpose: parsePurpose(row.purpose),
    recipientEnc: row.recipientEnc,
    payloadEnc: row.payloadEnc,
    isSensitive: parseStoredFlag(row.isSensitive, 'message is_sensitive'),
    status: parseMessageStatus(row.status),
    providerMessageId: row.providerMessageId,
    activeSenderId: row.activeSenderId,
    costCredits: parseStoredInteger(
      row.costCredits,
      'message cost_credits',
      0,
    ),
    failureCode: row.failureCode,
    createdAt: parseStoredText(row.createdAt, 'message created_at'),
    updatedAt: parseStoredText(row.updatedAt, 'message updated_at'),
  }
}

function toDeliveryAttemptRecord(
  row: DeliveryAttemptRow,
): DeliveryAttemptRecord {
  return {
    id: parseStoredText(row.id, 'delivery attempt id'),
    tenantId: parseStoredText(row.tenantId, 'delivery attempt tenant id'),
    messageId: parseStoredText(row.messageId, 'delivery attempt message id'),
    attemptNo: parseStoredInteger(
      row.attemptNo,
      'delivery attempt attempt_no',
      1,
    ),
    senderId: parseStoredText(row.senderId, 'delivery attempt sender id'),
    providerType: parseDispatchProviderType(row.providerType),
    status: parseDeliveryAttemptStatus(row.status),
    latencyMs: parseStoredInteger(
      row.latencyMs,
      'delivery attempt latency_ms',
      0,
    ),
    errorSummary: row.errorSummary,
    createdAt: parseStoredText(row.createdAt, 'delivery attempt created_at'),
  }
}

function toIdempotencyKeyRecord(
  row: IdempotencyKeyRow,
): IdempotencyKeyRecord {
  return {
    tenantId: parseStoredText(row.tenantId, 'idempotency tenant id'),
    key: parseStoredText(row.idemKey, 'idempotency key'),
    requestHash: parseStoredText(row.requestHash, 'idempotency request hash'),
    responseStatus: parseStoredInteger(
      row.responseStatus,
      'idempotency response_status',
      MIN_RESPONSE_STATUS,
      MAX_RESPONSE_STATUS,
    ),
    responseBodyJson: parseStoredText(
      row.responseBodyJson,
      'idempotency response body',
    ),
    expiresAtMs: parseStoredInteger(
      row.expiresAtMs,
      'idempotency expires_at_ms',
      0,
    ),
    createdAt: parseStoredText(row.createdAt, 'idempotency created_at'),
  }
}

/** Read a `message` string from any Error-like object in a cause chain. */
function readErrorMessage(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message

  if (typeof value === 'object' && value !== null && 'message' in value) {
    const message: unknown = value.message
    if (typeof message === 'string') return message
  }

  return null
}

function readErrorCause(value: unknown): unknown {
  if (value instanceof Error) return value.cause

  if (typeof value === 'object' && value !== null && 'cause' in value) {
    return value.cause
  }

  return undefined
}

/** Flatten the Drizzle/D1 error cause chain for constraint classification. */
function collectErrorMessages(error: unknown): readonly string[] {
  const collected: string[] = []
  let current: unknown = error

  for (let depth = 0; depth < MAX_ERROR_CHAIN_DEPTH; depth += 1) {
    const message = readErrorMessage(current)
    if (message !== null) collected.push(message)

    const next = readErrorCause(current)
    if (next === undefined || next === current) break
    current = next
  }

  return collected
}

/** The composite primary key of `idempotency_keys` rejected the insert. */
function isIdempotencyKeyConflict(error: unknown): boolean {
  for (const message of collectErrorMessages(error)) {
    const normalized = message.toLowerCase()
    if (
      normalized.includes('unique constraint failed') &&
      normalized.includes('idempotency_keys')
    ) {
      return true
    }
  }

  return false
}

/** Any other uniqueness/primary-key violation maps to `CONFLICT`. */
function isUniqueConstraintViolation(error: unknown): boolean {
  for (const message of collectErrorMessages(error)) {
    if (message.toLowerCase().includes('unique constraint failed')) return true
  }

  return false
}

function currentIsoTimestamp(): string {
  return new Date().toISOString()
}

export class D1DispatchRepo implements DispatchRepo {
  private readonly db: DrizzleD1Database

  constructor(db: DrizzleD1Database) {
    this.db = db
  }

  async findIdempotencyKey(
    tenantId: string,
    key: string,
    nowMs: number = Date.now(),
  ): Promise<IdempotencyKeyRecord | null> {
    const currentMs = assertSafeInteger(
      nowMs,
      'Current timestamp ms',
      0,
    )

    const [row] = await this.db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, tenantId),
          eq(idempotencyKeys.idemKey, key),
          gt(idempotencyKeys.expiresAtMs, currentMs),
        ),
      )
      .limit(1)

    return row === undefined ? null : toIdempotencyKeyRecord(row)
  }

  async deleteIdempotencyKey(
    tenantId: string,
    key: string,
  ): Promise<void> {
    const validatedTenantId = assertNonEmptyText(tenantId, 'Tenant id')
    const validatedKey = assertBoundedText(
      key,
      'Idempotency-Key',
      MAX_IDEMPOTENCY_KEY_LENGTH,
    )

    await this.db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, validatedTenantId),
          eq(idempotencyKeys.idemKey, validatedKey),
        ),
      )
  }

  async createMessageWithIdempotency(
    tenantId: string,
    input: CreateMessageWithIdempotencyInput,
    nowMs: number = Date.now(),
  ): Promise<CreateMessageWithIdempotencyResult> {
    assertNonEmptyText(tenantId, 'Tenant id')
    const currentMs = assertSafeInteger(
      nowMs,
      'Current timestamp ms',
      0,
    )

    const messageId = assertNonEmptyText(input.message.id, 'Message id')
    const recipientHash = assertNonEmptyText(
      input.message.recipientHash,
      'Recipient hash',
    )
    const recipientMasked = assertNonEmptyText(
      input.message.recipientMasked,
      'Recipient mask',
    )
    const recipientEnc = assertNonEmptyText(
      input.message.recipientEnc,
      'Recipient ciphertext',
    )
    const payloadEnc = assertNonEmptyText(
      input.message.payloadEnc,
      'Payload ciphertext',
    )
    const costCredits = assertSafeInteger(
      input.message.costCredits,
      'Message cost_credits',
      0,
    )
    const purpose = assertValidEnum(
      input.message.purpose,
      DISPATCH_PURPOSES,
      'Message purpose',
    )
    const createdAt = assertNonEmptyText(
      input.message.createdAt,
      'Message created_at',
    )
    const updatedAt = assertNonEmptyText(
      input.message.updatedAt,
      'Message updated_at',
    )
    // Runtime check catches a non-boolean slipping through an untyped caller.
    if (typeof input.message.isSensitive !== 'boolean') {
      throw new AppError('VALIDATION', 'Message is_sensitive must be boolean')
    }
    const isSensitive = input.message.isSensitive ? 1 : 0

    const idempotencyKey = assertBoundedText(
      input.idempotency.key,
      'Idempotency-Key',
      MAX_IDEMPOTENCY_KEY_LENGTH,
    )
    const requestHash = assertNonEmptyText(
      input.idempotency.requestHash,
      'Idempotency request hash',
    )
    const responseStatus = assertSafeInteger(
      input.idempotency.responseStatus,
      'Idempotency response_status',
      MIN_RESPONSE_STATUS,
      MAX_RESPONSE_STATUS,
    )
    const responseBodyJson = assertNonEmptyText(
      input.idempotency.responseBodyJson,
      'Idempotency response body',
    )
    const expiresAtMs = assertSafeInteger(
      input.idempotency.expiresAtMs,
      'Idempotency expires_at_ms',
      0,
    )
    const idempotencyCreatedAt = assertNonEmptyText(
      input.idempotency.createdAt,
      'Idempotency created_at',
    )

    // Expired key FIRST: it is safe to replace a TTL-expired `(tenant, key)`
    // pair, even when the retried request hash differs. The delete, the new
    // idempotency row and the message insert share ONE transaction.
    const deleteExpired = this.db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tenantId, tenantId),
          eq(idempotencyKeys.idemKey, idempotencyKey),
          lte(idempotencyKeys.expiresAtMs, currentMs),
        ),
      )

    // Idempotency SECOND: a duplicate non-expired `(tenant_id, idem_key)`
    // aborts the batch before the message insert is ever committed.
    const idempotencyInsert = this.db
      .insert(idempotencyKeys)
      .values({
        tenantId,
        idemKey: idempotencyKey,
        requestHash,
        responseStatus,
        responseBodyJson,
        expiresAtMs,
        createdAt: idempotencyCreatedAt,
      })
      .returning()

    const messageInsert = this.db
      .insert(messages)
      .values({
        id: messageId,
        tenantId,
        purpose,
        recipientHash,
        recipientMasked,
        recipientEnc,
        payloadEnc,
        isSensitive,
        status: 'QUEUED',
        providerMessageId: null,
        activeSenderId: input.message.activeSenderId,
        costCredits,
        failureCode: null,
        createdAt,
        updatedAt,
      })
      .returning(messageSummarySelection())

    try {
      const [, idempotencyRows, messageRows] = await this.db.batch([
        deleteExpired,
        idempotencyInsert,
        messageInsert,
      ])
      const idempotencyRow = idempotencyRows[0]
      const messageRow = messageRows[0]

      if (idempotencyRow === undefined || messageRow === undefined) {
        throw new AppError(
          'INTERNAL',
          'Create message batch returned no row',
        )
      }

      return {
        applied: true,
        message: toMessageRecord(messageRow),
        idempotency: toIdempotencyKeyRecord(idempotencyRow),
      }
    } catch (error) {
      if (isIdempotencyKeyConflict(error)) {
        return this.resolveIdempotencyReplay(
          tenantId,
          idempotencyKey,
          requestHash,
          currentMs,
        )
      }

      if (isUniqueConstraintViolation(error)) {
        throw new AppError('CONFLICT', 'Message id already exists')
      }

      throw error
    }
  }

  async findMessageById(
    tenantId: string,
    messageId: string,
  ): Promise<MessageRecord | null> {
    const [row] = await this.db
      .select(messageSummarySelection())
      .from(messages)
      .where(
        and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)),
      )
      .limit(1)

    return row === undefined ? null : toMessageRecord(row)
  }

  async findMessageByProviderMessageId(
    providerMessageId: string,
  ): Promise<MessageRecord | null> {
    const validatedProviderMessageId = assertBoundedText(
      providerMessageId,
      'Provider message id',
      MAX_PROVIDER_MESSAGE_ID_LENGTH,
    )

    // `limit(2)` is enough to detect ambiguity without an unbounded scan.
    const rows = await this.db
      .select(messageSummarySelection())
      .from(messages)
      .where(eq(messages.providerMessageId, validatedProviderMessageId))
      .limit(2)

    if (rows.length > 1) {
      // Provider ids are not unique by schema. Guessing a tenant here could
      // let one tenant's callback mutate another tenant's message.
      throw new AppError('CONFLICT', 'Ambiguous provider message id')
    }

    const [row] = rows
    return row === undefined ? null : toMessageRecord(row)
  }

  async findMessageForDispatch(
    tenantId: string,
    messageId: string,
  ): Promise<DispatchMessagePayload | null> {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(
        and(eq(messages.tenantId, tenantId), eq(messages.id, messageId)),
      )
      .limit(1)

    return row === undefined ? null : toDispatchMessagePayload(row)
  }

  async claimMessageForProcessing(
    tenantId: string,
    messageId: string,
    updatedAt?: string,
  ): Promise<DispatchMessagePayload | null> {
    assertNonEmptyText(tenantId, 'Tenant id')
    assertNonEmptyText(messageId, 'Message id')
    const effectiveUpdatedAt = updatedAt ?? currentIsoTimestamp()

    // One atomic CAS statement: the `status = 'QUEUED'` predicate makes the
    // claim exclusive, and `RETURNING` yields the ciphertext the consumer
    // needs. A duplicate consumer updates no row and gets `null`.
    const [row] = await this.db
      .update(messages)
      .set({ status: 'PROCESSING', updatedAt: effectiveUpdatedAt })
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.id, messageId),
          eq(messages.status, 'QUEUED'),
        ),
      )
      .returning()

    return row === undefined ? null : toDispatchMessagePayload(row)
  }

  async recordDeliveryAttempt(
    tenantId: string,
    input: RecordDeliveryAttemptInput,
  ): Promise<DeliveryAttemptRecord> {
    assertNonEmptyText(tenantId, 'Tenant id')

    const messageId = assertNonEmptyText(input.messageId, 'Message id')
    const senderId = assertNonEmptyText(input.senderId, 'Sender id')
    const attemptNo = assertSafeInteger(
      input.attemptNo,
      'Attempt number',
      1,
    )
    const latencyMs = assertSafeInteger(input.latencyMs, 'Latency ms', 0)
    const status = assertValidEnum(
      input.status,
      DELIVERY_ATTEMPT_STATUSES,
      'Delivery attempt status',
    )
    const providerType = assertValidEnum(
      input.providerType,
      DISPATCH_PROVIDER_TYPES,
      'Delivery attempt provider type',
    )
    const createdAt = assertNonEmptyText(input.createdAt, 'Attempt created_at')
    const id = assertNonEmptyText(input.id, 'Delivery attempt id')

    // Tenant-scoped existence check: a foreign tenant's message is
    // indistinguishable from a missing one (anti-IDOR).
    const message = await this.findMessageById(tenantId, messageId)
    if (message === null) {
      throw new AppError('NOT_FOUND', 'Message not found')
    }

    const [row] = await this.db
      .insert(deliveryAttempts)
      .values({
        id,
        tenantId,
        messageId,
        attemptNo,
        senderId,
        providerType,
        status,
        latencyMs,
        errorSummary: input.errorSummary,
        createdAt,
      })
      .returning()

    if (row === undefined) {
      throw new AppError('INTERNAL', 'Delivery attempt insert returned no row')
    }

    return toDeliveryAttemptRecord(row)
  }

  async markTerminalAndScrubSensitive(
    tenantId: string,
    messageId: string,
    status: TerminalMessageStatus,
    providerMessageId?: string | null,
    failureCode?: string | null,
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null> {
    assertNonEmptyText(tenantId, 'Tenant id')
    assertNonEmptyText(messageId, 'Message id')
    const terminalStatus = assertValidEnum(
      status,
      TERMINAL_MESSAGE_STATUSES,
      'Terminal message status',
    )
    const sourceStatuses = terminalTransitionSources(terminalStatus)
    const effectiveUpdatedAt = updatedAt ?? currentIsoTimestamp()

    // One statement: the terminal status and the ciphertext scrub are atomic.
    // `is_sensitive = 0` rows keep their ciphertext untouched. The status guard
    // makes terminal-to-terminal downgrades a no-op (`null`).
    const payloadEnc = sql`case when ${messages.isSensitive} = 1 then null else ${messages.payloadEnc} end`
    const recipientEnc = sql`case when ${messages.isSensitive} = 1 then null else ${messages.recipientEnc} end`

    const [row] = await this.db
      .update(messages)
      .set({
        status: terminalStatus,
        providerMessageId: sql`coalesce(${providerMessageId ?? null}, ${messages.providerMessageId})`,
        failureCode: failureCode ?? null,
        updatedAt: effectiveUpdatedAt,
        activeSenderId: sql`coalesce(${activeSenderId ?? null}, ${messages.activeSenderId})`,
        payloadEnc,
        recipientEnc,
      })
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.id, messageId),
          inArray(messages.status, sourceStatuses),
        ),
      )
      .returning(messageSummarySelection())

    return row === undefined ? null : toMessageRecord(row)
  }

  async applyDeliveryCallback(
    tenantId: string,
    messageId: string,
    status: DeliveryCallbackStatus,
    failureCode?: string | null,
    updatedAt?: string,
  ): Promise<MessageRecord | null> {
    assertNonEmptyText(tenantId, 'Tenant id')
    assertNonEmptyText(messageId, 'Message id')
    const callbackStatus = assertValidEnum(
      status,
      DELIVERY_CALLBACK_STATUSES,
      'Delivery callback status',
    )
    // A `DELIVERED` callback never carries a failure code.
    const effectiveFailureCode =
      callbackStatus === 'FAILED'
        ? normalizeOptionalFailureCode(failureCode)
        : null
    const effectiveUpdatedAt = updatedAt ?? currentIsoTimestamp()

    // Same scrub expressions as `markTerminalAndScrubSensitive`: a `SENT`
    // sensitive row is already scrubbed, but re-applying the CASE keeps the
    // terminal-ciphertext CHECK constraint safe by construction.
    const payloadEnc = sql`case when ${messages.isSensitive} = 1 then null else ${messages.payloadEnc} end`
    const recipientEnc = sql`case when ${messages.isSensitive} = 1 then null else ${messages.recipientEnc} end`

    const [row] = await this.db
      .update(messages)
      .set({
        status: callbackStatus,
        failureCode: sql`coalesce(${effectiveFailureCode}, ${messages.failureCode})`,
        updatedAt: effectiveUpdatedAt,
        payloadEnc,
        recipientEnc,
      })
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.id, messageId),
          // Only the queue consumer's `SENT` write may precede a callback.
          eq(messages.status, 'SENT'),
        ),
      )
      .returning(messageSummarySelection())

    return row === undefined ? null : toMessageRecord(row)
  }

  async updateMessageStatus(
    tenantId: string,
    messageId: string,
    status: ActiveMessageStatus,
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null> {
    assertNonEmptyText(tenantId, 'Tenant id')
    assertNonEmptyText(messageId, 'Message id')
    const activeStatus = assertValidEnum(
      status,
      ACTIVE_MESSAGE_STATUSES,
      'Active message status',
    )
    const effectiveUpdatedAt = updatedAt ?? currentIsoTimestamp()

    const [row] = await this.db
      .update(messages)
      .set({
        status: activeStatus,
        updatedAt: effectiveUpdatedAt,
        activeSenderId: sql`coalesce(${activeSenderId ?? null}, ${messages.activeSenderId})`,
      })
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.id, messageId),
          inArray(messages.status, ACTIVE_MESSAGE_STATUSES),
        ),
      )
      .returning(messageSummarySelection())

    return row === undefined ? null : toMessageRecord(row)
  }

  async listDeliveryAttempts(
    tenantId: string,
    messageId: string,
  ): Promise<DeliveryAttemptRecord[]> {
    const rows = await this.db
      .select()
      .from(deliveryAttempts)
      .where(
        and(
          eq(deliveryAttempts.tenantId, tenantId),
          eq(deliveryAttempts.messageId, messageId),
        ),
      )
      .orderBy(
        asc(deliveryAttempts.attemptNo),
        asc(deliveryAttempts.createdAt),
        asc(deliveryAttempts.id),
      )
      .limit(MAX_DELIVERY_ATTEMPTS)

    return rows.map(toDeliveryAttemptRecord)
  }

  /**
   * Resolve a failed batch caused by the `(tenant_id, idem_key)` primary key.
   * The transaction rolled back, so the existing row is the only committed
   * record for this key and is safe to replay.
   */
  private async resolveIdempotencyReplay(
    tenantId: string,
    key: string,
    requestHash: string,
    nowMs: number,
  ): Promise<CreateMessageReplay> {
    const existing = await this.findIdempotencyKey(tenantId, key, nowMs)

    if (existing === null) {
      throw new AppError(
        'INTERNAL',
        'Idempotency conflict did not resolve to a stored key',
      )
    }

    if (existing.requestHash !== requestHash) {
      throw new AppError(
        'CONFLICT',
        'Idempotency-Key was already used with a different request payload',
      )
    }

    return { applied: false, idempotency: existing }
  }
}
