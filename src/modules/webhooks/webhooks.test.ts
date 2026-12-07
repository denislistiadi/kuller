/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Webhooks module suite (T16).
 *
 * Part A exercises `WebhooksService` as plain TypeScript with in-memory ports
 * and a capturing logger: no Hono and no D1. It pins the HMAC-over-raw-body
 * contract, the fail-closed 401 paths, anti-enumeration, atomic deduplication
 * and the zero-leak logging invariant.
 *
 * Part B mounts the real HTTP router on `/webhooks`, runs it inside
 * `@cloudflare/vitest-pool-workers` and uses the real local D1 database created
 * by `applyD1Migrations`. Drizzle/repository behaviour is never mocked.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMiddleware } from 'hono/factory'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import type { AppEnv } from '../../env'
import { requestContext } from '../../middleware/request-context'
import {
  AppError,
  isAppError,
  PROBLEM_CONTENT_TYPE,
  PROBLEM_TYPE_BASE_URL,
  toProblemDetails,
} from '../../shared/errors'
import {
  encryptAesGcm,
  hmacSha256Hex,
  sha256Hex,
} from '../../shared/crypto'
import type { LogFields, Logger, LogLevel } from '../../shared/log'
import { createRouter } from '../../shared/router'
import { ChannelsService, D1ChannelsRepo } from '../channels'
import {
  D1DispatchRepo,
  DispatchService,
  type MessageRecord,
  type MessageStatus,
  type QueuePublisher,
} from '../dispatch'
import {
  D1IdentityRepo,
  IdentityService,
  tenantWebhookSecretAad,
} from '../identity'
import { D1LedgerRepo, LedgerService } from '../ledger'
import {
  D1WebhooksRepo,
  WebhooksService,
  webhooksRoutes,
  type ProcessInboundInput,
  type RecordInboundEventInput,
  type RecordInboundEventResult,
  type WebhookEventRecord,
  type WebhookProviderType,
  type WebhooksRepo,
} from './index'

const ISO_NOW = '2026-12-07T00:00:00.000Z'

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

interface CapturedLog {
  readonly level: LogLevel
  readonly msg: string
  readonly fields: LogFields
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Part A: WebhooksService with in-memory ports
// ---------------------------------------------------------------------------

const UNIT_TENANT_ID = 'ten_webhook_unit'
const UNIT_SECRET = 'unit-webhook-secret-0123456789abcdef'
const UNIT_MESSAGE_ID = 'msg-webhook-unit'
const UNIT_PROVIDER_MESSAGE_ID = 'prov-msg-webhook-unit'
const UNIT_REQUEST_ID = 'req-webhook-unit'
const UNIT_EVENT_ID = 'evt_unit_1'

/** Deliberately non-canonical JSON: spaces and key order must be preserved. */
const UNIT_RAW_BODY =
  '{ "eventId" : "evt_unit_1", "providerMessageId" : "prov-msg-webhook-unit", "status" : "DELIVERED" }'

interface ApplyCall {
  readonly tenantId: string
  readonly messageId: string
  readonly status: 'DELIVERED' | 'FAILED'
  readonly failureCode: string | null
}

interface DispatchHarness {
  readonly target: Pick<
    DispatchService,
    'findByProviderMessageId' | 'applyDeliveryCallback'
  >
  readonly applyCalls: ApplyCall[]
  readonly state: { message: MessageRecord; failApply: boolean }
}

function storedMessage(
  overrides: Partial<MessageRecord> = {},
): MessageRecord {
  return {
    id: UNIT_MESSAGE_ID,
    tenantId: UNIT_TENANT_ID,
    purpose: 'otp',
    recipientMasked: '+62812****789',
    isSensitive: true,
    status: 'SENT',
    providerMessageId: UNIT_PROVIDER_MESSAGE_ID,
    activeSenderId: 'sender-unit-1',
    costCredits: 1,
    failureCode: null,
    createdAt: ISO_NOW,
    updatedAt: ISO_NOW,
    ...overrides,
  }
}

function createDispatchHarness(initial: MessageRecord): DispatchHarness {
  const applyCalls: ApplyCall[] = []
  const state = { message: initial, failApply: false }

  const target: Pick<
    DispatchService,
    'findByProviderMessageId' | 'applyDeliveryCallback'
  > = {
    async findByProviderMessageId(
      providerMessageId: string,
    ): Promise<MessageRecord | null> {
      return state.message.providerMessageId === providerMessageId
        ? state.message
        : null
    },

    async applyDeliveryCallback(
      tenantId: string,
      messageId: string,
      status: 'DELIVERED' | 'FAILED',
      failureCode?: string | null,
    ): Promise<MessageRecord | null> {
      applyCalls.push({
        tenantId,
        messageId,
        status,
        failureCode: failureCode ?? null,
      })

      if (state.failApply) throw new Error('dispatch unavailable')

      if (
        state.message.id !== messageId ||
        state.message.tenantId !== tenantId ||
        state.message.status !== 'SENT'
      ) {
        return null
      }

      const updated: MessageRecord = {
        ...state.message,
        status,
        failureCode: failureCode ?? null,
        updatedAt: ISO_NOW,
      }
      state.message = updated
      return updated
    },
  }

  return { target, applyCalls, state }
}

function createIdentityHarness(secret: string | null): {
  target: Pick<IdentityService, 'getTenantWebhookSecret'>
  lookups: string[]
} {
  const lookups: string[] = []

  const target: Pick<IdentityService, 'getTenantWebhookSecret'> = {
    async getTenantWebhookSecret(
      tenantId: string,
    ): Promise<string | null> {
      lookups.push(tenantId)
      return secret
    },
  }

  return { target, lookups }
}

class FakeWebhooksRepo implements WebhooksRepo {
  readonly events = new Map<string, WebhookEventRecord>()
  readonly recordCalls: RecordInboundEventInput[] = []
  readonly deleteCalls: Array<{ tenantId: string; eventId: string }> = []

  private static key(
    providerType: WebhookProviderType,
    externalEventId: string,
  ): string {
    return `${providerType}:${externalEventId}`
  }

  async recordInboundEvent(
    input: RecordInboundEventInput,
  ): Promise<RecordInboundEventResult> {
    this.recordCalls.push(input)

    const key = FakeWebhooksRepo.key(
      input.providerType,
      input.externalEventId,
    )
    const existing = this.events.get(key)
    if (existing !== undefined) {
      return { applied: false, existing }
    }

    const event: WebhookEventRecord = {
      id: input.id,
      tenantId: input.tenantId,
      direction: 'inbound',
      providerType: input.providerType,
      externalEventId: input.externalEventId,
      messageId: input.messageId,
      eventType: input.eventType,
      status: 'PROCESSED',
      createdAt: input.createdAt,
    }
    this.events.set(key, event)

    return { applied: true, event }
  }

  async findEventByProviderExternalId(
    providerType: WebhookProviderType,
    externalEventId: string,
  ): Promise<WebhookEventRecord | null> {
    return (
      this.events.get(FakeWebhooksRepo.key(providerType, externalEventId)) ??
      null
    )
  }

  async deleteEventById(tenantId: string, eventId: string): Promise<void> {
    this.deleteCalls.push({ tenantId, eventId })

    for (const [key, event] of this.events) {
      if (event.id === eventId && event.tenantId === tenantId) {
        this.events.delete(key)
        break
      }
    }
  }
}

interface UnitHarness {
  readonly repo: FakeWebhooksRepo
  readonly dispatch: DispatchHarness
  readonly identity: ReturnType<typeof createIdentityHarness>
  readonly service: WebhooksService
  readonly entries: CapturedLog[]
}

function createUnitHarness(options: {
  secret?: string | null
  status?: MessageStatus
} = {}): UnitHarness {
  const { logger, entries } = createFakeLogger()
  const repo = new FakeWebhooksRepo()
  const dispatch = createDispatchHarness(
    storedMessage({ status: options.status ?? 'SENT' }),
  )
  const identity = createIdentityHarness(
    options.secret === undefined ? UNIT_SECRET : options.secret,
  )
  const service = new WebhooksService(
    repo,
    dispatch.target,
    identity.target,
    logger,
  )

  return { repo, dispatch, identity, service, entries }
}

function inboundInput(
  overrides: Partial<ProcessInboundInput> = {},
): ProcessInboundInput {
  return {
    provider: 'fonnte',
    rawBody: UNIT_RAW_BODY,
    signatureHeader: undefined,
    requestId: UNIT_REQUEST_ID,
    ...overrides,
  }
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<AppError> {
  try {
    await promise
  } catch (error) {
    if (!isAppError(error)) throw error
    expect(error.code).toBe(code)
    expect(error.status).toBe(status)
    return error
  }

  throw new Error('Expected the call to throw an AppError')
}

describe('WebhooksService (unit)', () => {
  it('verifies HMAC over the exact raw body and accepts the sha256= prefix', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    const result = await harness.service.processInbound(
      inboundInput({ signatureHeader: `sha256=${signature}` }),
    )

    expect(result).toEqual({
      received: true,
      duplicate: false,
      messageId: UNIT_MESSAGE_ID,
      status: 'DELIVERED',
    })
    expect(harness.dispatch.applyCalls).toEqual([
      {
        tenantId: UNIT_TENANT_ID,
        messageId: UNIT_MESSAGE_ID,
        status: 'DELIVERED',
        failureCode: null,
      },
    ])
    expect(harness.repo.recordCalls[0]).toMatchObject({
      tenantId: UNIT_TENANT_ID,
      providerType: 'fonnte',
      externalEventId: UNIT_EVENT_ID,
      messageId: UNIT_MESSAGE_ID,
      eventType: 'DELIVERED',
    })
    expect(
      harness.entries.find(
        (entry) => entry.msg === 'webhooks.inbound.processed',
      )?.fields,
    ).toMatchObject({
      tenant_id: UNIT_TENANT_ID,
      provider_type: 'fonnte',
      message_id: UNIT_MESSAGE_ID,
      external_event_id: UNIT_EVENT_ID,
      event_type: 'DELIVERED',
      applied: true,
    })
  })

  it('never forwards a failure code for a DELIVERED callback', async () => {
    const harness = createUnitHarness()
    const rawBody = JSON.stringify({
      eventId: 'evt-unit-delivered-failure-code',
      providerMessageId: UNIT_PROVIDER_MESSAGE_ID,
      status: 'DELIVERED',
      failureCode: 'PROVIDER_NOISE',
    })
    const signature = await hmacSha256Hex(UNIT_SECRET, rawBody)

    const result = await harness.service.processInbound(
      inboundInput({ rawBody, signatureHeader: signature }),
    )

    expect(result.status).toBe('DELIVERED')
    expect(harness.dispatch.applyCalls).toHaveLength(1)
    expect(harness.dispatch.applyCalls[0]?.failureCode).toBeNull()
  })

  it('rejects an event id already used by another message with 409 CONFLICT', async () => {
    const harness = createUnitHarness({ status: 'SENT' })
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    await harness.service.processInbound(
      inboundInput({ signatureHeader: signature }),
    )
    expect(harness.dispatch.applyCalls).toHaveLength(1)

    // A different message resolves the same provider event id.
    harness.dispatch.state.message = storedMessage({
      id: 'msg-webhook-unit-other',
      providerMessageId: 'prov-webhook-unit-other',
      status: 'SENT',
    })

    const rawBody = JSON.stringify({
      eventId: UNIT_EVENT_ID,
      providerMessageId: 'prov-webhook-unit-other',
      status: 'DELIVERED',
    })
    const otherSignature = await hmacSha256Hex(UNIT_SECRET, rawBody)

    await expectAppError(
      harness.service.processInbound(
        inboundInput({ rawBody, signatureHeader: otherSignature }),
      ),
      'CONFLICT',
      409,
    )

    expect(harness.dispatch.applyCalls).toHaveLength(1)
    expect(harness.dispatch.state.message.status).toBe('SENT')
    expect(harness.repo.events.size).toBe(1)
  })

  it('drops the dedupe row for a premature callback so a retry is applied', async () => {
    const harness = createUnitHarness({ status: 'PROCESSING' })
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    const premature = await harness.service.processInbound(
      inboundInput({ signatureHeader: signature }),
    )
    expect(premature.status).toBe('PROCESSING')
    expect(harness.repo.events.size).toBe(0)
    expect(harness.repo.deleteCalls).toHaveLength(1)

    harness.dispatch.state.message = {
      ...harness.dispatch.state.message,
      status: 'SENT',
    }

    const retry = await harness.service.processInbound(
      inboundInput({ signatureHeader: signature }),
    )
    expect(retry).toMatchObject({
      received: true,
      duplicate: false,
      messageId: UNIT_MESSAGE_ID,
      status: 'DELIVERED',
    })
    expect(harness.repo.events.size).toBe(1)
    expect(harness.dispatch.applyCalls).toHaveLength(2)
  })

  it('accepts a raw 64-hex signature case-insensitively', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    const result = await harness.service.processInbound(
      inboundInput({ signatureHeader: signature.toUpperCase() }),
    )

    expect(result.duplicate).toBe(false)
    expect(harness.dispatch.applyCalls).toHaveLength(1)
  })

  it('rejects a body altered by a single space even with a valid signature', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)
    const altered = UNIT_RAW_BODY.replace('{ ', '{  ')

    expect(altered).not.toBe(UNIT_RAW_BODY)

    await expectAppError(
      harness.service.processInbound(
        inboundInput({ rawBody: altered, signatureHeader: signature }),
      ),
      'INVALID_SIGNATURE',
      401,
    )

    expect(harness.repo.recordCalls).toHaveLength(0)
    expect(harness.dispatch.applyCalls).toHaveLength(0)
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['short', 'deadbeef'],
    ['empty prefix', 'sha256='],
    ['64 non-hex characters', 'x'.repeat(64)],
    ['non-hex after prefix', `sha256=${'g'.repeat(64)}`],
  ])(
    'rejects a %s signature header with 401 INVALID_SIGNATURE',
    async (_label, signatureHeader) => {
      const harness = createUnitHarness()

      await expectAppError(
        harness.service.processInbound(
          inboundInput({ signatureHeader }),
        ),
        'INVALID_SIGNATURE',
        401,
      )

      expect(harness.repo.recordCalls).toHaveLength(0)
      expect(harness.dispatch.applyCalls).toHaveLength(0)
    },
  )

  it('rejects a missing signature before attempting to parse the body', async () => {
    const harness = createUnitHarness()

    await expectAppError(
      harness.service.processInbound(
        inboundInput({ rawBody: '{not-json', signatureHeader: undefined }),
      ),
      'INVALID_SIGNATURE',
      401,
    )
  })

  it('rejects malformed JSON and invalid payload shapes as VALIDATION', async () => {
    const harness = createUnitHarness()
    const signature = 'a'.repeat(64)

    await expectAppError(
      harness.service.processInbound(
        inboundInput({ rawBody: '{not-json', signatureHeader: signature }),
      ),
      'VALIDATION',
      422,
    )

    for (const rawBody of [
      '[]',
      JSON.stringify({
        eventId: '',
        providerMessageId: UNIT_PROVIDER_MESSAGE_ID,
        status: 'DELIVERED',
      }),
      JSON.stringify({
        eventId: UNIT_EVENT_ID,
        providerMessageId: UNIT_PROVIDER_MESSAGE_ID,
        status: 'SENT',
      }),
      JSON.stringify({
        eventId: UNIT_EVENT_ID,
        providerMessageId: UNIT_PROVIDER_MESSAGE_ID,
        status: 'FAILED',
        failureCode: 'x'.repeat(65),
      }),
    ]) {
      await expectAppError(
        harness.service.processInbound(
          inboundInput({ rawBody, signatureHeader: signature }),
        ),
        'VALIDATION',
        422,
      )
    }

    expect(harness.repo.recordCalls).toHaveLength(0)
    expect(harness.dispatch.applyCalls).toHaveLength(0)
  })

  it('collapses unknown message ids and tenants without secrets into INVALID_SIGNATURE', async () => {
    const unknownMessage = createUnitHarness()
    const unknownBody = JSON.stringify({
      eventId: 'evt-unknown',
      providerMessageId: 'prov-does-not-exist',
      status: 'DELIVERED',
    })
    const unknownSignature = 'b'.repeat(64)

    const unknownError = await expectAppError(
      unknownMessage.service.processInbound(
        inboundInput({
          rawBody: unknownBody,
          signatureHeader: unknownSignature,
        }),
      ),
      'INVALID_SIGNATURE',
      401,
    )

    const noSecret = createUnitHarness({ secret: null })
    const noSecretError = await expectAppError(
      noSecret.service.processInbound(
        inboundInput({ signatureHeader: 'c'.repeat(64) }),
      ),
      'INVALID_SIGNATURE',
      401,
    )

    const badSignature = createUnitHarness()
    const badSignatureError = await expectAppError(
      badSignature.service.processInbound(
        inboundInput({ signatureHeader: 'd'.repeat(64) }),
      ),
      'INVALID_SIGNATURE',
      401,
    )

    // Same status/detail/title for all three, so no oracle leaks existence.
    expect(unknownError.detail).toBe(badSignatureError.detail)
    expect(noSecretError.detail).toBe(badSignatureError.detail)
    expect(unknownMessage.repo.recordCalls).toHaveLength(0)
    expect(noSecret.repo.recordCalls).toHaveLength(0)
    expect(noSecret.dispatch.applyCalls).toHaveLength(0)
  })

  it('de-duplicates an event id without applying the callback twice', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    const first = await harness.service.processInbound(
      inboundInput({ signatureHeader: signature }),
    )
    expect(first).toEqual({
      received: true,
      duplicate: false,
      messageId: UNIT_MESSAGE_ID,
      status: 'DELIVERED',
    })

    const second = await harness.service.processInbound(
      inboundInput({ signatureHeader: signature }),
    )
    expect(second).toEqual({
      received: true,
      duplicate: true,
      messageId: UNIT_MESSAGE_ID,
      status: 'DELIVERED',
    })

    expect(harness.dispatch.applyCalls).toHaveLength(1)
    expect(harness.repo.events.size).toBe(1)
    expect(harness.repo.recordCalls).toHaveLength(2)
    expect(
      harness.entries.find(
        (entry) => entry.msg === 'webhooks.inbound.duplicate',
      )?.fields,
    ).toMatchObject({
      tenant_id: UNIT_TENANT_ID,
      provider_type: 'fonnte',
      external_event_id: UNIT_EVENT_ID,
      event_type: 'DELIVERED',
    })
  })

  it('deletes the recorded event when the dispatch callback fails unexpectedly', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)
    harness.dispatch.state.failApply = true

    await expect(
      harness.service.processInbound(
        inboundInput({ signatureHeader: signature }),
      ),
    ).rejects.toThrow('dispatch unavailable')

    expect(harness.repo.events.size).toBe(0)
    expect(harness.repo.deleteCalls).toHaveLength(1)
    expect(harness.repo.deleteCalls[0]).toMatchObject({
      tenantId: UNIT_TENANT_ID,
      eventId: expect.any(String),
    })
  })

  it('never logs the tenant secret, signature header or raw body', async () => {
    const harness = createUnitHarness()
    const signature = await hmacSha256Hex(UNIT_SECRET, UNIT_RAW_BODY)

    await harness.service.processInbound(
      inboundInput({ signatureHeader: `sha256=${signature}` }),
    )
    await expectAppError(
      harness.service.processInbound(
        inboundInput({ signatureHeader: 'e'.repeat(64) }),
      ),
      'INVALID_SIGNATURE',
      401,
    )
    await expectAppError(
      harness.service.processInbound(
        inboundInput({ rawBody: '{not-json', signatureHeader: signature }),
      ),
      'VALIDATION',
      422,
    )

    const logText = JSON.stringify(harness.entries)
    expect(logText).not.toContain(UNIT_SECRET)
    expect(logText).not.toContain(signature)
    expect(logText).not.toContain(UNIT_RAW_BODY)
  })
})

// ---------------------------------------------------------------------------
// Part B: real HTTP + real local D1
// ---------------------------------------------------------------------------

const TENANT_A = 'ten_webhook_a'
const TENANT_B = 'ten_webhook_b'
const TENANT_A_SECRET = 'webhook-secret-tenant-a-0123456789'
const PROVIDER_A = 'fonnte'

interface InboundAckBody {
  received: boolean
  duplicate: boolean
  messageId: string
  status: string
}

interface ProblemBody {
  type: string
  title: string
  status: number
  detail: string
  instance: string
  code: string
  requestId: string
}

interface MessageRow {
  id: string
  tenant_id: string
  status: string
  failure_code: string | null
  provider_message_id: string | null
  payload_enc: string | null
  recipient_enc: string | null
  is_sensitive: number
}

interface WebhookEventRow {
  id: string
  tenant_id: string
  direction: string
  provider_type: string
  external_event_id: string
  message_id: string | null
  event_type: string
  status: string
  created_at: string
}

const noopQueuePublisher: QueuePublisher = {
  async enqueueOtp(): Promise<void> {},
  async enqueueNotif(): Promise<void> {},
}

const servicesMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const db = drizzle(c.env.DB)
  const identity = new IdentityService(
    new D1IdentityRepo(db),
    c.var.log,
    c.env.OTP_ENC_KEY,
  )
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
  .use('/webhooks/*', servicesMiddleware)
  .route('/webhooks', webhooksRoutes)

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

function webhookInit(
  rawBody: string,
  signature: string | undefined,
): RequestInit {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (signature !== undefined) headers.set('X-Signature-256', signature)

  return { method: 'POST', headers, body: rawBody }
}

async function postInbound(
  provider: string,
  rawBody: string,
  signature: string | undefined,
): Promise<Response> {
  return testApp.request(
    `/webhooks/inbound/${provider}`,
    webhookInit(rawBody, signature),
    env,
  )
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function seedTenant(
  tenantId: string,
  webhookSecret: string | null,
): Promise<void> {
  const webhookSecretEnc =
    webhookSecret === null
      ? null
      : await encryptAesGcm(
          webhookSecret,
          env.OTP_ENC_KEY,
          tenantWebhookSecretAad(tenantId),
        )

  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, ?, ?)',
  )
    .bind(tenantId, `Tenant ${tenantId}`, 'active', webhookSecretEnc, ISO_NOW)
    .run()
}

async function seedMessage(input: {
  id: string
  tenantId: string
  status: MessageStatus
  providerMessageId: string | null
  isSensitive?: boolean
  failureCode?: string | null
}): Promise<void> {
  const isSensitive = input.isSensitive === false ? 0 : 1

  await env.DB.prepare(
    'INSERT INTO messages (id, tenant_id, purpose, recipient_hash, recipient_masked, recipient_enc, payload_enc, is_sensitive, status, provider_message_id, active_sender_id, cost_credits, failure_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      'otp',
      await sha256Hex('+628123456789'),
      '+62812****789',
      isSensitive,
      input.status,
      input.providerMessageId,
      null,
      1,
      input.failureCode ?? null,
      ISO_NOW,
      ISO_NOW,
    )
    .run()
}

async function selectMessage(id: string): Promise<MessageRow | null> {
  return env.DB.prepare(
    'SELECT id, tenant_id, status, failure_code, provider_message_id, payload_enc, recipient_enc, is_sensitive FROM messages WHERE id = ?',
  )
    .bind(id)
    .first<MessageRow>()
}

async function selectWebhookEvent(
  providerType: string,
  externalEventId: string,
): Promise<WebhookEventRow | null> {
  return env.DB.prepare(
    'SELECT id, tenant_id, direction, provider_type, external_event_id, message_id, event_type, status, created_at FROM webhook_events WHERE provider_type = ? AND external_event_id = ?',
  )
    .bind(providerType, externalEventId)
    .first<WebhookEventRow>()
}

async function countWebhookEvents(): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM webhook_events',
  ).first<{ total: number }>()

  return row?.total ?? 0
}

function canonicalProblemFields(problem: ProblemBody): {
  type: string
  title: string
  status: number
  detail: string
  code: string
} {
  return {
    type: problem.type,
    title: problem.title,
    status: problem.status,
    detail: problem.detail,
    code: problem.code,
  }
}

describe('Webhooks HTTP & D1 integration', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  })

  beforeEach(async () => {
    await seedTenant(TENANT_A, TENANT_A_SECRET)
    // Active tenant without a webhook secret (anti-enumeration case).
    await seedTenant(TENANT_B, null)
  })

  it('applies a DELIVERED callback signed over the exact raw body', async () => {
    await seedMessage({
      id: 'msg-webhook-delivered',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-delivered',
    })

    // Non-canonical JSON: extra spaces and a non-alphabetical key order.
    const rawBody =
      '{ "eventId" : "evt-webhook-delivered",  "providerMessageId" : "prov-webhook-delivered", "status" : "DELIVERED" }'
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const response = await postInbound(
      PROVIDER_A,
      rawBody,
      `sha256=${signature}`,
    )

    expect(response.status).toBe(200)
    expect(await readJson<InboundAckBody>(response)).toEqual({
      received: true,
      duplicate: false,
      messageId: 'msg-webhook-delivered',
      status: 'DELIVERED',
    })

    const message = await selectMessage('msg-webhook-delivered')
    expect(message?.status).toBe('DELIVERED')

    const event = await selectWebhookEvent(
      PROVIDER_A,
      'evt-webhook-delivered',
    )
    expect(event).toMatchObject({
      tenant_id: TENANT_A,
      direction: 'inbound',
      provider_type: PROVIDER_A,
      external_event_id: 'evt-webhook-delivered',
      message_id: 'msg-webhook-delivered',
      event_type: 'DELIVERED',
      status: 'PROCESSED',
    })
  })

  it('applies a FAILED callback and keeps sensitive OTP ciphertext scrubbed', async () => {
    await seedMessage({
      id: 'msg-webhook-failed',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-failed',
      isSensitive: true,
    })

    const rawBody = JSON.stringify({
      eventId: 'evt-webhook-failed',
      providerMessageId: 'prov-webhook-failed',
      status: 'FAILED',
      failureCode: 'PROVIDER_REJECTED',
    })
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const response = await postInbound(PROVIDER_A, rawBody, signature)

    expect(response.status).toBe(200)
    expect(await readJson<InboundAckBody>(response)).toMatchObject({
      received: true,
      duplicate: false,
      messageId: 'msg-webhook-failed',
      status: 'FAILED',
    })

    const message = await selectMessage('msg-webhook-failed')
    expect(message).toMatchObject({
      status: 'FAILED',
      failure_code: 'PROVIDER_REJECTED',
      is_sensitive: 1,
      payload_enc: null,
      recipient_enc: null,
    })
  })

  it('rejects invalid, missing and one-byte-altered signatures without side effects', async () => {
    await seedMessage({
      id: 'msg-webhook-invalid',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-invalid',
    })

    const rawBody = JSON.stringify({
      eventId: 'evt-webhook-invalid',
      providerMessageId: 'prov-webhook-invalid',
      status: 'DELIVERED',
    })
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const cases: Array<{
      readonly label: string
      readonly body: string
      readonly signature: string | undefined
    }> = [
      { label: 'wrong signature', body: rawBody, signature: 'a'.repeat(64) },
      { label: 'missing header', body: rawBody, signature: undefined },
      // Trailing whitespace is still valid JSON but a different byte string.
      { label: 'one byte altered', body: `${rawBody} `, signature },
    ]

    for (const testCase of cases) {
      const response = await postInbound(
        PROVIDER_A,
        testCase.body,
        testCase.signature,
      )

      expect(response.status).toBe(401)
      expect(response.headers.get('content-type')).toContain(
        'application/problem+json',
      )

      const problem = await readJson<ProblemBody>(response)
      expect(problem).toMatchObject({
        type: `${PROBLEM_TYPE_BASE_URL}invalid_signature`,
        title: 'Invalid Signature',
        status: 401,
        code: 'INVALID_SIGNATURE',
      })
    }

    expect((await selectMessage('msg-webhook-invalid'))?.status).toBe('SENT')
    expect(await countWebhookEvents()).toBe(0)
  })

  it('returns an identical INVALID_SIGNATURE problem for unknown ids and missing tenant secrets', async () => {
    await seedMessage({
      id: 'msg-webhook-baseline',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-baseline',
    })
    await seedMessage({
      id: 'msg-webhook-no-secret',
      tenantId: TENANT_B,
      status: 'SENT',
      providerMessageId: 'prov-webhook-no-secret',
    })

    const baselineBody = JSON.stringify({
      eventId: 'evt-webhook-baseline',
      providerMessageId: 'prov-webhook-baseline',
      status: 'DELIVERED',
    })
    const unknownBody = JSON.stringify({
      eventId: 'evt-webhook-unknown',
      providerMessageId: 'prov-webhook-does-not-exist',
      status: 'DELIVERED',
    })
    const noSecretBody = JSON.stringify({
      eventId: 'evt-webhook-no-secret',
      providerMessageId: 'prov-webhook-no-secret',
      status: 'DELIVERED',
    })

    const baseline = await postInbound(
      PROVIDER_A,
      baselineBody,
      'b'.repeat(64),
    )
    const unknown = await postInbound(
      PROVIDER_A,
      unknownBody,
      'c'.repeat(64),
    )
    const noSecret = await postInbound(
      PROVIDER_A,
      noSecretBody,
      'd'.repeat(64),
    )

    expect(baseline.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(noSecret.status).toBe(401)

    const baselineProblem = canonicalProblemFields(
      await readJson<ProblemBody>(baseline),
    )
    expect(
      canonicalProblemFields(await readJson<ProblemBody>(unknown)),
    ).toEqual(baselineProblem)
    expect(
      canonicalProblemFields(await readJson<ProblemBody>(noSecret)),
    ).toEqual(baselineProblem)

    expect((await selectMessage('msg-webhook-no-secret'))?.status).toBe(
      'SENT',
    )
    expect(await countWebhookEvents()).toBe(0)
  })

  it('acknowledges a duplicate event idempotently with a single row', async () => {
    await seedMessage({
      id: 'msg-webhook-duplicate',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-duplicate',
    })

    const rawBody = JSON.stringify({
      eventId: 'evt-webhook-duplicate',
      providerMessageId: 'prov-webhook-duplicate',
      status: 'DELIVERED',
    })
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const first = await postInbound(PROVIDER_A, rawBody, signature)
    expect(first.status).toBe(200)
    expect(await readJson<InboundAckBody>(first)).toMatchObject({
      received: true,
      duplicate: false,
      status: 'DELIVERED',
    })

    const second = await postInbound(PROVIDER_A, rawBody, signature)
    expect(second.status).toBe(200)
    expect(await readJson<InboundAckBody>(second)).toMatchObject({
      received: true,
      duplicate: true,
      messageId: 'msg-webhook-duplicate',
      status: 'DELIVERED',
    })

    expect(await countWebhookEvents()).toBe(1)
    expect((await selectMessage('msg-webhook-duplicate'))?.status).toBe(
      'DELIVERED',
    )
  })

  it('does not overwrite QUEUED or PROCESSING messages (H2 guard)', async () => {
    await seedMessage({
      id: 'msg-webhook-queued',
      tenantId: TENANT_A,
      status: 'QUEUED',
      providerMessageId: 'prov-webhook-queued',
    })
    await seedMessage({
      id: 'msg-webhook-processing',
      tenantId: TENANT_A,
      status: 'PROCESSING',
      providerMessageId: 'prov-webhook-processing',
    })

    for (const target of [
      {
        messageId: 'msg-webhook-queued',
        providerMessageId: 'prov-webhook-queued',
        eventId: 'evt-webhook-queued',
        status: 'QUEUED',
      },
      {
        messageId: 'msg-webhook-processing',
        providerMessageId: 'prov-webhook-processing',
        eventId: 'evt-webhook-processing',
        status: 'PROCESSING',
      },
    ]) {
      const rawBody = JSON.stringify({
        eventId: target.eventId,
        providerMessageId: target.providerMessageId,
        status: 'DELIVERED',
      })
      const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

      const response = await postInbound(PROVIDER_A, rawBody, signature)

      expect(response.status).toBe(200)
      expect(await readJson<InboundAckBody>(response)).toMatchObject({
        received: true,
        duplicate: false,
        messageId: target.messageId,
        status: target.status,
      })
      expect((await selectMessage(target.messageId))?.status).toBe(
        target.status,
      )
    }

    // Premature callbacks must leave no dedupe row behind, otherwise the
    // provider's retry after `SENT` would be swallowed as a duplicate.
    expect(await countWebhookEvents()).toBe(0)
  })

  it('drops a premature PROCESSING callback and applies the provider retry after SENT', async () => {
    await seedMessage({
      id: 'msg-webhook-premature',
      tenantId: TENANT_A,
      status: 'PROCESSING',
      providerMessageId: 'prov-webhook-premature',
    })

    const rawBody = JSON.stringify({
      eventId: 'evt-webhook-premature',
      providerMessageId: 'prov-webhook-premature',
      status: 'DELIVERED',
    })
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const premature = await postInbound(PROVIDER_A, rawBody, signature)
    expect(premature.status).toBe(200)
    expect(await readJson<InboundAckBody>(premature)).toMatchObject({
      received: true,
      duplicate: false,
      messageId: 'msg-webhook-premature',
      status: 'PROCESSING',
    })

    expect((await selectMessage('msg-webhook-premature'))?.status).toBe(
      'PROCESSING',
    )
    expect(await countWebhookEvents()).toBe(0)

    // The queue consumer owns the message and finally marks it `SENT`.
    await env.DB.prepare(
      "UPDATE messages SET status = 'SENT' WHERE id = ?",
    )
      .bind('msg-webhook-premature')
      .run()

    const retry = await postInbound(PROVIDER_A, rawBody, signature)
    expect(retry.status).toBe(200)
    expect(await readJson<InboundAckBody>(retry)).toMatchObject({
      received: true,
      duplicate: false,
      messageId: 'msg-webhook-premature',
      status: 'DELIVERED',
    })

    expect((await selectMessage('msg-webhook-premature'))?.status).toBe(
      'DELIVERED',
    )
    expect(await countWebhookEvents()).toBe(1)
  })

  it('rejects an external event id bound to another message with 409 CONFLICT', async () => {
    const tenantC = 'ten_webhook_c'
    const tenantCSecret = 'webhook-secret-tenant-c-0123456789'
    await seedTenant(tenantC, tenantCSecret)

    await seedMessage({
      id: 'msg-webhook-conflict-first',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-conflict-first',
    })
    await seedMessage({
      id: 'msg-webhook-conflict-same-tenant',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-conflict-same-tenant',
    })
    await seedMessage({
      id: 'msg-webhook-conflict-cross-tenant',
      tenantId: tenantC,
      status: 'SENT',
      providerMessageId: 'prov-webhook-conflict-cross-tenant',
    })

    const eventId = 'evt-webhook-conflict'
    const firstBody = JSON.stringify({
      eventId,
      providerMessageId: 'prov-webhook-conflict-first',
      status: 'DELIVERED',
    })
    const first = await postInbound(
      PROVIDER_A,
      firstBody,
      await hmacSha256Hex(TENANT_A_SECRET, firstBody),
    )
    expect(first.status).toBe(200)
    expect((await selectMessage('msg-webhook-conflict-first'))?.status).toBe(
      'DELIVERED',
    )

    const cases: ReadonlyArray<{
      readonly label: string
      readonly providerMessageId: string
      readonly secret: string
      readonly messageId: string
    }> = [
      {
        label: 'same tenant',
        providerMessageId: 'prov-webhook-conflict-same-tenant',
        secret: TENANT_A_SECRET,
        messageId: 'msg-webhook-conflict-same-tenant',
      },
      {
        label: 'other tenant',
        providerMessageId: 'prov-webhook-conflict-cross-tenant',
        secret: tenantCSecret,
        messageId: 'msg-webhook-conflict-cross-tenant',
      },
    ]

    for (const testCase of cases) {
      const rawBody = JSON.stringify({
        eventId,
        providerMessageId: testCase.providerMessageId,
        status: 'FAILED',
        failureCode: 'SHOULD_NOT_APPLY',
      })
      const response = await postInbound(
        PROVIDER_A,
        rawBody,
        await hmacSha256Hex(testCase.secret, rawBody),
      )

      expect(response.status, testCase.label).toBe(409)
      expect(response.headers.get('content-type')).toContain(
        'application/problem+json',
      )

      const problem = await readJson<ProblemBody>(response)
      expect(problem).toMatchObject({
        type: `${PROBLEM_TYPE_BASE_URL}conflict`,
        title: 'Conflict',
        status: 409,
        code: 'CONFLICT',
      })

      const stored = await selectMessage(testCase.messageId)
      expect(stored?.status, testCase.label).toBe('SENT')
      expect(stored?.failure_code, testCase.label).toBeNull()
    }

    expect(await countWebhookEvents()).toBe(1)
  })

  it('keeps failure_code NULL for a DELIVERED callback that carries one', async () => {
    await seedMessage({
      id: 'msg-webhook-delivered-failure-code',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-delivered-failure-code',
    })

    const rawBody = JSON.stringify({
      eventId: 'evt-webhook-delivered-failure-code',
      providerMessageId: 'prov-webhook-delivered-failure-code',
      status: 'DELIVERED',
      failureCode: 'PROVIDER_NOISE',
    })
    const response = await postInbound(
      PROVIDER_A,
      rawBody,
      await hmacSha256Hex(TENANT_A_SECRET, rawBody),
    )

    expect(response.status).toBe(200)
    expect(await readJson<InboundAckBody>(response)).toMatchObject({
      received: true,
      duplicate: false,
      messageId: 'msg-webhook-delivered-failure-code',
      status: 'DELIVERED',
    })

    const stored = await selectMessage('msg-webhook-delivered-failure-code')
    expect(stored).toMatchObject({
      status: 'DELIVERED',
      failure_code: null,
    })
  })

  it('never leaks the secret, signature or raw body into logs or responses', async () => {
    const consoleDebug = vi
      .spyOn(console, 'debug')
      .mockImplementation(() => {})
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {})

    await seedMessage({
      id: 'msg-webhook-zero-leak',
      tenantId: TENANT_A,
      status: 'SENT',
      providerMessageId: 'prov-webhook-zero-leak',
    })

    const rawBody =
      '{ "eventId" : "evt-webhook-zero-leak", "providerMessageId" : "prov-webhook-zero-leak", "status" : "DELIVERED" }'
    const signature = await hmacSha256Hex(TENANT_A_SECRET, rawBody)

    const validResponse = await postInbound(
      PROVIDER_A,
      rawBody,
      `sha256=${signature}`,
    )
    const validResponseText = await validResponse.text()
    expect(validResponse.status).toBe(200)

    const invalidResponse = await postInbound(
      PROVIDER_A,
      rawBody,
      'f'.repeat(64),
    )
    const invalidResponseText = await invalidResponse.text()
    expect(invalidResponse.status).toBe(401)

    const logOutput = [
      ...consoleDebug.mock.calls,
      ...consoleInfo.mock.calls,
      ...consoleWarn.mock.calls,
      ...consoleError.mock.calls,
    ]
      .map((args) => JSON.stringify(args))
      .join('\n')

    for (const secret of [TENANT_A_SECRET, signature, rawBody]) {
      expect(logOutput).not.toContain(secret)
      expect(validResponseText).not.toContain(secret)
      expect(invalidResponseText).not.toContain(secret)
    }
  })
})
