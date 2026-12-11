/**
 * Channels tables (PRD §3.2).
 *
 * Owned exclusively by the `channels` module. All timestamps are ISO-8601
 * strings; `credentials_enc` stores AES-GCM ciphertext and must never be
 * exposed by a DTO. `channel_routes.sender_id` references a sender in this
 * same module, so an internal foreign key is safe (no cross-module imports).
 */

import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

export const PROVIDER_TYPES = [
  'mock_wa',
  'fonnte',
  'waba',
  'email_webhook',
  'waha',
  'resend',
] as const
export type ProviderType = (typeof PROVIDER_TYPES)[number]

export const SENDER_STATUSES = ['active', 'cooling_down', 'disabled'] as const
export type SenderStatus = (typeof SENDER_STATUSES)[number]

export const CHANNEL_PURPOSES = ['otp', 'notification'] as const
export type ChannelPurpose = (typeof CHANNEL_PURPOSES)[number]

export const senders = sqliteTable(
  'senders',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    providerType: text('provider_type', { enum: PROVIDER_TYPES }).notNull(),
    /** Phone number, email address or other provider-specific identity. */
    senderIdentifier: text('sender_identifier').notNull(),
    /** AES-GCM encrypted JSON credentials; never returned to API clients. */
    credentialsEnc: text('credentials_enc').notNull(),
    baseDelayMs: integer('base_delay_ms').notNull().default(3000),
    jitterMs: integer('jitter_ms').notNull().default(4000),
    dailyCap: integer('daily_cap').notNull().default(100),
    status: text('status', { enum: SENDER_STATUSES }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('senders_tenant_id_idx').on(table.tenantId),
    // Deterministic `created_at DESC, id DESC` cursor pagination.
    index('senders_tenant_created_id_idx').on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
  ],
)

export const channelRoutes = sqliteTable(
  'channel_routes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    purpose: text('purpose', { enum: CHANNEL_PURPOSES }).notNull(),
    /** 1 = primary, 2 = first fallback, and so on. */
    priority: integer('priority').notNull(),
    /** Internal reference to `senders.id` (same module). */
    senderId: text('sender_id')
      .notNull()
      .references(() => senders.id),
    enabled: integer('enabled').$type<0 | 1>().notNull().default(1),
  },
  (table) => [
    uniqueIndex('channel_routes_tenant_purpose_priority_unique').on(
      table.tenantId,
      table.purpose,
      table.priority,
    ),
    index('channel_routes_tenant_purpose_idx').on(
      table.tenantId,
      table.purpose,
    ),
  ],
)
