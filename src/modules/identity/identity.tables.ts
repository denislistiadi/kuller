/**
 * Identity tables (PRD §3.1).
 *
 * Owned exclusively by the `identity` module. All timestamps are ISO-8601
 * strings; `api_keys.key_hash` stores only the SHA-256 hex digest of a key.
 */

import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const TENANT_STATUSES = ['active', 'suspended'] as const
export type TenantStatus = (typeof TENANT_STATUSES)[number]

export const tenants = sqliteTable('tenants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  status: text('status', { enum: TENANT_STATUSES }).notNull(),
  webhookUrl: text('webhook_url'),
  webhookSecretEnc: text('webhook_secret_enc'),
  createdAt: text('created_at').notNull(),
})

export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    /**
     * Non-secret display prefix (for example `klr_live_<8 hex>`), safe to show
     * in listings and logs; never the full key.
     */
    prefix: text('prefix').notNull(),
    /** SHA-256 hex digest of the plaintext key. Never stores the raw key. */
    keyHash: text('key_hash').notNull(),
    /** JSON-encoded `Permission[]`; parsed and validated by the repository. */
    permissionsJson: text('permissions_json').notNull(),
    revokedAt: text('revoked_at'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('api_keys_key_hash_unique').on(table.keyHash),
    index('api_keys_tenant_id_idx').on(table.tenantId),
  ],
)
