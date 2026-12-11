/**
 * Channels business rules.
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*`,
 * `drizzle-orm`, `node:*`, `Buffer` or `process.env`. The repository,
 * encryption key and logger are injected through the constructor.
 *
 * Sender credentials are encrypted with AES-256-GCM before they reach D1. The
 * AAD binds the ciphertext to both the tenant and the sender id, so a copied
 * `credentials_enc` value cannot be replayed under another sender or tenant.
 * Credentials and ciphertext are never logged.
 */

import type { Principal } from '../../shared/authz'
import { decryptAesGcm, encryptAesGcm } from '../../shared/crypto'
import { AppError } from '../../shared/errors'
import type { Logger } from '../../shared/log'
import type { DeliveryChannel } from './adapters/types'
import type {
  ChannelPurpose,
  ChannelRouteRecord,
  ChannelsRepo,
  ListSendersPage,
  ProviderType,
  SenderRecord,
} from './channels.repo'
import type {
  CreateSenderInput,
  ListSendersQuery,
  ReplaceRoutesInput,
} from './channels.schemas'

const AAD_PREFIX = 'channels:sender'
const MAX_CREDENTIALS_BYTES = 4096

/** AAD for one sender's credential envelope. */
function senderAad(tenantId: string, senderId: string): string {
  return `${AAD_PREFIX}:${tenantId}:${senderId}`
}

/**
 * An active failover route with decrypted credentials, shaped for the queue
 * consumer / dispatch layer. `credentialsEnc` is deliberately absent.
 */
export interface ActiveRouteWithCredentials {
  readonly routeId: string
  readonly tenantId: string
  readonly purpose: ChannelPurpose
  readonly priority: number
  readonly senderId: string
  readonly senderName: string
  readonly providerType: ProviderType
  readonly senderIdentifier: string
  readonly baseDelayMs: number
  readonly jitterMs: number
  readonly dailyCap: number
  readonly credentials: unknown
}

export class ChannelsService {
  private readonly repo: ChannelsRepo
  private readonly encryptionKeyBase64: string
  private readonly log: Logger

  constructor(repo: ChannelsRepo, encryptionKeyBase64: string, log: Logger) {
    this.repo = repo
    this.encryptionKeyBase64 = encryptionKeyBase64
    this.log = log
  }

  /**
   * Register a sender for the principal's tenant.
   *
   * The credential JSON is encrypted with a fresh IV and an explicit AAD
   * (`channels:sender:<tenantId>:<senderId>`) before persistence. Only
   * non-secret metadata is logged.
   */
  async createSender(
    principal: Principal,
    input: CreateSenderInput,
  ): Promise<SenderRecord> {
    const senderId = crypto.randomUUID()
    const credentialsJson = JSON.stringify(input.credentials)

    if (credentialsJson === undefined) {
      throw new AppError(
        'VALIDATION',
        'Sender credentials must be JSON serializable',
      )
    }

    if (
      new TextEncoder().encode(credentialsJson).byteLength >
      MAX_CREDENTIALS_BYTES
    ) {
      throw new AppError(
        'VALIDATION',
        'Sender credentials exceed maximum allowed size',
      )
    }

    const credentialsEnc = await encryptAesGcm(
      credentialsJson,
      this.encryptionKeyBase64,
      senderAad(principal.tenantId, senderId),
    )

    const sender = await this.repo.createSender({
      id: senderId,
      tenantId: principal.tenantId,
      name: input.name,
      providerType: input.providerType,
      senderIdentifier: input.senderIdentifier,
      credentialsEnc,
      baseDelayMs: input.baseDelayMs,
      jitterMs: input.jitterMs,
      dailyCap: input.dailyCap,
      status: 'active',
      createdAt: new Date().toISOString(),
    })

    this.log.info('channels.sender.created', {
      tenant_id: principal.tenantId,
      actor_api_key_id: principal.apiKeyId,
      sender_id: sender.id,
      provider_type: sender.providerType,
    })

    return sender
  }

  /** Tenant-scoped cursor page; credentials never leave the repository. */
  async listSenders(
    principal: Principal,
    query: ListSendersQuery,
  ): Promise<ListSendersPage> {
    return this.repo.listSenders(principal.tenantId, {
      limit: query.limit,
      cursor: query.cursor ?? null,
    })
  }

  /**
   * Atomically replace the failover order for one purpose.
   *
   * Duplicate `senderId` values are rejected (`VALIDATION`) and every
   * referenced sender must belong to the principal's tenant. A foreign sender
   * yields `NOT_FOUND`, which keeps cross-tenant existence indistinguishable
   * from a missing sender (anti-IDOR).
   */
  async replaceRoutes(
    principal: Principal,
    input: ReplaceRoutesInput,
  ): Promise<ChannelRouteRecord[]> {
    const senderIds = input.routes.map((route) => route.senderId)
    const uniqueSenderIds = [...new Set(senderIds)]

    if (uniqueSenderIds.length !== senderIds.length) {
      throw new AppError(
        'VALIDATION',
        'senderId must be unique within a routes payload',
      )
    }

    if (uniqueSenderIds.length > 0) {
      const ownedSenders = await this.repo.findSendersByIds(
        principal.tenantId,
        uniqueSenderIds,
      )

      if (ownedSenders.length !== uniqueSenderIds.length) {
        throw new AppError(
          'NOT_FOUND',
          'One or more senders were not found',
        )
      }
    }

    const routes = await this.repo.replaceRoutes(
      principal.tenantId,
      input.purpose,
      input.routes.map((route) => ({
        id: crypto.randomUUID(),
        senderId: route.senderId,
        enabled: route.enabled,
      })),
    )

    this.log.info('channels.routes.replaced', {
      tenant_id: principal.tenantId,
      actor_api_key_id: principal.apiKeyId,
      purpose: input.purpose,
      route_count: routes.length,
    })

    return routes
  }

  /**
   * Cheap availability check for the synchronous send pre-check.
   *
   * Delegates to the repository's `SELECT 1`; credentials are never read or
   * decrypted on this path. With `channel`, only routes whose provider can
   * deliver to that recipient channel count.
   */
  async hasActiveRoute(
    tenantId: string,
    purpose: ChannelPurpose,
    channel?: DeliveryChannel,
  ): Promise<boolean> {
    return this.repo.hasActiveRoute(tenantId, purpose, channel)
  }

  /**
   * Decrypted failover routes for the dispatch queue consumer.
   *
   * Fails closed with `INTERNAL` when a ciphertext cannot be decrypted or its
   * plaintext is not a JSON object; no partial credential is ever returned.
   */
  async listActiveRoutesWithCredentials(
    tenantId: string,
    purpose: ChannelPurpose,
  ): Promise<ActiveRouteWithCredentials[]> {
    const routes = await this.repo.listActiveRoutesOrdered(tenantId, purpose)
    const result: ActiveRouteWithCredentials[] = []

    for (const route of routes) {
      const credentials = await this.decryptCredentials(
        tenantId,
        route.senderId,
        route.credentialsEnc,
      )

      result.push({
        routeId: route.routeId,
        tenantId: route.tenantId,
        purpose: route.purpose,
        priority: route.priority,
        senderId: route.senderId,
        senderName: route.senderName,
        providerType: route.providerType,
        senderIdentifier: route.senderIdentifier,
        baseDelayMs: route.baseDelayMs,
        jitterMs: route.jitterMs,
        dailyCap: route.dailyCap,
        credentials,
      })
    }

    return result
  }

  /** Decrypt + parse one credential envelope, never leaking internals. */
  private async decryptCredentials(
    tenantId: string,
    senderId: string,
    credentialsEnc: string,
  ): Promise<unknown> {
    let plaintext: string

    try {
      plaintext = await decryptAesGcm(
        credentialsEnc,
        this.encryptionKeyBase64,
        senderAad(tenantId, senderId),
      )
    } catch {
      this.log.error('channels.sender.credentials_decrypt_failed', {
        tenant_id: tenantId,
        sender_id: senderId,
      })
      throw new AppError('INTERNAL', 'Sender credentials could not be decrypted')
    }

    let parsed: unknown

    try {
      parsed = JSON.parse(plaintext)
    } catch {
      this.log.error('channels.sender.credentials_parse_failed', {
        tenant_id: tenantId,
        sender_id: senderId,
      })
      throw new AppError('INTERNAL', 'Sender credentials could not be parsed')
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.log.error('channels.sender.credentials_invalid_shape', {
        tenant_id: tenantId,
        sender_id: senderId,
      })
      throw new AppError('INTERNAL', 'Sender credentials could not be parsed')
    }

    return parsed
  }
}
