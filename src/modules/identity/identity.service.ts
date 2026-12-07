/**
 * Identity business rules.
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*` or
 * `drizzle-orm`. The repository and logger are injected via the constructor.
 * API keys are generated as `klr_live_<64 hex chars>`, hashed with SHA-256 and
 * never stored or logged in plaintext.
 *
 * Tenant webhook secrets (`tenants.webhook_secret_enc`) are AES-256-GCM
 * ciphertext bound to `tenantWebhookSecretAad(tenantId)`. They are decrypted
 * only on demand for inbound webhook HMAC verification and neither the
 * ciphertext nor the plaintext is ever logged.
 */

import type { Permission, Principal } from '../../shared/authz'
import { decryptAesGcm, sha256Hex } from '../../shared/crypto'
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

/**
 * AAD binding a webhook secret ciphertext to exactly one tenant, so a row
 * copied onto another tenant can never decrypt.
 */
export function tenantWebhookSecretAad(tenantId: string): string {
  return `identity:tenant:${tenantId}:webhook_secret`
}

export class IdentityService {
  private readonly repo: IdentityRepo
  private readonly log: Logger
  private readonly encryptionKeyBase64: string | undefined

  constructor(repo: IdentityRepo, log: Logger, encryptionKeyBase64?: string) {
    this.repo = repo
    this.log = log
    this.encryptionKeyBase64 = encryptionKeyBase64
  }

  /**
   * Decrypt the webhook HMAC secret of an active tenant.
   *
   * Returns `null` when the tenant is unknown, suspended or has no secret, so
   * the caller can reject the callback without learning why. A missing key,
   * corrupt ciphertext or a ciphertext bound to another tenant fails closed
   * with `INTERNAL`; neither ciphertext nor plaintext is ever logged.
   */
  async getTenantWebhookSecret(tenantId: string): Promise<string | null> {
    const tenant = await this.repo.findTenantById(tenantId)

    if (
      tenant === null ||
      tenant.status !== 'active' ||
      tenant.webhookSecretEnc === null
    ) {
      return null
    }

    const encryptionKey = this.encryptionKeyBase64
    if (encryptionKey === undefined || encryptionKey.trim().length === 0) {
      throw new AppError('INTERNAL', 'Encryption key is not configured')
    }

    let secret: string
    try {
      secret = await decryptAesGcm(
        tenant.webhookSecretEnc,
        encryptionKey,
        tenantWebhookSecretAad(tenantId),
      )
    } catch {
      this.log.error('identity.tenant.webhook_secret_unreadable', {
        tenant_id: tenantId,
        error_code: 'WEBHOOK_SECRET_DECRYPT_FAILED',
      })
      throw new AppError('INTERNAL', 'Tenant webhook secret could not be decrypted')
    }

    // An empty HMAC key would accept trivially forgeable signatures.
    if (secret.length === 0) {
      this.log.error('identity.tenant.webhook_secret_unreadable', {
        tenant_id: tenantId,
        error_code: 'WEBHOOK_SECRET_EMPTY',
      })
      throw new AppError('INTERNAL', 'Tenant webhook secret could not be decrypted')
    }

    return secret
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
