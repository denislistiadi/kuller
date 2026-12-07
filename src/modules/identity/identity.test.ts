/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Identity module tests (T06).
 *
 * Part A exercises `IdentityService` as plain TypeScript with an in-memory
 * `IdentityRepo` fake and a fake logger: no Hono and no D1.
 *
 * Part B mounts a minimal, realistic HTTP app (`createRouter`, `requestContext`,
 * a local `services` middleware, `authenticate`, `identityRoutes` and an
 * RFC 9457 `onError`) and runs it inside `@cloudflare/vitest-pool-workers`
 * against the real local D1 database created by `applyD1Migrations`.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMiddleware } from 'hono/factory'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildServices } from '../../container'
import type { AppEnv } from '../../env'
import { authenticate } from '../../middleware/authenticate'
import { requestContext } from '../../middleware/request-context'
import type { Permission, Principal } from '../../shared/authz'
import { encryptAesGcm, sha256Hex } from '../../shared/crypto'
import {
  AppError,
  isAppError,
  PROBLEM_CONTENT_TYPE,
  toProblemDetails,
} from '../../shared/errors'
import type { LogFields, Logger, LogLevel } from '../../shared/log'
import { createRouter } from '../../shared/router'
import { ChannelsService, D1ChannelsRepo } from '../channels'
import { D1DispatchRepo, DispatchService, type QueuePublisher } from '../dispatch'
import { D1LedgerRepo, LedgerService } from '../ledger'
import { D1WebhooksRepo, WebhooksService } from '../webhooks'
import {
  D1IdentityRepo,
  IdentityService,
  identityRoutes,
  tenantWebhookSecretAad,
  type ActiveApiKeyWithTenant,
  type ApiKeyRecord,
  type CreateApiKeyRecordInput,
  type IdentityRepo,
  type Tenant,
} from './index'

const ISO_NOW = '2026-12-03T00:00:00.000Z'

/** Deterministic 32-byte AES-256-GCM keys for webhook-secret unit tests. */
const TEST_ENCRYPTION_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='
const OTHER_ENCRYPTION_KEY = 'ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA='
const WEBHOOK_SECRET = 'whsec_tenant_a_never_log_me'

// ---------------------------------------------------------------------------
// Part A fakes: in-memory repository + capturing logger
// ---------------------------------------------------------------------------

/** A stored key keeps the hash privately; `ApiKeyRecord` never exposes it. */
type StoredApiKey = ApiKeyRecord & { readonly keyHash: string }

function toApiKeyRecord(stored: StoredApiKey): ApiKeyRecord {
  return {
    id: stored.id,
    tenantId: stored.tenantId,
    name: stored.name,
    prefix: stored.prefix,
    permissions: stored.permissions,
    revokedAt: stored.revokedAt,
    createdAt: stored.createdAt,
  }
}

function tenantFixture(id: string, status: Tenant['status'] = 'active'): Tenant {
  return {
    id,
    name: `Tenant ${id}`,
    status,
    webhookUrl: null,
    webhookSecretEnc: null,
    createdAt: ISO_NOW,
  }
}

class FakeIdentityRepo implements IdentityRepo {
  readonly tenants = new Map<string, Tenant>()
  readonly apiKeys = new Map<string, StoredApiKey>()

  seedTenant(tenant: Tenant): void {
    this.tenants.set(tenant.id, tenant)
  }

  seedApiKey(key: StoredApiKey): void {
    this.apiKeys.set(key.id, key)
  }

  async findTenantById(tenantId: string): Promise<Tenant | null> {
    return this.tenants.get(tenantId) ?? null
  }

  async findActiveKeyByHash(
    keyHash: string,
  ): Promise<ActiveApiKeyWithTenant | null> {
    for (const key of this.apiKeys.values()) {
      if (key.keyHash !== keyHash || key.revokedAt !== null) continue

      const tenant = this.tenants.get(key.tenantId)
      if (tenant === undefined || tenant.status !== 'active') continue

      return {
        apiKeyId: key.id,
        tenantId: key.tenantId,
        tenantName: tenant.name,
        permissions: key.permissions,
      }
    }

    return null
  }

  async findApiKeyById(
    tenantId: string,
    keyId: string,
  ): Promise<ApiKeyRecord | null> {
    const key = this.apiKeys.get(keyId)
    if (key === undefined || key.tenantId !== tenantId) return null
    return toApiKeyRecord(key)
  }

  async createApiKey(input: CreateApiKeyRecordInput): Promise<ApiKeyRecord> {
    const stored: StoredApiKey = { ...input, revokedAt: null }
    this.apiKeys.set(stored.id, stored)
    return toApiKeyRecord(stored)
  }

  async revokeApiKey(
    tenantId: string,
    keyId: string,
    revokedAt: string,
  ): Promise<ApiKeyRecord | null> {
    const key = this.apiKeys.get(keyId)
    if (key === undefined || key.tenantId !== tenantId) return null

    if (key.revokedAt !== null) return toApiKeyRecord(key)

    const revoked: StoredApiKey = { ...key, revokedAt }
    this.apiKeys.set(keyId, revoked)
    return toApiKeyRecord(revoked)
  }
}

interface CapturedLog {
  readonly level: LogLevel
  readonly msg: string
  readonly fields: LogFields
}

function createFakeLogger(): { logger: Logger; entries: CapturedLog[] } {
  const entries: CapturedLog[] = []

  const build = (bound: LogFields): Logger => {
    const write =
      (level: LogLevel) =>
      (msg: string, fields?: LogFields): void => {
        entries.push({ level, msg, fields: { ...bound, ...fields } })
      }

    return {
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
      child: (fields) => build({ ...bound, ...fields }),
    }
  }

  return { logger: build({}), entries }
}

const PRINCIPAL_A: Principal = {
  tenantId: 'ten_a',
  apiKeyId: 'key_actor_a',
  permissions: ['identity:manage'],
}

const PRINCIPAL_B: Principal = {
  tenantId: 'ten_b',
  apiKeyId: 'key_actor_b',
  permissions: ['identity:manage'],
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('IdentityService (unit)', () => {
  describe('createApiKey', () => {
    it('issues a klr_live_<64 hex> key and persists only its SHA-256 hash', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const { logger, entries } = createFakeLogger()
      const service = new IdentityService(repo, logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Deploy key',
        permissions: ['identity:manage'],
      })

      expect(created.key).toMatch(/^klr_live_[0-9a-f]{64}$/)
      expect(created.key).toHaveLength('klr_live_'.length + 64)
      expect(created.apiKey.tenantId).toBe('ten_a')
      expect(created.apiKey.revokedAt).toBeNull()

      const stored = repo.apiKeys.get(created.apiKey.id)
      expect(stored).toBeDefined()
      expect(stored?.keyHash).toBe(await sha256Hex(created.key))
      expect(stored?.keyHash).not.toBe(created.key)
      expect(JSON.stringify(stored)).not.toContain(created.key)

      const logLine = entries.find(
        (entry) => entry.msg === 'identity.api_key.created',
      )
      expect(logLine).toBeDefined()
      expect(logLine?.fields).toMatchObject({
        tenant_id: 'ten_a',
        actor_api_key_id: PRINCIPAL_A.apiKeyId,
        api_key_id: created.apiKey.id,
      })
      // The one-time plaintext key must never reach a log sink.
      expect(JSON.stringify(entries)).not.toContain(created.key)
    })

    it('exposes a 17-character klr_live_<8 hex> display prefix', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Prefixed key',
        permissions: ['identity:manage'],
      })

      expect(created.apiKey.prefix).toHaveLength(17)
      expect(created.apiKey.prefix).toMatch(/^klr_live_[0-9a-f]{8}$/)
      expect(created.apiKey.prefix).toBe(created.key.slice(0, 17))
    })

    it('deduplicates permissions while preserving their first-seen order', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Deduplicated key',
        permissions: [
          'identity:manage',
          'identity:manage',
          'message:read',
          'identity:manage',
          'message:read',
        ],
      })

      expect(created.apiKey.permissions).toEqual([
        'identity:manage',
        'message:read',
      ])
      expect(repo.apiKeys.get(created.apiKey.id)?.permissions).toEqual([
        'identity:manage',
        'message:read',
      ])
    })
  })

  describe('verifyApiKey', () => {
    it('returns a Principal for a valid key and trims surrounding whitespace', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Runtime key',
        permissions: ['message:read'],
      })

      await expect(service.verifyApiKey(`  ${created.key}  `)).resolves.toEqual({
        tenantId: 'ten_a',
        apiKeyId: created.apiKey.id,
        permissions: ['message:read'],
      })
    })

    it.each([
      ['an empty key', ''],
      ['a whitespace-only key', '   '],
      ['an unknown key', `klr_live_${'0'.repeat(64)}`],
    ])('rejects %s with UNAUTHENTICATED', async (_label, rawKey) => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      await expect(service.verifyApiKey(rawKey)).rejects.toMatchObject({
        name: 'AppError',
        code: 'UNAUTHENTICATED',
        status: 401,
      })
    })

    it('rejects a revoked key with UNAUTHENTICATED', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Soon revoked',
        permissions: ['identity:manage'],
      })
      await service.revokeApiKey(PRINCIPAL_A, created.apiKey.id)

      await expect(service.verifyApiKey(created.key)).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
        status: 401,
      })
    })

    it('rejects a key whose tenant is suspended with UNAUTHENTICATED', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Suspended tenant key',
        permissions: ['identity:manage'],
      })
      repo.seedTenant(tenantFixture('ten_a', 'suspended'))

      await expect(service.verifyApiKey(created.key)).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
        status: 401,
      })
    })
  })

  describe('revokeApiKey', () => {
    it('revokes an own key and is idempotent, preserving the original revokedAt', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const { logger, entries } = createFakeLogger()
      const service = new IdentityService(repo, logger)

      const created = await service.createApiKey(PRINCIPAL_A, {
        name: 'Disposable key',
        permissions: ['identity:manage'],
      })

      const first = await service.revokeApiKey(
        PRINCIPAL_A,
        created.apiKey.id,
      )
      expect(first.revokedAt).not.toBeNull()
      const originalRevokedAt = first.revokedAt

      // Ensure a second call would produce a different timestamp if the service
      // incorrectly overwrote it.
      await new Promise((resolve) => setTimeout(resolve, 5))

      const second = await service.revokeApiKey(
        PRINCIPAL_A,
        created.apiKey.id,
      )
      expect(second.revokedAt).toBe(originalRevokedAt)
      expect(repo.apiKeys.get(created.apiKey.id)?.revokedAt).toBe(
        originalRevokedAt,
      )

      const logLine = entries.find(
        (entry) => entry.msg === 'identity.api_key.revoked',
      )
      expect(logLine?.fields).toMatchObject({
        tenant_id: 'ten_a',
        actor_api_key_id: PRINCIPAL_A.apiKeyId,
        api_key_id: created.apiKey.id,
      })
    })

    it('reports a missing key as NOT_FOUND', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      await expect(
        service.revokeApiKey(PRINCIPAL_A, 'does-not-exist'),
      ).rejects.toMatchObject({
        name: 'AppError',
        code: 'NOT_FOUND',
        status: 404,
      })
    })

    it('reports another tenant key as NOT_FOUND and leaves it active', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant(tenantFixture('ten_a'))
      repo.seedTenant(tenantFixture('ten_b'))
      const service = new IdentityService(repo, createFakeLogger().logger)

      const foreign = await service.createApiKey(PRINCIPAL_B, {
        name: 'Tenant B key',
        permissions: ['identity:manage'],
      })

      await expect(
        service.revokeApiKey(PRINCIPAL_A, foreign.apiKey.id),
      ).rejects.toMatchObject({
        name: 'AppError',
        code: 'NOT_FOUND',
        status: 404,
      })
      expect(repo.apiKeys.get(foreign.apiKey.id)?.revokedAt).toBeNull()
    })
  })

  describe('getTenantWebhookSecret', () => {
    async function encryptedSecretFor(
      tenantId: string,
      key: string = TEST_ENCRYPTION_KEY,
      plaintext: string = WEBHOOK_SECRET,
    ): Promise<string> {
      return encryptAesGcm(plaintext, key, tenantWebhookSecretAad(tenantId))
    }

    it('binds the AAD to one tenant', () => {
      expect(tenantWebhookSecretAad('ten_a')).toBe(
        'identity:tenant:ten_a:webhook_secret',
      )
      expect(tenantWebhookSecretAad('ten_a')).not.toBe(
        tenantWebhookSecretAad('ten_b'),
      )
    })

    it('decrypts the secret of an active tenant without logging it', async () => {
      const repo = new FakeIdentityRepo()
      const webhookSecretEnc = await encryptedSecretFor('ten_a')
      repo.seedTenant({ ...tenantFixture('ten_a'), webhookSecretEnc })
      const { logger, entries } = createFakeLogger()
      const service = new IdentityService(repo, logger, TEST_ENCRYPTION_KEY)

      await expect(service.getTenantWebhookSecret('ten_a')).resolves.toBe(
        WEBHOOK_SECRET,
      )

      const serialized = JSON.stringify(entries)
      expect(serialized).not.toContain(WEBHOOK_SECRET)
      expect(serialized).not.toContain(webhookSecretEnc)
    })

    it('returns null for an unknown tenant, a suspended tenant or a tenant without a secret', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant({
        ...tenantFixture('ten_suspended', 'suspended'),
        webhookSecretEnc: await encryptedSecretFor('ten_suspended'),
      })
      repo.seedTenant(tenantFixture('ten_no_secret'))
      const service = new IdentityService(
        repo,
        createFakeLogger().logger,
        TEST_ENCRYPTION_KEY,
      )

      await expect(service.getTenantWebhookSecret('ten_unknown')).resolves.toBeNull()
      await expect(
        service.getTenantWebhookSecret('ten_suspended'),
      ).resolves.toBeNull()
      await expect(
        service.getTenantWebhookSecret('ten_no_secret'),
      ).resolves.toBeNull()
    })

    it('returns null before requiring a key, but fails closed when a secret exists and no key is configured', async () => {
      const repo = new FakeIdentityRepo()
      repo.seedTenant({
        ...tenantFixture('ten_a'),
        webhookSecretEnc: await encryptedSecretFor('ten_a'),
      })
      repo.seedTenant(tenantFixture('ten_no_secret'))

      for (const missingKey of [undefined, '', '   ']) {
        const service = new IdentityService(
          repo,
          createFakeLogger().logger,
          missingKey,
        )

        await expect(
          service.getTenantWebhookSecret('ten_no_secret'),
        ).resolves.toBeNull()
        await expect(
          service.getTenantWebhookSecret('ten_a'),
        ).rejects.toMatchObject({
          name: 'AppError',
          code: 'INTERNAL',
          status: 500,
          detail: 'Encryption key is not configured',
        })
      }
    })

    it.each([
      ['a corrupt ciphertext', async (): Promise<string> => 'v1.not-base64!.garbage'],
      [
        'a ciphertext bound to another tenant (AAD mismatch)',
        async (): Promise<string> => encryptedSecretFor('ten_b'),
      ],
      [
        'a ciphertext encrypted with another key',
        async (): Promise<string> =>
          encryptedSecretFor('ten_a', OTHER_ENCRYPTION_KEY),
      ],
      [
        'an empty secret',
        async (): Promise<string> =>
          encryptedSecretFor('ten_a', TEST_ENCRYPTION_KEY, ''),
      ],
    ])('fails closed with INTERNAL for %s without leaking it to logs', async (_label, buildCiphertext) => {
      const repo = new FakeIdentityRepo()
      const webhookSecretEnc = await buildCiphertext()
      repo.seedTenant({ ...tenantFixture('ten_a'), webhookSecretEnc })
      const { logger, entries } = createFakeLogger()
      const service = new IdentityService(repo, logger, TEST_ENCRYPTION_KEY)

      await expect(service.getTenantWebhookSecret('ten_a')).rejects.toMatchObject({
        name: 'AppError',
        code: 'INTERNAL',
        status: 500,
      })

      const failure = entries.find(
        (entry) => entry.msg === 'identity.tenant.webhook_secret_unreadable',
      )
      expect(failure?.level).toBe('error')
      expect(failure?.fields).toMatchObject({ tenant_id: 'ten_a' })

      const serialized = JSON.stringify(entries)
      expect(serialized).not.toContain(webhookSecretEnc)
      expect(serialized).not.toContain(WEBHOOK_SECRET)
    })
  })
})

// ---------------------------------------------------------------------------
// Part B: HTTP contract against real local D1 (vitest-pool-workers)
// ---------------------------------------------------------------------------

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const TENANT_SUSPENDED = '33333333-3333-4333-8333-333333333333'

const KEY_A = `klr_live_${'a'.repeat(64)}`
const KEY_B = `klr_live_${'b'.repeat(64)}`
const KEY_READ_ONLY = `klr_live_${'c'.repeat(64)}`
const KEY_SUSPENDED = `klr_live_${'d'.repeat(64)}`
const KEY_REVOKED = `klr_live_${'e'.repeat(64)}`

const KEY_ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const KEY_ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const KEY_ID_READ_ONLY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const KEY_ID_SUSPENDED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const KEY_ID_REVOKED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

interface CreatedApiKeyBody {
  apiKey: {
    id: string
    name: string
    prefix: string
    permissions: string[]
    revokedAt: string | null
    createdAt: string
  }
  key: string
}

interface ApiKeyBody {
  id: string
  name: string
  prefix: string
  permissions: string[]
  revokedAt: string | null
  createdAt: string
}

interface ProblemBody {
  type: string
  title: string
  status: number
  detail: string
  instance: string
  code: string
  requestId: string
  errors?: Array<{ path: string; message: string; code?: string }>
}

interface ApiKeyRow {
  key_hash: string
  prefix: string
  permissions_json: string
  revoked_at: string | null
}

/**
 * Local composition root for the test app: the same `D1IdentityRepo` +
 * `IdentityService` graph production uses, built per request from `env.DB`.
 *
 * Other modules are constructed because `Services` is one explicit graph.
 * Dispatch is never exercised here, so its queue port is a no-op.
 */
const noopQueuePublisher: QueuePublisher = {
  async enqueueOtp(): Promise<void> {},
  async enqueueNotif(): Promise<void> {},
}

const servicesMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const db = drizzle(c.env.DB)
  const identity = new IdentityService(new D1IdentityRepo(db), c.var.log)
  const channels = new ChannelsService(
    new D1ChannelsRepo(db),
    c.env.OTP_ENC_KEY,
    c.var.log,
  )
  const ledger = new LedgerService(new D1LedgerRepo(db), c.var.log)
  const dispatch = new DispatchService(
    new D1DispatchRepo(db),
    channels,
    ledger,
    noopQueuePublisher,
    c.env.OTP_ENC_KEY,
    c.var.log,
  )

  c.set('svc', {
    identity,
    channels,
    ledger,
    dispatch,
    webhooks: new WebhooksService(
      new D1WebhooksRepo(db),
      dispatch,
      identity,
      c.var.log,
    ),
  })
  await next()
})

const testApp = createRouter()
  .use('*', requestContext)
  .use('/v1/*', servicesMiddleware)
  .use('/v1/*', authenticate)
  .route('/v1/identity', identityRoutes)

testApp.onError((error, c) => {
  const context = {
    requestId: c.get('requestId'),
    instance: c.req.path,
  }

  if (isAppError(error)) {
    const problem = toProblemDetails(error, context)
    return new Response(JSON.stringify(problem), {
      status: error.status,
      headers: {
        'content-type': PROBLEM_CONTENT_TYPE,
        ...error.ext?.headers,
      },
    })
  }

  const internal = new AppError('INTERNAL')
  const problem = toProblemDetails(internal, context)
  return new Response(JSON.stringify(problem), {
    status: internal.status,
    headers: { 'content-type': PROBLEM_CONTENT_TYPE },
  })
})

function jsonInit(
  method: string,
  body: unknown,
  apiKey?: string,
): RequestInit {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (apiKey !== undefined) headers.set('X-Api-Key', apiKey)

  return { method, headers, body: JSON.stringify(body) }
}

function keyedInit(apiKey: string, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers)
  headers.set('X-Api-Key', apiKey)
  return { ...init, headers }
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function createKey(
  actorKey: string,
  input: { name: string; permissions: Permission[] },
): Promise<CreatedApiKeyBody> {
  const response = await testApp.request(
    '/v1/identity/api-keys',
    jsonInit('POST', input, actorKey),
    env,
  )
  expect(response.status).toBe(201)
  return readJson<CreatedApiKeyBody>(response)
}

async function selectApiKeyRow(id: string): Promise<ApiKeyRow | null> {
  return env.DB.prepare(
    'SELECT key_hash, prefix, permissions_json, revoked_at FROM api_keys WHERE id = ?',
  )
    .bind(id)
    .first<ApiKeyRow>()
}

async function seedTenant(
  id: string,
  status: 'active' | 'suspended',
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  )
    .bind(id, `Tenant ${id}`, status, ISO_NOW)
    .run()
}

async function seedApiKey(input: {
  id: string
  tenantId: string
  key: string
  permissions: readonly Permission[]
  revokedAt?: string | null
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, permissions_json, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      'Seeded key',
      input.key.slice(0, 17),
      await sha256Hex(input.key),
      JSON.stringify(input.permissions),
      input.revokedAt ?? null,
      ISO_NOW,
    )
    .run()
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

beforeEach(async () => {
  await seedTenant(TENANT_A, 'active')
  await seedTenant(TENANT_B, 'active')
  await seedTenant(TENANT_SUSPENDED, 'suspended')

  await seedApiKey({
    id: KEY_ID_A,
    tenantId: TENANT_A,
    key: KEY_A,
    permissions: ['identity:manage'],
  })
  await seedApiKey({
    id: KEY_ID_B,
    tenantId: TENANT_B,
    key: KEY_B,
    permissions: ['identity:manage'],
  })
  await seedApiKey({
    id: KEY_ID_READ_ONLY,
    tenantId: TENANT_A,
    key: KEY_READ_ONLY,
    permissions: ['message:read'],
  })
  await seedApiKey({
    id: KEY_ID_SUSPENDED,
    tenantId: TENANT_SUSPENDED,
    key: KEY_SUSPENDED,
    permissions: ['identity:manage'],
  })
  await seedApiKey({
    id: KEY_ID_REVOKED,
    tenantId: TENANT_A,
    key: KEY_REVOKED,
    permissions: ['identity:manage'],
    revokedAt: '2026-01-01T00:00:00.000Z',
  })
})

describe('POST /v1/identity/api-keys (HTTP + D1)', () => {
  it('returns the plaintext key once, persists only the hash and authenticates the new key', async () => {
    const response = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit(
        'POST',
        {
          name: 'Deploy key',
          permissions: ['identity:manage', 'identity:manage', 'message:read'],
        },
        KEY_A,
      ),
      env,
    )

    expect(response.status).toBe(201)
    expect(response.headers.get('content-type')).toContain('application/json')

    const body = await readJson<CreatedApiKeyBody>(response)
    expect(body.key).toMatch(/^klr_live_[0-9a-f]{64}$/)
    expect(body.apiKey.prefix).toBe(body.key.slice(0, 17))
    expect(body.apiKey.prefix).toHaveLength(17)
    expect(body.apiKey.permissions).toEqual(['identity:manage', 'message:read'])
    expect(body.apiKey.revokedAt).toBeNull()

    const row = await selectApiKeyRow(body.apiKey.id)
    expect(row).not.toBeNull()
    expect(row?.key_hash).toBe(await sha256Hex(body.key))
    expect(row?.key_hash).not.toBe(body.key)
    expect(row?.prefix).toBe(body.apiKey.prefix)
    expect(row?.permissions_json).toBe(
      JSON.stringify(['identity:manage', 'message:read']),
    )
    expect(row?.revoked_at).toBeNull()

    // No plaintext key may exist anywhere in D1.
    const dump = await env.DB.prepare('SELECT * FROM api_keys').all()
    expect(JSON.stringify(dump.results)).not.toContain(body.key)

    // The freshly issued key authenticates the next request immediately.
    const followUp = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit(
        'POST',
        { name: 'Issued with the new key', permissions: ['message:read'] },
        body.key,
      ),
      env,
    )
    expect(followUp.status).toBe(201)
  })
})

describe('DELETE /v1/identity/api-keys/:id (HTTP + D1)', () => {
  it('revokes the key, rejects it immediately and replays idempotently with the original revokedAt', async () => {
    const created = await createKey(KEY_A, {
      name: 'Disposable key',
      permissions: ['identity:manage'],
    })
    const target = `/v1/identity/api-keys/${created.apiKey.id}`

    const first = await testApp.request(
      target,
      keyedInit(KEY_A, { method: 'DELETE' }),
      env,
    )
    expect(first.status).toBe(200)
    const firstBody = await readJson<ApiKeyBody>(first)
    expect(firstBody.revokedAt).not.toBeNull()
    expect(JSON.stringify(firstBody)).not.toContain(created.key)
    const originalRevokedAt = firstBody.revokedAt

    // A revoked key can no longer authenticate.
    const rejected = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit(
        'POST',
        { name: 'Nope', permissions: ['message:read'] },
        created.key,
      ),
      env,
    )
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE)
    expect((await readJson<ProblemBody>(rejected)).code).toBe(
      'UNAUTHENTICATED',
    )

    // Wait so a second revoke would generate a different ISO timestamp.
    await new Promise((resolve) => setTimeout(resolve, 5))

    const second = await testApp.request(
      target,
      keyedInit(KEY_A, { method: 'DELETE' }),
      env,
    )
    expect(second.status).toBe(200)
    const secondBody = await readJson<ApiKeyBody>(second)
    expect(secondBody.revokedAt).toBe(originalRevokedAt)

    const row = await selectApiKeyRow(created.apiKey.id)
    expect(row?.revoked_at).toBe(originalRevokedAt)
  })
})

describe('security matrix', () => {
  it('returns 401 without a key and for wrong, revoked or suspended-tenant keys', async () => {
    const attempts: Array<{ label: string; apiKey: string | null }> = [
      { label: 'missing', apiKey: null },
      { label: 'wrong', apiKey: `klr_live_${'f'.repeat(64)}` },
      { label: 'revoked', apiKey: KEY_REVOKED },
      { label: 'suspended tenant', apiKey: KEY_SUSPENDED },
    ]

    for (const attempt of attempts) {
      const init = jsonInit(
        'POST',
        { name: 'Should never be created', permissions: ['message:read'] },
        attempt.apiKey ?? undefined,
      )
      const response = await testApp.request(
        '/v1/identity/api-keys',
        init,
        env,
      )

      expect(response.status, attempt.label).toBe(401)
      expect(response.headers.get('content-type'), attempt.label).toContain(
        PROBLEM_CONTENT_TYPE,
      )
      expect((await readJson<ProblemBody>(response)).code, attempt.label).toBe(
        'UNAUTHENTICATED',
      )
    }
  })

  it('returns 403 when the key lacks identity:manage', async () => {
    const createResponse = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit(
        'POST',
        { name: 'Forbidden', permissions: ['message:read'] },
        KEY_READ_ONLY,
      ),
      env,
    )
    expect(createResponse.status).toBe(403)
    expect(createResponse.headers.get('content-type')).toContain(
      PROBLEM_CONTENT_TYPE,
    )
    expect((await readJson<ProblemBody>(createResponse)).code).toBe('FORBIDDEN')

    const revokeResponse = await testApp.request(
      `/v1/identity/api-keys/${KEY_ID_A}`,
      keyedInit(KEY_READ_ONLY, { method: 'DELETE' }),
      env,
    )
    expect(revokeResponse.status).toBe(403)
    expect((await readJson<ProblemBody>(revokeResponse)).code).toBe('FORBIDDEN')
  })

  it('returns 404 for a cross-tenant IDOR and leaves the foreign key active', async () => {
    const response = await testApp.request(
      `/v1/identity/api-keys/${KEY_ID_B}`,
      keyedInit(KEY_A, { method: 'DELETE' }),
      env,
    )

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE)
    expect((await readJson<ProblemBody>(response)).code).toBe('NOT_FOUND')

    const row = await selectApiKeyRow(KEY_ID_B)
    expect(row?.revoked_at).toBeNull()

    // Tenant B can still authenticate with its untouched key.
    const stillActive = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit(
        'POST',
        { name: 'Tenant B still works', permissions: ['message:read'] },
        KEY_B,
      ),
      env,
    )
    expect(stillActive.status).toBe(201)
  })

  it.each([
    ['an empty name', { name: '   ', permissions: ['identity:manage'] }],
    ['empty permissions', { name: 'No permissions', permissions: [] }],
    [
      'an unknown permission',
      { name: 'Unknown permission', permissions: ['identity:manage', 'root'] },
    ],
  ])('returns 422 for %s', async (_label, payload) => {
    const response = await testApp.request(
      '/v1/identity/api-keys',
      jsonInit('POST', payload, KEY_A),
      env,
    )

    expect(response.status).toBe(422)
    expect(response.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE)

    const body = await readJson<ProblemBody>(response)
    expect(body.status).toBe(422)
    expect(body.code).toBe('VALIDATION')
    expect(body.errors?.length).toBeGreaterThan(0)
  })
})

describe('observability & zero-leak', () => {
  it('never logs plaintext keys and logs request.completed with tenant_id and the route template', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const created = await createKey(KEY_A, {
      name: 'Observed key',
      permissions: ['identity:manage'],
    })

    const revokeResponse = await testApp.request(
      `/v1/identity/api-keys/${created.apiKey.id}`,
      keyedInit(KEY_A, { method: 'DELETE' }),
      env,
    )
    expect(revokeResponse.status).toBe(200)

    const lines = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
      .map((call) => call[0])
      .filter((value): value is string => typeof value === 'string')

    const serialized = lines.join('\n')
    expect(serialized).not.toContain(KEY_A)
    expect(serialized).not.toContain(created.key)

    const completed = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry['msg'] === 'request.completed')

    const createLog = completed.find(
      (entry) => entry['route'] === '/v1/identity/api-keys',
    )
    expect(createLog).toMatchObject({
      tenant_id: TENANT_A,
      route: '/v1/identity/api-keys',
      method: 'POST',
      status: 201,
    })

    const revokeLog = completed.find(
      (entry) => entry['route'] === '/v1/identity/api-keys/:id',
    )
    expect(revokeLog).toMatchObject({
      tenant_id: TENANT_A,
      route: '/v1/identity/api-keys/:id',
      method: 'DELETE',
      status: 200,
    })

    // No log may carry the raw URL with the concrete key id.
    const routes = completed.map((entry) => String(entry['route']))
    expect(routes.some((route) => route.includes(created.apiKey.id))).toBe(false)
  })
})

describe('tenant webhook secret (D1 + composition root)', () => {
  it('decrypts a D1-stored secret with the OTP_ENC_KEY wired by buildServices', async () => {
    const webhookSecretEnc = await encryptAesGcm(
      WEBHOOK_SECRET,
      env.OTP_ENC_KEY,
      tenantWebhookSecretAad(TENANT_A),
    )
    await env.DB.prepare(
      'UPDATE tenants SET webhook_secret_enc = ? WHERE id IN (?, ?)',
    )
      .bind(webhookSecretEnc, TENANT_A, TENANT_SUSPENDED)
      .run()

    const { logger, entries } = createFakeLogger()
    const services = buildServices(env, logger)

    await expect(
      services.identity.getTenantWebhookSecret(TENANT_A),
    ).resolves.toBe(WEBHOOK_SECRET)
    // Suspended tenants never yield a secret, even when one is stored.
    await expect(
      services.identity.getTenantWebhookSecret(TENANT_SUSPENDED),
    ).resolves.toBeNull()
    // TENANT_B has no secret configured.
    await expect(
      services.identity.getTenantWebhookSecret(TENANT_B),
    ).resolves.toBeNull()

    const serialized = JSON.stringify(entries)
    expect(serialized).not.toContain(WEBHOOK_SECRET)
    expect(serialized).not.toContain(webhookSecretEnc)
  })
})
