/**
 * Dispatch tables (PRD §3.4).
 *
 * Owned exclusively by the `dispatch` module. All timestamps are ISO-8601
 * strings (`text`), boolean flags are `integer` 0/1 and every SQL column is
 * snake_case. No table from another module is imported: cross-module
 * references (`tenant_id`, `active_sender_id`, `sender_id`) stay logical.
 *
 * Security invariants enforced by the database itself:
 * - `messages.is_sensitive` only accepts 0/1.
 * - A sensitive message in a terminal state can never keep ciphertext:
 *   `payload_enc` / `recipient_enc` must be NULL once the row is
 *   `SENT`, `DELIVERED` or `FAILED`.
 * - `delivery_attempts.attempt_no` starts at 1 and latency is never negative.
 * - `idempotency_keys` uses the `(tenant_id, idem_key)` composite primary key
 *   mandated by §3.4, so a replayed request can never insert a second row.
 */

import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core'

export const DISPATCH_PURPOSES = ['otp', 'notification'] as const
export type DispatchPurpose = (typeof DISPATCH_PURPOSES)[number]

export const MESSAGE_STATUSES = [
  'QUEUED',
  'PROCESSING',
  'SENT',
  'DELIVERED',
  'FAILED',
] as const
export type MessageStatus = (typeof MESSAGE_STATUSES)[number]

/** Statuses that may still be updated by the non-scrubbing path. */
export const ACTIVE_MESSAGE_STATUSES = ['QUEUED', 'PROCESSING'] as const
export type ActiveMessageStatus = (typeof ACTIVE_MESSAGE_STATUSES)[number]

/** Statuses that end a message's lifecycle. */
export const TERMINAL_MESSAGE_STATUSES = [
  'SENT',
  'DELIVERED',
  'FAILED',
] as const
export type TerminalMessageStatus = (typeof TERMINAL_MESSAGE_STATUSES)[number]

export const DELIVERY_ATTEMPT_STATUSES = [
  'SUCCESS',
  'RETRY_PACED',
  'FAILED_PROVIDER',
  'TIMEOUT',
] as const
export type DeliveryAttemptStatus =
  (typeof DELIVERY_ATTEMPT_STATUSES)[number]

/**
 * Provider identifiers recorded on a delivery attempt.
 *
 * Duplicated from `channels.tables.ts` on purpose: the dispatch module may not
 * import another module's tables. The string values stay identical so a
 * `ProviderType` coming from the channels service is assignable.
 */
export const DISPATCH_PROVIDER_TYPES = [
  'mock_wa',
  'fonnte',
  'waba',
  'email_webhook',
  'waha',
  'resend',
] as const
export type DispatchProviderType = (typeof DISPATCH_PROVIDER_TYPES)[number]

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    purpose: text('purpose', { enum: DISPATCH_PURPOSES }).notNull(),
    /** SHA-256 of the recipient address; never the plaintext. */
    recipientHash: text('recipient_hash').notNull(),
    /** Display-safe mask such as `+62812****890`. */
    recipientMasked: text('recipient_masked').notNull(),
    /** AES-GCM ciphertext; scrubbed on terminal state for sensitive rows. */
    recipientEnc: text('recipient_enc'),
    /** AES-GCM ciphertext; scrubbed on terminal state for sensitive rows. */
    payloadEnc: text('payload_enc'),
    isSensitive: integer('is_sensitive').$type<0 | 1>().notNull(),
    status: text('status', { enum: MESSAGE_STATUSES }).notNull(),
    providerMessageId: text('provider_message_id'),
    activeSenderId: text('active_sender_id'),
    costCredits: integer('cost_credits').notNull(),
    failureCode: text('failure_code'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('messages_tenant_id_idx').on(table.tenantId),
    // Deterministic `created_at DESC, id DESC` tenant pagination.
    index('messages_tenant_created_id_idx').on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
    // Provider callback correlation (PRD §3.4 marks the column indexed).
    index('messages_provider_message_id_idx').on(table.providerMessageId),
    check(
      'messages_purpose_valid',
      sql`${table.purpose} IN ('otp', 'notification')`,
    ),
    check(
      'messages_status_valid',
      sql`${table.status} IN ('QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED')`,
    ),
    check('messages_is_sensitive_valid', sql`${table.isSensitive} IN (0, 1)`),
    check('messages_cost_credits_non_negative', sql`${table.costCredits} >= 0`),
    // Defense in depth: no writer can leave ciphertext behind on a sensitive
    // message once it reaches a terminal state.
    check(
      'messages_sensitive_terminal_ciphertext_scrubbed',
      sql`${table.isSensitive} = 0 OR ${table.status} NOT IN ('SENT', 'DELIVERED', 'FAILED') OR (${table.payloadEnc} IS NULL AND ${table.recipientEnc} IS NULL)`,
    ),
  ],
)

export const deliveryAttempts = sqliteTable(
  'delivery_attempts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    /** Internal FK to `messages.id`; both tables live in this module. */
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id),
    attemptNo: integer('attempt_no').notNull(),
    senderId: text('sender_id').notNull(),
    providerType: text('provider_type', {
      enum: DISPATCH_PROVIDER_TYPES,
    }).notNull(),
    status: text('status', { enum: DELIVERY_ATTEMPT_STATUSES }).notNull(),
    latencyMs: integer('latency_ms').notNull(),
    /** PII-free operator summary, never a raw provider payload. */
    errorSummary: text('error_summary'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    // Failover lookups and `GET /v1/messages/:id` attempt ordering.
    index('delivery_attempts_tenant_message_attempt_idx').on(
      table.tenantId,
      table.messageId,
      table.attemptNo,
    ),
    index('delivery_attempts_message_id_idx').on(table.messageId),
    check(
      'delivery_attempts_attempt_no_positive',
      sql`${table.attemptNo} >= 1`,
    ),
    check(
      'delivery_attempts_latency_ms_non_negative',
      sql`${table.latencyMs} >= 0`,
    ),
    check(
      'delivery_attempts_provider_type_valid',
      sql`${table.providerType} IN ('mock_wa', 'fonnte', 'waba', 'email_webhook', 'waha', 'resend')`,
    ),
    check(
      'delivery_attempts_status_valid',
      sql`${table.status} IN ('SUCCESS', 'RETRY_PACED', 'FAILED_PROVIDER', 'TIMEOUT')`,
    ),
  ],
)

export const idempotencyKeys = sqliteTable(
  'idempotency_keys',
  {
    tenantId: text('tenant_id').notNull(),
    idemKey: text('idem_key').notNull(),
    /** Hash of the canonical request payload for replay vs conflict. */
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBodyJson: text('response_body_json').notNull(),
    expiresAtMs: integer('expires_at_ms').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    // §3.4 composite primary key: one row per `(tenant_id, Idempotency-Key)`.
    primaryKey({
      name: 'idempotency_keys_tenant_key_pk',
      columns: [table.tenantId, table.idemKey],
    }),
    check(
      'idempotency_keys_response_status_valid',
      sql`${table.responseStatus} BETWEEN 100 AND 599`,
    ),
    check(
      'idempotency_keys_expires_at_ms_non_negative',
      sql`${table.expiresAtMs} >= 0`,
    ),
  ],
)
