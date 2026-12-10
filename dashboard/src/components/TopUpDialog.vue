<script setup lang="ts">
/**
 * Top Up Kredit slide-over (`POST /v1/ledger/topup`).
 *
 * The body follows `Ledger.TopUpRequest` exactly — `amount` is its only
 * property (`additionalProperties: false`). The `Idempotency-Key` header is
 * regenerated on every open and after every `201`, so a second click is a new
 * top-up instead of a replay or a `409`.
 */
import { computed, ref, shallowRef, watch } from 'vue'

import { isAbortError, isApiError, isForbidden } from '../api/errors'
import { useTopUp, type TopUpReceipt } from '../composables/useTopUp'
import { useWalletBalance } from '../composables/useWalletBalance'
import { formatCompactDateTime, formatNumber, shortId } from '../lib/format'
import { newIdempotencyKey } from '../lib/random'
import AppIcon from './AppIcon.vue'
import CopyButton from './CopyButton.vue'
import ErrorAlert from './ErrorAlert.vue'
import NoticeBox from './NoticeBox.vue'
import SegmentedControl from './SegmentedControl.vue'
import SlideOver from './SlideOver.vue'

/** Limits mirror `Ledger.TopUpRequest.amount` and the `idempotency-key` header in `openapi.json`. */
const AMOUNT_MIN = 1
const AMOUNT_MAX = 1_000_000_000
const AMOUNT_MAX_DIGITS = String(AMOUNT_MAX).length
const IDEMPOTENCY_KEY_MAX = 256
const PRESETS = [100, 1_000, 10_000] as const

type KeyMode = 'auto' | 'manual'
const IDEMPOTENCY_OPTIONS: ReadonlyArray<{ value: KeyMode; label: string; title: string }> = [
  { value: 'auto', label: 'Auto', title: 'Key baru setiap dialog dibuka dan setelah sukses' },
  { value: 'manual', label: 'Manual', title: 'Edit sendiri untuk uji replay atau konflik' },
]

const topUp = useTopUp()
const wallet = useWalletBalance()

// ----- form state -------------------------------------------------------------

const amountText = ref('')
const keyMode = ref<KeyMode>('auto')
const autoKey = ref(newIdempotencyKey())
const manualKey = ref('')

const submitting = ref(false)
const error = shallowRef<unknown>(null)
const receipt = shallowRef<TopUpReceipt | null>(null)

/** Bumped on every open so a late response from an earlier session is dropped. */
let session = 0

/** Non-null adapter for the segmented control. */
const keyModeModel = computed<KeyMode | null>({
  get: () => keyMode.value,
  set: (next) => {
    if (next !== null) keyMode.value = next
  },
})

const amount = computed<number | null>(() => (amountText.value === '' ? null : Number(amountText.value)))
const effectiveKey = computed(() => (keyMode.value === 'auto' ? autoKey.value : manualKey.value.trim()))
const lastSuccessKey = computed(() => topUp.lastReceipt.value?.idempotencyKey ?? null)

const currentBalance = computed(() =>
  wallet.balance.value.kind === 'ok' ? wallet.balance.value.balance : null,
)

// ----- validation (client rules gate submit; server 422/409 only highlight) ---

const amountClientError = computed<string | null>(() => {
  const value = amount.value
  if (value === null) return null
  if (value < AMOUNT_MIN) return `Minimal ${AMOUNT_MIN} kredit.`
  if (value > AMOUNT_MAX) return `Maksimal ${formatNumber(AMOUNT_MAX)} kredit per top up.`
  return null
})

const keyClientError = computed<string | null>(() =>
  keyMode.value === 'manual' && effectiveKey.value.length === 0
    ? `Wajib diisi, 1–${IDEMPOTENCY_KEY_MAX} karakter.`
    : null,
)

/** Server-side `422` message for one field path (`amount` or `idempotency-key`). */
function serverFieldError(path: string): string | null {
  const current = error.value
  if (!isApiError(current)) return null
  return current.fieldErrors.find((field) => field.path === path)?.message ?? null
}

const amountError = computed(() => amountClientError.value ?? serverFieldError('amount'))

const keyError = computed<string | null>(() => {
  if (keyClientError.value !== null) return keyClientError.value
  const server = serverFieldError('idempotency-key')
  if (server !== null) return server
  if (isApiError(error.value) && error.value.status === 409) {
    return 'Key ini sudah dipakai dengan nominal berbeda. Buat key baru atau samakan nominalnya.'
  }
  return null
})

const canSubmit = computed(
  () =>
    !submitting.value &&
    amount.value !== null &&
    amountClientError.value === null &&
    keyClientError.value === null,
)

const projection = computed<{ total: number; delta: number } | null>(() => {
  const value = amount.value
  if (currentBalance.value === null || value === null || amountClientError.value !== null) return null
  return { total: currentBalance.value.availableCredits + value, delta: value }
})

// ----- actions ----------------------------------------------------------------

/** Digits only: `10.000`, `10,000` or `10 000` all become `10000`. */
function onAmountInput(event: Event): void {
  const input = event.target as HTMLInputElement
  const digits = input.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, AMOUNT_MAX_DIGITS)
  amountText.value = digits
  if (input.value !== digits) input.value = digits
}

function regenerateKey(): void {
  if (keyMode.value === 'auto') autoKey.value = newIdempotencyKey()
  else manualKey.value = newIdempotencyKey()
}

/** Manual mode: resend the last successful key to exercise the replay path. */
function reuseLastKey(): void {
  if (lastSuccessKey.value !== null) manualKey.value = lastSuccessKey.value
}

async function submit(): Promise<void> {
  const value = amount.value
  if (!canSubmit.value || value === null) return

  const key = effectiveKey.value
  const current = session
  submitting.value = true
  error.value = null
  receipt.value = null

  try {
    const result = await topUp.submit(value, key)
    if (current !== session) return
    receipt.value = result
    // Fresh key right away so the next click is a new top-up, not a 409/replay.
    autoKey.value = newIdempotencyKey()
    manualKey.value = ''
    keyMode.value = 'auto'
  } catch (caught) {
    if (current !== session || isAbortError(caught)) return
    error.value = caught
  } finally {
    if (current === session) submitting.value = false
  }
}

// Every open starts a clean session with a new Idempotency-Key.
watch(topUp.isOpen, (open) => {
  if (!open) return
  session += 1
  amountText.value = ''
  keyMode.value = 'auto'
  autoKey.value = newIdempotencyKey()
  manualKey.value = ''
  submitting.value = false
  error.value = null
  receipt.value = null
  if (wallet.balance.value.kind !== 'forbidden') void wallet.refresh()
})

// Switching to Manual starts from the current auto key, ready to edit.
watch(keyMode, (mode) => {
  if (mode === 'manual' && manualKey.value.trim() === '') manualKey.value = autoKey.value
})

// A 409/422 describes the previous request; drop it once the input changes.
watch([amountText, effectiveKey], () => {
  const current = error.value
  if (isApiError(current) && (current.status === 409 || current.status === 422)) error.value = null
})
</script>

<template>
  <SlideOver :open="topUp.isOpen.value" title="Top Up Kredit" subtitle="POST /v1/ledger/topup" @close="topUp.closeDialog()">
    <!-- Min height = viewport − SlideOver header (4rem) − body padding (2.5rem): pins the footer to the bottom. -->
    <form class="flex min-h-[calc(100dvh_-_6.5rem)] flex-col" autocomplete="off" novalidate @submit.prevent="submit">
      <div class="flex-1 space-y-6 pb-8">
        <!-- Wallet -->
        <section class="rounded-xl border border-line bg-canvas px-4 py-3.5" aria-label="Saldo wallet">
          <div class="flex items-end justify-between gap-4">
            <div class="min-w-0">
              <p class="eyebrow">Saldo tersedia</p>
              <p class="mt-1.5 flex h-[26px] items-baseline gap-1.5">
                <template v-if="currentBalance">
                  <span class="num text-[26px] leading-none font-bold tracking-tight text-ink">{{ formatNumber(currentBalance.availableCredits) }}</span>
                  <span class="text-[13px] text-muted">cr</span>
                </template>
                <span v-else-if="wallet.balance.value.kind === 'forbidden'" class="num text-[22px] leading-none font-bold text-muted">n/a</span>
                <span v-else-if="wallet.balance.value.kind === 'error'" class="num text-[22px] leading-none font-bold text-bad-800">—</span>
                <span v-else class="skeleton block h-[26px] w-28" />
              </p>
              <p class="mt-1.5 text-[12px] text-muted">
                <template v-if="currentBalance">
                  reserved <span class="num text-ink-soft">{{ formatNumber(currentBalance.reservedCredits) }}</span> cr
                </template>
                <template v-else-if="wallet.balance.value.kind === 'forbidden'">Lihat saldo butuh <code>ledger:read</code></template>
                <template v-else-if="wallet.balance.value.kind === 'error'">Saldo tidak dapat dimuat</template>
                <template v-else>Memuat saldo…</template>
              </p>
            </div>

            <div v-if="projection" class="shrink-0 text-right">
              <p class="eyebrow">Setelah top up</p>
              <p class="mt-1.5 flex h-[26px] items-baseline justify-end gap-1.5">
                <span class="num text-[18px] leading-none font-semibold text-ink-soft">{{ formatNumber(projection.total) }}</span>
                <span class="text-[12px] text-muted">cr</span>
              </p>
              <p class="num mt-1.5 text-[12px] font-semibold text-ok-800">+{{ formatNumber(projection.delta) }}</p>
            </div>
          </div>
        </section>

        <NoticeBox v-if="topUp.forbidden.value" tone="warning" title="API key ini belum punya permission ledger:topup">
          Top up ditolak (403), tapi sesi tetap tersambung dan halaman lain tetap jalan. Hubungkan key yang memiliki scope
          <code>ledger:topup</code> untuk menambah kredit.
        </NoticeBox>

        <div aria-live="polite">
          <NoticeBox
            v-if="receipt"
            :tone="receipt.replayed ? 'info' : 'success'"
            :title="receipt.replayed ? 'Replay — tidak ada kredit baru' : 'Top up berhasil'"
          >
            <p v-if="receipt.replayed">Key dan nominal sama dengan top up sebelumnya, jadi saldo tidak ditambah lagi.</p>
            <p v-else>
              <span class="num font-semibold">+{{ formatNumber(receipt.response.entry.amount) }} cr</span> masuk ke wallet.
            </p>
            <p>
              Saldo sekarang <span class="num font-semibold">{{ formatNumber(receipt.response.balance.availableCredits) }} cr</span>.
            </p>
            <p class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]">
              <span class="num" :title="receipt.response.entry.id">entry {{ shortId(receipt.response.entry.id) }}</span>
              <CopyButton :value="receipt.response.entry.id" compact label="Entry ID" />
              <span class="num">{{ formatCompactDateTime(receipt.response.entry.createdAt) }}</span>
            </p>
          </NoticeBox>
        </div>

        <!-- Amount (Ledger.TopUpRequest.amount) -->
        <div>
          <div class="mb-1.5 flex items-baseline justify-between gap-2">
            <label class="text-[13px] font-semibold text-ink" for="topup-amount">Nominal</label>
            <span class="text-[11.5px] text-muted">
              <span class="num">{{ formatNumber(AMOUNT_MIN) }}–{{ formatNumber(AMOUNT_MAX) }}</span> kredit
            </span>
          </div>

          <div class="grid grid-cols-3 gap-2" role="group" aria-label="Nominal cepat">
            <button
              v-for="preset in PRESETS"
              :key="preset"
              type="button"
              class="num h-10 rounded-lg border text-[14px] font-semibold transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:translate-y-px active:shadow-none"
              :class="
                amount === preset
                  ? 'border-accent bg-accent-soft text-accent-hover shadow-accent-rim'
                  : 'border-line bg-white text-ink shadow-rim hover:border-line-strong'
              "
              :aria-pressed="amount === preset"
              @click="amountText = String(preset)"
            >
              +{{ formatNumber(preset) }}
            </button>
          </div>

          <div class="relative mt-2.5">
            <input
              id="topup-amount"
              :value="amountText"
              type="text"
              inputmode="numeric"
              class="input num pr-10 text-[15px] font-semibold"
              :class="{ 'input-invalid': amountError }"
              placeholder="Nominal custom"
              spellcheck="false"
              :aria-invalid="amountError !== null"
              aria-describedby="topup-amount-help"
              @input="onAmountInput"
            />
            <span class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[12px] font-medium text-muted">cr</span>
          </div>
          <p v-if="amountError" id="topup-amount-help" class="field-error">{{ amountError }}</p>
          <p v-else id="topup-amount-help" class="help">
            <template v-if="amount !== null">= <span class="num text-ink-soft">{{ formatNumber(amount) }}</span> kredit. </template>
            Pilih preset atau ketik bilangan bulat; titik dan koma diabaikan.
          </p>
        </div>

        <!-- Idempotency-Key header -->
        <div>
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <label class="text-[13px] font-semibold text-ink" :for="keyMode === 'auto' ? 'topup-idem-auto' : 'topup-idem-manual'">
              Idempotency-Key
            </label>
            <SegmentedControl v-model="keyModeModel" :options="IDEMPOTENCY_OPTIONS" group-label="Mode Idempotency-Key" size="sm" />
          </div>

          <div class="flex gap-2">
            <div class="relative flex-1">
              <input
                v-if="keyMode === 'auto'"
                id="topup-idem-auto"
                :value="autoKey"
                readonly
                class="input num pr-10 text-[12px] text-ink-soft"
                :class="{ 'input-invalid': keyError }"
                :aria-invalid="keyError !== null"
                aria-describedby="topup-idem-help"
              />
              <input
                v-else
                id="topup-idem-manual"
                v-model="manualKey"
                class="input num pr-10 text-[12px]"
                :class="{ 'input-invalid': keyError }"
                :maxlength="IDEMPOTENCY_KEY_MAX"
                placeholder="topup-2026-12-001"
                spellcheck="false"
                :aria-invalid="keyError !== null"
                aria-describedby="topup-idem-help"
              />
              <button
                type="button"
                class="absolute inset-y-0 right-1 my-auto grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-subtle hover:text-ink"
                title="Regenerate"
                aria-label="Buat Idempotency-Key baru"
                @click="regenerateKey"
              >
                <AppIcon name="refresh" :size="15" />
              </button>
            </div>
            <button
              v-if="keyMode === 'manual' && lastSuccessKey"
              type="button"
              class="btn btn-secondary"
              title="Pakai key dari top up sukses terakhir (uji replay)"
              @click="reuseLastKey"
            >
              Last
            </button>
          </div>
          <p v-if="keyError" id="topup-idem-help" class="field-error">{{ keyError }}</p>
          <p v-else id="topup-idem-help" class="help">
            <template v-if="keyMode === 'auto'">Dibuat ulang setiap dialog dibuka dan setelah top up sukses.</template>
            <template v-else>
              Key &amp; nominal sama → replay tanpa kredit baru. Nominal beda → 409 ·
              <span class="num">{{ effectiveKey.length }}/{{ IDEMPOTENCY_KEY_MAX }}</span>
            </template>
          </p>
        </div>

        <ErrorAlert
          v-if="error && !isForbidden(error)"
          :error="error"
          permission="ledger:topup"
          dismissible
          @dismiss="error = null"
        />
      </div>

      <div class="sticky bottom-0 -mx-6 -mb-5 flex items-center justify-between gap-3 border-t border-line bg-white px-6 py-3.5">
        <p class="hidden min-w-0 items-center gap-1.5 text-[11.5px] text-muted sm:flex">
          <AppIcon name="key" :size="13" />
          <span class="truncate">X-Api-Key sesi ini · <code>ledger:topup</code></span>
        </p>
        <div class="ml-auto flex items-center gap-2">
          <button type="button" class="btn btn-ghost" @click="topUp.closeDialog()">{{ receipt ? 'Selesai' : 'Batal' }}</button>
          <button type="submit" class="btn btn-primary" :disabled="!canSubmit">
            <AppIcon v-if="!submitting" name="plus" :size="15" />
            <span v-if="submitting">Memproses…</span>
            <span v-else-if="amount !== null && amountClientError === null">
              Top Up <span class="num">{{ formatNumber(amount) }}</span> cr
            </span>
            <span v-else>Top Up</span>
          </button>
        </div>
      </div>
    </form>
  </SlideOver>
</template>
