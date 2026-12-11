/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Dispatch module suite (T13).
 *
 * Part A exercises `DispatchService` as plain TypeScript with in-memory ports
 * and a capturing logger: no Hono and no D1.
 *
 * Part B mounts the real HTTP app (`createRouter`, `requestContext`, services,
 * `authenticate`, `dispatchRoutes`, RFC 9457 `onError`) and runs it inside
 * `@cloudflare/vitest-pool-workers` against the real local D1 database created
 * by `applyD1Migrations`. Repository/Drizzle behaviour is never mocked.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMiddleware } from 'hono/factory'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppEnv } from '../../env'
import { authenticate } from '../../middleware/authenticate'
import { requestContext } from '../../middleware/request-context'
import type { Permission, Principal } from '../../shared/authz'
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../../shared/crypto'
import {
  AppError,
  isAppError,
  PROBLEM_CONTENT_TYPE,
  toProblemDetails,
} from '../../shared/errors'
import type { LogFields, Logger, LogLevel } from '../../shared/log'
import { createRouter } from '../../shared/router'
import {
  ChannelsService,
  D1ChannelsRepo,
  type DeliveryChannel,
} from '../channels'
import { D1IdentityRepo, IdentityService } from '../identity'
import {
  D1LedgerRepo,
  LedgerService,
  type CreditMutationCommand,
  type LedgerMutationResult,
} from '../ledger'
import { D1WebhooksRepo, WebhooksService } from '../webhooks'
import {
  D1DispatchRepo,
  DispatchService,
  decryptDispatchMessage,
  dispatchPayloadAad,
  dispatchRecipientAad,
  dispatchRoutes,
  maskRecipient,
  recipientDeliveryChannel,
  renderDispatchText,
  type CreateMessageWithIdempotencyInput,
  type CreateMessageWithIdempotencyResult,
  type DeliveryAttemptRecord,
  type DeliveryCallbackStatus,
  type DispatchMessagePayload,
  type DispatchPurpose,
  type DispatchRepo,
  type IdempotencyKeyRecord,
  type MessageRecord,
  type OtpQueueJob,
  type NotifQueueJob,
  type QueuePublisher,
  type RecordDeliveryAttemptInput,
  type SendMessageInput,
  type SendOtpInput,
  type TerminalMessageStatus,
} from './index'
import {
  MAX_EMAIL_RECIPIENT_LENGTH,
  sendMessageRequestSchema,
  sendOtpRequestSchema,
} from './dispatch.schemas'

const ISO_NOW = '2026-12-03T00:00:00.000Z'
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const TEST_ENCRYPTION_KEY =
  'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='

const OTP_TO = '+628123456789'
const OTP_CODE = '123456'
const NOTIF_TO = '+628987654321'
const NOTIF_TEXT = 'Pesanan Anda sedang dikirim'
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

/** Raw email input (untrimmed, mixed case) and its normalized/masked forms. */
const EMAIL_TO_INPUT = '  Budi.Santoso@Example.CO.id '
const EMAIL_TO = 'budi.santoso@example.co.id'
const EMAIL_TO_MASKED = 'bu***@example.co.id'
const EMAIL_LOCAL_PART = 'budi.santoso'

/** Malformed recipients that must be rejected with `422 VALIDATION`. */
const INVALID_EMAIL_RECIPIENTS: readonly string[] = [
  'budi@',
  '@example.com',
  'budi@localhost',
  'budi..santoso@example.com',
  '.budi@example.com',
  'budi.@example.com',
  'budi santoso@example.com',
  'budi@@example.com',
  'budi@exa_mple.com',
  'budi@-example.com',
  'budi@example.123',
  'budi<script>@example.com',
  `${'a'.repeat(MAX_EMAIL_RECIPIENT_LENGTH - 11)}@example.com`,
]

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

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

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Part A: DispatchService with in-memory ports
// ---------------------------------------------------------------------------

const PRINCIPAL: Principal = {
  tenantId: 'ten_dispatch_unit',
  apiKeyId: 'key_dispatch_unit',
  permissions: ['message:send', 'message:read'],
}

const OTP_INPUT: SendOtpInput = {
  to: OTP_TO,
  code: OTP_CODE,
  ttlSeconds: 300,
}

const NOTIF_INPUT: SendMessageInput = {
  to: NOTIF_TO,
  text: NOTIF_TEXT,
}

function idempotencyMapKey(tenantId: string, key: string): string {
  return `${tenantId}:${key}`
}

async function otpRequestHash(input: SendOtpInput): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      endpoint: '/v1/otp/send',
      purpose: 'otp',
      to: input.to,
      code: input.code,
      ttlSeconds: input.ttlSeconds,
    }),
  )
}

function storedMessage(
  overrides: Partial<MessageRecord> = {},
): MessageRecord {
  return {
    id: 'msg-unit-1',
    tenantId: PRINCIPAL.tenantId,
    purpose: 'otp',
    recipientMasked: '+62812****789',
    isSensitive: true,
    status: 'DELIVERED',
    providerMessageId: 'mock_unit_1',
    activeSenderId: 'sender-unit-1',
    costCredits: 1,
    failureCode: null,
    createdAt: ISO_NOW,
    updatedAt: ISO_NOW,
    ...overrides,
  }
}

function storedAttempt(
  overrides: Partial<DeliveryAttemptRecord> = {},
): DeliveryAttemptRecord {
  return {
    id: 'attempt-unit-1',
    tenantId: PRINCIPAL.tenantId,
    messageId: 'msg-unit-1',
    attemptNo: 1,
    senderId: 'sender-unit-1',
    providerType: 'mock_wa',
    status: 'SUCCESS',
    latencyMs: 42,
    errorSummary: null,
    createdAt: ISO_NOW,
    ...overrides,
  }
}

class FakeDispatchRepo implements DispatchRepo {
  readonly idempotency = new Map<string, IdempotencyKeyRecord>()
  readonly messages = new Map<string, MessageRecord>()
  readonly attempts = new Map<string, DeliveryAttemptRecord[]>()
  readonly ciphertexts = new Map<
    string,
    { recipientEnc: string; payloadEnc: string }
  >()
  readonly createCalls: Array<{
    tenantId: string
    input: CreateMessageWithIdempotencyInput
  }> = []
  readonly markCalls: Array<{
    tenantId: string
    messageId: string
    status: TerminalMessageStatus
    providerMessageId: string | null
    failureCode: string | null
  }> = []
  readonly deleteCalls: Array<{ tenantId: string; key: string }> = []
  readonly providerLookupCalls: string[] = []
  readonly callbackCalls: Array<{
    tenantId: string
    messageId: string
    status: DeliveryCallbackStatus
    failureCode: string | null
  }> = []

  nextCreateResult: 'applied' | 'replay' = 'applied'
  raceIdempotency: IdempotencyKeyRecord | null = null
  createError: AppError | null = null
  markError: AppError | null = null
  deleteError: AppError | null = null

  async findIdempotencyKey(
    tenantId: string,
    key: string,
    nowMs?: number,
  ): Promise<IdempotencyKeyRecord | null> {
    const record = this.idempotency.get(idempotencyMapKey(tenantId, key))
    if (record === undefined) return null
    const currentMs = nowMs ?? Date.now()
    return record.expiresAtMs > currentMs ? record : null
  }

  async deleteIdempotencyKey(tenantId: string, key: string): Promise<void> {
    this.deleteCalls.push({ tenantId, key })
    if (this.deleteError !== null) throw this.deleteError
    this.idempotency.delete(idempotencyMapKey(tenantId, key))
  }

  async createMessageWithIdempotency(
    tenantId: string,
    input: CreateMessageWithIdempotencyInput,
  ): Promise<CreateMessageWithIdempotencyResult> {
    this.createCalls.push({ tenantId, input })
    if (this.createError !== null) throw this.createError

    if (this.nextCreateResult === 'replay') {
      const replay = this.raceIdempotency
      if (replay === null) {
        throw new Error('raceIdempotency not configured')
      }
      return { applied: false, idempotency: replay }
    }

    const message: MessageRecord = {
      id: input.message.id,
      tenantId,
      purpose: input.message.purpose,
      recipientMasked: input.message.recipientMasked,
      isSensitive: input.message.isSensitive,
      status: 'QUEUED',
      providerMessageId: null,
      activeSenderId: input.message.activeSenderId,
      costCredits: input.message.costCredits,
      failureCode: null,
      createdAt: input.message.createdAt,
      updatedAt: input.message.updatedAt,
    }
    const idempotency: IdempotencyKeyRecord = {
      tenantId,
      key: input.idempotency.key,
      requestHash: input.idempotency.requestHash,
      responseStatus: input.idempotency.responseStatus,
      responseBodyJson: input.idempotency.responseBodyJson,
      expiresAtMs: input.idempotency.expiresAtMs,
      createdAt: input.idempotency.createdAt,
    }

    this.messages.set(message.id, message)
    this.idempotency.set(
      idempotencyMapKey(tenantId, idempotency.key),
      idempotency,
    )
    this.ciphertexts.set(message.id, {
      recipientEnc: input.message.recipientEnc,
      payloadEnc: input.message.payloadEnc,
    })

    return { applied: true, message, idempotency }
  }

  async findMessageById(
    tenantId: string,
    messageId: string,
  ): Promise<MessageRecord | null> {
    const message = this.messages.get(messageId)
    return message !== undefined && message.tenantId === tenantId
      ? message
      : null
  }

  async findMessageByProviderMessageId(
    providerMessageId: string,
  ): Promise<MessageRecord | null> {
    this.providerLookupCalls.push(providerMessageId)
    const matches = [...this.messages.values()].filter(
      (message) => message.providerMessageId === providerMessageId,
    )
    if (matches.length > 1) {
      throw new AppError('CONFLICT', 'Ambiguous provider message id')
    }
    return matches[0] ?? null
  }

  async findMessageForDispatch(): Promise<DispatchMessagePayload | null> {
    return null
  }

  async claimMessageForProcessing(
    tenantId: string,
    messageId: string,
  ): Promise<DispatchMessagePayload | null> {
    const message = this.messages.get(messageId)
    const ciphertext = this.ciphertexts.get(messageId)

    if (
      message === undefined ||
      message.tenantId !== tenantId ||
      message.status !== 'QUEUED' ||
      ciphertext === undefined
    ) {
      return null
    }

    const claimed: MessageRecord = { ...message, status: 'PROCESSING' }
    this.messages.set(messageId, claimed)

    return {
      ...claimed,
      recipientEnc: ciphertext.recipientEnc,
      payloadEnc: ciphertext.payloadEnc,
    }
  }

  async recordDeliveryAttempt(
    tenantId: string,
    input: RecordDeliveryAttemptInput,
  ): Promise<DeliveryAttemptRecord> {
    const attempt: DeliveryAttemptRecord = {
      id: input.id,
      tenantId,
      messageId: input.messageId,
      attemptNo: input.attemptNo,
      senderId: input.senderId,
      providerType: input.providerType,
      status: input.status,
      latencyMs: input.latencyMs,
      errorSummary: input.errorSummary,
      createdAt: input.createdAt,
    }
    const existing = this.attempts.get(input.messageId) ?? []
    this.attempts.set(input.messageId, [...existing, attempt])
    return attempt
  }

  async markTerminalAndScrubSensitive(
    tenantId: string,
    messageId: string,
    status: TerminalMessageStatus,
    providerMessageId?: string | null,
    failureCode?: string | null,
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null> {
    this.markCalls.push({
      tenantId,
      messageId,
      status,
      providerMessageId: providerMessageId ?? null,
      failureCode: failureCode ?? null,
    })
    if (this.markError !== null) throw this.markError

    const existing = this.messages.get(messageId)
    if (existing === undefined || existing.tenantId !== tenantId) return null

    if (existing.isSensitive) {
      this.ciphertexts.delete(messageId)
    }

    const updated: MessageRecord = {
      ...existing,
      status,
      providerMessageId:
        providerMessageId ?? existing.providerMessageId,
      failureCode: failureCode ?? null,
      updatedAt: updatedAt ?? ISO_NOW,
      activeSenderId: activeSenderId ?? existing.activeSenderId,
    }
    this.messages.set(messageId, updated)
    return updated
  }

  /** Mirrors the D1 compare-and-set: only a tenant-owned `SENT` row changes. */
  async applyDeliveryCallback(
    tenantId: string,
    messageId: string,
    status: DeliveryCallbackStatus,
    failureCode?: string | null,
    updatedAt?: string,
  ): Promise<MessageRecord | null> {
    this.callbackCalls.push({
      tenantId,
      messageId,
      status,
      failureCode: failureCode ?? null,
    })

    const existing = this.messages.get(messageId)
    if (
      existing === undefined ||
      existing.tenantId !== tenantId ||
      existing.status !== 'SENT'
    ) {
      return null
    }

    const updated: MessageRecord = {
      ...existing,
      status,
      failureCode:
        status === 'FAILED'
          ? (failureCode ?? existing.failureCode)
          : existing.failureCode,
      updatedAt: updatedAt ?? ISO_NOW,
    }
    this.messages.set(messageId, updated)
    return updated
  }

  async updateMessageStatus(
    tenantId: string,
    messageId: string,
    status: 'QUEUED' | 'PROCESSING',
    updatedAt?: string,
    activeSenderId?: string | null,
  ): Promise<MessageRecord | null> {
    const existing = this.messages.get(messageId)
    if (existing === undefined || existing.tenantId !== tenantId) return null
    const updated: MessageRecord = {
      ...existing,
      status,
      updatedAt: updatedAt ?? ISO_NOW,
      activeSenderId: activeSenderId ?? existing.activeSenderId,
    }
    this.messages.set(messageId, updated)
    return updated
  }

  async listDeliveryAttempts(
    tenantId: string,
    messageId: string,
  ): Promise<DeliveryAttemptRecord[]> {
    const message = this.messages.get(messageId)
    if (message === undefined || message.tenantId !== tenantId) return []
    return this.attempts.get(messageId) ?? []
  }
}

class FakeChannels {
  hasRoute = true
  /** Recipient channels with no active route; overrides `hasRoute`. */
  readonly missingChannels = new Set<DeliveryChannel>()
  readonly calls: Array<{
    tenantId: string
    purpose: DispatchPurpose
    channel: DeliveryChannel | undefined
  }> = []

  async hasActiveRoute(
    tenantId: string,
    purpose: DispatchPurpose,
    channel?: DeliveryChannel,
  ): Promise<boolean> {
    this.calls.push({ tenantId, purpose, channel })
    if (channel !== undefined && this.missingChannels.has(channel)) return false
    return this.hasRoute
  }
}

class FakeLedger {
  readonly reserveCalls: Array<{
    principal: Principal
    input: CreditMutationCommand
  }> = []
  readonly releaseCalls: Array<{
    tenantId: string
    input: CreditMutationCommand
  }> = []
  reserveError: AppError | null = null
  releaseError: AppError | null = null

  async reserve(
    principal: Principal,
    input: CreditMutationCommand,
  ): Promise<LedgerMutationResult> {
    this.reserveCalls.push({ principal, input })
    if (this.reserveError !== null) throw this.reserveError
    return this.mutation('RESERVE', principal.tenantId, input)
  }

  async release(
    tenantId: string,
    input: CreditMutationCommand,
  ): Promise<LedgerMutationResult> {
    this.releaseCalls.push({ tenantId, input })
    if (this.releaseError !== null) throw this.releaseError
    return this.mutation('RELEASE', tenantId, input)
  }

  private mutation(
    entryType: 'RESERVE' | 'RELEASE',
    tenantId: string,
    input: CreditMutationCommand,
  ): LedgerMutationResult {
    return {
      entry: {
        id: crypto.randomUUID(),
        tenantId,
        messageId: input.messageId,
        entryType,
        amount: input.amount,
        balanceAfter: 0,
        requestId: input.requestId,
        createdAt: ISO_NOW,
      },
      applied: true,
    }
  }
}

class FakeQueuePublisher implements QueuePublisher {
  readonly otpJobs: OtpQueueJob[] = []
  readonly notifJobs: NotifQueueJob[] = []
  failOtp = false
  failNotif = false

  async enqueueOtp(job: OtpQueueJob): Promise<void> {
    this.otpJobs.push(job)
    if (this.failOtp) throw new Error('otp queue unavailable')
  }

  async enqueueNotif(job: NotifQueueJob): Promise<void> {
    this.notifJobs.push(job)
    if (this.failNotif) throw new Error('notification queue unavailable')
  }
}

interface Harness {
  readonly repo: FakeDispatchRepo
  readonly channels: FakeChannels
  readonly ledger: FakeLedger
  readonly queue: FakeQueuePublisher
  readonly entries: CapturedLog[]
  readonly service: DispatchService
}

function createHarness(): Harness {
  const repo = new FakeDispatchRepo()
  const channels = new FakeChannels()
  const ledger = new FakeLedger()
  const queue = new FakeQueuePublisher()
  const { logger, entries } = createFakeLogger()
  const service = new DispatchService(
    repo,
    channels,
    ledger,
    queue,
    TEST_ENCRYPTION_KEY,
    logger,
  )

  return { repo, channels, ledger, queue, entries, service }
}

describe('DispatchService sends (unit)', () => {
  it('reserves one credit and stores only ciphertext for an OTP', async () => {
    const harness = createHarness()
    const { repo, channels, ledger, queue, entries, service } = harness

    const result = await service.sendOtp(
      PRINCIPAL,
      '  idem-otp-1  ',
      OTP_INPUT,
      'req-otp-1',
      TRACEPARENT,
    )

    expect(result.replayed).toBe(false)
    expect(result.status).toBe(202)
    expect(result.body).toEqual({
      id: expect.stringMatching(UUID_PATTERN),
      status: 'QUEUED',
      recipientMasked: '+62812****789',
      createdAt: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
    })

    const channelCall = channels.calls[0]
    expect(channelCall).toEqual({
      tenantId: PRINCIPAL.tenantId,
      purpose: 'otp',
      channel: 'whatsapp',
    })

    const reserveCall = ledger.reserveCalls[0]
    if (reserveCall === undefined) throw new Error('Expected a reservation')
    expect(reserveCall.principal).toBe(PRINCIPAL)
    expect(reserveCall.input).toEqual({
      messageId: result.body.id,
      amount: 1,
      requestId: 'req-otp-1',
    })

    const createCall = repo.createCalls[0]
    if (createCall === undefined) throw new Error('Expected a message insert')
    expect(createCall.tenantId).toBe(PRINCIPAL.tenantId)
    expect(createCall.input.message).toMatchObject({
      id: result.body.id,
      purpose: 'otp',
      recipientMasked: '+62812****789',
      isSensitive: true,
      activeSenderId: null,
      costCredits: 1,
    })
    expect(createCall.input.message.recipientHash).toBe(
      await sha256Hex(OTP_TO),
    )
    expect(createCall.input.message.recipientEnc).not.toContain(OTP_TO)
    expect(createCall.input.message.payloadEnc).not.toContain(OTP_CODE)
    expect(
      await decryptAesGcm(
        createCall.input.message.recipientEnc,
        TEST_ENCRYPTION_KEY,
        dispatchRecipientAad(PRINCIPAL.tenantId, result.body.id),
      ),
    ).toBe(OTP_TO)
    expect(
      await decryptAesGcm(
        createCall.input.message.payloadEnc,
        TEST_ENCRYPTION_KEY,
        dispatchPayloadAad(PRINCIPAL.tenantId, result.body.id),
      ),
    ).toBe(JSON.stringify({ code: OTP_CODE, ttlSeconds: 300 }))

    // AAD binds the ciphertext to the tenant and message id.
    await expect(
      decryptAesGcm(
        createCall.input.message.recipientEnc,
        TEST_ENCRYPTION_KEY,
        dispatchRecipientAad('ten_other', result.body.id),
      ),
    ).rejects.toThrow()

    expect(createCall.input.idempotency).toMatchObject({
      key: 'idem-otp-1',
      requestHash: await otpRequestHash(OTP_INPUT),
      responseStatus: 202,
    })
    expect(
      JSON.parse(createCall.input.idempotency.responseBodyJson),
    ).toEqual(result.body)
    expect(createCall.input.idempotency.expiresAtMs).toBeGreaterThan(
      Date.now(),
    )

    const job = queue.otpJobs[0]
    expect(job).toEqual({
      tenantId: PRINCIPAL.tenantId,
      messageId: result.body.id,
      purpose: 'otp',
      routeIndex: 0,
      requestId: 'req-otp-1',
      traceparent: TRACEPARENT,
    })
    expect(queue.notifJobs).toHaveLength(0)

    // Zero-leak: queue payload, persisted ciphertext and logs contain no
    // recipient, OTP code or plaintext payload.
    const logJson = JSON.stringify(entries)
    const jobJson = JSON.stringify(job)
    const ciphertexts = JSON.stringify(createCall.input)
    for (const secret of [
      OTP_TO,
      OTP_CODE,
      createCall.input.message.recipientEnc,
      createCall.input.message.payloadEnc,
    ]) {
      expect(jobJson).not.toContain(secret)
      expect(logJson).not.toContain(secret)
    }
    expect(ciphertexts).toContain(createCall.input.message.recipientEnc)
    expect(
      entries.find((entry) => entry.msg === 'dispatch.message.queued')?.fields,
    ).toMatchObject({
      tenant_id: PRINCIPAL.tenantId,
      message_id: result.body.id,
      purpose: 'otp',
      cost_credits: 1,
    })
  })

  it('accepts the message alias and enqueues a non-sensitive notification', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness

    const result = await service.sendMessage(
      PRINCIPAL,
      'idem-notif-1',
      { to: ` ${NOTIF_TO} `, message: ` ${NOTIF_TEXT} ` },
      'req-notif-1',
    )

    expect(result.status).toBe(202)
    expect(result.body.recipientMasked).toBe('+62898****321')

    const createCall = repo.createCalls[0]
    if (createCall === undefined) throw new Error('Expected a message insert')
    expect(createCall.input.message).toMatchObject({
      purpose: 'notification',
      isSensitive: false,
      costCredits: 1,
    })
    expect(createCall.input.message.recipientHash).toBe(
      await sha256Hex(NOTIF_TO),
    )
    expect(
      await decryptAesGcm(
        createCall.input.message.payloadEnc,
        TEST_ENCRYPTION_KEY,
        dispatchPayloadAad(PRINCIPAL.tenantId, result.body.id),
      ),
    ).toBe(JSON.stringify({ text: NOTIF_TEXT }))

    expect(ledger.reserveCalls).toHaveLength(1)
    expect(queue.otpJobs).toHaveLength(0)
    expect(queue.notifJobs[0]).toEqual({
      tenantId: PRINCIPAL.tenantId,
      messageId: result.body.id,
      purpose: 'notification',
      routeIndex: 0,
      requestId: 'req-notif-1',
    })
    expect(JSON.stringify(queue.notifJobs)).not.toContain(NOTIF_TO)
    expect(JSON.stringify(queue.notifJobs)).not.toContain(NOTIF_TEXT)
  })

  it('drops an invalid traceparent instead of forwarding it', async () => {
    const harness = createHarness()
    const { queue, service } = harness

    const result = await service.sendOtp(
      PRINCIPAL,
      'idem-bad-trace',
      OTP_INPUT,
      'req-bad-trace',
      'bad trace\r\n',
    )

    expect(result.status).toBe(202)
    const job = queue.otpJobs[0]
    if (job === undefined) throw new Error('Expected an OTP job')
    expect(job).toEqual({
      tenantId: PRINCIPAL.tenantId,
      messageId: result.body.id,
      purpose: 'otp',
      routeIndex: 0,
      requestId: 'req-bad-trace',
    })
    expect(job).not.toHaveProperty('traceparent')
  })
})

describe('DispatchService idempotency (unit)', () => {
  it('replays the stored 202 without reserving credits or enqueueing again', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    const storedBody = {
      id: 'msg-replayed',
      status: 'QUEUED' as const,
      recipientMasked: '+62812****789',
      createdAt: ISO_NOW,
    }
    repo.idempotency.set(
      idempotencyMapKey(PRINCIPAL.tenantId, 'idem-replay'),
      {
        tenantId: PRINCIPAL.tenantId,
        key: 'idem-replay',
        requestHash: await otpRequestHash(OTP_INPUT),
        responseStatus: 202,
        responseBodyJson: JSON.stringify(storedBody),
        expiresAtMs: Date.now() + 60_000,
        createdAt: ISO_NOW,
      },
    )

    const result = await service.sendOtp(
      PRINCIPAL,
      'idem-replay',
      OTP_INPUT,
      'req-replay',
    )

    expect(result).toEqual({ status: 202, body: storedBody, replayed: true })
    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
    expect(queue.otpJobs).toHaveLength(0)
  })

  it('rejects the same key with a different payload as CONFLICT', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    repo.idempotency.set(
      idempotencyMapKey(PRINCIPAL.tenantId, 'idem-conflict'),
      {
        tenantId: PRINCIPAL.tenantId,
        key: 'idem-conflict',
        requestHash: 'a'.repeat(64),
        responseStatus: 202,
        responseBodyJson: JSON.stringify({
          id: 'msg-other',
          status: 'QUEUED',
          recipientMasked: '+62812****789',
          createdAt: ISO_NOW,
        }),
        expiresAtMs: Date.now() + 60_000,
        createdAt: ISO_NOW,
      },
    )

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-conflict',
        OTP_INPUT,
        'req-conflict',
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })
    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
    expect(queue.otpJobs).toHaveLength(0)
  })

  it('treats the same key on the other send endpoint as CONFLICT', async () => {
    const harness = createHarness()
    const { repo, service } = harness
    repo.idempotency.set(
      idempotencyMapKey(PRINCIPAL.tenantId, 'idem-cross'),
      {
        tenantId: PRINCIPAL.tenantId,
        key: 'idem-cross',
        requestHash: await otpRequestHash(OTP_INPUT),
        responseStatus: 202,
        responseBodyJson: JSON.stringify({
          id: 'msg-otp',
          status: 'QUEUED',
          recipientMasked: '+62812****789',
          createdAt: ISO_NOW,
        }),
        expiresAtMs: Date.now() + 60_000,
        createdAt: ISO_NOW,
      },
    )

    await expect(
      service.sendMessage(
        PRINCIPAL,
        'idem-cross',
        NOTIF_INPUT,
        'req-cross',
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })
  })

  it('reuses a key whose TTL has expired', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    repo.idempotency.set(
      idempotencyMapKey(PRINCIPAL.tenantId, 'idem-expired'),
      {
        tenantId: PRINCIPAL.tenantId,
        key: 'idem-expired',
        requestHash: 'b'.repeat(64),
        responseStatus: 202,
        responseBodyJson: JSON.stringify({
          id: 'msg-stale',
          status: 'QUEUED',
          recipientMasked: '+62812****789',
          createdAt: ISO_NOW,
        }),
        expiresAtMs: Date.now() - 60_000,
        createdAt: ISO_NOW,
      },
    )

    const result = await service.sendOtp(
      PRINCIPAL,
      'idem-expired',
      OTP_INPUT,
      'req-expired',
    )

    expect(result.replayed).toBe(false)
    expect(result.body.id).not.toBe('msg-stale')
    expect(ledger.reserveCalls).toHaveLength(1)
    expect(repo.createCalls).toHaveLength(1)
    expect(queue.otpJobs).toHaveLength(1)
  })

  it('refunds the reservation when another request wins the insert race', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    const winnerBody = {
      id: 'msg-winner',
      status: 'QUEUED' as const,
      recipientMasked: '+62812****789',
      createdAt: ISO_NOW,
    }
    repo.nextCreateResult = 'replay'
    repo.raceIdempotency = {
      tenantId: PRINCIPAL.tenantId,
      key: 'idem-race',
      requestHash: await otpRequestHash(OTP_INPUT),
      responseStatus: 202,
      responseBodyJson: JSON.stringify(winnerBody),
      expiresAtMs: Date.now() + 60_000,
      createdAt: ISO_NOW,
    }

    const result = await service.sendOtp(
      PRINCIPAL,
      'idem-race',
      OTP_INPUT,
      'req-race',
    )

    expect(result).toEqual({ status: 202, body: winnerBody, replayed: true })
    const reserveCall = ledger.reserveCalls[0]
    if (reserveCall === undefined) throw new Error('Expected a reservation')
    expect(ledger.releaseCalls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        input: {
          messageId: reserveCall.input.messageId,
          amount: 1,
          requestId: 'req-race',
        },
      },
    ])
    expect(queue.otpJobs).toHaveLength(0)
  })
})

describe('DispatchService failure handling (unit)', () => {
  it('refunds, marks FAILED and drops the key when enqueueing fails', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, entries, service } = harness
    queue.failOtp = true

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-enqueue',
        OTP_INPUT,
        'req-enqueue',
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL', status: 500 })

    const reserveCall = ledger.reserveCalls[0]
    if (reserveCall === undefined) throw new Error('Expected a reservation')
    const messageId = reserveCall.input.messageId

    expect(ledger.releaseCalls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        input: {
          messageId,
          amount: 1,
          requestId: 'req-enqueue',
        },
      },
    ])
    expect(repo.markCalls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        messageId,
        status: 'FAILED',
        providerMessageId: null,
        failureCode: 'ENQUEUE_FAILED',
      },
    ])
    expect(repo.deleteCalls).toEqual([
      { tenantId: PRINCIPAL.tenantId, key: 'idem-enqueue' },
    ])
    expect(repo.ciphertexts.has(messageId)).toBe(false)
    expect(repo.messages.get(messageId)?.status).toBe('FAILED')

    const failureLog = entries.find(
      (entry) => entry.msg === 'dispatch.message.enqueue_failed',
    )
    expect(failureLog?.fields).toMatchObject({
      tenant_id: PRINCIPAL.tenantId,
      message_id: messageId,
      purpose: 'otp',
      error_code: 'ENQUEUE_FAILED',
    })
    expect(JSON.stringify(entries)).not.toContain(OTP_TO)
    expect(JSON.stringify(entries)).not.toContain(OTP_CODE)
  })

  it('keeps the original enqueue error when compensation also fails', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    queue.failOtp = true
    ledger.releaseError = new AppError('CONFLICT')
    repo.markError = new AppError('INTERNAL')
    repo.deleteError = new AppError('INTERNAL')

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-enqueue-cleanup',
        OTP_INPUT,
        'req-enqueue-cleanup',
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL', status: 500 })
  })

  it('refunds and rethrows when persisting fails after the reserve', async () => {
    const harness = createHarness()
    const { repo, ledger, queue, service } = harness
    repo.createError = new AppError('CONFLICT')

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-post-reserve',
        OTP_INPUT,
        'req-post-reserve',
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

    const reserveCall = ledger.reserveCalls[0]
    if (reserveCall === undefined) throw new Error('Expected a reservation')
    expect(ledger.releaseCalls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        input: {
          messageId: reserveCall.input.messageId,
          amount: 1,
          requestId: 'req-post-reserve',
        },
      },
    ])
    expect(queue.otpJobs).toHaveLength(0)
  })

  it('rejects a send when the tenant has no active route', async () => {
    const harness = createHarness()
    const { channels, ledger, repo, queue, entries, service } = harness
    channels.hasRoute = false

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-no-route',
        OTP_INPUT,
        'req-no-route',
      ),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_CHANNEL', status: 422 })

    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
    expect(queue.otpJobs).toHaveLength(0)
    expect(
      entries.find(
        (entry) => entry.msg === 'dispatch.message.no_active_channel',
      )?.fields,
    ).toMatchObject({ tenant_id: PRINCIPAL.tenantId, purpose: 'otp' })
  })

  it('propagates INSUFFICIENT_CREDITS without persisting a message', async () => {
    const harness = createHarness()
    const { ledger, repo, queue, service } = harness
    ledger.reserveError = new AppError('INSUFFICIENT_CREDITS')

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-no-credit',
        OTP_INPUT,
        'req-no-credit',
      ),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS', status: 402 })

    expect(repo.createCalls).toHaveLength(0)
    expect(queue.otpJobs).toHaveLength(0)
    expect(ledger.releaseCalls).toHaveLength(0)
  })
})

describe('DispatchService validation (unit)', () => {
  it('rejects malformed recipients, codes, TTLs and idempotency keys', async () => {
    const harness = createHarness()
    const { ledger, repo, service } = harness

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-invalid',
        { to: '08123456789', code: OTP_CODE, ttlSeconds: 300 },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-invalid',
        { to: OTP_TO, code: '12ab', ttlSeconds: 300 },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendOtp(
        PRINCIPAL,
        'idem-invalid',
        { to: OTP_TO, code: OTP_CODE, ttlSeconds: 0 },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendOtp(PRINCIPAL, '   ', OTP_INPUT, 'req-invalid'),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendOtp(PRINCIPAL, 'idem-invalid', OTP_INPUT, '   '),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendMessage(
        PRINCIPAL,
        'idem-invalid',
        { to: NOTIF_TO },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    await expect(
      service.sendMessage(
        PRINCIPAL,
        'idem-invalid',
        { to: NOTIF_TO, text: 'one', message: 'two' },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
  })
})

describe('DispatchService email recipients (unit)', () => {
  it('sends an OTP to a normalized email address and stores it hashed, encrypted and masked', async () => {
    const { repo, channels, ledger, queue, entries, service } = createHarness()

    const result = await service.sendOtp(
      PRINCIPAL,
      'idem-email-otp-1',
      { to: EMAIL_TO_INPUT, code: OTP_CODE, ttlSeconds: 300 },
      'req-email-otp-1',
    )

    expect(result).toMatchObject({ status: 202, replayed: false })
    expect(result.body.recipientMasked).toBe(EMAIL_TO_MASKED)
    // Pre-check asks for an email-capable route only.
    expect(channels.calls).toEqual([
      { tenantId: PRINCIPAL.tenantId, purpose: 'otp', channel: 'email' },
    ])
    expect(ledger.reserveCalls).toHaveLength(1)

    const createCall = repo.createCalls[0]
    if (createCall === undefined) throw new Error('Expected a message insert')
    expect(createCall.input.message).toMatchObject({
      purpose: 'otp',
      recipientMasked: EMAIL_TO_MASKED,
      isSensitive: true,
    })
    expect(createCall.input.message.recipientHash).toBe(
      await sha256Hex(EMAIL_TO),
    )
    expect(
      await decryptAesGcm(
        createCall.input.message.recipientEnc,
        TEST_ENCRYPTION_KEY,
        dispatchRecipientAad(PRINCIPAL.tenantId, result.body.id),
      ),
    ).toBe(EMAIL_TO)
    // The idempotency hash is computed over the normalized address.
    expect(createCall.input.idempotency.requestHash).toBe(
      await otpRequestHash({ to: EMAIL_TO, code: OTP_CODE, ttlSeconds: 300 }),
    )
    expect(queue.otpJobs).toHaveLength(1)
    expect(queue.notifJobs).toHaveLength(0)

    // Zero-leak: logs, queue jobs and the 202 body never carry the address.
    const leakSurface = JSON.stringify([entries, queue.otpJobs, result.body])
    for (const secret of [EMAIL_TO, EMAIL_LOCAL_PART, 'Budi.Santoso', OTP_CODE]) {
      expect(leakSurface).not.toContain(secret)
    }
  })

  it('sends a notification to an email address through the notification queue', async () => {
    const { repo, channels, queue, service } = createHarness()

    const result = await service.sendMessage(
      PRINCIPAL,
      'idem-email-notif-1',
      { to: EMAIL_TO, text: NOTIF_TEXT },
      'req-email-notif-1',
    )

    expect(result.status).toBe(202)
    expect(result.body.recipientMasked).toBe(EMAIL_TO_MASKED)
    expect(channels.calls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        purpose: 'notification',
        channel: 'email',
      },
    ])
    expect(repo.createCalls[0]?.input.message).toMatchObject({
      purpose: 'notification',
      isSensitive: false,
      recipientMasked: EMAIL_TO_MASKED,
    })
    expect(queue.notifJobs).toHaveLength(1)
    expect(JSON.stringify(queue.notifJobs)).not.toContain(EMAIL_LOCAL_PART)
  })

  it('replays the same idempotent request when only the email casing or spacing differs', async () => {
    const { ledger, queue, service } = createHarness()

    const first = await service.sendMessage(
      PRINCIPAL,
      'idem-email-case',
      { to: 'Budi.Santoso@Example.co.id', text: NOTIF_TEXT },
      'req-email-case-1',
    )
    const replay = await service.sendMessage(
      PRINCIPAL,
      'idem-email-case',
      { to: ` ${EMAIL_TO} `, text: NOTIF_TEXT },
      'req-email-case-2',
    )

    expect(first.replayed).toBe(false)
    expect(replay.replayed).toBe(true)
    expect(replay.body).toEqual(first.body)
    expect(ledger.reserveCalls).toHaveLength(1)
    expect(queue.notifJobs).toHaveLength(1)
  })

  it('rejects an email with NO_ACTIVE_CHANNEL when no email_webhook route is active', async () => {
    const { channels, ledger, repo, queue, entries, service } = createHarness()
    channels.missingChannels.add('email')

    const rejection = service.sendOtp(
      PRINCIPAL,
      'idem-email-no-route',
      { to: EMAIL_TO, code: OTP_CODE, ttlSeconds: 300 },
      'req-email-no-route',
    )
    await expect(rejection).rejects.toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      status: 422,
    })
    await expect(rejection).rejects.toHaveProperty(
      'detail',
      expect.stringContaining('email_webhook'),
    )

    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
    expect(queue.otpJobs).toHaveLength(0)
    expect(
      entries.find(
        (entry) => entry.msg === 'dispatch.message.no_active_channel',
      )?.fields,
    ).toMatchObject({
      tenant_id: PRINCIPAL.tenantId,
      purpose: 'otp',
      recipient_channel: 'email',
    })
    expect(JSON.stringify(entries)).not.toContain(EMAIL_LOCAL_PART)

    // WhatsApp numbers for the same tenant are unaffected.
    await expect(
      service.sendOtp(PRINCIPAL, 'idem-wa-still-ok', OTP_INPUT, 'req-wa-ok'),
    ).resolves.toMatchObject({ status: 202 })
  })

  it('rejects a WhatsApp number with NO_ACTIVE_CHANNEL when only email routes are active', async () => {
    const { channels, ledger, service } = createHarness()
    channels.missingChannels.add('whatsapp')

    const rejection = service.sendMessage(
      PRINCIPAL,
      'idem-wa-no-route',
      NOTIF_INPUT,
      'req-wa-no-route',
    )
    await expect(rejection).rejects.toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      status: 422,
    })
    await expect(rejection).rejects.toHaveProperty(
      'detail',
      expect.stringContaining('WhatsApp'),
    )
    expect(channels.calls[0]).toMatchObject({ channel: 'whatsapp' })
    expect(ledger.reserveCalls).toHaveLength(0)

    await expect(
      service.sendMessage(
        PRINCIPAL,
        'idem-email-still-ok',
        { to: EMAIL_TO, text: NOTIF_TEXT },
        'req-email-ok',
      ),
    ).resolves.toMatchObject({ status: 202 })
  })

  it('rejects malformed email recipients with VALIDATION before any billable work', async () => {
    const { channels, ledger, repo, service } = createHarness()

    for (const to of INVALID_EMAIL_RECIPIENTS) {
      await expect(
        service.sendOtp(
          PRINCIPAL,
          'idem-invalid-email',
          { to, code: OTP_CODE, ttlSeconds: 300 },
          'req-invalid-email',
        ),
        to,
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
      await expect(
        service.sendMessage(
          PRINCIPAL,
          'idem-invalid-email',
          { to, text: NOTIF_TEXT },
          'req-invalid-email',
        ),
        to,
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
    }

    expect(channels.calls).toHaveLength(0)
    expect(ledger.reserveCalls).toHaveLength(0)
    expect(repo.createCalls).toHaveLength(0)
  })
})

describe('maskRecipient (unit)', () => {
  it.each([
    ['abcdef@domain.com', 'ab***@domain.com'],
    ['abcd@domain.com', 'ab***@domain.com'],
    ['abc@domain.com', 'a***@domain.com'],
    ['ab@domain.com', 'a***@domain.com'],
    ['a@domain.com', '***@domain.com'],
    [EMAIL_TO_INPUT, EMAIL_TO_MASKED],
    [OTP_TO, '+62812****789'],
    [NOTIF_TO, '+62898****321'],
  ])('masks %j as %j', (input, expected) => {
    expect(maskRecipient(input)).toBe(expected)
  })

  it('uses a fixed-width mask so the local-part length never leaks', () => {
    expect(maskRecipient(`ab${'c'.repeat(60)}@x.io`)).toBe('ab***@x.io')
    expect(maskRecipient('abcd@x.io')).toBe('ab***@x.io')
    expect(maskRecipient(EMAIL_TO)).not.toContain(EMAIL_LOCAL_PART)
  })
})

describe('recipientDeliveryChannel (unit)', () => {
  it('classifies WhatsApp numbers and email addresses, and nothing else', () => {
    expect(recipientDeliveryChannel(OTP_TO)).toBe('whatsapp')
    expect(recipientDeliveryChannel(EMAIL_TO)).toBe('email')

    for (const value of [
      '',
      'not-a-recipient',
      '08123456789',
      '+14155550100',
      '+62812345',
      ...INVALID_EMAIL_RECIPIENTS,
    ]) {
      expect(recipientDeliveryChannel(value), value).toBeNull()
    }
  })
})

describe('send request schemas: recipient (unit)', () => {
  it('lowercases and trims email recipients and keeps WhatsApp numbers', () => {
    expect(
      sendOtpRequestSchema.parse({ to: EMAIL_TO_INPUT, code: OTP_CODE }),
    ).toEqual({ to: EMAIL_TO, code: OTP_CODE, ttlSeconds: 300 })
    expect(
      sendMessageRequestSchema.parse({ to: ` ${NOTIF_TO} `, text: NOTIF_TEXT }),
    ).toEqual({ to: NOTIF_TO, text: NOTIF_TEXT })
    expect(
      sendMessageRequestSchema.parse({ to: EMAIL_TO_INPUT, text: NOTIF_TEXT }),
    ).toEqual({ to: EMAIL_TO, text: NOTIF_TEXT })
  })

  it(`accepts an email of exactly ${MAX_EMAIL_RECIPIENT_LENGTH} characters and rejects one longer`, () => {
    const maxLength = `${'a'.repeat(MAX_EMAIL_RECIPIENT_LENGTH - 12)}@example.com`
    expect(maxLength).toHaveLength(MAX_EMAIL_RECIPIENT_LENGTH)

    expect(
      sendOtpRequestSchema.safeParse({ to: maxLength, code: OTP_CODE }).success,
    ).toBe(true)
    expect(
      sendOtpRequestSchema.safeParse({ to: `a${maxLength}`, code: OTP_CODE })
        .success,
    ).toBe(false)
  })

  it('reports one `to` issue with an actionable message for malformed recipients', () => {
    for (const to of [
      ...INVALID_EMAIL_RECIPIENTS,
      '08123456789',
      '+14155550100',
      42,
      null,
    ]) {
      const result = sendOtpRequestSchema.safeParse({ to, code: OTP_CODE })
      expect(result.success, String(to)).toBe(false)
      if (result.success) continue

      expect(result.error.issues).toEqual([
        expect.objectContaining({
          path: ['to'],
          code: 'invalid_union',
          message: expect.stringContaining('email address'),
        }),
      ])
    }
  })
})

describe('DispatchService getMessage (unit)', () => {
  it('returns a tenant-owned message with its attempts', async () => {
    const harness = createHarness()
    const { repo, service } = harness
    const message = storedMessage()
    const attempt = storedAttempt()
    repo.messages.set(message.id, message)
    repo.attempts.set(message.id, [attempt])

    await expect(
      service.getMessage(PRINCIPAL, ` ${message.id} `),
    ).resolves.toEqual({ message, attempts: [attempt] })
  })

  it('reports a missing or foreign message as NOT_FOUND', async () => {
    const harness = createHarness()
    const { repo, service } = harness
    repo.messages.set(
      'msg-foreign',
      storedMessage({ id: 'msg-foreign', tenantId: 'ten_other' }),
    )

    await expect(
      service.getMessage(PRINCIPAL, 'msg-foreign'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
    await expect(
      service.getMessage(PRINCIPAL, 'msg-unknown'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
  })
})

describe('DispatchService provider callback ports (unit)', () => {
  it('rejects an empty provider message id before touching the repository', async () => {
    const { repo, service } = createHarness()

    for (const invalid of ['', '   ']) {
      await expect(
        service.findByProviderMessageId(invalid),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
    }
    expect(repo.providerLookupCalls).toHaveLength(0)
  })

  it('delegates provider id lookups and propagates ambiguity as CONFLICT', async () => {
    const { repo, service } = createHarness()
    const message = storedMessage({
      id: 'msg-provider-1',
      status: 'SENT',
      providerMessageId: 'prov-unit-1',
    })
    repo.messages.set(message.id, message)

    await expect(
      service.findByProviderMessageId('prov-unit-1'),
    ).resolves.toEqual(message)
    await expect(
      service.findByProviderMessageId('prov-unknown'),
    ).resolves.toBeNull()

    repo.messages.set(
      'msg-provider-dup',
      storedMessage({
        id: 'msg-provider-dup',
        tenantId: 'ten_other',
        status: 'SENT',
        providerMessageId: 'prov-unit-1',
      }),
    )
    await expect(
      service.findByProviderMessageId('prov-unit-1'),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })
  })

  it('applies SENT -> FAILED and logs callback_applied without PII', async () => {
    const { repo, entries, service } = createHarness()
    const message = storedMessage({
      id: 'msg-callback-1',
      status: 'SENT',
      providerMessageId: 'prov-callback-1',
    })
    repo.messages.set(message.id, message)

    const updated = await service.applyDeliveryCallback(
      PRINCIPAL.tenantId,
      message.id,
      'FAILED',
      'PROVIDER_REJECTED',
    )

    expect(updated).toMatchObject({
      id: message.id,
      status: 'FAILED',
      failureCode: 'PROVIDER_REJECTED',
      providerMessageId: 'prov-callback-1',
    })
    expect(repo.callbackCalls).toEqual([
      {
        tenantId: PRINCIPAL.tenantId,
        messageId: message.id,
        status: 'FAILED',
        failureCode: 'PROVIDER_REJECTED',
      },
    ])

    const applied = entries.find(
      (entry) => entry.msg === 'dispatch.message.callback_applied',
    )
    expect(applied?.level).toBe('info')
    expect(applied?.fields).toEqual({
      tenant_id: PRINCIPAL.tenantId,
      message_id: message.id,
      status: 'FAILED',
      failure_code: 'PROVIDER_REJECTED',
    })

    const serialized = JSON.stringify(entries)
    expect(serialized).not.toContain(OTP_TO)
    expect(serialized).not.toContain(message.recipientMasked)
  })

  it.each(['QUEUED', 'PROCESSING', 'DELIVERED', 'FAILED'] as const)(
    'ignores a callback for a %s message',
    async (status) => {
      const { repo, entries, service } = createHarness()
      const message = storedMessage({ id: `msg-callback-${status}`, status })
      repo.messages.set(message.id, message)

      await expect(
        service.applyDeliveryCallback(
          PRINCIPAL.tenantId,
          message.id,
          'DELIVERED',
        ),
      ).resolves.toBeNull()

      expect(repo.messages.get(message.id)?.status).toBe(status)
      expect(
        entries.some((entry) => entry.msg === 'dispatch.message.callback_applied'),
      ).toBe(false)
      expect(
        entries.find((entry) => entry.msg === 'dispatch.message.callback_ignored')
          ?.fields,
      ).toMatchObject({ message_id: message.id, target_status: 'DELIVERED' })
    },
  )
})

describe('decryptDispatchMessage (unit)', () => {
  const MESSAGE_ID = 'msg-decrypt-unit'
  const PAYLOAD = JSON.stringify({ code: OTP_CODE, ttlSeconds: 300 })

  async function envelope(): Promise<{
    recipientEnc: string
    payloadEnc: string
  }> {
    return {
      recipientEnc: await encryptAesGcm(
        OTP_TO,
        TEST_ENCRYPTION_KEY,
        dispatchRecipientAad(PRINCIPAL.tenantId, MESSAGE_ID),
      ),
      payloadEnc: await encryptAesGcm(
        PAYLOAD,
        TEST_ENCRYPTION_KEY,
        dispatchPayloadAad(PRINCIPAL.tenantId, MESSAGE_ID),
      ),
    }
  }

  it('decrypts only the matching tenant/message pair', async () => {
    const ciphertexts = await envelope()

    await expect(
      decryptDispatchMessage({
        tenantId: PRINCIPAL.tenantId,
        messageId: MESSAGE_ID,
        ...ciphertexts,
        encryptionKeyBase64: TEST_ENCRYPTION_KEY,
      }),
    ).resolves.toEqual({ recipient: OTP_TO, payload: PAYLOAD })

    for (const wrongAad of [
      { tenantId: 'ten_other', messageId: MESSAGE_ID },
      { tenantId: PRINCIPAL.tenantId, messageId: 'msg-other' },
    ]) {
      await expect(
        decryptDispatchMessage({
          ...wrongAad,
          ...ciphertexts,
          encryptionKeyBase64: TEST_ENCRYPTION_KEY,
        }),
      ).rejects.toMatchObject({
        code: 'INTERNAL',
        status: 500,
        message: 'Message payload could not be decrypted',
      })
    }

    // Swapping the two ciphertexts also fails authentication.
    await expect(
      decryptDispatchMessage({
        tenantId: PRINCIPAL.tenantId,
        messageId: MESSAGE_ID,
        recipientEnc: ciphertexts.payloadEnc,
        payloadEnc: ciphertexts.recipientEnc,
        encryptionKeyBase64: TEST_ENCRYPTION_KEY,
      }),
    ).rejects.toMatchObject({
      code: 'INTERNAL',
      status: 500,
      message: 'Message payload could not be decrypted',
    })
  })
})

describe('renderDispatchText (unit)', () => {
  it('renders a deterministic Indonesian OTP message with TTL in minutes', () => {
    expect(
      renderDispatchText(
        'otp',
        JSON.stringify({ code: OTP_CODE, ttlSeconds: 300 }),
      ),
    ).toBe(
      `Kode OTP Anda adalah ${OTP_CODE}. Berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
    )

    // Ceil to a minimum of one minute: 61 seconds -> 2, 1 second -> 1.
    expect(
      renderDispatchText(
        'otp',
        JSON.stringify({ code: OTP_CODE, ttlSeconds: 61 }),
      ),
    ).toContain('Berlaku selama 2 menit.')
    expect(
      renderDispatchText(
        'otp',
        JSON.stringify({ code: OTP_CODE, ttlSeconds: 1 }),
      ),
    ).toContain('Berlaku selama 1 menit.')
  })

  it('returns the stored notification text unchanged', () => {
    expect(
      renderDispatchText(
        'notification',
        JSON.stringify({ text: NOTIF_TEXT }),
      ),
    ).toBe(NOTIF_TEXT)
  })

  it('fails closed with INTERNAL for malformed payloads', () => {
    const malformed: ReadonlyArray<{
      readonly purpose: 'otp' | 'notification'
      readonly payload: string
    }> = [
      { purpose: 'otp', payload: '{' },
      { purpose: 'otp', payload: 'null' },
      { purpose: 'otp', payload: '[]' },
      { purpose: 'otp', payload: '{}' },
      { purpose: 'otp', payload: '{"code":"123456"}' },
      { purpose: 'otp', payload: '{"code":123456,"ttlSeconds":300}' },
      { purpose: 'notification', payload: '{}' },
      { purpose: 'notification', payload: '{"text":42}' },
    ]

    for (const { purpose, payload } of malformed) {
      let error: unknown
      try {
        renderDispatchText(purpose, payload)
      } catch (thrown) {
        error = thrown
      }

      expect(isAppError(error)).toBe(true)
      expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
    }
  })
})

// ---------------------------------------------------------------------------
// Part B: HTTP contract + real local D1 (vitest-pool-workers)
// ---------------------------------------------------------------------------

const TENANT_A = 'aaaaaaaa-3333-4333-8333-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-4444-4444-8444-bbbbbbbbbbbb'

const KEY_A = `klr_live_${'f'.repeat(64)}`
const KEY_A_READ_ONLY = `klr_live_${'g'.repeat(64)}`
const KEY_A_SEND_ONLY = `klr_live_${'h'.repeat(64)}`
const KEY_B = `klr_live_${'i'.repeat(64)}`
const KEY_REVOKED = `klr_live_${'j'.repeat(64)}`

const KEY_ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const KEY_ID_A_READ_ONLY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const KEY_ID_A_SEND_ONLY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const KEY_ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const KEY_ID_REVOKED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'

const SENDER_A = 'sender-a'
const SENDER_A_EMAIL = 'sender-a-email'
const SENDER_B_EMAIL = 'sender-b-email'
const SENDER_SECRET = 'sender-secret-token-never-log'
const ROUTE_A_OTP = 'route-a-otp'
const ROUTE_A_NOTIF = 'route-a-notif'

const OTP_BODY = { to: OTP_TO, code: OTP_CODE }
const NOTIF_BODY = { to: NOTIF_TO, text: NOTIF_TEXT }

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

interface MessageRow {
  id: string
  tenant_id: string
  purpose: string
  recipient_hash: string
  recipient_masked: string
  recipient_enc: string | null
  payload_enc: string | null
  is_sensitive: number
  status: string
  provider_message_id: string | null
  active_sender_id: string | null
  cost_credits: number
  failure_code: string | null
  created_at: string
  updated_at: string
}

interface IdempotencyRow {
  tenant_id: string
  idem_key: string
  request_hash: string
  response_status: number
  response_body_json: string
  expires_at_ms: number
  created_at: string
}

interface WalletRow {
  available_credits: number
  reserved_credits: number
}

interface LedgerEntryRow {
  entry_type: string
  amount: number
  request_id: string
  message_id: string | null
}

interface MessageAcceptedBody {
  id: string
  status: string
  recipientMasked: string
  createdAt: string
}

interface DeliveryAttemptBody {
  id: string
  attemptNo: number
  senderId: string
  providerType: string
  status: string
  latencyMs: number
  errorSummary: string | null
  createdAt: string
}

interface MessageStatusBody {
  id: string
  purpose: string
  status: string
  recipientMasked: string
  providerMessageId: string | null
  costCredits: number
  failureCode: string | null
  createdAt: string
  updatedAt: string
  attempts: DeliveryAttemptBody[]
}

interface QueueControl {
  otpJobs: OtpQueueJob[]
  notifJobs: NotifQueueJob[]
  failOtp: boolean
  failNotif: boolean
}

const queueControl: QueueControl = {
  otpJobs: [],
  notifJobs: [],
  failOtp: false,
  failNotif: false,
}

const testQueuePublisher: QueuePublisher = {
  async enqueueOtp(job: OtpQueueJob): Promise<void> {
    if (queueControl.failOtp) throw new Error('otp queue unavailable')
    queueControl.otpJobs.push(job)
  },
  async enqueueNotif(job: NotifQueueJob): Promise<void> {
    if (queueControl.failNotif) {
      throw new Error('notification queue unavailable')
    }
    queueControl.notifJobs.push(job)
  },
}

function senderAad(tenantId: string, senderId: string): string {
  return `channels:sender:${tenantId}:${senderId}`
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
    testQueuePublisher,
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
  .route('/v1', dispatchRoutes)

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

function postInit(
  apiKey: string | null,
  body: unknown,
  idempotencyKey: string | null = 'idem-http-default',
): RequestInit {
  const headers = new Headers({
    'content-type': 'application/json',
    traceparent: TRACEPARENT,
  })
  if (apiKey !== null) headers.set('X-Api-Key', apiKey)
  if (idempotencyKey !== null) {
    headers.set('Idempotency-Key', idempotencyKey)
  }

  return { method: 'POST', headers, body: JSON.stringify(body) }
}

function getInit(apiKey: string | null): RequestInit {
  const headers = new Headers()
  if (apiKey !== null) headers.set('X-Api-Key', apiKey)
  return { method: 'GET', headers }
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function seedTenant(
  id: string,
  status: 'active' | 'suspended' = 'active',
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
      'Seeded dispatch key',
      input.key.slice(0, 17),
      await sha256Hex(input.key),
      JSON.stringify(input.permissions),
      input.revokedAt ?? null,
      ISO_NOW,
    )
    .run()
}

async function seedWalletRow(
  tenantId: string,
  availableCredits: number,
  reservedCredits = 0,
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tenant_wallets (tenant_id, available_credits, reserved_credits, updated_at) VALUES (?, ?, ?, ?)',
  )
    .bind(tenantId, availableCredits, reservedCredits, ISO_NOW)
    .run()
}

async function seedSender(input: {
  id: string
  tenantId: string
  credentials?: unknown
  providerType?: 'mock_wa' | 'email_webhook' | 'resend'
  senderIdentifier?: string
}): Promise<void> {
  const credentialsEnc = await encryptAesGcm(
    JSON.stringify(input.credentials ?? { simulate: 'success' }),
    env.OTP_ENC_KEY,
    senderAad(input.tenantId, input.id),
  )

  await env.DB.prepare(
    'INSERT INTO senders (id, tenant_id, name, provider_type, sender_identifier, credentials_enc, base_delay_ms, jitter_ms, daily_cap, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      `Sender ${input.id}`,
      input.providerType ?? 'mock_wa',
      input.senderIdentifier ?? '+628111111111',
      credentialsEnc,
      3000,
      4000,
      100,
      'active',
      ISO_NOW,
    )
    .run()
}

async function seedRoute(input: {
  id: string
  tenantId: string
  purpose: 'otp' | 'notification'
  priority: number
  senderId: string
  enabled?: boolean
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO channel_routes (id, tenant_id, purpose, priority, sender_id, enabled) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.purpose,
      input.priority,
      input.senderId,
      input.enabled === false ? 0 : 1,
    )
    .run()
}

async function selectMessage(id: string): Promise<MessageRow | null> {
  return env.DB.prepare(
    'SELECT id, tenant_id, purpose, recipient_hash, recipient_masked, recipient_enc, payload_enc, is_sensitive, status, provider_message_id, active_sender_id, cost_credits, failure_code, created_at, updated_at FROM messages WHERE id = ?',
  )
    .bind(id)
    .first<MessageRow>()
}

async function selectWallet(tenantId: string): Promise<WalletRow | null> {
  return env.DB.prepare(
    'SELECT available_credits, reserved_credits FROM tenant_wallets WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<WalletRow>()
}

async function selectIdempotency(
  tenantId: string,
  key: string,
): Promise<IdempotencyRow | null> {
  return env.DB.prepare(
    'SELECT tenant_id, idem_key, request_hash, response_status, response_body_json, expires_at_ms, created_at FROM idempotency_keys WHERE tenant_id = ? AND idem_key = ?',
  )
    .bind(tenantId, key)
    .first<IdempotencyRow>()
}

async function countMessages(tenantId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM messages WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

async function countIdempotencyKeys(tenantId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM idempotency_keys WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

async function listLedgerEntries(
  tenantId: string,
  messageId: string,
): Promise<LedgerEntryRow[]> {
  const result = await env.DB.prepare(
    'SELECT entry_type, amount, request_id, message_id FROM ledger_entries WHERE tenant_id = ? AND message_id = ? ORDER BY created_at ASC, id ASC',
  )
    .bind(tenantId, messageId)
    .all<LedgerEntryRow>()
  return result.results
}

async function countAttempts(messageId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM delivery_attempts WHERE message_id = ?',
  )
    .bind(messageId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

async function seedAttempt(input: {
  id: string
  tenantId: string
  messageId: string
  attemptNo: number
  status?: string
  latencyMs?: number
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO delivery_attempts (id, tenant_id, message_id, attempt_no, sender_id, provider_type, status, latency_ms, error_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.messageId,
      input.attemptNo,
      SENDER_A,
      'mock_wa',
      input.status ?? 'SUCCESS',
      input.latencyMs ?? 42,
      null,
      ISO_NOW,
    )
    .run()
}

describe('Dispatch HTTP & D1 integration', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  })

  beforeEach(async () => {
    queueControl.otpJobs.length = 0
    queueControl.notifJobs.length = 0
    queueControl.failOtp = false
    queueControl.failNotif = false

    await seedTenant(TENANT_A)
    await seedTenant(TENANT_B)

    await seedApiKey({
      id: KEY_ID_A,
      tenantId: TENANT_A,
      key: KEY_A,
      permissions: ['message:send', 'message:read'],
    })
    await seedApiKey({
      id: KEY_ID_A_READ_ONLY,
      tenantId: TENANT_A,
      key: KEY_A_READ_ONLY,
      permissions: ['message:read'],
    })
    await seedApiKey({
      id: KEY_ID_A_SEND_ONLY,
      tenantId: TENANT_A,
      key: KEY_A_SEND_ONLY,
      permissions: ['message:send'],
    })
    await seedApiKey({
      id: KEY_ID_B,
      tenantId: TENANT_B,
      key: KEY_B,
      permissions: ['message:send', 'message:read'],
    })
    await seedApiKey({
      id: KEY_ID_REVOKED,
      tenantId: TENANT_A,
      key: KEY_REVOKED,
      permissions: ['message:send', 'message:read'],
      revokedAt: ISO_NOW,
    })

    await seedWalletRow(TENANT_A, 5)
    await seedWalletRow(TENANT_B, 5)

    await seedSender({
      id: SENDER_A,
      tenantId: TENANT_A,
      credentials: { simulate: 'success', token: SENDER_SECRET },
    })
    await seedRoute({
      id: ROUTE_A_OTP,
      tenantId: TENANT_A,
      purpose: 'otp',
      priority: 1,
      senderId: SENDER_A,
    })
    await seedRoute({
      id: ROUTE_A_NOTIF,
      tenantId: TENANT_A,
      purpose: 'notification',
      priority: 1,
      senderId: SENDER_A,
    })
  })

  it('accepts an OTP, reserves one credit and stores only ciphertext', async () => {
    const consoleDebug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {})

    const response = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-otp-1'),
      env,
    )

    expect(response.status).toBe(202)
    expect(response.headers.get('Idempotency-Replayed')).toBeNull()
    const body = await readJson<MessageAcceptedBody>(response)
    expect(body).toMatchObject({
      status: 'QUEUED',
      recipientMasked: '+62812****789',
    })
    expect(body.id).toMatch(UUID_PATTERN)
    expect(body.createdAt).toMatch(ISO_TIMESTAMP_PATTERN)
    const responseText = JSON.stringify(body)
    expect(responseText).not.toContain(OTP_TO)
    expect(responseText).not.toContain(OTP_CODE)
    expect(responseText).not.toContain(KEY_A)
    expect(responseText).not.toContain(SENDER_SECRET)

    const requestId = response.headers.get('x-request-id')
    expect(requestId).not.toBeNull()

    const row = await selectMessage(body.id)
    if (row === null) throw new Error('Expected a persisted message')
    expect(row).toMatchObject({
      tenant_id: TENANT_A,
      purpose: 'otp',
      recipient_hash: await sha256Hex(OTP_TO),
      recipient_masked: '+62812****789',
      is_sensitive: 1,
      status: 'QUEUED',
      provider_message_id: null,
      active_sender_id: null,
      cost_credits: 1,
      failure_code: null,
    })
    expect(row.recipient_enc).not.toBeNull()
    expect(row.payload_enc).not.toBeNull()
    expect(row.recipient_enc).not.toContain(OTP_TO)
    expect(row.payload_enc).not.toContain(OTP_CODE)

    const recipientEnc = row.recipient_enc ?? ''
    const payloadEnc = row.payload_enc ?? ''
    expect(
      await decryptAesGcm(
        recipientEnc,
        env.OTP_ENC_KEY,
        dispatchRecipientAad(TENANT_A, body.id),
      ),
    ).toBe(OTP_TO)
    expect(
      await decryptAesGcm(
        payloadEnc,
        env.OTP_ENC_KEY,
        dispatchPayloadAad(TENANT_A, body.id),
      ),
    ).toBe(JSON.stringify({ code: OTP_CODE, ttlSeconds: 300 }))
    await expect(
      decryptAesGcm(
        recipientEnc,
        env.OTP_ENC_KEY,
        dispatchRecipientAad(TENANT_B, body.id),
      ),
    ).rejects.toThrow()

    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
    expect(await listLedgerEntries(TENANT_A, body.id)).toEqual([
      {
        entry_type: 'RESERVE',
        amount: 1,
        request_id: requestId,
        message_id: body.id,
      },
    ])

    const idempotency = await selectIdempotency(
      TENANT_A,
      'idem-http-otp-1',
    )
    expect(idempotency).toMatchObject({
      tenant_id: TENANT_A,
      idem_key: 'idem-http-otp-1',
      request_hash: await otpRequestHash({
        to: OTP_TO,
        code: OTP_CODE,
        ttlSeconds: 300,
      }),
      response_status: 202,
    })
    expect(JSON.parse(idempotency?.response_body_json ?? 'null')).toEqual(body)
    expect(idempotency?.expires_at_ms ?? 0).toBeGreaterThan(Date.now())

    expect(queueControl.otpJobs).toEqual([
      {
        tenantId: TENANT_A,
        messageId: body.id,
        purpose: 'otp',
        routeIndex: 0,
        requestId,
        traceparent: TRACEPARENT,
      },
    ])
    expect(queueControl.notifJobs).toHaveLength(0)
    expect(JSON.stringify(queueControl.otpJobs)).not.toContain(OTP_TO)
    expect(JSON.stringify(queueControl.otpJobs)).not.toContain(OTP_CODE)

    const logOutput = [
      ...consoleDebug.mock.calls,
      ...consoleInfo.mock.calls,
      ...consoleWarn.mock.calls,
      ...consoleError.mock.calls,
    ]
      .map((args) => JSON.stringify(args))
      .join('\n')
    expect(logOutput).not.toContain(OTP_TO)
    expect(logOutput).not.toContain(OTP_CODE)
    expect(logOutput).not.toContain(recipientEnc)
    expect(logOutput).not.toContain(payloadEnc)
    expect(logOutput).not.toContain(KEY_A)
    expect(logOutput).not.toContain(SENDER_SECRET)
  })

  it('accepts a notification and enqueues a non-sensitive payload', async () => {
    const response = await testApp.request(
      '/v1/messages/send',
      postInit(KEY_A, NOTIF_BODY, 'idem-http-notif-1'),
      env,
    )

    expect(response.status).toBe(202)
    const body = await readJson<MessageAcceptedBody>(response)
    expect(body.recipientMasked).toBe('+62898****321')

    const row = await selectMessage(body.id)
    if (row === null) throw new Error('Expected a persisted message')
    expect(row).toMatchObject({
      tenant_id: TENANT_A,
      purpose: 'notification',
      is_sensitive: 0,
      status: 'QUEUED',
      cost_credits: 1,
    })
    expect(row.payload_enc).not.toBeNull()
    expect(
      await decryptAesGcm(
        row.payload_enc ?? '',
        env.OTP_ENC_KEY,
        dispatchPayloadAad(TENANT_A, body.id),
      ),
    ).toBe(JSON.stringify({ text: NOTIF_TEXT }))

    expect(queueControl.notifJobs).toHaveLength(1)
    expect(queueControl.otpJobs).toHaveLength(0)
    expect(queueControl.notifJobs[0]).toMatchObject({
      tenantId: TENANT_A,
      messageId: body.id,
      purpose: 'notification',
      routeIndex: 0,
    })
    expect(JSON.stringify(queueControl.notifJobs)).not.toContain(NOTIF_TO)
    expect(JSON.stringify(queueControl.notifJobs)).not.toContain(NOTIF_TEXT)
  })

  it('replays the stored 202 for the same key and payload', async () => {
    const first = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-replay'),
      env,
    )
    expect(first.status).toBe(202)
    const firstBody = await readJson<MessageAcceptedBody>(first)
    expect(first.headers.get('Idempotency-Replayed')).toBeNull()

    const second = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-replay'),
      env,
    )
    expect(second.status).toBe(202)
    expect(second.headers.get('Idempotency-Replayed')).toBe('true')
    expect(await readJson<MessageAcceptedBody>(second)).toEqual(firstBody)

    expect(await countMessages(TENANT_A)).toBe(1)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(1)
    expect(queueControl.otpJobs).toHaveLength(1)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('rejects the same key with a different payload', async () => {
    const first = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-conflict'),
      env,
    )
    expect(first.status).toBe(202)

    const second = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: OTP_TO, code: '654321' },
        'idem-http-conflict',
      ),
      env,
    )
    expect(second.status).toBe(409)
    const problem = await readJson<ProblemBody>(second)
    expect(problem).toMatchObject({ code: 'CONFLICT', status: 409 })

    expect(await countMessages(TENANT_A)).toBe(1)
    expect(queueControl.otpJobs).toHaveLength(1)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('treats the same key on the other send endpoint as a conflict', async () => {
    const first = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-cross'),
      env,
    )
    expect(first.status).toBe(202)

    const second = await testApp.request(
      '/v1/messages/send',
      postInit(KEY_A, NOTIF_BODY, 'idem-http-cross'),
      env,
    )
    expect(second.status).toBe(409)
    const problem = await readJson<ProblemBody>(second)
    expect(problem).toMatchObject({ code: 'CONFLICT', status: 409 })

    expect(await countMessages(TENANT_A)).toBe(1)
    expect(queueControl.notifJobs).toHaveLength(0)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('replaces an expired idempotency key instead of replaying it', async () => {
    const expiredBody: MessageAcceptedBody = {
      id: 'msg-expired-stale',
      status: 'QUEUED',
      recipientMasked: '+62812****789',
      createdAt: ISO_NOW,
    }
    await env.DB.prepare(
      'INSERT INTO idempotency_keys (tenant_id, idem_key, request_hash, response_status, response_body_json, expires_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        TENANT_A,
        'idem-http-expired',
        'c'.repeat(64),
        202,
        JSON.stringify(expiredBody),
        Date.now() - 60_000,
        ISO_NOW,
      )
      .run()

    const response = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-expired'),
      env,
    )
    expect(response.status).toBe(202)
    expect(response.headers.get('Idempotency-Replayed')).toBeNull()
    const body = await readJson<MessageAcceptedBody>(response)
    expect(body.id).not.toBe(expiredBody.id)

    const row = await selectIdempotency(TENANT_A, 'idem-http-expired')
    expect(row).not.toBeNull()
    expect(row?.request_hash).toBe(
      await otpRequestHash({
        to: OTP_TO,
        code: OTP_CODE,
        ttlSeconds: 300,
      }),
    )
    expect(row?.expires_at_ms ?? 0).toBeGreaterThan(Date.now())
    expect(await countMessages(TENANT_A)).toBe(1)
    expect(queueControl.otpJobs).toHaveLength(1)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('refunds, scrubs and drops the key when enqueueing fails', async () => {
    queueControl.failOtp = true

    const failed = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-enqueue'),
      env,
    )
    expect(failed.status).toBe(500)
    const problem = await readJson<ProblemBody>(failed)
    expect(problem).toMatchObject({ code: 'INTERNAL', status: 500 })

    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
    expect(await countMessages(TENANT_A)).toBe(1)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(0)

    const failedRow = await env.DB.prepare(
      'SELECT id, status, failure_code, is_sensitive, recipient_enc, payload_enc FROM messages WHERE tenant_id = ?',
    )
      .bind(TENANT_A)
      .first<{
        id: string
        status: string
        failure_code: string | null
        is_sensitive: number
        recipient_enc: string | null
        payload_enc: string | null
      }>()
    if (failedRow === null) throw new Error('Expected the failed message row')
    expect(failedRow).toMatchObject({
      status: 'FAILED',
      failure_code: 'ENQUEUE_FAILED',
      is_sensitive: 1,
      recipient_enc: null,
      payload_enc: null,
    })
    expect(await countAttempts(failedRow.id)).toBe(0)
    expect(await listLedgerEntries(TENANT_A, failedRow.id)).toEqual([
      {
        entry_type: 'RESERVE',
        amount: 1,
        request_id: expect.any(String),
        message_id: failedRow.id,
      },
      {
        entry_type: 'RELEASE',
        amount: 1,
        request_id: expect.any(String),
        message_id: failedRow.id,
      },
    ])
    const failedEntries = await listLedgerEntries(TENANT_A, failedRow.id)
    expect(failedEntries[0]?.request_id).toBe(failedEntries[1]?.request_id)
    expect(failedEntries[0]?.request_id).not.toBe('')

    // The deleted idempotency key means the retry is not a false replay.
    queueControl.failOtp = false
    const retried = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-enqueue'),
      env,
    )
    expect(retried.status).toBe(202)
    expect(retried.headers.get('Idempotency-Replayed')).toBeNull()
    const retriedBody = await readJson<MessageAcceptedBody>(retried)
    expect(retriedBody.id).not.toBe(failedRow.id)
    expect(await countMessages(TENANT_A)).toBe(2)
    expect(queueControl.otpJobs).toHaveLength(1)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('rejects a send when no active route exists', async () => {
    const response = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_B, OTP_BODY, 'idem-http-no-route'),
      env,
    )

    expect(response.status).toBe(422)
    const problem = await readJson<ProblemBody>(response)
    expect(problem).toMatchObject({ code: 'NO_ACTIVE_CHANNEL', status: 422 })

    expect(await selectWallet(TENANT_B)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
    expect(await countMessages(TENANT_B)).toBe(0)
    expect(await countIdempotencyKeys(TENANT_B)).toBe(0)
    expect(queueControl.otpJobs).toHaveLength(0)
  })

  it('rejects a send when credits are insufficient', async () => {
    await env.DB.prepare(
      'UPDATE tenant_wallets SET available_credits = 0 WHERE tenant_id = ?',
    )
      .bind(TENANT_A)
      .run()

    const response = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-no-credit'),
      env,
    )

    expect(response.status).toBe(402)
    const problem = await readJson<ProblemBody>(response)
    expect(problem).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      status: 402,
    })

    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 0,
      reserved_credits: 0,
    })
    expect(await countMessages(TENANT_A)).toBe(0)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(0)
    expect(queueControl.otpJobs).toHaveLength(0)
  })

  it('validates recipient, payload and idempotency header', async () => {
    const invalidPhone = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: '08123456789', code: OTP_CODE },
        'idem-http-invalid-phone',
      ),
      env,
    )
    expect(invalidPhone.status).toBe(422)
    expect(await readJson<ProblemBody>(invalidPhone)).toMatchObject({
      code: 'VALIDATION',
      status: 422,
    })

    const invalidTtl = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: OTP_TO, code: OTP_CODE, ttlSeconds: 301 },
        'idem-http-invalid-ttl',
      ),
      env,
    )
    expect(invalidTtl.status).toBe(422)

    const unknownField = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: OTP_TO, code: OTP_CODE, extra: true },
        'idem-http-unknown-field',
      ),
      env,
    )
    expect(unknownField.status).toBe(422)

    const missingKey = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, null),
      env,
    )
    expect(missingKey.status).toBe(422)

    const missingText = await testApp.request(
      '/v1/messages/send',
      postInit(KEY_A, { to: NOTIF_TO }, 'idem-http-missing-text'),
      env,
    )
    expect(missingText.status).toBe(422)

    expect(await countMessages(TENANT_A)).toBe(0)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(0)
    expect(queueControl.otpJobs).toHaveLength(0)
    expect(queueControl.notifJobs).toHaveLength(0)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
  })

  it('accepts OTP and notification sends to an email address through an email_webhook route', async () => {
    const consoleSpies = (['debug', 'info', 'warn', 'error'] as const).map(
      (level) => vi.spyOn(console, level).mockImplementation(() => {}),
    )

    await seedSender({
      id: SENDER_A_EMAIL,
      tenantId: TENANT_A,
      providerType: 'email_webhook',
      senderIdentifier: 'otp@hooks.example.com',
      credentials: {
        url: 'https://hooks.example.com/email',
        bearerToken: SENDER_SECRET,
      },
    })
    await seedRoute({
      id: 'route-a-otp-email',
      tenantId: TENANT_A,
      purpose: 'otp',
      priority: 2,
      senderId: SENDER_A_EMAIL,
    })
    await seedRoute({
      id: 'route-a-notif-email',
      tenantId: TENANT_A,
      purpose: 'notification',
      priority: 2,
      senderId: SENDER_A_EMAIL,
    })

    const otp = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: EMAIL_TO_INPUT, code: OTP_CODE },
        'idem-http-email-otp',
      ),
      env,
    )
    expect(otp.status).toBe(202)
    const otpBody = await readJson<MessageAcceptedBody>(otp)
    expect(otpBody).toMatchObject({
      status: 'QUEUED',
      recipientMasked: EMAIL_TO_MASKED,
    })

    const row = await selectMessage(otpBody.id)
    if (row === null) throw new Error('Expected a persisted message')
    expect(row).toMatchObject({
      tenant_id: TENANT_A,
      purpose: 'otp',
      recipient_hash: await sha256Hex(EMAIL_TO),
      recipient_masked: EMAIL_TO_MASKED,
      is_sensitive: 1,
      status: 'QUEUED',
    })
    expect(row.recipient_enc).not.toContain(EMAIL_LOCAL_PART)
    expect(
      await decryptAesGcm(
        row.recipient_enc ?? '',
        env.OTP_ENC_KEY,
        dispatchRecipientAad(TENANT_A, otpBody.id),
      ),
    ).toBe(EMAIL_TO)
    expect(
      (await selectIdempotency(TENANT_A, 'idem-http-email-otp'))?.request_hash,
    ).toBe(
      await otpRequestHash({ to: EMAIL_TO, code: OTP_CODE, ttlSeconds: 300 }),
    )

    const notif = await testApp.request(
      '/v1/messages/send',
      postInit(
        KEY_A,
        { to: EMAIL_TO, text: NOTIF_TEXT },
        'idem-http-email-notif',
      ),
      env,
    )
    expect(notif.status).toBe(202)
    const notifBody = await readJson<MessageAcceptedBody>(notif)
    expect(notifBody.recipientMasked).toBe(EMAIL_TO_MASKED)
    expect((await selectMessage(notifBody.id))?.is_sensitive).toBe(0)

    expect(queueControl.otpJobs).toHaveLength(1)
    expect(queueControl.notifJobs).toHaveLength(1)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 3,
      reserved_credits: 2,
    })

    // Zero-leak: responses, queue jobs and logs never carry the address.
    const logOutput = consoleSpies
      .flatMap((spy) => spy.mock.calls)
      .map((args) => JSON.stringify(args))
      .join('\n')
    const leakSurface = JSON.stringify([
      otpBody,
      notifBody,
      queueControl.otpJobs,
      queueControl.notifJobs,
      logOutput,
    ])
    for (const secret of [EMAIL_TO, EMAIL_LOCAL_PART, 'Budi.Santoso', OTP_CODE]) {
      expect(leakSurface).not.toContain(secret)
    }
  })

  it('accepts an email send when the only email route is a resend sender, never a WhatsApp number', async () => {
    // TENANT_B starts without routes: a single resend sender is enough for an
    // email recipient, while a WhatsApp number is still refused.
    await seedSender({
      id: SENDER_B_EMAIL,
      tenantId: TENANT_B,
      providerType: 'resend',
      senderIdentifier: 'Kuller OTP <otp@mail.example.com>',
      credentials: { apiKey: SENDER_SECRET },
    })
    await seedRoute({
      id: 'route-b-otp-resend',
      tenantId: TENANT_B,
      purpose: 'otp',
      priority: 1,
      senderId: SENDER_B_EMAIL,
    })

    const email = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_B, { to: EMAIL_TO, code: OTP_CODE }, 'idem-http-email-resend'),
      env,
    )
    expect(email.status).toBe(202)
    const emailBody = await readJson<MessageAcceptedBody>(email)
    expect(emailBody).toMatchObject({
      status: 'QUEUED',
      recipientMasked: EMAIL_TO_MASKED,
    })

    const whatsApp = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_B, OTP_BODY, 'idem-http-wa-over-resend'),
      env,
    )
    expect(whatsApp.status).toBe(422)
    expect(await readJson<ProblemBody>(whatsApp)).toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      status: 422,
    })

    expect(queueControl.otpJobs).toHaveLength(1)
    expect(await countMessages(TENANT_B)).toBe(1)
    expect(await selectWallet(TENANT_B)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
  })

  it('rejects a recipient whose channel has no active route with NO_ACTIVE_CHANNEL', async () => {
    // TENANT_A only routes a WhatsApp (mock_wa) sender: an email is refused
    // before any credit is reserved instead of being sent over WhatsApp.
    const emailOverWhatsApp = await testApp.request(
      '/v1/otp/send',
      postInit(
        KEY_A,
        { to: EMAIL_TO, code: OTP_CODE },
        'idem-http-email-mismatch',
      ),
      env,
    )
    expect(emailOverWhatsApp.status).toBe(422)
    const emailProblem = await readJson<ProblemBody>(emailOverWhatsApp)
    expect(emailProblem).toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      status: 422,
    })
    expect(emailProblem.detail).toContain('email_webhook')
    expect(emailProblem.detail).toContain('resend')
    expect(JSON.stringify(emailProblem)).not.toContain(EMAIL_LOCAL_PART)

    // TENANT_B only routes an email_webhook sender: a WhatsApp number is
    // refused, while an email address goes through.
    await seedSender({
      id: SENDER_B_EMAIL,
      tenantId: TENANT_B,
      providerType: 'email_webhook',
      senderIdentifier: 'otp@hooks.example.com',
      credentials: { url: 'https://hooks.example.com/email' },
    })
    await seedRoute({
      id: 'route-b-otp-email',
      tenantId: TENANT_B,
      purpose: 'otp',
      priority: 1,
      senderId: SENDER_B_EMAIL,
    })

    const whatsAppOverEmail = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_B, OTP_BODY, 'idem-http-wa-mismatch'),
      env,
    )
    expect(whatsAppOverEmail.status).toBe(422)
    const waProblem = await readJson<ProblemBody>(whatsAppOverEmail)
    expect(waProblem).toMatchObject({ code: 'NO_ACTIVE_CHANNEL', status: 422 })
    expect(waProblem.detail).toContain('WhatsApp')
    expect(JSON.stringify(waProblem)).not.toContain(OTP_TO)

    const emailOverEmail = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_B, { to: EMAIL_TO, code: OTP_CODE }, 'idem-http-email-b'),
      env,
    )
    expect(emailOverEmail.status).toBe(202)

    expect(await countMessages(TENANT_A)).toBe(0)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(0)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
    expect(await countMessages(TENANT_B)).toBe(1)
    expect(await selectWallet(TENANT_B)).toEqual({
      available_credits: 4,
      reserved_credits: 1,
    })
    expect(queueControl.otpJobs).toHaveLength(1)
  })

  it('rejects malformed email recipients with 422 VALIDATION on both send endpoints', async () => {
    for (const [index, to] of INVALID_EMAIL_RECIPIENTS.entries()) {
      const otp = await testApp.request(
        '/v1/otp/send',
        postInit(KEY_A, { to, code: OTP_CODE }, `idem-http-bad-email-otp-${index}`),
        env,
      )
      expect(otp.status, to).toBe(422)
      const problem = await readJson<ProblemBody>(otp)
      expect(problem, to).toMatchObject({ code: 'VALIDATION', status: 422 })
      expect(problem.errors, to).toEqual([
        expect.objectContaining({ path: 'to', code: 'invalid_union' }),
      ])
      // The rejected input is never echoed back.
      expect(JSON.stringify(problem)).not.toContain(to)

      const notif = await testApp.request(
        '/v1/messages/send',
        postInit(
          KEY_A,
          { to, text: NOTIF_TEXT },
          `idem-http-bad-email-notif-${index}`,
        ),
        env,
      )
      expect(notif.status, to).toBe(422)
      expect(await readJson<ProblemBody>(notif), to).toMatchObject({
        code: 'VALIDATION',
      })
    }

    expect(await countMessages(TENANT_A)).toBe(0)
    expect(await countIdempotencyKeys(TENANT_A)).toBe(0)
    expect(queueControl.otpJobs).toHaveLength(0)
    expect(queueControl.notifJobs).toHaveLength(0)
    expect(await selectWallet(TENANT_A)).toEqual({
      available_credits: 5,
      reserved_credits: 0,
    })
  })

  it('returns 401 without a key and 403 without the required permission', async () => {
    const missingKey = await testApp.request(
      '/v1/otp/send',
      postInit(null, OTP_BODY, 'idem-http-unauth'),
      env,
    )
    expect(missingKey.status).toBe(401)
    expect(await readJson<ProblemBody>(missingKey)).toMatchObject({
      code: 'UNAUTHENTICATED',
      status: 401,
    })

    const revokedKey = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_REVOKED, OTP_BODY, 'idem-http-revoked'),
      env,
    )
    expect(revokedKey.status).toBe(401)

    const readOnlySend = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A_READ_ONLY, OTP_BODY, 'idem-http-forbidden-send'),
      env,
    )
    expect(readOnlySend.status).toBe(403)
    expect(await readJson<ProblemBody>(readOnlySend)).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    })

    const sendOnlyRead = await testApp.request(
      '/v1/messages/msg-anything',
      getInit(KEY_A_SEND_ONLY),
      env,
    )
    expect(sendOnlyRead.status).toBe(403)

    expect(await countMessages(TENANT_A)).toBe(0)
    expect(queueControl.otpJobs).toHaveLength(0)
  })

  it('returns a tenant-owned message with attempts and hides secrets', async () => {
    const sent = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-get'),
      env,
    )
    expect(sent.status).toBe(202)
    const sentBody = await readJson<MessageAcceptedBody>(sent)

    await seedAttempt({
      id: 'attempt-http-1',
      tenantId: TENANT_A,
      messageId: sentBody.id,
      attemptNo: 1,
    })
    await seedAttempt({
      id: 'attempt-http-2',
      tenantId: TENANT_A,
      messageId: sentBody.id,
      attemptNo: 2,
      status: 'FAILED_PROVIDER',
      latencyMs: 90,
    })

    const response = await testApp.request(
      `/v1/messages/${sentBody.id}`,
      getInit(KEY_A),
      env,
    )

    expect(response.status).toBe(200)
    const body = await readJson<MessageStatusBody>(response)
    expect(body).toMatchObject({
      id: sentBody.id,
      purpose: 'otp',
      status: 'QUEUED',
      recipientMasked: '+62812****789',
      providerMessageId: null,
      costCredits: 1,
      failureCode: null,
      attempts: [
        {
          id: 'attempt-http-1',
          attemptNo: 1,
          senderId: SENDER_A,
          providerType: 'mock_wa',
          status: 'SUCCESS',
          latencyMs: 42,
          errorSummary: null,
          createdAt: ISO_NOW,
        },
        {
          id: 'attempt-http-2',
          attemptNo: 2,
          senderId: SENDER_A,
          providerType: 'mock_wa',
          status: 'FAILED_PROVIDER',
          latencyMs: 90,
          errorSummary: null,
          createdAt: ISO_NOW,
        },
      ],
    })
    expect(body.createdAt).toMatch(ISO_TIMESTAMP_PATTERN)
    expect(body.updatedAt).toMatch(ISO_TIMESTAMP_PATTERN)

    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(OTP_TO)
    expect(serialized).not.toContain(OTP_CODE)
    expect(body).not.toHaveProperty('recipientEnc')
    expect(body).not.toHaveProperty('payloadEnc')
    expect(body).not.toHaveProperty('recipientHash')
    expect(body).not.toHaveProperty('recipient')

    const crossTenant = await testApp.request(
      `/v1/messages/${sentBody.id}`,
      getInit(KEY_B),
      env,
    )
    expect(crossTenant.status).toBe(404)
    expect(await readJson<ProblemBody>(crossTenant)).toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })

    const unknown = await testApp.request(
      '/v1/messages/00000000-0000-4000-8000-000000000000',
      getInit(KEY_A),
      env,
    )
    expect(unknown.status).toBe(404)
  })

  it('claims a QUEUED message exactly once for processing', async () => {
    const sent = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-claim'),
      env,
    )
    expect(sent.status).toBe(202)
    const sentBody = await readJson<MessageAcceptedBody>(sent)
    const repo = new D1DispatchRepo(drizzle(env.DB))

    // A foreign tenant can never claim the message.
    await expect(
      repo.claimMessageForProcessing(TENANT_B, sentBody.id),
    ).resolves.toBeNull()

    const claimed = await repo.claimMessageForProcessing(TENANT_A, sentBody.id)
    if (claimed === null) throw new Error('Expected a successful claim')

    expect(claimed).toMatchObject({
      id: sentBody.id,
      tenantId: TENANT_A,
      purpose: 'otp',
      status: 'PROCESSING',
      isSensitive: true,
    })
    expect(claimed.recipientEnc).not.toBeNull()
    expect(claimed.payloadEnc).not.toBeNull()
    expect((await selectMessage(sentBody.id))?.status).toBe('PROCESSING')

    // The CAS predicate only matches QUEUED: the duplicate loses.
    await expect(
      repo.claimMessageForProcessing(TENANT_A, sentBody.id),
    ).resolves.toBeNull()
    expect((await selectMessage(sentBody.id))?.status).toBe('PROCESSING')
  })

  it('rejects SENT -> FAILED on the queue path (callback-only) and never downgrades terminal states', async () => {
    const repo = new D1DispatchRepo(drizzle(env.DB))
    const sentResponse = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-transition-sent'),
      env,
    )
    expect(sentResponse.status).toBe(202)
    const sentBody = await readJson<MessageAcceptedBody>(sentResponse)

    const sent = await repo.markTerminalAndScrubSensitive(
      TENANT_A,
      sentBody.id,
      'SENT',
      'provider-sent-1',
    )
    expect(sent).toMatchObject({
      status: 'SENT',
      providerMessageId: 'provider-sent-1',
      failureCode: null,
    })

    const sentRow = await selectMessage(sentBody.id)
    expect(sentRow).toMatchObject({
      is_sensitive: 1,
      status: 'SENT',
      provider_message_id: 'provider-sent-1',
      recipient_enc: null,
      payload_enc: null,
    })

    // The queue/compensation path can no longer fail a SENT message: a
    // consumer that lost a race must never overwrite a successful send.
    await expect(
      repo.markTerminalAndScrubSensitive(
        TENANT_A,
        sentBody.id,
        'FAILED',
        null,
        'LATE_QUEUE_FAILURE',
      ),
    ).resolves.toBeNull()
    expect(await selectMessage(sentBody.id)).toMatchObject({
      status: 'SENT',
      provider_message_id: 'provider-sent-1',
      failure_code: null,
      recipient_enc: null,
      payload_enc: null,
    })

    // A provider delivery failure after SENT goes through the callback port.
    const failed = await repo.applyDeliveryCallback(
      TENANT_A,
      sentBody.id,
      'FAILED',
      'PROVIDER_DELIVERY_FAILED',
    )
    expect(failed).toMatchObject({
      status: 'FAILED',
      providerMessageId: 'provider-sent-1',
      failureCode: 'PROVIDER_DELIVERY_FAILED',
    })

    const failedRow = await selectMessage(sentBody.id)
    expect(failedRow).toMatchObject({
      is_sensitive: 1,
      status: 'FAILED',
      provider_message_id: 'provider-sent-1',
      failure_code: 'PROVIDER_DELIVERY_FAILED',
      recipient_enc: null,
      payload_enc: null,
    })

    // FAILED and DELIVERED are terminal sinks.
    await expect(
      repo.markTerminalAndScrubSensitive(TENANT_A, sentBody.id, 'DELIVERED'),
    ).resolves.toBeNull()
    await expect(
      repo.markTerminalAndScrubSensitive(TENANT_A, sentBody.id, 'SENT'),
    ).resolves.toBeNull()
    expect((await selectMessage(sentBody.id))?.status).toBe('FAILED')

    // DELIVERED -> FAILED is equally illegal.
    const deliveredResponse = await testApp.request(
      '/v1/otp/send',
      postInit(KEY_A, OTP_BODY, 'idem-http-transition-delivered'),
      env,
    )
    expect(deliveredResponse.status).toBe(202)
    const deliveredBody = await readJson<MessageAcceptedBody>(
      deliveredResponse,
    )

    const delivered = await repo.markTerminalAndScrubSensitive(
      TENANT_A,
      deliveredBody.id,
      'DELIVERED',
    )
    expect(delivered?.status).toBe('DELIVERED')

    await expect(
      repo.markTerminalAndScrubSensitive(
        TENANT_A,
        deliveredBody.id,
        'FAILED',
        null,
        'LATE_FAILURE',
      ),
    ).resolves.toBeNull()
    expect((await selectMessage(deliveredBody.id))?.status).toBe('DELIVERED')
  })

  // -------------------------------------------------------------------------
  // Provider callback ports
  // -------------------------------------------------------------------------

  async function sendAccepted(
    path: '/v1/otp/send' | '/v1/messages/send',
    idempotencyKey: string,
  ): Promise<MessageAcceptedBody> {
    const response = await testApp.request(
      path,
      postInit(
        KEY_A,
        path === '/v1/otp/send' ? OTP_BODY : NOTIF_BODY,
        idempotencyKey,
      ),
      env,
    )
    expect(response.status).toBe(202)
    return readJson<MessageAcceptedBody>(response)
  }

  it('finds a message by provider id as a safe summary, null when unknown, CONFLICT when ambiguous', async () => {
    const repo = new D1DispatchRepo(drizzle(env.DB))

    // Non-sensitive notification: its ciphertext survives SENT, so the
    // "no ciphertext in the summary" assertion has real values to look for.
    const notif = await sendAccepted('/v1/messages/send', 'idem-http-provider-lookup')
    await repo.markTerminalAndScrubSensitive(
      TENANT_A,
      notif.id,
      'SENT',
      'provider-lookup-1',
    )
    const notifRow = await selectMessage(notif.id)
    if (
      notifRow === null ||
      notifRow.payload_enc === null ||
      notifRow.recipient_enc === null
    ) {
      throw new Error('Expected non-sensitive ciphertext to survive SENT')
    }

    const found = await repo.findMessageByProviderMessageId('provider-lookup-1')
    if (found === null) throw new Error('Expected a provider id match')

    expect(found).toMatchObject({
      id: notif.id,
      tenantId: TENANT_A,
      purpose: 'notification',
      status: 'SENT',
      providerMessageId: 'provider-lookup-1',
      isSensitive: false,
    })
    expect(Object.keys(found).sort()).toEqual([
      'activeSenderId',
      'costCredits',
      'createdAt',
      'failureCode',
      'id',
      'isSensitive',
      'providerMessageId',
      'purpose',
      'recipientMasked',
      'status',
      'tenantId',
      'updatedAt',
    ])
    const serialized = JSON.stringify(found)
    expect(serialized).not.toContain(notifRow.payload_enc)
    expect(serialized).not.toContain(notifRow.recipient_enc)
    expect(serialized).not.toContain(notifRow.recipient_hash)
    expect(serialized).not.toContain(NOTIF_TO)

    await expect(
      repo.findMessageByProviderMessageId('provider-unknown'),
    ).resolves.toBeNull()
    await expect(
      repo.findMessageByProviderMessageId('   '),
    ).rejects.toMatchObject({ code: 'VALIDATION' })

    // Two messages sharing one provider id must never resolve to a guess.
    const first = await sendAccepted('/v1/otp/send', 'idem-http-provider-dup-1')
    const second = await sendAccepted('/v1/otp/send', 'idem-http-provider-dup-2')
    await repo.markTerminalAndScrubSensitive(TENANT_A, first.id, 'SENT', 'provider-dup')
    await repo.markTerminalAndScrubSensitive(TENANT_A, second.id, 'SENT', 'provider-dup')

    await expect(
      repo.findMessageByProviderMessageId('provider-dup'),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })
  })

  it('applies SENT -> DELIVERED and SENT -> FAILED callbacks with the scrub CASE', async () => {
    const repo = new D1DispatchRepo(drizzle(env.DB))

    const delivered = await sendAccepted('/v1/otp/send', 'idem-http-callback-delivered')
    await repo.markTerminalAndScrubSensitive(TENANT_A, delivered.id, 'SENT', 'provider-cb-delivered')

    const deliveredRecord = await repo.applyDeliveryCallback(
      TENANT_A,
      delivered.id,
      'DELIVERED',
      'IGNORED_FOR_DELIVERED',
      '2026-12-03T00:05:00.000Z',
    )
    expect(deliveredRecord).toMatchObject({
      id: delivered.id,
      status: 'DELIVERED',
      providerMessageId: 'provider-cb-delivered',
      failureCode: null,
      updatedAt: '2026-12-03T00:05:00.000Z',
    })
    expect(await selectMessage(delivered.id)).toMatchObject({
      status: 'DELIVERED',
      is_sensitive: 1,
      provider_message_id: 'provider-cb-delivered',
      failure_code: null,
      payload_enc: null,
      recipient_enc: null,
    })

    const failed = await sendAccepted('/v1/otp/send', 'idem-http-callback-failed')
    await repo.markTerminalAndScrubSensitive(TENANT_A, failed.id, 'SENT', 'provider-cb-failed')

    const failedRecord = await repo.applyDeliveryCallback(
      TENANT_A,
      failed.id,
      'FAILED',
      'PROVIDER_REJECTED',
    )
    expect(failedRecord).toMatchObject({
      status: 'FAILED',
      providerMessageId: 'provider-cb-failed',
      failureCode: 'PROVIDER_REJECTED',
    })
    expect(await selectMessage(failed.id)).toMatchObject({
      status: 'FAILED',
      failure_code: 'PROVIDER_REJECTED',
      payload_enc: null,
      recipient_enc: null,
    })

    // Non-sensitive rows keep ciphertext through the callback (CASE branch).
    const notif = await sendAccepted('/v1/messages/send', 'idem-http-callback-notif')
    await repo.markTerminalAndScrubSensitive(TENANT_A, notif.id, 'SENT', 'provider-cb-notif')
    const notifBefore = await selectMessage(notif.id)
    expect(notifBefore?.payload_enc).not.toBeNull()

    await expect(
      repo.applyDeliveryCallback(TENANT_A, notif.id, 'DELIVERED'),
    ).resolves.toMatchObject({ status: 'DELIVERED' })
    const notifAfter = await selectMessage(notif.id)
    expect(notifAfter?.status).toBe('DELIVERED')
    expect(notifAfter?.payload_enc).toBe(notifBefore?.payload_enc)
    expect(notifAfter?.recipient_enc).toBe(notifBefore?.recipient_enc)

    // Final states are sinks for callbacks too.
    await expect(
      repo.applyDeliveryCallback(TENANT_A, delivered.id, 'FAILED', 'LATE_FAILURE'),
    ).resolves.toBeNull()
    await expect(
      repo.applyDeliveryCallback(TENANT_A, failed.id, 'DELIVERED'),
    ).resolves.toBeNull()
    expect((await selectMessage(delivered.id))?.status).toBe('DELIVERED')
    expect((await selectMessage(failed.id))?.status).toBe('FAILED')
    expect((await selectMessage(failed.id))?.failure_code).toBe('PROVIDER_REJECTED')
  })

  it('never lets a callback overtake QUEUED/PROCESSING or touch another tenant', async () => {
    const repo = new D1DispatchRepo(drizzle(env.DB))

    const queued = await sendAccepted('/v1/otp/send', 'idem-http-callback-queued')
    await expect(
      repo.applyDeliveryCallback(TENANT_A, queued.id, 'DELIVERED'),
    ).resolves.toBeNull()
    await expect(
      repo.applyDeliveryCallback(TENANT_A, queued.id, 'FAILED', 'EARLY_FAILURE'),
    ).resolves.toBeNull()
    expect(await selectMessage(queued.id)).toMatchObject({
      status: 'QUEUED',
      failure_code: null,
    })
    // The ciphertext the queue consumer still needs is untouched.
    expect((await selectMessage(queued.id))?.payload_enc).not.toBeNull()

    const processing = await sendAccepted('/v1/otp/send', 'idem-http-callback-processing')
    expect(await repo.claimMessageForProcessing(TENANT_A, processing.id)).not.toBeNull()
    await expect(
      repo.applyDeliveryCallback(TENANT_A, processing.id, 'DELIVERED'),
    ).resolves.toBeNull()
    expect((await selectMessage(processing.id))?.status).toBe('PROCESSING')
    expect((await selectMessage(processing.id))?.payload_enc).not.toBeNull()

    // A SENT message owned by TENANT_A is invisible to TENANT_B.
    const sent = await sendAccepted('/v1/otp/send', 'idem-http-callback-foreign')
    await repo.markTerminalAndScrubSensitive(TENANT_A, sent.id, 'SENT', 'provider-cb-foreign')
    await expect(
      repo.applyDeliveryCallback(TENANT_B, sent.id, 'DELIVERED'),
    ).resolves.toBeNull()
    expect((await selectMessage(sent.id))?.status).toBe('SENT')

    await expect(
      repo.applyDeliveryCallback(TENANT_A, sent.id, 'FAILED', 'x'.repeat(65)),
    ).rejects.toMatchObject({ code: 'VALIDATION' })
    expect((await selectMessage(sent.id))?.status).toBe('SENT')
  })
})
