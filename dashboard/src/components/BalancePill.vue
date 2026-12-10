<script setup lang="ts">
/**
 * Split balance pill: the left half shows the shared wallet balance (click =
 * refresh), the right half opens the Top Up dialog hosted by `AppShell`.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { isApiError } from '../api/errors'
import { useTopUp } from '../composables/useTopUp'
import { useWalletBalance } from '../composables/useWalletBalance'
import { formatNumber } from '../lib/format'
import AppIcon from './AppIcon.vue'

/** `collapse`: below `sm`, hide the balance half and the "Top Up" label (top bar on phones). */
withDefaults(defineProps<{ collapse?: boolean }>(), { collapse: false })

const FLASH_MS = 2600

const wallet = useWalletBalance()
const topUp = useTopUp()

const balanceTitle = computed(() => {
  const state = wallet.balance.value
  switch (state.kind) {
    case 'ok':
      return `Available ${formatNumber(state.balance.availableCredits)} · reserved ${formatNumber(state.balance.reservedCredits)} — klik untuk refresh`
    case 'forbidden':
      return 'Saldo butuh permission ledger:read'
    case 'error':
      return isApiError(state.error) && state.error.kind === 'network'
        ? 'Saldo tidak dapat dimuat (jaringan/CORS) — klik untuk coba lagi'
        : 'Saldo tidak dapat dimuat — klik untuk coba lagi'
    default:
      return 'Memuat saldo…'
  }
})

/** Brief `+N` confirmation after a top-up that actually added credits. */
const flashAmount = ref<number | null>(null)
let flashTimer: number | undefined

watch(topUp.lastReceipt, (receipt) => {
  window.clearTimeout(flashTimer)
  if (receipt === null || receipt.replayed) {
    flashAmount.value = null
    return
  }
  flashAmount.value = receipt.response.entry.amount
  flashTimer = window.setTimeout(() => (flashAmount.value = null), FLASH_MS)
})

onBeforeUnmount(() => window.clearTimeout(flashTimer))
</script>

<template>
  <div
    class="inline-flex h-8 shrink-0 items-stretch rounded-full border bg-white text-[12px] shadow-rim transition-colors duration-300"
    :class="flashAmount !== null ? 'border-ok-200' : 'border-line'"
  >
    <button
      type="button"
      class="items-center gap-1.5 rounded-l-full pr-2.5 pl-3 transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      :class="collapse ? 'hidden sm:inline-flex' : 'inline-flex'"
      :title="balanceTitle"
      :aria-label="balanceTitle"
      @click="wallet.refresh()"
    >
      <AppIcon name="coins" :size="14" class="text-muted" />
      <template v-if="wallet.balance.value.kind === 'ok'">
        <span class="num font-semibold text-ink">{{ formatNumber(wallet.balance.value.balance.availableCredits) }}</span>
        <span class="text-muted">cr</span>
      </template>
      <span v-else-if="wallet.balance.value.kind === 'forbidden'" class="num text-muted">n/a</span>
      <span v-else-if="wallet.balance.value.kind === 'error'" class="num text-bad-800">—</span>
      <span v-else class="num text-muted">···</span>
      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="translate-y-1 opacity-0"
        leave-active-class="transition duration-300 ease-in"
        leave-to-class="opacity-0"
      >
        <span v-if="flashAmount !== null" class="num rounded-full bg-ok-50 px-1.5 py-px text-[11px] font-semibold text-ok-800" aria-hidden="true">
          +{{ formatNumber(flashAmount) }}
        </span>
      </Transition>
    </button>

    <span class="my-1.5 w-px bg-line" :class="collapse ? 'hidden sm:block' : ''" aria-hidden="true" />

    <button
      type="button"
      class="inline-flex items-center gap-1 pr-3 font-semibold text-accent-hover transition-colors hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      :class="collapse ? 'rounded-full pl-3 sm:rounded-l-none sm:pl-2.5' : 'rounded-r-full pl-2.5'"
      aria-haspopup="dialog"
      aria-label="Top up kredit"
      title="Top up kredit tenant (POST /v1/ledger/topup)"
      @click="topUp.openDialog()"
    >
      <AppIcon name="plus" :size="13" />
      <span :class="collapse ? 'hidden sm:inline' : ''">Top Up</span>
    </button>
  </div>
</template>
