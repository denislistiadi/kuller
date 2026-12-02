/**
 * Identity business rules.
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*` or
 * `drizzle-orm`. The repository and logger are injected via the constructor.
 * API keys are generated as `klr_live_<64 hex chars>`, hashed with SHA-256 and
 * never stored or logged in plaintext.
 */

import type { Permission, Principal } from '../../shared/authz'
import { sha256Hex } from '../../shared/crypto'
import { AppError } from '../../shared/errors'
import type { Logger } from '../../shared/log'
import type { ApiKeyRecord, IdentityRepo } from './identity.repo'
import type { CreateApiKeyInput, CreatedApiKey } from './identity.schemas'

const KEY_PREFIX = 'klr_live_'
const KEY_BYTES = 32
const DISPLAY_PREFIX_LENGTH = 17

function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

/** Generate a fresh 256-bit secret in `klr_live_<64 hex>` format. */
function generateRawKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES))
  return `${KEY_PREFIX}${toHex(bytes)}`
}

/** Keep the original permission order while removing duplicates. */
function uniquePermissions(permissions: readonly Permission[]): Permission[] {
  const unique: Permission[] = []
  for (const permission of permissions) {
    if (!unique.includes(permission)) unique.push(permission)
  }
  return unique
}

export class IdentityService {
  private readonly repo: IdentityRepo
  private readonly log: Logger

  constructor(repo: IdentityRepo, log: Logger) {
    this.repo = repo
    this.log = log
  }

  /**
   * Resolve an `X-Api-Key` header value to a verified principal.
   *
   * `findActiveKeyByHash` only returns keys that are not revoked and whose
   * tenant is `active`, so empty, unknown, revoked and suspended cases all
   * collapse into the same `UNAUTHENTICATED` response. The raw key is never
   * logged.
   */
  async verifyApiKey(rawKey: string): Promise<Principal> {
    const normalizedKey = rawKey.trim()

    if (normalizedKey.length === 0) {
      throw new AppError('UNAUTHENTICATED')
    }

    const keyHash = await sha256Hex(normalizedKey)
    const activeKey = await this.repo.findActiveKeyByHash(keyHash)

    if (activeKey === null) {
      throw new AppError('UNAUTHENTICATED')
    }

    return {
      tenantId: activeKey.tenantId,
      apiKeyId: activeKey.apiKeyId,
      permissions: activeKey.permissions,
    }
  }

  /**
   * Create a key for the principal's tenant and return the plaintext key once.
   * Only the SHA-256 hash and the non-secret display prefix are persisted.
   */
  async createApiKey(
    principal: Principal,
    input: CreateApiKeyInput,
  ): Promise<CreatedApiKey> {
    const key = generateRawKey()
    const keyHash = await sha256Hex(key)

    const apiKey = await this.repo.createApiKey({
      id: crypto.randomUUID(),
      tenantId: principal.tenantId,
      name: input.name,
      prefix: key.slice(0, DISPLAY_PREFIX_LENGTH),
      keyHash,
      permissions: uniquePermissions(input.permissions),
      createdAt: new Date().toISOString(),
    })

    this.log.info('identity.api_key.created', {
      tenant_id: principal.tenantId,
      actor_api_key_id: principal.apiKeyId,
      api_key_id: apiKey.id,
    })

    return { apiKey, key }
  }

  /**
   * Revoke a key owned by the principal's tenant.
   *
   * A missing key and another tenant's key are indistinguishable (`NOT_FOUND`)
   * to prevent IDOR. Repeating the call is idempotent: the repository returns
   * the record with its original `revokedAt`.
   */
  async revokeApiKey(
    principal: Principal,
    keyId: string,
  ): Promise<ApiKeyRecord> {
    const apiKey = await this.repo.revokeApiKey(
      principal.tenantId,
      keyId,
      new Date().toISOString(),
    )

    if (apiKey === null) {
      throw new AppError('NOT_FOUND')
    }

    this.log.info('identity.api_key.revoked', {
      tenant_id: principal.tenantId,
      actor_api_key_id: principal.apiKeyId,
      api_key_id: apiKey.id,
    })

    return apiKey
  }
}
