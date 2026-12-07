/**
 * Webhooks repository: Drizzle queries over the module's own `webhook_events`
 * table only.
 *
 * The inbound callback path is deliberately tiny:
 * - `recordInboundEvent` performs ONE atomic insert. A collision on
 *   `webhook_events_provider_external_id_unique` is detected from the
 *   Drizzle/D1 cause chain and resolved into the already stored row, so the
 *   service can answer `duplicate: true` without a second write.
 * - `findEventByProviderExternalId` supports explicit replay/dedupe lookups.
 * - `deleteEventById` is the tenant-scoped best-effort compensation used when
 *   the downstream dispatch update fails unexpectedly and the provider must be
 *   allowed to retry the same event id.
 *
 * Every enum read from D1 (and every enum supplied by a caller) is parsed with
 * a fail-closed runtime parser that throws `AppError('INTERNAL')` instead of
 * trusting the TypeScript type. The repository never returns raw ORM rows.
 */

import { and, eq } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'

import { AppError } from '../../shared/errors'
import {
  WEBHOOK_DIRECTIONS,
  WEBHOOK_EVENT_STATUSES,
  WEBHOOK_PROVIDER_TYPES,
  webhookEvents,
  type WebhookDirection,
  type WebhookEventStatus,
  type WebhookProviderType,
} from './webhooks.tables'

export type {
  WebhookDirection,
  WebhookEventStatus,
  WebhookProviderType,
}

/** Stored webhook event, safe to keep in memory and use in logs. */
export interface WebhookEventRecord {
  readonly id: string
  readonly tenantId: string
  readonly direction: WebhookDirection
  readonly providerType: WebhookProviderType
  readonly externalEventId: string
  readonly messageId: string | null
  readonly eventType: string
  readonly status: WebhookEventStatus
  readonly createdAt: string
}

/** Input for one inbound event; ids and timestamps come from the service. */
export interface RecordInboundEventInput {
  readonly id: string
  readonly tenantId: string
  readonly providerType: WebhookProviderType
  readonly externalEventId: string
  readonly messageId: string
  readonly eventType: string
  readonly createdAt: string
}

/** The insert won and a new `PROCESSED` row exists. */
export interface RecordInboundEventApplied {
  readonly applied: true
  readonly event: WebhookEventRecord
}

/** The `(provider_type, external_event_id)` pair already existed. */
export interface RecordInboundEventDuplicate {
  readonly applied: false
  readonly existing: WebhookEventRecord
}

export type RecordInboundEventResult =
  | RecordInboundEventApplied
  | RecordInboundEventDuplicate

export interface WebhooksRepo {
  /** Atomic inbound insert with duplicate detection on the unique index. */
  recordInboundEvent(
    input: RecordInboundEventInput,
  ): Promise<RecordInboundEventResult>

  /** Replay/dedupe lookup by the provider-scoped event id. */
  findEventByProviderExternalId(
    providerType: WebhookProviderType,
    externalEventId: string,
  ): Promise<WebhookEventRecord | null>

  /**
   * Tenant-scoped compensation delete. Used only after a downstream dispatch
   * failure so the provider's retry of the same event id is not swallowed as a
   * duplicate.
   */
  deleteEventById(tenantId: string, eventId: string): Promise<void>
}

type WebhookEventRow = typeof webhookEvents.$inferSelect

const MAX_ID_LENGTH = 128
const MAX_EXTERNAL_EVENT_ID_LENGTH = 128
const MAX_EVENT_TYPE_LENGTH = 32
const MAX_TIMESTAMP_LENGTH = 64
const MAX_ERROR_CHAIN_DEPTH = 6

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

function parseWebhookDirection(raw: unknown): WebhookDirection {
  return parseStoredEnum(raw, WEBHOOK_DIRECTIONS, 'webhook direction')
}

function parseWebhookProviderType(raw: unknown): WebhookProviderType {
  return parseStoredEnum(
    raw,
    WEBHOOK_PROVIDER_TYPES,
    'webhook provider type',
  )
}

/**
 * Fail-closed parser for provider types supplied by a caller.
 *
 * A malformed input is the caller's fault (`VALIDATION`), not corrupted stored
 * state, so this is deliberately distinct from `parseWebhookProviderType`.
 */
function assertWebhookProviderType(raw: unknown): WebhookProviderType {
  if (typeof raw === 'string') {
    for (const candidate of WEBHOOK_PROVIDER_TYPES) {
      if (candidate === raw) return candidate
    }
  }

  throw new AppError('VALIDATION', 'Webhook provider type is not recognized')
}

function parseWebhookEventStatus(raw: unknown): WebhookEventStatus {
  return parseStoredEnum(raw, WEBHOOK_EVENT_STATUSES, 'webhook event status')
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

function toWebhookEventRecord(row: WebhookEventRow): WebhookEventRecord {
  return {
    id: parseStoredText(row.id, 'webhook event id'),
    tenantId: parseStoredText(row.tenantId, 'webhook event tenant id'),
    direction: parseWebhookDirection(row.direction),
    providerType: parseWebhookProviderType(row.providerType),
    externalEventId: parseStoredText(
      row.externalEventId,
      'webhook external event id',
    ),
    messageId:
      row.messageId === null
        ? null
        : parseStoredText(row.messageId, 'webhook message id'),
    eventType: parseStoredText(row.eventType, 'webhook event type'),
    status: parseWebhookEventStatus(row.status),
    createdAt: parseStoredText(row.createdAt, 'webhook event created_at'),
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

/**
 * Specifically detect a collision on
 * `webhook_events_provider_external_id_unique`:
 * SQLite reports `UNIQUE constraint failed: webhook_events.provider_type,
 * webhook_events.external_event_id`. Any other uniqueness error must not be
 * mistaken for an idempotent provider replay.
 */
function isProviderExternalIdConflict(error: unknown): boolean {
  for (const message of collectErrorMessages(error)) {
    const normalized = message.toLowerCase()
    if (
      normalized.includes('unique constraint failed') &&
      (normalized.includes('webhook_events_provider_external_id_unique') ||
        (normalized.includes('webhook_events') &&
          normalized.includes('provider_type') &&
          normalized.includes('external_event_id')))
    ) {
      return true
    }
  }

  return false
}

export class D1WebhooksRepo implements WebhooksRepo {
  private readonly db: DrizzleD1Database

  constructor(db: DrizzleD1Database) {
    this.db = db
  }

  async recordInboundEvent(
    input: RecordInboundEventInput,
  ): Promise<RecordInboundEventResult> {
    const id = assertBoundedText(input.id, 'Webhook event id', MAX_ID_LENGTH)
    const tenantId = assertNonEmptyText(input.tenantId, 'Tenant id')
    const providerType = assertWebhookProviderType(input.providerType)
    const externalEventId = assertBoundedText(
      input.externalEventId,
      'External event id',
      MAX_EXTERNAL_EVENT_ID_LENGTH,
    )
    const messageId = assertBoundedText(
      input.messageId,
      'Message id',
      MAX_ID_LENGTH,
    )
    const eventType = assertBoundedText(
      input.eventType,
      'Webhook event type',
      MAX_EVENT_TYPE_LENGTH,
    )
    const createdAt = assertBoundedText(
      input.createdAt,
      'Webhook created_at',
      MAX_TIMESTAMP_LENGTH,
    )

    try {
      // One statement: the unique index makes this the atomic dedupe point.
      const [row] = await this.db
        .insert(webhookEvents)
        .values({
          id,
          tenantId,
          direction: 'inbound',
          providerType,
          externalEventId,
          messageId,
          eventType,
          status: 'PROCESSED',
          createdAt,
        })
        .returning()

      if (row === undefined) {
        throw new AppError(
          'INTERNAL',
          'Webhook event insert returned no row',
        )
      }

      return { applied: true, event: toWebhookEventRecord(row) }
    } catch (error) {
      if (isProviderExternalIdConflict(error)) {
        const existing = await this.findEventByProviderExternalId(
          providerType,
          externalEventId,
        )

        if (existing === null) {
          throw new AppError(
            'INTERNAL',
            'Webhook event conflict did not resolve to a stored row',
          )
        }

        return { applied: false, existing }
      }

      throw error
    }
  }

  async findEventByProviderExternalId(
    providerType: WebhookProviderType,
    externalEventId: string,
  ): Promise<WebhookEventRecord | null> {
    const validatedProviderType = assertWebhookProviderType(providerType)
    const validatedExternalEventId = assertBoundedText(
      externalEventId,
      'External event id',
      MAX_EXTERNAL_EVENT_ID_LENGTH,
    )

    const [row] = await this.db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.providerType, validatedProviderType),
          eq(webhookEvents.externalEventId, validatedExternalEventId),
        ),
      )
      .limit(1)

    return row === undefined ? null : toWebhookEventRecord(row)
  }

  async deleteEventById(tenantId: string, eventId: string): Promise<void> {
    const validatedTenantId = assertNonEmptyText(tenantId, 'Tenant id')
    const validatedEventId = assertBoundedText(
      eventId,
      'Webhook event id',
      MAX_ID_LENGTH,
    )

    await this.db
      .delete(webhookEvents)
      .where(
        and(
          eq(webhookEvents.tenantId, validatedTenantId),
          eq(webhookEvents.id, validatedEventId),
        ),
      )
  }
}
