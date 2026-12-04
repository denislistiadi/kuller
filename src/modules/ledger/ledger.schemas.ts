/**
 * Ledger HTTP schemas, DTO types and explicit domain -> DTO mappers.
 *
 * Public component names are module-prefixed (`Ledger.*`) so they can be merged
 * into the global OpenAPI document without collisions. Mappers are the only
 * bridge from the service/repository records to JSON: Drizzle rows and internal
 * persistence fields never leave the module.
 *
 * Credit amounts are plain safe integers. The API exposes an absolute upper
 * bound of `Number.MAX_SAFE_INTEGER`; values above it could not be represented
 * faithfully by JavaScript consumers and are rejected with `422`.
 */

import { z } from '@hono/zod-openapi'

import type {
  LedgerEntriesPage,
  LedgerEntryRecord,
} from './ledger.repo'
import { LEDGER_ENTRY_TYPES } from './ledger.tables'
import type {
  LedgerBalanceSnapshot,
  TopUpReceipt,
} from './ledger.service'

const MAX_SAFE_CREDITS = Number.MAX_SAFE_INTEGER
/** Per-request top-up cap, well below the safe-integer ceiling. */
const MAX_TOPUP_CREDITS = 1_000_000_000
const MAX_CURSOR_LENGTH = 256
const MAX_IDEMPOTENCY_KEY_LENGTH = 256

/** Ledger entry direction/type (PRD §3.3). */
export const ledgerEntryTypeSchema = z
  .enum(LEDGER_ENTRY_TYPES)
  .openapi('Ledger.EntryType')

/** Wallet snapshot returned by `GET /v1/ledger/balance`. */
export const walletBalanceSchema = z
  .object({
    availableCredits: z.number().int().min(0).max(MAX_SAFE_CREDITS),
    reservedCredits: z.number().int().min(0).max(MAX_SAFE_CREDITS),
  })
  .openapi('Ledger.WalletBalance')

/** One append-only credit mutation. */
export const ledgerEntrySchema = z
  .object({
    id: z.string().min(1),
    messageId: z.string().min(1).nullable(),
    entryType: ledgerEntryTypeSchema,
    amount: z.number().int().min(1).max(MAX_SAFE_CREDITS),
    balanceAfter: z.number().int().min(0).max(MAX_SAFE_CREDITS),
    createdAt: z.string().min(1),
  })
  .openapi('Ledger.LedgerEntry')

/** Body of `POST /v1/ledger/topup`. */
export const topUpRequestSchema = z
  .strictObject({
    amount: z
      .number()
      .int()
      .min(1)
      .max(MAX_TOPUP_CREDITS)
      .describe('Credits to add to the tenant wallet.'),
  })
  .openapi('Ledger.TopUpRequest')

/** Required header of `POST /v1/ledger/topup`. */
export const topUpHeadersSchema = z
  .object({
    'idempotency-key': z
      .string()
      .trim()
      .min(1)
      .max(MAX_IDEMPOTENCY_KEY_LENGTH)
      .openapi({
        param: { name: 'idempotency-key', in: 'header' },
        description:
          'Client-supplied idempotency key. Required by the API contract.',
      }),
  })
  .openapi('Ledger.TopUpHeaders')

/** Body of the `201` response for `POST /v1/ledger/topup`. */
export const topUpResponseSchema = z
  .object({
    entry: ledgerEntrySchema,
    balance: walletBalanceSchema,
  })
  .openapi('Ledger.TopUpResponse')

/** Query string of `GET /v1/ledger/entries`. */
export const listEntriesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().trim().min(1).max(MAX_CURSOR_LENGTH).optional(),
  })
  .openapi('Ledger.ListEntriesQuery')

/** Body of the `200` response for `GET /v1/ledger/entries`. */
export const listEntriesResponseSchema = z
  .object({
    items: z.array(ledgerEntrySchema),
    nextCursor: z.string().nullable(),
  })
  .openapi('Ledger.ListEntriesResponse')

/** One field-level validation issue inside an RFC 9457 problem. */
export const problemFieldErrorSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })
  .openapi('Ledger.ProblemFieldError')

/** RFC 9457 Problem Details body used by every ledger error response. */
export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    instance: z.string(),
    code: z.string(),
    requestId: z.string(),
    errors: z.array(problemFieldErrorSchema).optional(),
  })
  .openapi('Ledger.Problem')

export type LedgerEntryTypeDto = z.infer<typeof ledgerEntryTypeSchema>
export type WalletBalanceDto = z.infer<typeof walletBalanceSchema>
export type LedgerEntryDto = z.infer<typeof ledgerEntrySchema>
export type TopUpRequest = z.infer<typeof topUpRequestSchema>
export type TopUpResponseDto = z.infer<typeof topUpResponseSchema>
export type ListEntriesQuery = z.infer<typeof listEntriesQuerySchema>
export type ListEntriesResponseDto = z.infer<typeof listEntriesResponseSchema>

/** Map the service balance snapshot to the public wallet DTO. */
export function toWalletBalanceDto(
  balance: LedgerBalanceSnapshot,
): WalletBalanceDto {
  return {
    availableCredits: balance.availableCredits,
    reservedCredits: balance.reservedCredits,
  }
}

/** Map a persisted ledger entry to its public DTO. */
export function toLedgerEntryDto(record: LedgerEntryRecord): LedgerEntryDto {
  return {
    id: record.id,
    messageId: record.messageId,
    entryType: record.entryType,
    amount: record.amount,
    balanceAfter: record.balanceAfter,
    createdAt: record.createdAt,
  }
}

/** Map a top-up receipt to the `201` response body. */
export function toTopUpResponseDto(receipt: TopUpReceipt): TopUpResponseDto {
  return {
    entry: toLedgerEntryDto(receipt.entry),
    balance: toWalletBalanceDto(receipt.balance),
  }
}

/** Map a cursor page to the list response body. */
export function toListEntriesResponseDto(
  page: LedgerEntriesPage,
): ListEntriesResponseDto {
  return {
    items: page.items.map(toLedgerEntryDto),
    nextCursor: page.nextCursor,
  }
}
