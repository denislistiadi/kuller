/**
 * Ledger tables (PRD §3.3).
 *
 * Owned exclusively by the `ledger` module. All timestamps are ISO-8601
 * strings and every credit column is a plain SQLite `integer`; balances must
 * never be fractional or negative.
 *
 * D1 has no interactive transactions, so balance integrity is enforced by the
 * database itself:
 * - `CHECK` constraints make a debit that would drive a balance below zero fail
 *   the whole `db.batch([...])` atomically.
 * - The unique index on `(tenant_id, message_id, entry_type)` makes duplicate
 *   `RESERVE` / `SETTLE` / `RELEASE` rows impossible, so a duplicated debit is
 *   rejected by the same atomic batch instead of being recorded twice.
 * - The partial unique index on `(tenant_id, idempotency_key)` does the same
 *   for replayed `TOPUP` requests.
 */

import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

export const LEDGER_ENTRY_TYPES = [
  'TOPUP',
  'RESERVE',
  'SETTLE',
  'RELEASE',
] as const
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number]

/**
 * One credit wallet per tenant.
 *
 * `available_credits` can be spent or reserved; `reserved_credits` is held
 * while a message is in flight and is either settled (consumed) or released
 * (returned to available). Both invariants are database-enforced.
 */
export const tenantWallets = sqliteTable(
  'tenant_wallets',
  {
    tenantId: text('tenant_id').primaryKey(),
    availableCredits: integer('available_credits').notNull().default(0),
    reservedCredits: integer('reserved_credits').notNull().default(0),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    check(
      'tenant_wallets_available_credits_non_negative',
      sql`${table.availableCredits} >= 0`,
    ),
    check(
      'tenant_wallets_reserved_credits_non_negative',
      sql`${table.reservedCredits} >= 0`,
    ),
  ],
)

/**
 * Append-only credit mutations. Rows are never updated or deleted; a
 * correction is written as a new entry.
 *
 * `message_id` is nullable only for `TOPUP` (wallet-level operation). The
 * CHECK constraint guarantees that every message-scoped mutation carries a
 * `message_id`, which in turn makes the unique index effective for
 * `RESERVE` / `SETTLE` / `RELEASE` deduplication.
 */
export const ledgerEntries = sqliteTable(
  'ledger_entries',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenantWallets.tenantId),
    messageId: text('message_id'),
    entryType: text('entry_type', { enum: LEDGER_ENTRY_TYPES }).notNull(),
    /** Always positive; the entry type conveys the direction. */
    amount: integer('amount').notNull(),
    /** Available balance immediately after the mutation. */
    balanceAfter: integer('balance_after').notNull(),
    /**
     * Client-supplied `Idempotency-Key` for `TOPUP` entries only. The partial
     * unique index below makes a replayed top-up fail before any balance
     * change is committed.
     */
    idempotencyKey: text('idempotency_key'),
    requestId: text('request_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('ledger_entries_tenant_id_idx').on(table.tenantId),
    // Deterministic `created_at DESC, id DESC` cursor pagination.
    index('ledger_entries_tenant_created_id_idx').on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
    // Exactly one reserve/settle/release per (tenant, message, entry type).
    uniqueIndex('ledger_entries_tenant_message_type_unique').on(
      table.tenantId,
      table.messageId,
      table.entryType,
    ),
    // A message can be finalized only once: SETTLE and RELEASE are mutually
    // exclusive for the same (tenant_id, message_id).
    uniqueIndex('ledger_entries_tenant_message_terminal_unique')
      .on(table.tenantId, table.messageId)
      .where(sql`${table.entryType} IN ('SETTLE', 'RELEASE')`),
    // One TOPUP per (tenant, Idempotency-Key). Other entry types leave
    // `idempotency_key` NULL and are excluded from the index.
    uniqueIndex('ledger_entries_tenant_topup_idempotency_unique')
      .on(table.tenantId, table.idempotencyKey)
      .where(
        sql`${table.entryType} = 'TOPUP' AND ${table.idempotencyKey} IS NOT NULL`,
      ),
    check('ledger_entries_amount_positive', sql`${table.amount} > 0`),
    check(
      'ledger_entries_balance_after_non_negative',
      sql`${table.balanceAfter} >= 0`,
    ),
    check(
      'ledger_entries_message_id_required_for_mutations',
      sql`${table.entryType} = 'TOPUP' OR ${table.messageId} IS NOT NULL`,
    ),
  ],
)

/** Append-only audit trail written in the same batch as its state change. */
export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id').notNull(),
    beforeJson: text('before_json'),
    afterJson: text('after_json'),
    requestId: text('request_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('audit_logs_tenant_created_id_idx').on(
      table.tenantId,
      table.createdAt,
      table.id,
    ),
  ],
)
