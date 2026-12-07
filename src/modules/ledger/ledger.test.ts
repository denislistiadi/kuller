/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Ledger module suite (T11).
 *
 * Part A exercises `LedgerService` as plain TypeScript with an in-memory
 * `LedgerRepo` fake and a capturing logger: no Hono and no D1.
 *
 * Part B mounts a realistic HTTP app (`createRouter`, `requestContext`,
 * `services`, `authenticate`, `ledgerRoutes`, RFC 9457 `onError`) and runs it
 * inside `@cloudflare/vitest-pool-workers` against the real local D1 database
 * created by `applyD1Migrations`. Repository/Drizzle behaviour is never mocked.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMiddleware } from 'hono/factory'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppEnv } from '../../env'
import { authenticate } from '../../middleware/authenticate'
import { requestContext } from '../../middleware/request-context'
import type { Permission, Principal } from '../../shared/authz'
import { sha256Hex } from '../../shared/crypto'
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
import { D1IdentityRepo, IdentityService } from '../identity'
import { D1WebhooksRepo, WebhooksService } from '../webhooks'
import {
  D1LedgerRepo,
  LedgerService,
  ledgerRoutes,
  type LedgerEntriesPage,
  type LedgerEntryRecord,
  type LedgerMutationInput,
  type LedgerMutationResult,
  type LedgerRepo,
  type ListEntriesInput,
  type TopUpInput,
  type TopUpResult,
  type WalletBalance,
} from './index'

const ISO_NOW = '2026-12-03T00:00:00.000Z'
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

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

function walletFixture(
  tenantId: string,
  availableCredits: number,
  reservedCredits: number,
): WalletBalance {
  return {
    tenantId,
    availableCredits,
    reservedCredits,
    updatedAt: ISO_NOW,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Part A: LedgerService with an in-memory repo
// ---------------------------------------------------------------------------

const PRINCIPAL: Principal = {
  tenantId: 'ten_unit',
  apiKeyId: 'key_actor_unit',
  permissions: ['ledger:read', 'ledger:topup'],
}

interface RecordedMutation {
  readonly tenantId: string
  readonly input: LedgerMutationInput
}

interface RecordedTopUp {
  readonly tenantId: string
  readonly input: TopUpInput
}

interface RecordedListEntries {
  readonly tenantId: string
  readonly input: ListEntriesInput
}

class FakeLedgerRepo implements LedgerRepo {
  wallet: WalletBalance | null = null
  readonly getBalanceCalls: string[] = []
  readonly topUpCalls: RecordedTopUp[] = []
  readonly reserveCalls: RecordedMutation[] = []
  readonly settleCalls: RecordedMutation[] = []
  readonly releaseCalls: RecordedMutation[] = []
  readonly listEntriesCalls: RecordedListEntries[] = []
  nextListEntriesPage: LedgerEntriesPage = { items: [], nextCursor: null }
  reserveError: AppError | null = null
  topUpApplied = true

  async getBalance(tenantId: string): Promise<WalletBalance | null> {
    this.getBalanceCalls.push(tenantId)
    return this.wallet
  }

  async reserveAtomic(
    tenantId: string,
    input: LedgerMutationInput,
  ): Promise<LedgerMutationResult> {
    this.reserveCalls.push({ tenantId, input })
    if (this.reserveError !== null) throw this.reserveError
    return {
      entry: this.mutationEntry(tenantId, 'RESERVE', input),
      applied: true,
    }
  }

  async settleAtomic(
    tenantId: string,
    input: LedgerMutationInput,
  ): Promise<LedgerMutationResult> {
    this.settleCalls.push({ tenantId, input })
    return {
      entry: this.mutationEntry(tenantId, 'SETTLE', input),
      applied: true,
    }
  }

  async releaseAtomic(
    tenantId: string,
    input: LedgerMutationInput,
  ): Promise<LedgerMutationResult> {
    this.releaseCalls.push({ tenantId, input })
    return {
      entry: this.mutationEntry(tenantId, 'RELEASE', input),
      applied: true,
    }
  }

  async topUpAtomic(
    tenantId: string,
    input: TopUpInput,
  ): Promise<TopUpResult> {
    this.topUpCalls.push({ tenantId, input })

    const previous = this.wallet
    const wallet: WalletBalance = {
      tenantId,
      availableCredits:
        (previous === null ? 0 : previous.availableCredits) + input.amount,
      reservedCredits: previous === null ? 0 : previous.reservedCredits,
      updatedAt: input.createdAt,
    }
    this.wallet = wallet

    return {
      entry: {
        id: input.entryId,
        tenantId,
        messageId: null,
        entryType: 'TOPUP',
        amount: input.amount,
        balanceAfter: wallet.availableCredits,
        requestId: input.requestId,
        createdAt: input.createdAt,
      },
      wallet,
      applied: this.topUpApplied,
    }
  }

  async listEntries(
    tenantId: string,
    input: ListEntriesInput,
  ): Promise<LedgerEntriesPage> {
    this.listEntriesCalls.push({ tenantId, input })
    return this.nextListEntriesPage
  }

  private mutationEntry(
    tenantId: string,
    entryType: LedgerEntryRecord['entryType'],
    input: LedgerMutationInput,
  ): LedgerEntryRecord {
    return {
      id: input.id,
      tenantId,
      messageId: input.messageId,
      entryType,
      amount: input.amount,
      balanceAfter: this.wallet === null ? 0 : this.wallet.availableCredits,
      requestId: input.requestId,
      createdAt: input.createdAt,
    }
  }
}

describe('LedgerService (unit)', () => {
  it('returns a clean 0/0 snapshot when the tenant has no wallet', async () => {
    const repo = new FakeLedgerRepo()
    const service = new LedgerService(repo, createFakeLogger().logger)

    await expect(service.getBalance(PRINCIPAL)).resolves.toEqual({
      availableCredits: 0,
      reservedCredits: 0,
    })
    expect(repo.getBalanceCalls).toEqual([PRINCIPAL.tenantId])
  })

  it('returns the stored wallet snapshot when one exists', async () => {
    const repo = new FakeLedgerRepo()
    repo.wallet = walletFixture(PRINCIPAL.tenantId, 7, 3)
    const service = new LedgerService(repo, createFakeLogger().logger)

    await expect(service.getBalance(PRINCIPAL)).resolves.toEqual({
      availableCredits: 7,
      reservedCredits: 3,
    })
  })

  it('topUp forwards the idempotency key and logs the applied flag', async () => {
    const repo = new FakeLedgerRepo()
    const { logger, entries } = createFakeLogger()
    const service = new LedgerService(repo, logger)

    const receipt = await service.topUp(
      PRINCIPAL,
      { amount: 5, idempotencyKey: '  idem-unit-first  ' },
      'req-topup-first',
    )

    expect(receipt.applied).toBe(true)
    expect(receipt.balance).toEqual({
      availableCredits: 5,
      reservedCredits: 0,
    })
    expect(receipt.entry).toMatchObject({
      entryType: 'TOPUP',
      messageId: null,
      amount: 5,
      balanceAfter: 5,
      requestId: 'req-topup-first',
    })
    expect(receipt.entry.id).toMatch(UUID_PATTERN)
    expect(receipt.entry.createdAt).toMatch(ISO_TIMESTAMP_PATTERN)

    const call = repo.topUpCalls[0]
    if (call === undefined) throw new Error('Expected a top-up call')
    expect(call.tenantId).toBe(PRINCIPAL.tenantId)
    expect(call.input.entryId).toMatch(UUID_PATTERN)
    expect(call.input.amount).toBe(5)
    expect(call.input.idempotencyKey).toBe('idem-unit-first')
    expect(call.input.requestId).toBe('req-topup-first')
    expect(call.input.createdAt).toMatch(ISO_TIMESTAMP_PATTERN)
    expect(call.input.audit.id).toMatch(UUID_PATTERN)
    expect(call.input.audit).toMatchObject({
      actorId: PRINCIPAL.apiKeyId,
      action: 'ledger.topup',
      entity: 'tenant_wallet',
      entityId: PRINCIPAL.tenantId,
    })

    const logLine = entries.find(
      (entry) => entry.msg === 'ledger.topup.completed',
    )
    expect(logLine?.fields).toMatchObject({
      tenant_id: PRINCIPAL.tenantId,
      actor_api_key_id: PRINCIPAL.apiKeyId,
      entry_id: receipt.entry.id,
      amount: 5,
      balance_after: 5,
      applied: true,
    })
  })

  it('topUp reports a replayed receipt without hiding the applied flag', async () => {
    const repo = new FakeLedgerRepo()
    repo.topUpApplied = false
    const { logger, entries } = createFakeLogger()
    const service = new LedgerService(repo, logger)

    const receipt = await service.topUp(
      PRINCIPAL,
      { amount: 2, idempotencyKey: 'idem-unit-replay' },
      'req-topup-replay',
    )

    expect(receipt.applied).toBe(false)
    expect(
      entries.find((entry) => entry.msg === 'ledger.topup.completed')?.fields,
    ).toMatchObject({ applied: false })
  })

  it('delegates reserve, settle and release with generated ids and structured logs', async () => {
    const repo = new FakeLedgerRepo()
    repo.wallet = walletFixture(PRINCIPAL.tenantId, 10, 0)
    const { logger, entries } = createFakeLogger()
    const service = new LedgerService(repo, logger)

    const reserved = await service.reserve(PRINCIPAL, {
      messageId: 'msg-unit-1',
      amount: 2,
      requestId: 'req-reserve',
    })
    const settled = await service.settle(PRINCIPAL.tenantId, {
      messageId: 'msg-unit-1',
      amount: 2,
      requestId: 'req-settle',
    })
    const released = await service.release(PRINCIPAL.tenantId, {
      messageId: 'msg-unit-2',
      amount: 1,
      requestId: 'req-release',
    })

    expect(reserved.applied).toBe(true)
    expect(settled.applied).toBe(true)
    expect(released.applied).toBe(true)

    const reserveCall = repo.reserveCalls[0]
    const settleCall = repo.settleCalls[0]
    const releaseCall = repo.releaseCalls[0]
    if (
      reserveCall === undefined ||
      settleCall === undefined ||
      releaseCall === undefined
    ) {
      throw new Error('Expected one call per mutation')
    }

    expect(reserveCall.tenantId).toBe(PRINCIPAL.tenantId)
    expect(reserveCall.input).toMatchObject({
      messageId: 'msg-unit-1',
      amount: 2,
      requestId: 'req-reserve',
    })
    expect(reserveCall.input.id).toMatch(UUID_PATTERN)
    expect(settleCall.input).toMatchObject({
      messageId: 'msg-unit-1',
      amount: 2,
      requestId: 'req-settle',
    })
    expect(releaseCall.input).toMatchObject({
      messageId: 'msg-unit-2',
      amount: 1,
      requestId: 'req-release',
    })

    const reserveLog = entries.find(
      (entry) => entry.msg === 'ledger.reserve.completed',
    )
    const settleLog = entries.find(
      (entry) => entry.msg === 'ledger.settle.completed',
    )
    const releaseLog = entries.find(
      (entry) => entry.msg === 'ledger.release.completed',
    )

    expect(reserveLog?.fields).toMatchObject({
      tenant_id: PRINCIPAL.tenantId,
      actor_api_key_id: PRINCIPAL.apiKeyId,
      message_id: 'msg-unit-1',
      entry_id: reserved.entry.id,
      amount: 2,
      applied: true,
    })
    expect(settleLog?.fields).toMatchObject({
      message_id: 'msg-unit-1',
      entry_id: settled.entry.id,
    })
    expect(releaseLog?.fields).toMatchObject({
      message_id: 'msg-unit-2',
      entry_id: released.entry.id,
    })
    expect(settleLog?.fields).not.toHaveProperty('actor_api_key_id')
    expect(releaseLog?.fields).not.toHaveProperty('actor_api_key_id')
  })

  it('rejects invalid amounts, top-up caps and idempotency keys before touching the repo', async () => {
    const repo = new FakeLedgerRepo()
    const service = new LedgerService(repo, createFakeLogger().logger)

    const cases: readonly number[] = [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]

    for (const amount of cases) {
      await expect(
        service.topUp(
          PRINCIPAL,
          { amount, idempotencyKey: 'idem-invalid' },
          'req-invalid',
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
      await expect(
        service.reserve(PRINCIPAL, {
          messageId: 'msg-invalid',
          amount,
          requestId: 'req-invalid',
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
    }

    await expect(
      service.topUp(
        PRINCIPAL,
        { amount: 1_000_000_001, idempotencyKey: 'idem-cap' },
        'req-invalid',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    for (const idempotencyKey of ['', '   ', 'a'.repeat(257)]) {
      await expect(
        service.topUp(
          PRINCIPAL,
          { amount: 1, idempotencyKey },
          'req-invalid',
        ),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
    }

    await expect(
      service.topUp(
        PRINCIPAL,
        { amount: 1, idempotencyKey: 'idem-request-id' },
        '   ',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })

    expect(repo.topUpCalls).toHaveLength(0)
    expect(repo.reserveCalls).toHaveLength(0)
  })

  it('rejects blank message ids for reserve, settle and release before touching the repo', async () => {
    const repo = new FakeLedgerRepo()
    const service = new LedgerService(repo, createFakeLogger().logger)

    for (const messageId of ['', '   ']) {
      const command = {
        messageId,
        amount: 1,
        requestId: 'req-blank-message',
      }

      await expect(
        service.reserve(PRINCIPAL, command),
      ).rejects.toMatchObject({
        code: 'VALIDATION',
        status: 422,
        message: 'Message id is required',
      })
      await expect(
        service.settle(PRINCIPAL.tenantId, command),
      ).rejects.toMatchObject({
        code: 'VALIDATION',
        status: 422,
        message: 'Message id is required',
      })
      await expect(
        service.release(PRINCIPAL.tenantId, command),
      ).rejects.toMatchObject({
        code: 'VALIDATION',
        status: 422,
        message: 'Message id is required',
      })
    }

    expect(repo.reserveCalls).toHaveLength(0)
    expect(repo.settleCalls).toHaveLength(0)
    expect(repo.releaseCalls).toHaveLength(0)
  })

  it('trims request ids, message ids and idempotency keys before delegating', async () => {
    const repo = new FakeLedgerRepo()
    const service = new LedgerService(repo, createFakeLogger().logger)

    await service.reserve(PRINCIPAL, {
      messageId: '  msg-trimmed  ',
      amount: 1,
      requestId: '  req-trimmed  ',
    })

    expect(repo.reserveCalls[0]?.input).toMatchObject({
      messageId: 'msg-trimmed',
      requestId: 'req-trimmed',
    })

    const receipt = await service.topUp(
      PRINCIPAL,
      { amount: 1, idempotencyKey: '  idem-topup-trimmed  ' },
      '  req-topup-trimmed  ',
    )
    expect(receipt.entry.requestId).toBe('req-topup-trimmed')
    expect(repo.topUpCalls[0]?.input.idempotencyKey).toBe(
      'idem-topup-trimmed',
    )
  })

  it('propagates repository domain errors without logging a false completion', async () => {
    const repo = new FakeLedgerRepo()
    repo.reserveError = new AppError('INSUFFICIENT_CREDITS')
    const { logger, entries } = createFakeLogger()
    const service = new LedgerService(repo, logger)

    await expect(
      service.reserve(PRINCIPAL, {
        messageId: 'msg-insufficient',
        amount: 1,
        requestId: 'req-insufficient',
      }),
    ).rejects.toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      status: 402,
    })

    expect(
      entries.some((entry) => entry.msg === 'ledger.reserve.completed'),
    ).toBe(false)
  })

  it('delegates listEntries with the principal tenant and cursor page input', async () => {
    const repo = new FakeLedgerRepo()
    const entry: LedgerEntryRecord = {
      id: 'entry-unit',
      tenantId: PRINCIPAL.tenantId,
      messageId: null,
      entryType: 'TOPUP',
      amount: 1,
      balanceAfter: 1,
      requestId: 'req-unit',
      createdAt: ISO_NOW,
    }
    repo.nextListEntriesPage = { items: [entry], nextCursor: 'next-unit' }
    const service = new LedgerService(repo, createFakeLogger().logger)

    const page = await service.listEntries(PRINCIPAL, {
      limit: 20,
      cursor: 'cursor-unit',
    })

    expect(page).toEqual({ items: [entry], nextCursor: 'next-unit' })
    expect(repo.listEntriesCalls[0]).toEqual({
      tenantId: PRINCIPAL.tenantId,
      input: { limit: 20, cursor: 'cursor-unit' },
    })
  })
})

// ---------------------------------------------------------------------------
// Part B: HTTP contract + real local D1 (vitest-pool-workers)
// ---------------------------------------------------------------------------

const TENANT_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

const KEY_READ = `klr_live_${'a'.repeat(64)}`
const KEY_TOPUP = `klr_live_${'b'.repeat(64)}`
const KEY_NO_LEDGER = `klr_live_${'d'.repeat(64)}`
const KEY_B_FULL = `klr_live_${'e'.repeat(64)}`

const KEY_ID_READ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const KEY_ID_TOPUP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const KEY_ID_NO_LEDGER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const KEY_ID_B_FULL = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

interface WalletBalanceBody {
  availableCredits: number
  reservedCredits: number
}

interface LedgerEntryBody {
  id: string
  messageId: string | null
  entryType: string
  amount: number
  balanceAfter: number
  createdAt: string
}

interface TopUpResponseBody {
  entry: LedgerEntryBody
  balance: WalletBalanceBody
}

interface ListEntriesBody {
  items: LedgerEntryBody[]
  nextCursor: string | null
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

interface WalletRow {
  available_credits: number
  reserved_credits: number
}

interface LedgerEntryRow {
  id: string
  tenant_id: string
  message_id: string | null
  entry_type: string
  amount: number
  balance_after: number
  request_id: string
  created_at: string
}

interface AuditRow {
  id: string
  tenant_id: string
  actor_id: string
  action: string
  entity: string
  entity_id: string
  before_json: string | null
  after_json: string | null
  request_id: string
  created_at: string
}

/**
 * Dispatch is part of the one explicit `Services` graph but is never exercised
 * by the ledger suite, so its queue port is a no-op.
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
  .route('/v1/ledger', ledgerRoutes)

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

function keyedInit(apiKey: string, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers)
  headers.set('X-Api-Key', apiKey)
  return { ...init, headers }
}

function topUpInit(
  apiKey: string,
  amount: number,
  idempotencyKey = 'idem-test',
): RequestInit {
  const headers = new Headers({
    'content-type': 'application/json',
    'Idempotency-Key': idempotencyKey,
    'X-Api-Key': apiKey,
  })

  return {
    method: 'POST',
    headers,
    body: JSON.stringify({ amount }),
  }
}

function rawTopUpInit(
  apiKey: string,
  body: unknown,
  idempotencyKey: string | null = 'idem-test',
): RequestInit {
  const headers = new Headers({
    'content-type': 'application/json',
    'X-Api-Key': apiKey,
  })
  if (idempotencyKey !== null) {
    headers.set('Idempotency-Key', idempotencyKey)
  }

  return { method: 'POST', headers, body: JSON.stringify(body) }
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
      'Seeded ledger key',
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

async function seedLedgerEntry(input: {
  id: string
  tenantId: string
  entryType?: 'TOPUP' | 'RESERVE' | 'SETTLE' | 'RELEASE'
  amount: number
  balanceAfter: number
  createdAt: string
  messageId?: string | null
  requestId?: string
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO ledger_entries (id, tenant_id, message_id, entry_type, amount, balance_after, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.messageId ?? null,
      input.entryType ?? 'TOPUP',
      input.amount,
      input.balanceAfter,
      input.requestId ?? 'req-seed',
      input.createdAt,
    )
    .run()
}

async function selectWallet(tenantId: string): Promise<WalletRow | null> {
  return env.DB.prepare(
    'SELECT available_credits, reserved_credits FROM tenant_wallets WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<WalletRow>()
}

async function selectEntry(id: string): Promise<LedgerEntryRow | null> {
  return env.DB.prepare(
    'SELECT id, tenant_id, message_id, entry_type, amount, balance_after, request_id, created_at FROM ledger_entries WHERE id = ?',
  )
    .bind(id)
    .first<LedgerEntryRow>()
}

async function selectAuditByRequestId(
  tenantId: string,
  requestId: string,
): Promise<AuditRow | null> {
  return env.DB.prepare(
    'SELECT id, tenant_id, actor_id, action, entity, entity_id, before_json, after_json, request_id, created_at FROM audit_logs WHERE tenant_id = ? AND request_id = ? ORDER BY id DESC LIMIT 1',
  )
    .bind(tenantId, requestId)
    .first<AuditRow>()
}

async function countEntriesForMessage(
  tenantId: string,
  messageId: string,
): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM ledger_entries WHERE tenant_id = ? AND message_id = ?',
  )
    .bind(tenantId, messageId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

async function countTopUpsForTenant(tenantId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM ledger_entries WHERE tenant_id = ? AND entry_type = 'TOPUP'",
  )
    .bind(tenantId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

async function countAuditsForTenant(tenantId: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS total FROM audit_logs WHERE tenant_id = ?',
  )
    .bind(tenantId)
    .first<{ total: number }>()
  return row?.total ?? 0
}

function createD1LedgerService(): LedgerService {
  return new LedgerService(
    new D1LedgerRepo(drizzle(env.DB)),
    createFakeLogger().logger,
  )
}

const D1_PRINCIPAL: Principal = {
  tenantId: TENANT_A,
  apiKeyId: KEY_ID_TOPUP,
  permissions: ['ledger:read', 'ledger:topup'],
}

describe('Ledger HTTP & D1 integration', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  })

  beforeEach(async () => {
    await seedTenant(TENANT_A)
    await seedTenant(TENANT_B)

    await seedApiKey({
      id: KEY_ID_READ,
      tenantId: TENANT_A,
      key: KEY_READ,
      permissions: ['ledger:read'],
    })
    await seedApiKey({
      id: KEY_ID_TOPUP,
      tenantId: TENANT_A,
      key: KEY_TOPUP,
      permissions: ['ledger:topup'],
    })
    await seedApiKey({
      id: KEY_ID_NO_LEDGER,
      tenantId: TENANT_A,
      key: KEY_NO_LEDGER,
      permissions: ['message:read'],
    })
    await seedApiKey({
      id: KEY_ID_B_FULL,
      tenantId: TENANT_B,
      key: KEY_B_FULL,
      permissions: ['ledger:read', 'ledger:topup'],
    })
  })

  describe('balance and top-up', () => {
    it('reports 0/0 before the wallet exists and the updated balance after top-up', async () => {
      const initial = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_READ),
        env,
      )
      expect(initial.status).toBe(200)
      expect(await readJson<WalletBalanceBody>(initial)).toEqual({
        availableCredits: 0,
        reservedCredits: 0,
      })
      expect(await selectWallet(TENANT_A)).toBeNull()

      const topUp = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 7, 'idem-balance-1'),
        env,
      )
      expect(topUp.status).toBe(201)

      const body = await readJson<TopUpResponseBody>(topUp)
      expect(body.balance).toEqual({
        availableCredits: 7,
        reservedCredits: 0,
      })
      expect(body.entry).toMatchObject({
        entryType: 'TOPUP',
        messageId: null,
        amount: 7,
        balanceAfter: 7,
      })
      expect(body.entry.id).toMatch(UUID_PATTERN)
      expect(body.entry.createdAt).toMatch(ISO_TIMESTAMP_PATTERN)

      const after = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_READ),
        env,
      )
      expect(after.status).toBe(200)
      expect(await readJson<WalletBalanceBody>(after)).toEqual({
        availableCredits: 7,
        reservedCredits: 0,
      })

      // Tenant B remains untouched and wallet-less after Tenant A's top-up.
      const tenantB = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_B_FULL),
        env,
      )
      expect(tenantB.status).toBe(200)
      expect(await readJson<WalletBalanceBody>(tenantB)).toEqual({
        availableCredits: 0,
        reservedCredits: 0,
      })
      expect(await selectWallet(TENANT_B)).toBeNull()
    })

    it('writes the wallet, TOPUP entry and audit row with before/after snapshots', async () => {
      const first = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 10, 'idem-atomic-1'),
        env,
      )
      expect(first.status).toBe(201)
      const firstBody = await readJson<TopUpResponseBody>(first)
      const firstRequestId = first.headers.get('x-request-id')
      expect(firstRequestId).not.toBeNull()

      const walletAfterFirst = await selectWallet(TENANT_A)
      expect(walletAfterFirst).toMatchObject({
        available_credits: 10,
        reserved_credits: 0,
      })

      const entryAfterFirst = await selectEntry(firstBody.entry.id)
      expect(entryAfterFirst).toMatchObject({
        tenant_id: TENANT_A,
        message_id: null,
        entry_type: 'TOPUP',
        amount: 10,
        balance_after: 10,
        request_id: firstRequestId,
      })

      const auditAfterFirst = await selectAuditByRequestId(
        TENANT_A,
        firstRequestId ?? '',
      )
      expect(auditAfterFirst).toMatchObject({
        tenant_id: TENANT_A,
        actor_id: KEY_ID_TOPUP,
        action: 'ledger.topup',
        entity: 'tenant_wallet',
        entity_id: TENANT_A,
        request_id: firstRequestId,
        before_json: null,
      })
      expect(JSON.parse(auditAfterFirst?.after_json ?? 'null')).toEqual({
        availableCredits: 10,
        reservedCredits: 0,
      })

      // Reserve part of the balance so the next top-up has a non-trivial
      // pre-mutation snapshot (available and reserved both non-zero).
      await createD1LedgerService().reserve(D1_PRINCIPAL, {
        messageId: 'msg-atomic-snapshot',
        amount: 2,
        requestId: 'req-atomic-snapshot-reserve',
      })
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 8,
        reserved_credits: 2,
      })

      const second = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 5, 'idem-atomic-2'),
        env,
      )
      expect(second.status).toBe(201)
      const secondBody = await readJson<TopUpResponseBody>(second)
      const secondRequestId = second.headers.get('x-request-id')
      expect(secondRequestId).not.toBeNull()

      const walletAfterSecond = await selectWallet(TENANT_A)
      expect(walletAfterSecond).toMatchObject({
        available_credits: 13,
        reserved_credits: 2,
      })

      const entryAfterSecond = await selectEntry(secondBody.entry.id)
      expect(entryAfterSecond).toMatchObject({
        entry_type: 'TOPUP',
        amount: 5,
        balance_after: 13,
        request_id: secondRequestId,
      })

      const auditAfterSecond = await selectAuditByRequestId(
        TENANT_A,
        secondRequestId ?? '',
      )
      expect(auditAfterSecond).toMatchObject({
        actor_id: KEY_ID_TOPUP,
        action: 'ledger.topup',
        entity: 'tenant_wallet',
        entity_id: TENANT_A,
        request_id: secondRequestId,
      })
      expect(JSON.parse(auditAfterSecond?.before_json ?? 'null')).toEqual({
        availableCredits: 8,
        reservedCredits: 2,
      })
      expect(JSON.parse(auditAfterSecond?.after_json ?? 'null')).toEqual({
        availableCredits: 13,
        reservedCredits: 2,
      })

      // The second audit row points at a different request than the first.
      expect(auditAfterSecond?.id).not.toBe(auditAfterFirst?.id)
    })

    it('replays an identical top-up without crediting twice and rejects a different amount', async () => {
      const idempotencyKey = 'idem-http-replay'

      const first = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 5, idempotencyKey),
        env,
      )
      expect(first.status).toBe(201)
      expect(first.headers.get('idempotency-replayed')).toBeNull()
      const firstBody = await readJson<TopUpResponseBody>(first)

      const replay = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 5, idempotencyKey),
        env,
      )
      expect(replay.status).toBe(201)
      expect(replay.headers.get('idempotency-replayed')).toBe('true')
      const replayBody = await readJson<TopUpResponseBody>(replay)
      expect(replayBody.entry.id).toBe(firstBody.entry.id)
      expect(replayBody.balance).toEqual({
        availableCredits: 5,
        reservedCredits: 0,
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(await countTopUpsForTenant(TENANT_A)).toBe(1)
      expect(await countAuditsForTenant(TENANT_A)).toBe(1)

      const conflict = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 9, idempotencyKey),
        env,
      )
      expect(conflict.status).toBe(409)
      expect((await readJson<ProblemBody>(conflict)).code).toBe('CONFLICT')

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(await countTopUpsForTenant(TENANT_A)).toBe(1)
      expect(await countAuditsForTenant(TENANT_A)).toBe(1)
    })
  })

  describe('real D1 atomic reserve/settle/release', () => {
    it('rolls back fully when the wallet cannot fund a reservation', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 5, idempotencyKey: 'idem-topup-insufficient' },
        'req-topup-insufficient',
      )

      await expect(
        service.reserve(D1_PRINCIPAL, {
          messageId: 'msg-insufficient',
          amount: 6,
          requestId: 'req-insufficient',
        }),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_CREDITS',
        status: 402,
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-insufficient')).toBe(
        0,
      )
    })

    it('deduplicates RESERVE and rejects a conflicting amount without touching the balance', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 5, idempotencyKey: 'idem-topup-reserve' },
        'req-topup-reserve',
      )

      const first = await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-reserve',
        amount: 2,
        requestId: 'req-reserve-1',
      })
      expect(first.applied).toBe(true)

      const replay = await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-reserve',
        amount: 2,
        requestId: 'req-reserve-2',
      })
      expect(replay.applied).toBe(false)
      expect(replay.entry.id).toBe(first.entry.id)
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 3,
        reserved_credits: 2,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-reserve')).toBe(1)

      await expect(
        service.reserve(D1_PRINCIPAL, {
          messageId: 'msg-reserve',
          amount: 3,
          requestId: 'req-reserve-conflict',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 3,
        reserved_credits: 2,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-reserve')).toBe(1)
    })

    it('treats a RESERVE replay as idempotent even when the available balance is now below the amount', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 1, idempotencyKey: 'idem-topup-reserve-zero' },
        'req-topup-reserve-zero',
      )

      const first = await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-reserve-zero',
        amount: 1,
        requestId: 'req-reserve-zero-1',
      })
      expect(first.applied).toBe(true)
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 0,
        reserved_credits: 1,
      })

      const replay = await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-reserve-zero',
        amount: 1,
        requestId: 'req-reserve-zero-2',
      })
      expect(replay.applied).toBe(false)
      expect(replay.entry.id).toBe(first.entry.id)
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 0,
        reserved_credits: 1,
      })

      await expect(
        service.reserve(D1_PRINCIPAL, {
          messageId: 'msg-reserve-zero',
          amount: 2,
          requestId: 'req-reserve-zero-3',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 0,
        reserved_credits: 1,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-reserve-zero')).toBe(1)
    })

    it('rolls back an atomic top-up that would exceed the maximum safe balance', async () => {
      await seedWalletRow(TENANT_A, Number.MAX_SAFE_INTEGER - 5)
      const service = createD1LedgerService()

      await expect(
        service.topUp(
          D1_PRINCIPAL,
          { amount: 10, idempotencyKey: 'idem-topup-overflow' },
          'req-topup-overflow',
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION',
        status: 422,
        message: 'Top-up would exceed maximum safe wallet balance',
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: Number.MAX_SAFE_INTEGER - 5,
        reserved_credits: 0,
      })
      expect(await countTopUpsForTenant(TENANT_A)).toBe(0)
      expect(await countAuditsForTenant(TENANT_A)).toBe(0)

      const boundary = await service.topUp(
        D1_PRINCIPAL,
        { amount: 5, idempotencyKey: 'idem-topup-boundary' },
        'req-topup-boundary',
      )
      expect(boundary.balance.availableCredits).toBe(Number.MAX_SAFE_INTEGER)
    })

    it('deduplicates SETTLE, rejects a conflicting amount and leaves credits untouched', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 5, idempotencyKey: 'idem-topup-settle' },
        'req-topup-settle',
      )
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-settle',
        amount: 2,
        requestId: 'req-settle-reserve',
      })

      const settled = await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-settle',
        amount: 2,
        requestId: 'req-settle-1',
      })
      expect(settled.applied).toBe(true)

      const replay = await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-settle',
        amount: 2,
        requestId: 'req-settle-2',
      })
      expect(replay.applied).toBe(false)
      expect(replay.entry.id).toBe(settled.entry.id)
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 3,
        reserved_credits: 0,
      })

      await expect(
        service.settle(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-settle',
          amount: 1,
          requestId: 'req-settle-conflict',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 3,
        reserved_credits: 0,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-settle')).toBe(2)
    })

    it('deduplicates RELEASE and rejects a conflicting amount', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 5, idempotencyKey: 'idem-topup-release' },
        'req-topup-release',
      )
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-release',
        amount: 2,
        requestId: 'req-release-reserve',
      })

      const released = await service.release(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-release',
        amount: 2,
        requestId: 'req-release-1',
      })
      expect(released.applied).toBe(true)
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })

      const replay = await service.release(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-release',
        amount: 2,
        requestId: 'req-release-2',
      })
      expect(replay.applied).toBe(false)
      expect(replay.entry.id).toBe(released.entry.id)

      await expect(
        service.release(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-release',
          amount: 1,
          requestId: 'req-release-conflict',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-release')).toBe(2)
    })

    it('rejects RELEASE after SETTLE for the same message while another message stays in flight', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 10, idempotencyKey: 'idem-topup-terminal' },
        'req-topup-terminal',
      )
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-terminal',
        amount: 2,
        requestId: 'req-terminal-reserve',
      })
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-in-flight',
        amount: 3,
        requestId: 'req-in-flight-reserve',
      })
      await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-terminal',
        amount: 2,
        requestId: 'req-terminal-settle',
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 3,
      })

      await expect(
        service.release(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-terminal',
          amount: 2,
          requestId: 'req-terminal-release',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 3,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-terminal')).toBe(2)
      expect(await countEntriesForMessage(TENANT_A, 'msg-in-flight')).toBe(1)

      // The other in-flight reservation is still settleable and intact.
      await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-in-flight',
        amount: 3,
        requestId: 'req-in-flight-settle',
      })
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 5,
        reserved_credits: 0,
      })
    })

    it('rejects RELEASE and SETTLE without a RESERVE while another message stays in flight', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        { amount: 10, idempotencyKey: 'idem-topup-no-reserve' },
        'req-topup-no-reserve',
      )
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-in-flight',
        amount: 3,
        requestId: 'req-in-flight-reserve',
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 3,
      })

      await expect(
        service.release(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-never-reserved',
          amount: 1,
          requestId: 'req-release-no-reserve',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      await expect(
        service.settle(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-never-reserved',
          amount: 1,
          requestId: 'req-settle-no-reserve',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 3,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-never-reserved')).toBe(
        0,
      )
      expect(await countEntriesForMessage(TENANT_A, 'msg-in-flight')).toBe(1)

      // The other in-flight reservation is still intact and settleable.
      await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-in-flight',
        amount: 3,
        requestId: 'req-in-flight-settle',
      })
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 0,
      })
    })

    it('rejects SETTLE after RELEASE for the same message while another message stays in flight', async () => {
      const service = createD1LedgerService()
      await service.topUp(
        D1_PRINCIPAL,
        {
          amount: 10,
          idempotencyKey: 'idem-topup-settle-after-release',
        },
        'req-topup-settle-after-release',
      )
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-released',
        amount: 2,
        requestId: 'req-released-reserve',
      })
      await service.reserve(D1_PRINCIPAL, {
        messageId: 'msg-still-in-flight',
        amount: 3,
        requestId: 'req-still-in-flight-reserve',
      })
      await service.release(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-released',
        amount: 2,
        requestId: 'req-released-release',
      })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 3,
      })

      await expect(
        service.settle(D1_PRINCIPAL.tenantId, {
          messageId: 'msg-released',
          amount: 2,
          requestId: 'req-released-settle',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 })

      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 3,
      })
      expect(await countEntriesForMessage(TENANT_A, 'msg-released')).toBe(2)
      expect(await countEntriesForMessage(TENANT_A, 'msg-still-in-flight')).toBe(
        1,
      )

      // The other in-flight reservation is still intact and settleable.
      await service.settle(D1_PRINCIPAL.tenantId, {
        messageId: 'msg-still-in-flight',
        amount: 3,
        requestId: 'req-still-in-flight-settle',
      })
      expect(await selectWallet(TENANT_A)).toMatchObject({
        available_credits: 7,
        reserved_credits: 0,
      })
    })
  })

  describe('cursor pagination', () => {
    const A_ENTRY_IDS = [
      'a-entry-1',
      'a-entry-2',
      'a-entry-3',
      'a-entry-4',
      'a-entry-5',
      'a-entry-6',
    ] as const

    async function seedPaginationRows(): Promise<void> {
      await seedWalletRow(TENANT_A, 6)
      await seedWalletRow(TENANT_B, 1)

      await seedLedgerEntry({
        id: A_ENTRY_IDS[0],
        tenantId: TENANT_A,
        amount: 1,
        balanceAfter: 1,
        createdAt: '2026-12-03T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: A_ENTRY_IDS[1],
        tenantId: TENANT_A,
        amount: 2,
        balanceAfter: 3,
        createdAt: '2026-12-03T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: A_ENTRY_IDS[2],
        tenantId: TENANT_A,
        amount: 3,
        balanceAfter: 6,
        createdAt: '2026-12-03T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: A_ENTRY_IDS[3],
        tenantId: TENANT_A,
        amount: 4,
        balanceAfter: 10,
        createdAt: '2026-12-02T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: A_ENTRY_IDS[4],
        tenantId: TENANT_A,
        amount: 5,
        balanceAfter: 15,
        createdAt: '2026-12-01T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: A_ENTRY_IDS[5],
        tenantId: TENANT_A,
        amount: 6,
        balanceAfter: 21,
        createdAt: '2026-11-30T00:00:00.000Z',
      })
      await seedLedgerEntry({
        id: 'b-entry-1',
        tenantId: TENANT_B,
        amount: 1,
        balanceAfter: 1,
        createdAt: '2026-12-03T12:00:00.000Z',
      })
    }

    it('walks created_at DESC, id DESC without duplicates or gaps and isolates tenants', async () => {
      await seedPaginationRows()

      const collected: string[] = []
      let cursor: string | null = null
      let pages = 0

      do {
        const suffix: string =
          cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
        const response = await testApp.request(
          `/v1/ledger/entries?limit=2${suffix}`,
          keyedInit(KEY_READ),
          env,
        )
        expect(response.status).toBe(200)

        const body = await readJson<ListEntriesBody>(response)
        collected.push(...body.items.map((item) => item.id))
        cursor = body.nextCursor
        pages += 1
      } while (cursor !== null && pages < 10)

      expect(pages).toBe(3)
      expect(collected).toEqual([
        'a-entry-3',
        'a-entry-2',
        'a-entry-1',
        'a-entry-4',
        'a-entry-5',
        'a-entry-6',
      ])
      expect(new Set(collected).size).toBe(A_ENTRY_IDS.length)
      expect(collected.some((id) => id.startsWith('b-'))).toBe(false)

      const tenantB = await testApp.request(
        '/v1/ledger/entries?limit=50',
        keyedInit(KEY_B_FULL),
        env,
      )
      expect(tenantB.status).toBe(200)
      const tenantBBody = await readJson<ListEntriesBody>(tenantB)
      expect(tenantBBody.items.map((item) => item.id)).toEqual(['b-entry-1'])
    })

    it('rejects a malformed cursor, an over-long cursor and an out-of-range limit with 422', async () => {
      await seedPaginationRows()

      const malformed = await testApp.request(
        '/v1/ledger/entries?limit=2&cursor=%21not-base64',
        keyedInit(KEY_READ),
        env,
      )
      expect(malformed.status).toBe(422)
      expect(malformed.headers.get('content-type')).toContain(
        PROBLEM_CONTENT_TYPE,
      )
      expect((await readJson<ProblemBody>(malformed)).code).toBe('VALIDATION')

      const tooLong = `a${'b'.repeat(256)}`
      const overLongCursor = await testApp.request(
        `/v1/ledger/entries?cursor=${tooLong}`,
        keyedInit(KEY_READ),
        env,
      )
      expect(overLongCursor.status).toBe(422)

      const overLimit = await testApp.request(
        '/v1/ledger/entries?limit=51',
        keyedInit(KEY_READ),
        env,
      )
      expect(overLimit.status).toBe(422)

      const underLimit = await testApp.request(
        '/v1/ledger/entries?limit=0',
        keyedInit(KEY_READ),
        env,
      )
      expect(underLimit.status).toBe(422)

      const emptyLimit = await testApp.request(
        '/v1/ledger/entries?limit=',
        keyedInit(KEY_READ),
        env,
      )
      expect(emptyLimit.status).toBe(422)
    })
  })

  describe('security matrix & zero-leak', () => {
    it('returns 401 without a key and for an unknown key', async () => {
      const attempts = [
        { label: 'missing', init: {} },
        {
          label: 'unknown',
          init: keyedInit(`klr_live_${'f'.repeat(64)}`),
        },
      ]

      for (const attempt of attempts) {
        const response = await testApp.request(
          '/v1/ledger/balance',
          attempt.init,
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

    it('returns 403 when a key lacks the permission required by the route', async () => {
      const balance = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_NO_LEDGER),
        env,
      )
      expect(balance.status).toBe(403)

      const entries = await testApp.request(
        '/v1/ledger/entries',
        keyedInit(KEY_NO_LEDGER),
        env,
      )
      expect(entries.status).toBe(403)

      const topUp = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_NO_LEDGER, 1, 'idem-forbidden'),
        env,
      )
      expect(topUp.status).toBe(403)
      expect((await readJson<ProblemBody>(topUp)).code).toBe('FORBIDDEN')

      // `ledger:read` is not enough to top up.
      const readOnlyTopUp = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_READ, 1, 'idem-read-only'),
        env,
      )
      expect(readOnlyTopUp.status).toBe(403)
      expect((await readJson<ProblemBody>(readOnlyTopUp)).code).toBe(
        'FORBIDDEN',
      )

      // `ledger:topup` is not enough to read the balance or entries.
      const topUpOnlyBalance = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_TOPUP),
        env,
      )
      expect(topUpOnlyBalance.status).toBe(403)

      const topUpOnlyEntries = await testApp.request(
        '/v1/ledger/entries',
        keyedInit(KEY_TOPUP),
        env,
      )
      expect(topUpOnlyEntries.status).toBe(403)
    })

    it('returns 422 for invalid bodies, a missing Idempotency-Key and unsupported fields', async () => {
      const cases: ReadonlyArray<{
        readonly label: string
        readonly init: RequestInit
      }> = [
        {
          label: 'zero amount',
          init: rawTopUpInit(KEY_TOPUP, { amount: 0 }),
        },
        {
          label: 'negative amount',
          init: rawTopUpInit(KEY_TOPUP, { amount: -1 }),
        },
        {
          label: 'fractional amount',
          init: rawTopUpInit(KEY_TOPUP, { amount: 1.5 }),
        },
        {
          label: 'string amount',
          init: rawTopUpInit(KEY_TOPUP, { amount: '5' }),
        },
        {
          label: 'extra field',
          init: rawTopUpInit(KEY_TOPUP, { amount: 5, note: 'nope' }),
        },
        {
          label: 'over top-up cap',
          init: rawTopUpInit(KEY_TOPUP, { amount: 1_000_000_001 }),
        },
        {
          label: 'missing Idempotency-Key',
          init: rawTopUpInit(KEY_TOPUP, { amount: 5 }, null),
        },
        {
          label: 'empty Idempotency-Key',
          init: rawTopUpInit(KEY_TOPUP, { amount: 5 }, ''),
        },
        {
          label: 'whitespace Idempotency-Key',
          init: rawTopUpInit(KEY_TOPUP, { amount: 5 }, '   '),
        },
        {
          label: 'over-long Idempotency-Key',
          init: rawTopUpInit(KEY_TOPUP, { amount: 5 }, 'a'.repeat(257)),
        },
      ]

      for (const testCase of cases) {
        const response = await testApp.request(
          '/v1/ledger/topup',
          testCase.init,
          env,
        )
        expect(response.status, testCase.label).toBe(422)
        expect(
          response.headers.get('content-type'),
          testCase.label,
        ).toContain(PROBLEM_CONTENT_TYPE)

        const body = await readJson<ProblemBody>(response)
        expect(body.code, testCase.label).toBe('VALIDATION')
        expect(body.errors?.length ?? 0, testCase.label).toBeGreaterThan(0)
      }

      expect(await selectWallet(TENANT_A)).toBeNull()
    })

    it('never logs API keys and records tenant-scoped ledger logs', async () => {
      const debug = vi
        .spyOn(console, 'debug')
        .mockImplementation(() => undefined)
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined)

      const topUp = await testApp.request(
        '/v1/ledger/topup',
        topUpInit(KEY_TOPUP, 3, 'idem-log'),
        env,
      )
      expect(topUp.status).toBe(201)

      const balance = await testApp.request(
        '/v1/ledger/balance',
        keyedInit(KEY_READ),
        env,
      )
      expect(balance.status).toBe(200)

      const lines = [
        ...debug.mock.calls,
        ...info.mock.calls,
        ...warn.mock.calls,
        ...error.mock.calls,
      ]
        .map((call) => call[0])
        .filter((value): value is string => typeof value === 'string')
      const serialized = lines.join('\n')

      expect(serialized).not.toContain(KEY_TOPUP)
      expect(serialized).not.toContain(KEY_READ)

      const parsed = lines.map(
        (line) => JSON.parse(line) as Record<string, unknown>,
      )

      const topUpLog = parsed.find(
        (entry) => entry['msg'] === 'ledger.topup.completed',
      )
      expect(topUpLog).toMatchObject({
        tenant_id: TENANT_A,
        actor_api_key_id: KEY_ID_TOPUP,
        amount: 3,
        balance_after: 3,
      })

      const completed = parsed.find(
        (entry) =>
          entry['msg'] === 'request.completed' &&
          entry['route'] === '/v1/ledger/topup',
      )
      expect(completed).toMatchObject({
        tenant_id: TENANT_A,
        route: '/v1/ledger/topup',
        method: 'POST',
        status: 201,
      })
    })
  })
})
