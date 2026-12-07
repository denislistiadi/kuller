/**
 * Webhooks business rules (PRD §3.5/§4.3, T16).
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*`,
 * `drizzle-orm`, `node:*`, `Buffer` or `process.env`. Cross-module dependencies
 * come exclusively from the public barrels `../dispatch` and `../identity` and
 * are injected through the constructor. No mutable state lives at module
 * scope.
 *
 * Inbound callback flow:
 * 1. Validate the `X-Signature-256` FORMAT first. Missing, empty or malformed
 *    values fail closed with `401 INVALID_SIGNATURE`; they must never become a
 *    `422` validation error.
 * 2. Parse and structurally validate the JSON body (`422 VALIDATION` on a
 *    malformed payload).
 * 3. Correlate the provider message id. An unknown id is reported exactly like
 *    a bad signature (`401 INVALID_SIGNATURE`) to avoid provider-message-id
 *    enumeration.
 * 4. Resolve the owning tenant's webhook secret. A tenant without a secret is
 *    also indistinguishable from a bad signature.
 * 5. Verify HMAC-SHA256 over the ORIGINAL raw body (never
 *    `JSON.stringify(parsed)`) with `timingSafeEqualStr`.
 * 6. Deduplicate atomically in `webhook_events`; a replay for the same message
 *    returns `duplicate: true`, while reusing an event id for another message
 *    is a `409 CONFLICT`.
 * 7. Apply `SENT -> DELIVERED | FAILED` exclusively through
 *    `DispatchService.applyDeliveryCallback`, which is a compare-and-set and
 *    therefore a no-op while the queue consumer still owns the message (H2).
 *
 * Zero-leak invariants: the tenant secret, the raw signature header and the
 * raw body are never logged or returned. Log lines contain ids and closed
 * status codes only.
 */

import { hmacSha256Hex, timingSafeEqualStr } from '../../shared/crypto'
import { AppError } from '../../shared/errors'
import type { Logger } from '../../shared/log'
import type { DispatchService, MessageRecord } from '../dispatch'
import type { IdentityService } from '../identity'
import type {
  RecordInboundEventInput,
  WebhookProviderType,
  WebhooksRepo,
} from './webhooks.repo'

const MAX_EXTERNAL_EVENT_ID_LENGTH = 128
const MAX_PROVIDER_MESSAGE_ID_LENGTH = 256
const MAX_FAILURE_CODE_LENGTH = 64
const MAX_SIGNATURE_HEADER_LENGTH = 128

const HEX_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i
const SIGNATURE_PREFIX = 'sha256='

export const INBOUND_DELIVERY_STATUSES = ['DELIVERED', 'FAILED'] as const
export type InboundDeliveryStatus =
  (typeof INBOUND_DELIVERY_STATUSES)[number]

export interface ProcessInboundInput {
  readonly provider: WebhookProviderType
  /** Exact request body bytes decoded as text; never re-serialized. */
  readonly rawBody: string
  /** Raw `X-Signature-256` header, `undefined` when absent. */
  readonly signatureHeader: string | undefined
  readonly requestId: string
}

export interface InboundAckResult {
  readonly received: true
  readonly duplicate: boolean
  readonly messageId: string
  readonly status: string
}

interface ParsedInboundPayload {
  readonly eventId: string
  readonly providerMessageId: string
  readonly status: InboundDeliveryStatus
  readonly failureCode: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBoundedString(
  value: unknown,
  field: string,
  maximumLength: number,
): string {
  if (typeof value !== 'string') {
    throw new AppError('VALIDATION', `${field} must be a string`)
  }

  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maximumLength) {
    throw new AppError(
      'VALIDATION',
      `${field} must be between 1 and ${maximumLength} characters`,
    )
  }

  return trimmed
}

/**
 * Normalize `<64 hex>` / `sha256=<64 hex>` to lowercase hex.
 *
 * Anything else (missing, blank, wrong length, non-hex, unknown prefix) is an
 * authentication failure, not a schema validation failure.
 */
function normalizeSignatureHeader(signatureHeader: string | undefined): string {
  if (typeof signatureHeader !== 'string') {
    throw new AppError('INVALID_SIGNATURE')
  }

  const trimmed = signatureHeader.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SIGNATURE_HEADER_LENGTH) {
    throw new AppError('INVALID_SIGNATURE')
  }

  const withoutPrefix =
    trimmed.slice(0, SIGNATURE_PREFIX.length).toLowerCase() ===
    SIGNATURE_PREFIX
      ? trimmed.slice(SIGNATURE_PREFIX.length)
      : trimmed

  if (!HEX_SIGNATURE_PATTERN.test(withoutPrefix)) {
    throw new AppError('INVALID_SIGNATURE')
  }

  return withoutPrefix.toLowerCase()
}

/**
 * Parse the raw body exactly once and validate its shape.
 *
 * Errors deliberately mention field names only: no raw body content is echoed
 * into an exception detail that `app.onError` may return to the caller.
 */
function parseInboundPayload(rawBody: string): ParsedInboundPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    throw new AppError('VALIDATION', 'Invalid webhook JSON payload')
  }

  if (!isRecord(parsed)) {
    throw new AppError('VALIDATION', 'Webhook payload must be a JSON object')
  }

  const eventId = readBoundedString(
    parsed['eventId'],
    'eventId',
    MAX_EXTERNAL_EVENT_ID_LENGTH,
  )
  const providerMessageId = readBoundedString(
    parsed['providerMessageId'],
    'providerMessageId',
    MAX_PROVIDER_MESSAGE_ID_LENGTH,
  )

  const rawStatus = parsed['status']
  let status: InboundDeliveryStatus
  if (rawStatus === 'DELIVERED') {
    status = 'DELIVERED'
  } else if (rawStatus === 'FAILED') {
    status = 'FAILED'
  } else {
    throw new AppError(
      'VALIDATION',
      'status must be DELIVERED or FAILED',
    )
  }

  const rawFailureCode = parsed['failureCode']
  const failureCode =
    rawFailureCode === undefined || rawFailureCode === null
      ? null
      : readBoundedString(
          rawFailureCode,
          'failureCode',
          MAX_FAILURE_CODE_LENGTH,
        )

  return { eventId, providerMessageId, status, failureCode }
}

export class WebhooksService {
  private readonly repo: WebhooksRepo
  private readonly dispatch: Pick<
    DispatchService,
    'findByProviderMessageId' | 'applyDeliveryCallback'
  >
  private readonly identity: Pick<
    IdentityService,
    'getTenantWebhookSecret'
  >
  private readonly log: Logger

  constructor(
    repo: WebhooksRepo,
    dispatch: Pick<
      DispatchService,
      'findByProviderMessageId' | 'applyDeliveryCallback'
    >,
    identity: Pick<IdentityService, 'getTenantWebhookSecret'>,
    log: Logger,
  ) {
    this.repo = repo
    this.dispatch = dispatch
    this.identity = identity
    this.log = log
  }

  /** `POST /webhooks/inbound/:provider`. */
  async processInbound(
    input: ProcessInboundInput,
  ): Promise<InboundAckResult> {
    // 1. Signature format only; the HMAC is verified after tenant resolution.
    const providedSignature = normalizeSignatureHeader(input.signatureHeader)

    // 2. Original raw body -> parsed payload. The raw text stays intact for
    //    HMAC verification so key order / whitespace cannot be canonicalized.
    const payload = parseInboundPayload(input.rawBody)

    // 3. Anti-enumeration: unknown provider message ids look exactly like a
    //    failed signature.
    const message = await this.dispatch.findByProviderMessageId(
      payload.providerMessageId,
    )

    if (message === null) {
      this.log.warn('webhooks.inbound.unknown_message', {
        provider_type: input.provider,
        request_id: input.requestId,
      })
      throw new AppError('INVALID_SIGNATURE')
    }

    // 4. Anti-enumeration: a tenant without a webhook secret is rejected the
    //    same way as a bad signature.
    const secret = await this.identity.getTenantWebhookSecret(
      message.tenantId,
    )

    if (secret === null) {
      this.log.warn('webhooks.inbound.missing_secret', {
        tenant_id: message.tenantId,
        provider_type: input.provider,
        message_id: message.id,
        request_id: input.requestId,
      })
      throw new AppError('INVALID_SIGNATURE')
    }

    // 5. HMAC over the ORIGINAL raw body, compared in constant time.
    const expectedSignature = await hmacSha256Hex(secret, input.rawBody)

    if (!timingSafeEqualStr(expectedSignature, providedSignature)) {
      this.log.warn('webhooks.inbound.invalid_signature', {
        tenant_id: message.tenantId,
        provider_type: input.provider,
        message_id: message.id,
        request_id: input.requestId,
      })
      throw new AppError('INVALID_SIGNATURE')
    }

    // 6. Atomic dedupe on `(provider_type, external_event_id)`.
    const eventId = crypto.randomUUID()
    const recordInput: RecordInboundEventInput = {
      id: eventId,
      tenantId: message.tenantId,
      providerType: input.provider,
      externalEventId: payload.eventId,
      messageId: message.id,
      eventType: payload.status,
      createdAt: new Date().toISOString(),
    }
    const recorded = await this.repo.recordInboundEvent(recordInput)

    if (!recorded.applied) {
      // The provider-scoped event id is globally unique. Reusing it for a
      // different message (same tenant or another tenant) is a conflict, not a
      // benign replay: silently acknowledging it would drop that message's
      // real delivery outcome.
      if (
        recorded.existing.tenantId !== message.tenantId ||
        recorded.existing.messageId !== message.id
      ) {
        this.log.warn('webhooks.inbound.external_event_conflict', {
          tenant_id: message.tenantId,
          provider_type: input.provider,
          message_id: message.id,
          external_event_id: payload.eventId,
          event_type: payload.status,
        })
        throw new AppError(
          'CONFLICT',
          'External event id already used for another message',
        )
      }

      this.log.info('webhooks.inbound.duplicate', {
        tenant_id: message.tenantId,
        provider_type: input.provider,
        message_id: message.id,
        external_event_id: payload.eventId,
        event_type: payload.status,
      })

      return {
        received: true,
        duplicate: true,
        messageId: message.id,
        status: message.status,
      }
    }

    // 7. Apply the delivery callback. On an unexpected failure the event row is
    //    removed best-effort so the provider's retry is not treated as a
    //    duplicate; the original error is always re-thrown. A `DELIVERED`
    //    callback never carries a failure code.
    const effectiveFailureCode =
      payload.status === 'FAILED' ? payload.failureCode : null
    let updated: MessageRecord | null

    try {
      updated = await this.dispatch.applyDeliveryCallback(
        message.tenantId,
        message.id,
        payload.status,
        effectiveFailureCode,
      )
    } catch (error) {
      await this.deleteEventBestEffort(
        message.tenantId,
        input.provider,
        payload.eventId,
        eventId,
      )

      throw error
    }

    // The callback raced the queue consumer (H2): a `QUEUED`/`PROCESSING`
    // message is not callable yet. Drop the dedupe row so the provider's retry
    // after the message reaches `SENT` is processed instead of being swallowed
    // as a duplicate.
    if (
      updated === null &&
      (message.status === 'QUEUED' || message.status === 'PROCESSING')
    ) {
      await this.deleteEventBestEffort(
        message.tenantId,
        input.provider,
        payload.eventId,
        eventId,
      )
    }

    this.log.info('webhooks.inbound.processed', {
      tenant_id: message.tenantId,
      provider_type: input.provider,
      message_id: message.id,
      external_event_id: payload.eventId,
      event_type: payload.status,
      applied: updated !== null,
    })

    return {
      received: true,
      duplicate: false,
      messageId: message.id,
      status: updated?.status ?? message.status,
    }
  }

  /**
   * Compensation delete: never throws, so it cannot mask the original failure
   * nor turn a successful-but-not-applied callback into an error response.
   */
  private async deleteEventBestEffort(
    tenantId: string,
    providerType: WebhookProviderType,
    externalEventId: string,
    eventId: string,
  ): Promise<void> {
    try {
      await this.repo.deleteEventById(tenantId, eventId)
    } catch {
      this.log.warn('webhooks.inbound.cleanup_failed', {
        tenant_id: tenantId,
        provider_type: providerType,
        external_event_id: externalEventId,
      })
    }
  }
}
