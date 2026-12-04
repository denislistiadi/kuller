/**
 * Ledger business rules.
 *
 * Plain TypeScript only: this file must not import `hono`, `@hono/*`,
 * `drizzle-orm`, `node:*`, `Buffer` or `process.env`. The repository and logger
 * are injected through the constructor and no request-scoped state is kept at
 * module scope.
 *
 * All credit mutations are delegated to the repository, which performs each
 * wallet change and its append-only ledger/audit rows in ONE D1 batch. The
 * service only supplies validated amounts, ids, timestamps and audit context.
 */

import type { Principal } from '../../shared/authz'
import { AppError } from '../../shared/errors'
import type { Logger } from '../../shared/log'
import type {
  LedgerEntriesPage,
  LedgerEntryRecord,
  LedgerMutationResult,
  LedgerRepo,
  TopUpInput,
  WalletBalance,
} from './ledger.repo'

const TOPUP_AUDIT_ACTION = 'ledger.topup'
const TOPUP_AUDIT_ENTITY = 'tenant_wallet'

/** Public balance snapshot; the tenant id is already known from the principal. */
export interface LedgerBalanceSnapshot {
  readonly availableCredits: number
  readonly reservedCredits: number
}

/** Command for message-scoped credit mutations. */
export interface CreditMutationCommand {
  readonly messageId: string
  readonly amount: number
  readonly requestId: string
  /** Verified API key id when the mutation originates from an HTTP request. */
  readonly actorApiKeyId?: string
}

/** Command for a wallet top-up. */
export interface TopUpCommand {
  readonly amount: number
}

/** Successful top-up with the updated wallet snapshot. */
export interface TopUpReceipt {
  readonly entry: LedgerEntryRecord
  readonly balance: LedgerBalanceSnapshot
}

/** Cursor page request for `GET /v1/ledger/entries`. */
export interface ListEntriesCommand {
  readonly limit: number
  readonly cursor?: string
}

function assertPositiveAmount(amount: number): number {
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new AppError(
      'VALIDATION',
      'Credit amount must be a positive safe integer',
    )
  }

  return amount
}

function assertRequestId(requestId: string): string {
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    throw new AppError('VALIDATION', 'Request id is required')
  }

  return requestId.trim()
}

function assertNonEmptyMessageId(messageId: string): string {
  if (typeof messageId !== 'string' || messageId.trim().length === 0) {
    throw new AppError('VALIDATION', 'Message id is required')
  }

  return messageId.trim()
}

function toBalanceSnapshot(wallet: WalletBalance): LedgerBalanceSnapshot {
  return {
    availableCredits: wallet.availableCredits,
    reservedCredits: wallet.reservedCredits,
  }
}

/**
 * Serialize the pre-top-up wallet snapshot for `audit_logs.before_json`.
 * A tenant without a wallet has no balance to snapshot, so `null` is stored.
 */
function toBeforeJson(wallet: WalletBalance | null): string | null {
  if (wallet === null) return null

  return (
    JSON.stringify({
      availableCredits: wallet.availableCredits,
      reservedCredits: wallet.reservedCredits,
    }) ?? null
  )
}

export class LedgerService {
  private readonly repo: LedgerRepo
  private readonly log: Logger

  constructor(repo: LedgerRepo, log: Logger) {
    this.repo = repo
    this.log = log
  }

  /**
   * Tenant-scoped wallet snapshot.
   *
   * A tenant that has never been topped up has no wallet row at all; that is a
   * valid zero balance, not an error.
   */
  async getBalance(principal: Principal): Promise<LedgerBalanceSnapshot> {
    const wallet = await this.repo.getBalance(principal.tenantId)

    if (wallet === null) {
      return { availableCredits: 0, reservedCredits: 0 }
    }

    return toBalanceSnapshot(wallet)
  }

  /**
   * Atomically credit the wallet, append a `TOPUP` entry and write the audit
   * row. The audit snapshot is captured before the mutation; the repository
   * renders `after_json` from the wallet row inside the same batch.
   */
  async topUp(
    principal: Principal,
    input: TopUpCommand,
    requestId: string,
  ): Promise<TopUpReceipt> {
    const amount = assertPositiveAmount(input.amount)
    const correlationId = assertRequestId(requestId)
    const before = await this.repo.getBalance(principal.tenantId)
    const currentAvailable = before === null ? 0 : before.availableCredits

    if (amount > Number.MAX_SAFE_INTEGER - currentAvailable) {
      throw new AppError(
        'VALIDATION',
        'Top-up would exceed maximum safe wallet balance',
      )
    }

    const createdAt = new Date().toISOString()

    const topUpInput: TopUpInput = {
      entryId: crypto.randomUUID(),
      amount,
      requestId: correlationId,
      createdAt,
      audit: {
        id: crypto.randomUUID(),
        actorId: principal.apiKeyId,
        action: TOPUP_AUDIT_ACTION,
        entity: TOPUP_AUDIT_ENTITY,
        entityId: principal.tenantId,
        beforeJson: toBeforeJson(before),
      },
    }

    const result = await this.repo.topUpAtomic(
      principal.tenantId,
      topUpInput,
    )

    this.log.info('ledger.topup.completed', {
      tenant_id: principal.tenantId,
      actor_api_key_id: principal.apiKeyId,
      entry_id: result.entry.id,
      amount: result.entry.amount,
      balance_after: result.entry.balanceAfter,
    })

    return {
      entry: result.entry,
      balance: toBalanceSnapshot(result.wallet),
    }
  }

  /**
   * Reserve credits for an in-flight message.
   *
   * The repository throws `INSUFFICIENT_CREDITS` when the wallet cannot cover
   * the amount; the failed D1 batch rolls back completely.
   */
  async reserve(
    tenantId: string,
    input: CreditMutationCommand,
  ): Promise<LedgerMutationResult> {
    const amount = assertPositiveAmount(input.amount)
    const messageId = assertNonEmptyMessageId(input.messageId)
    const result = await this.repo.reserveAtomic(tenantId, {
      id: crypto.randomUUID(),
      messageId,
      amount,
      requestId: assertRequestId(input.requestId),
      createdAt: new Date().toISOString(),
    })

    this.logMutation('ledger.reserve.completed', tenantId, input, result)

    return result
  }

  /** Consume reserved credits for a successfully delivered message. */
  async settle(
    tenantId: string,
    input: CreditMutationCommand,
  ): Promise<LedgerMutationResult> {
    const amount = assertPositiveAmount(input.amount)
    const messageId = assertNonEmptyMessageId(input.messageId)
    const result = await this.repo.settleAtomic(tenantId, {
      id: crypto.randomUUID(),
      messageId,
      amount,
      requestId: assertRequestId(input.requestId),
      createdAt: new Date().toISOString(),
    })

    this.logMutation('ledger.settle.completed', tenantId, input, result)

    return result
  }

  /** Return reserved credits to the available balance after a failed send. */
  async release(
    tenantId: string,
    input: CreditMutationCommand,
  ): Promise<LedgerMutationResult> {
    const amount = assertPositiveAmount(input.amount)
    const messageId = assertNonEmptyMessageId(input.messageId)
    const result = await this.repo.releaseAtomic(tenantId, {
      id: crypto.randomUUID(),
      messageId,
      amount,
      requestId: assertRequestId(input.requestId),
      createdAt: new Date().toISOString(),
    })

    this.logMutation('ledger.release.completed', tenantId, input, result)

    return result
  }

  /** Tenant-scoped cursor page over the append-only ledger entries. */
  async listEntries(
    principal: Principal,
    input: ListEntriesCommand,
  ): Promise<LedgerEntriesPage> {
    return this.repo.listEntries(principal.tenantId, {
      limit: input.limit,
      cursor: input.cursor ?? null,
    })
  }

  /** Structured mutation log; never contains recipient or message content. */
  private logMutation(
    event: string,
    tenantId: string,
    input: CreditMutationCommand,
    result: LedgerMutationResult,
  ): void {
    const actorApiKeyId = input.actorApiKeyId?.trim()

    this.log.info(event, {
      tenant_id: tenantId,
      ...(actorApiKeyId === undefined || actorApiKeyId.length === 0
        ? {}
        : { actor_api_key_id: actorApiKeyId }),
      message_id: input.messageId.trim(),
      entry_id: result.entry.id,
      amount: result.entry.amount,
      balance_after: result.entry.balanceAfter,
      applied: result.applied,
    })
  }
}
