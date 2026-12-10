/**
 * Shared Top Up state (`POST /v1/ledger/topup`).
 *
 * One `TopUpDialog` is hosted by `AppShell`; the top-bar balance pill and the
 * Playground only flip `isOpen`. A successful top-up updates the shared wallet
 * balance straight from the `201` body and bumps `revision`, which views that
 * show ledger data watch to refresh themselves.
 *
 * Auth is the session `X-Api-Key`; a `403` only flags `forbidden` (key lacks
 * `ledger:topup`) and never touches the connection.
 */
import { computed, ref, shallowRef } from 'vue'

import { isAbortError, isForbidden } from '../api/errors'
import type { TopUpResponse } from '../api/types'
import { onConnectionReset, useApiClient } from './useConnection'
import { useWalletBalance } from './useWalletBalance'

export interface TopUpReceipt {
  readonly response: TopUpResponse
  readonly idempotencyKey: string
  /** `Idempotency-Replayed: true`: same key + amount, no credits were added. */
  readonly replayed: boolean
}

const open = ref(false)
const forbidden = ref(false)
const lastReceipt = shallowRef<TopUpReceipt | null>(null)
const revision = ref(0)
const inFlight = new Set<AbortController>()

onConnectionReset(() => {
  // A response for the previous connection must not leak into the next one.
  for (const controller of inFlight) controller.abort()
  inFlight.clear()
  open.value = false
  forbidden.value = false
  lastReceipt.value = null
})

/**
 * Credit the tenant wallet. Rethrows every failure (the dialog renders it);
 * an `AbortError` means the connection changed while the request was in
 * flight and should be ignored.
 */
async function submit(amount: number, idempotencyKey: string): Promise<TopUpReceipt> {
  const client = useApiClient()
  const current = new AbortController()
  inFlight.add(current)

  try {
    const response = await client.topUp({ amount }, { idempotencyKey, signal: current.signal })
    if (current.signal.aborted) throw new DOMException('Connection changed', 'AbortError')

    const receipt: TopUpReceipt = {
      response: response.data,
      idempotencyKey,
      replayed: response.headers.get('Idempotency-Replayed') === 'true',
    }
    forbidden.value = false
    lastReceipt.value = receipt
    useWalletBalance().apply(receipt.response.balance)
    revision.value += 1
    return receipt
  } catch (caught) {
    if (!isAbortError(caught) && isForbidden(caught)) forbidden.value = true
    throw caught
  } finally {
    inFlight.delete(current)
  }
}

export function useTopUp() {
  return {
    isOpen: computed(() => open.value),
    /** The session key answered `403` on the last attempt (no `ledger:topup`). */
    forbidden: computed(() => forbidden.value),
    lastReceipt: computed(() => lastReceipt.value),
    /** Incremented after every `201`; watch it to refresh ledger-derived data. */
    revision: computed(() => revision.value),
    openDialog(): void {
      open.value = true
    },
    closeDialog(): void {
      open.value = false
    },
    submit,
  }
}
