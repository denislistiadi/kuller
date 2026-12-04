/**
 * Public surface of the ledger module.
 *
 * Only routes, the service, the D1 repository implementation and public types
 * are exported. Drizzle tables (`tenantWallets`, `ledgerEntries`, `auditLogs`)
 * and low-level query details stay private to the module.
 */

export { ledgerRoutes } from './ledger.routes'
export { LedgerService } from './ledger.service'
export { D1LedgerRepo } from './ledger.repo'

export type {
  LedgerEntriesPage,
  LedgerEntryRecord,
  LedgerEntryType,
  LedgerMutationInput,
  LedgerMutationResult,
  LedgerRepo,
  ListEntriesInput,
  TopUpInput,
  TopUpResult,
  WalletBalance,
} from './ledger.repo'

export type {
  CreditMutationCommand,
  LedgerBalanceSnapshot,
  ListEntriesCommand,
  TopUpCommand,
  TopUpReceipt,
} from './ledger.service'

export type {
  LedgerEntryDto,
  LedgerEntryTypeDto,
  ListEntriesQuery,
  ListEntriesResponseDto,
  TopUpRequest,
  TopUpResponseDto,
  WalletBalanceDto,
} from './ledger.schemas'
