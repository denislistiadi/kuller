/**
 * Webhook tables (PRD §3.5).
 *
 * Owned exclusively by the `webhooks` module. The MVP only records inbound
 * provider callbacks (`direction = 'inbound'`); `outbound` is reserved for the
 * post-MVP delivery feature. All timestamps are ISO-8601 strings (`text`) and
 * every SQL column is snake_case.
 *
 * Security and correctness invariants enforced by the database:
 * - `unique(provider_type, external_event_id)` makes provider callback
 *   deduplication atomic: a replay can never insert a second row.
 * - `direction`, `provider_type` and `status` are closed enums via CHECK.
 * - `tenant_id` / `message_id` stay logical references only: this module may
 *   not import another module's tables.
 */

import { sql } from 'drizzle-orm'
import {
  check,
  index,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

export const WEBHOOK_DIRECTIONS = ['inbound', 'outbound'] as const
export type WebhookDirection = (typeof WEBHOOK_DIRECTIONS)[number]

/**
 * Provider identifiers accepted by `POST /webhooks/inbound/:provider`.
 *
 * Duplicated from `channels.tables.ts` on purpose: the webhooks module may not
 * import another module's tables. The string values stay identical so a
 * `WebhookProviderType` is assignable to the provider type known by the rest
 * of the system.
 */
export const WEBHOOK_PROVIDER_TYPES = [
  'mock_wa',
  'fonnte',
  'waba',
  'email_webhook',
] as const
export type WebhookProviderType = (typeof WEBHOOK_PROVIDER_TYPES)[number]

export const WEBHOOK_EVENT_STATUSES = [
  'PROCESSED',
  'DUPLICATE',
  'FAILED',
] as const
export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number]

export const webhookEvents = sqliteTable(
  'webhook_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    direction: text('direction', { enum: WEBHOOK_DIRECTIONS }).notNull(),
    providerType: text('provider_type', {
      enum: WEBHOOK_PROVIDER_TYPES,
    }).notNull(),
    externalEventId: text('external_event_id').notNull(),
    messageId: text('message_id'),
    /** Provider delivery status that triggered the callback (`DELIVERED`/`FAILED`). */
    eventType: text('event_type').notNull(),
    status: text('status', { enum: WEBHOOK_EVENT_STATUSES }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    // PRD §3.5: atomic provider callback deduplication.
    uniqueIndex('webhook_events_provider_external_id_unique').on(
      table.providerType,
      table.externalEventId,
    ),
    // Deterministic `created_at, id` tenant history pagination.
    index('webhook_events_tenant_created_id_idx').on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
    check(
      'webhook_events_direction_valid',
      sql`${table.direction} IN ('inbound', 'outbound')`,
    ),
    check(
      'webhook_events_provider_type_valid',
      sql`${table.providerType} IN ('mock_wa', 'fonnte', 'waba', 'email_webhook')`,
    ),
    check(
      'webhook_events_status_valid',
      sql`${table.status} IN ('PROCESSED', 'DUPLICATE', 'FAILED')`,
    ),
  ],
)
