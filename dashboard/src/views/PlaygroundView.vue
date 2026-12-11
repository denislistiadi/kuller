<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue'

import { PURPOSE_LABELS } from '../api/enums'
import { isApiError } from '../api/errors'
import type { MessageAcceptedResponse, MessagePurpose } from '../api/types'
import AppIcon from '../components/AppIcon.vue'
import BalancePill from '../components/BalancePill.vue'
import CopyButton from '../components/CopyButton.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorAlert from '../components/ErrorAlert.vue'
import MessageDetail from '../components/MessageDetail.vue'
import NoticeBox from '../components/NoticeBox.vue'
import PageHeader from '../components/PageHeader.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import { useApiClient } from '../composables/useConnection'
import { useMessagePolling } from '../composables/useMessagePolling'
import { useSenderDirectory } from '../composables/useSenderDirectory'
import { useSessionHistory } from '../composables/useSessionHistory'
import { useTopUp } from '../composables/useTopUp'
import { useWalletBalance } from '../composables/useWalletBalance'
import { newIdempotencyKey, randomOtp } from '../lib/random'
import { EMAIL_RECIPIENT_MAX, normalizeRecipient, type RecipientKind } from '../lib/recipient'

/** Limits mirror `Dispatch.SendOtpRequest` / `Dispatch.SendMessageRequest`. */
const TTL_MAX = 300
const TEXT_MAX = 4096
const IDEMPOTENCY_KEY_MAX = 256

const PURPOSE_OPTIONS: ReadonlyArray<{ value: MessagePurpose; label: string }> = [
  { value: 'otp', label: 'OTP' },
  { value: 'notification', label: 'Message' },
]
const IDEMPOTENCY_OPTIONS: ReadonlyArray<{ value: 'auto' | 'manual'; label: string; title: string }> = [
  { value: 'auto', label: 'Auto', title: 'Key baru setiap kirim' },
  { value: 'manual', label: 'Manual', title: 'Isi sendiri untuk uji replay' },
]

const client = useApiClient()
const directory = useSenderDirectory()
const history = useSessionHistory()
const polling = useMessagePolling()
const wallet = useWalletBalance()
const topUp = useTopUp()

// ----- form ---------------------------------------------------------------

const purpose = ref<MessagePurpose>('otp')
const to = ref('')
const code = ref(randomOtp())
const ttlSeconds = ref(TTL_MAX)
const text = ref('')

const idempotencyMode = ref<'auto' | 'manual'>('auto')
const autoKey = ref(newIdempotencyKey())
const manualKey = ref('')

const sending = ref(false)
const sendError = shallowRef<unknown>(null)
const toError = ref<string | null>(null)
/** Live recipient kind of the current input (drives the channel hint). */
const toKind = computed<RecipientKind | null>(() => normalizeRecipient(to.value).kind)

interface Accepted {
  readonly response: MessageAcceptedResponse
  readonly purpose: MessagePurpose
  readonly idempotencyKey: string
  readonly replayed: boolean
}
const accepted = shallowRef<Accepted | null>(null)

const effectiveKey = computed(() =>
  idempotencyMode.value === 'auto' ? autoKey.value : manualKey.value.trim(),
)

/** Non-null adapters for the segmented controls. */
const purposeModel = computed<MessagePurpose | null>({
  get: () => purpose.value,
  set: (next) => {
    if (next !== null) purpose.value = next
  },
})
const idempotencyModel = computed<'auto' | 'manual' | null>({
  get: () => idempotencyMode.value,
  set: (next) => {
    if (next !== null) idempotencyMode.value = next
  },
})

const endpoint = computed(() => (purpose.value === 'otp' ? 'POST /v1/otp/send' : 'POST /v1/messages/send'))

/**
 * Mirrors the API: `+628…` WhatsApp number or email address. The API also
 * refuses a recipient whose channel has no active route (NO_ACTIVE_CHANNEL).
 */
function normalizeTo(): void {
  if (to.value.trim().length === 0) return

  const recipient = normalizeRecipient(to.value)
  to.value = recipient.value

  if (recipient.kind !== null) {
    toError.value = null
  } else if (recipient.value.includes('@')) {
    toError.value = `Alamat email tidak valid (contoh nama@domain.com, maks ${EMAIL_RECIPIENT_MAX} karakter).`
  } else {
    toError.value = 'Format harus nomor WhatsApp +628… (contoh +6281234567890) atau alamat email.'
  }
}

async function send(): Promise<void> {
  if (sending.value) return
  normalizeTo()
  if (toError.value !== null) return

  const key = effectiveKey.value
  if (key.length === 0) {
    sendError.value = new Error('Idempotency-Key wajib diisi pada mode manual.')
    return
  }

  sending.value = true
  sendError.value = null
  polling.stop()

  try {
    const target = purpose.value
    const response =
      target === 'otp'
        ? await client.sendOtp(
            { to: to.value, code: code.value, ttlSeconds: ttlSeconds.value },
            { idempotencyKey: key },
          )
        : await client.sendMessage({ to: to.value, text: text.value }, { idempotencyKey: key })

    const result: Accepted = {
      response: response.data,
      purpose: target,
      idempotencyKey: key,
      replayed: response.headers.get('Idempotency-Replayed') === 'true',
    }
    accepted.value = result
    history.record({
      id: result.response.id,
      purpose: target,
      recipientMasked: result.response.recipientMasked,
      createdAt: result.response.createdAt,
      status: result.response.status,
    })

    // A fresh key per send in auto mode; manual mode keeps the key so the
    // same request can be replayed to exercise idempotency.
    if (idempotencyMode.value === 'auto') autoKey.value = newIdempotencyKey()

    void wallet.refresh()
    void polling.start(client, result.response.id)
  } catch (caught) {
    sendError.value = caught
  } finally {
    sending.value = false
  }
}

function repoll(): void {
  if (accepted.value) void polling.start(client, accepted.value.response.id)
}

watch(polling.message, (message) => {
  if (message) history.updateStatus(message.id, message.status)
})

watch(purpose, () => {
  sendError.value = null
})

// ----- trace header state ----------------------------------------------------

const traceState = computed<'idle' | 'live' | 'final' | 'paused'>(() => {
  if (!accepted.value) return 'idle'
  if (polling.polling.value) return 'live'
  const status = polling.message.value?.status
  return status === 'SENT' || status === 'DELIVERED' || status === 'FAILED' ? 'final' : 'paused'
})

/** `402 INSUFFICIENT_CREDITS`: offer a Top Up right next to the error. */
const needsCredits = computed(() => isApiError(sendError.value) && sendError.value.status === 402)

// Credits were added: the 402 no longer applies.
watch(topUp.revision, () => {
  if (needsCredits.value) sendError.value = null
})

onMounted(() => {
  wallet.ensureLoaded()
  // Best effort: only used to show sender names in attempts.
  void directory.ensureLoaded()
})
</script>

<template>
  <div>
    <PageHeader title="Playground" description="Kirim pesan uji, lalu lihat setiap attempt muncul secara live." />

    <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
      <!-- Composer -->
      <form class="panel space-y-5 self-start p-5 lg:sticky lg:top-20 lg:col-span-5" autocomplete="off" @submit.prevent="send">
        <div class="flex items-center justify-between gap-3">
          <h2 class="text-[14px] font-bold text-ink">Composer</h2>
          <code class="num truncate text-[11.5px] text-muted">{{ endpoint }}</code>
        </div>

        <SegmentedControl v-model="purposeModel" :options="PURPOSE_OPTIONS" group-label="Jenis pesan" block />

        <div>
          <label class="label" for="pg-to">To</label>
          <input
            id="pg-to"
            v-model="to"
            type="text"
            class="input num"
            :class="{ 'input-invalid': toError }"
            required
            autocapitalize="off"
            spellcheck="false"
            aria-describedby="pg-to-hint"
            placeholder="+6281234567890 atau nama@domain.com"
            @blur="normalizeTo"
          />
          <p v-if="toError" id="pg-to-hint" class="field-error">{{ toError }}</p>
          <p v-else-if="toKind === 'email'" id="pg-to-hint" class="help">
            Email — hanya dikirim lewat sender email (<code>email_webhook</code> atau <code>resend</code>) di route purpose ini.
          </p>
          <p v-else-if="toKind === 'whatsapp'" id="pg-to-hint" class="help">
            WhatsApp — hanya dikirim lewat sender WhatsApp di route purpose ini.
          </p>
          <p v-else id="pg-to-hint" class="help">
            WhatsApp <code>+628…</code> (input <code>08…</code> dirapikan otomatis) atau alamat email.
          </p>
        </div>

        <Transition
          mode="out-in"
          enter-active-class="transition duration-150 ease-out"
          enter-from-class="translate-y-1 opacity-0"
          leave-active-class="transition duration-100 ease-in"
          leave-to-class="opacity-0"
        >
          <div v-if="purpose === 'otp'" key="otp" class="grid grid-cols-[1fr_96px] gap-3">
            <div>
              <label class="label" for="pg-code">Code</label>
              <div class="relative">
                <input
                  id="pg-code"
                  v-model="code"
                  class="input num pr-10 text-[15px] font-semibold tracking-[0.3em]"
                  required
                  inputmode="numeric"
                  pattern="[0-9]{4,8}"
                  maxlength="8"
                />
                <button
                  type="button"
                  class="absolute inset-y-0 right-1 my-auto grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-subtle hover:text-ink"
                  title="Kode acak 6 digit"
                  aria-label="Buat kode acak"
                  @click="code = randomOtp()"
                >
                  <AppIcon name="dice" :size="15" />
                </button>
              </div>
            </div>
            <div>
              <label class="label" for="pg-ttl">TTL <span class="font-medium text-muted">s</span></label>
              <input id="pg-ttl" v-model.number="ttlSeconds" type="number" class="input num text-right" required min="1" :max="TTL_MAX" step="1" />
            </div>
            <p class="help col-span-2 -mt-1">4–8 digit. Tidak pernah di-log atau dikembalikan API.</p>
          </div>

          <div v-else key="message">
            <div class="flex items-baseline justify-between">
              <label class="label" for="pg-text">Text</label>
              <span class="num text-[11.5px] text-muted">{{ text.length }}/{{ TEXT_MAX }}</span>
            </div>
            <textarea id="pg-text" v-model="text" class="input min-h-28" required :maxlength="TEXT_MAX" placeholder="Pesanan #123 sudah dikirim." />
          </div>
        </Transition>

        <div>
          <div class="mb-1.5 flex items-center justify-between gap-2">
            <label class="text-[13px] font-semibold text-ink" :for="idempotencyMode === 'auto' ? 'pg-idem-auto' : 'pg-idem-manual'">
              Idempotency-Key
            </label>
            <SegmentedControl v-model="idempotencyModel" :options="IDEMPOTENCY_OPTIONS" group-label="Mode Idempotency-Key" size="sm" />
          </div>

          <div v-if="idempotencyMode === 'auto'" class="relative">
            <input id="pg-idem-auto" :value="autoKey" readonly class="input num pr-10 text-[12px] text-ink-soft" />
            <button
              type="button"
              class="absolute inset-y-0 right-1 my-auto grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-subtle hover:text-ink"
              title="Regenerate"
              aria-label="Buat Idempotency-Key baru"
              @click="autoKey = newIdempotencyKey()"
            >
              <AppIcon name="refresh" :size="15" />
            </button>
          </div>
          <div v-else class="flex gap-2">
            <input
              id="pg-idem-manual"
              v-model="manualKey"
              class="input num text-[12px]"
              :maxlength="IDEMPOTENCY_KEY_MAX"
              placeholder="order-123-otp"
            />
            <button
              v-if="accepted"
              type="button"
              class="btn btn-secondary"
              title="Pakai key dari kiriman terakhir"
              @click="manualKey = accepted.idempotencyKey"
            >
              Last
            </button>
          </div>
          <p class="help">
            {{ idempotencyMode === 'auto' ? 'Key baru otomatis setiap kirim.' : 'Key & payload sama → replay. Payload beda → 409.' }}
          </p>
        </div>

        <div v-if="sendError" class="space-y-2">
          <ErrorAlert :error="sendError" permission="message:send" dismissible @dismiss="sendError = null" />
          <div v-if="needsCredits" class="flex justify-end">
            <button type="button" class="btn btn-secondary btn-sm" aria-haspopup="dialog" @click="topUp.openDialog()">
              <AppIcon name="plus" :size="14" /> Top Up kredit
            </button>
          </div>
        </div>

        <div class="space-y-2.5 pt-1">
          <button type="submit" class="btn btn-primary btn-lg w-full" :disabled="sending">
            <AppIcon v-if="!sending" name="playground" :size="16" />
            {{ sending ? 'Sending…' : `Send ${purpose === 'otp' ? 'OTP' : 'Message'}` }}
          </button>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-[11.5px] text-muted">Reserve <span class="num">1</span> kredit per kirim</p>
            <BalancePill />
          </div>
        </div>
      </form>

      <!-- Live Dispatch Trace -->
      <section class="panel overflow-hidden lg:col-span-7">
        <header class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
          <div class="flex items-center gap-2.5">
            <h2 class="text-[14px] font-bold text-ink">Live Dispatch Trace</h2>
            <span
              class="inline-flex h-[22px] items-center gap-1.5 rounded-full border px-2 text-[11.5px] font-semibold"
              :class="{
                'border-line bg-subtle text-muted': traceState === 'idle' || traceState === 'paused',
                'border-warn-200 bg-warn-50 text-warn-800': traceState === 'live',
                'border-ok-200 bg-ok-50 text-ok-800': traceState === 'final',
              }"
            >
              <span
                class="h-1.5 w-1.5 rounded-full"
                :class="{
                  'bg-muted': traceState === 'idle' || traceState === 'paused',
                  'animate-soft-pulse bg-warn-500 text-warn-500': traceState === 'live',
                  'bg-ok-500': traceState === 'final',
                }"
              />
              <template v-if="traceState === 'live'">Polling <span class="num">· {{ polling.polls.value }}</span></template>
              <template v-else-if="traceState === 'final'">Final</template>
              <template v-else-if="traceState === 'paused'">Paused</template>
              <template v-else>Idle</template>
            </span>
          </div>
          <div v-if="accepted" class="flex items-center gap-1.5">
            <button v-if="polling.polling.value" type="button" class="btn btn-secondary btn-sm" @click="polling.stop()">
              <AppIcon name="stop" :size="14" /> Stop
            </button>
            <button v-else type="button" class="btn btn-secondary btn-sm" @click="repoll">
              <AppIcon name="refresh" :size="14" /> Re-poll
            </button>
          </div>
        </header>

        <EmptyState
          v-if="!accepted"
          art="trace"
          title="Belum ada dispatch"
          description="Kirim dari Composer — status, provider ID, dan tiap attempt akan muncul di sini."
        />

        <div v-else class="space-y-5 p-5">
          <!-- Accepted strip -->
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[12px]">
            <span class="num rounded-md border border-line bg-white px-1.5 py-px font-semibold text-ink">202</span>
            <span class="font-semibold text-ink">Accepted</span>
            <span
              v-if="accepted.replayed"
              class="inline-flex h-[20px] items-center rounded-full border border-accent/30 bg-accent-soft px-2 text-[11px] font-semibold text-accent-hover"
              title="Idempotency-Replayed: true — response dari cache idempotency"
            >
              Replayed
            </span>
            <span class="num min-w-0 flex-1 truncate text-muted" :title="accepted.idempotencyKey">key {{ accepted.idempotencyKey }}</span>
            <CopyButton :value="accepted.response.id" compact label="ID" />
            <RouterLink
              :to="{ name: 'messages', params: { id: accepted.response.id } }"
              class="inline-flex items-center gap-1 font-semibold text-ink-soft hover:text-ink"
            >
              Logs <AppIcon name="arrow-right" :size="13" />
            </RouterLink>
          </div>

          <NoticeBox v-if="polling.timedOut.value" tone="warning" compact>
            Belum final setelah 2 menit (antrean / pacing). Klik Re-poll untuk lanjut memantau.
          </NoticeBox>
          <ErrorAlert v-if="polling.error.value" :error="polling.error.value" permission="message:read" />

          <MessageDetail v-if="polling.message.value" :message="polling.message.value" :senders="directory.byId.value" />

          <div v-else-if="polling.polling.value" class="space-y-3" aria-busy="true">
            <div class="flex items-center gap-3">
              <span class="h-2.5 w-2.5 animate-soft-pulse rounded-full bg-warn-500 text-warn-500" />
              <div class="skeleton h-5 w-28" />
            </div>
            <div class="skeleton h-28 w-full rounded-xl" />
            <p class="text-[12.5px] text-muted">
              Menunggu status pertama untuk
              <span class="num text-ink-soft">{{ accepted.response.recipientMasked }}</span> ·
              {{ PURPOSE_LABELS[accepted.purpose] }}
            </p>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
