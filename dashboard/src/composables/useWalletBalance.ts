/**
 * Tenant wallet balance for the top-bar pill (`GET /v1/ledger/balance`).
 *
 * Moved out of the Playground view so the shell and the Playground share one
 * request/state. Behaviour is unchanged: a 403 (key without `ledger:read`)
 * degrades to the informational `forbidden` state and never blocks sending.
 */
import { shallowRef } from 'vue'

import { isAbortError, isForbidden } from '../api/errors'
import type { WalletBalance } from '../api/types'
import { getApiClient, onConnectionReset } from './useConnection'

export type BalanceState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ok'; readonly balance: WalletBalance }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'error'; readonly error: unknown }

const state = shallowRef<BalanceState>({ kind: 'idle' })
let controller: AbortController | null = null

onConnectionReset(() => {
  controller?.abort()
  controller = null
  state.value = { kind: 'idle' }
})

async function refresh(): Promise<void> {
  const client = getApiClient()
  if (client === null) return

  controller?.abort()
  const current = new AbortController()
  controller = current
  // Keep showing the last known value while refreshing.
  if (state.value.kind !== 'ok') state.value = { kind: 'loading' }

  try {
    const { data } = await client.getBalance(current.signal)
    if (controller === current) state.value = { kind: 'ok', balance: data }
  } catch (caught) {
    if (isAbortError(caught) || controller !== current) return
    state.value = isForbidden(caught) ? { kind: 'forbidden' } : { kind: 'error', error: caught }
  } finally {
    if (controller === current) controller = null
  }
}

/**
 * Adopt a balance returned by a mutation (the top-up `201`). An in-flight
 * refresh is cancelled first: it may have been read before the mutation
 * committed and must not overwrite the newer value.
 */
function apply(balance: WalletBalance): void {
  controller?.abort()
  controller = null
  state.value = { kind: 'ok', balance }
}

export function useWalletBalance() {
  return {
    balance: state,
    refresh,
    apply,
    /** Load once per connection; later calls are no-ops until a refresh. */
    ensureLoaded(): void {
      if (state.value.kind === 'idle') void refresh()
    },
  }
}
