<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'

import { PROVIDER_LABELS, PROVIDER_TYPES } from '../api/enums'
import { isApiError } from '../api/errors'
import type { CreateSenderRequest, ProviderType, Sender, SenderCredentials } from '../api/types'
import { useApiClient } from '../composables/useConnection'
import AppIcon from './AppIcon.vue'
import ErrorAlert from './ErrorAlert.vue'
import ProviderBadge from './ProviderBadge.vue'
import SecretInput from './SecretInput.vue'

const emit = defineEmits<{ created: [sender: Sender]; cancel: [] }>()

const client = useApiClient()

type MockOutcome = NonNullable<SenderCredentials<'mock_wa'>['simulate']>
const MOCK_OUTCOMES: readonly MockOutcome[] = ['success', 'failure', 'rate_limit', 'timeout']

/** Limits mirror `Channels.CreateSenderRequest` in openapi.json. */
const LIMITS = {
  name: 100,
  senderIdentifier: 256,
  delayMax: 3_600_000,
  dailyCapMax: 100_000,
  fonnteToken: 512,
  url: 2048,
  bearerToken: 1024,
  wahaApiKey: 1024,
  wahaSession: 128,
  resendApiKey: 1024,
} as const

const PROVIDER_HINTS: Readonly<Record<ProviderType, string>> = {
  mock_wa: 'Provider simulasi untuk uji lokal. Tidak mengirim pesan sungguhan.',
  fonnte: 'Token device Fonnte dikirim sebagai header Authorization.',
  waha: 'Instance WAHA publik (https). Host privat/internal ditolak oleh API.',
  email_webhook: 'Payload email dikirim sebagai JSON ke URL HTTPS publik Anda.',
  resend: 'Email dikirim langsung lewat Resend API — tanpa Worker relay tambahan.',
  waba: 'Credentials WABA berupa object bebas (key/value).',
}

const providerType = ref<ProviderType>('mock_wa')
const common = reactive({
  name: '',
  senderIdentifier: '',
  baseDelayMs: 3000,
  jitterMs: 4000,
  dailyCap: 100,
})

// Credential fields. Secrets are wiped on provider switch, success and unmount.
const mockSimulate = ref<MockOutcome | ''>('')
const fonnteToken = ref('')
const emailUrl = ref('')
const emailBearerToken = ref('')
const wahaBaseUrl = ref('')
const wahaApiKey = ref('')
const wahaSession = ref('default')
const resendApiKey = ref('')
let pairSeq = 0
const wabaPairs = ref<Array<{ id: number; key: string; value: string }>>([])

const submitting = ref(false)
const error = shallowRef<unknown>(null)

const identifierPlaceholder = computed(() => {
  switch (providerType.value) {
    case 'email_webhook':
      return 'noreply@example.com'
    case 'resend':
      return 'Acme <noreply@acme.com>'
    default:
      return '+6281234567890'
  }
})

const identifierHelp = computed(() =>
  providerType.value === 'resend'
    ? 'Alamat pengirim (from) dari domain yang sudah diverifikasi di Resend. Format Nama <email@domain> didukung.'
    : 'Nomor telepon, alamat email, atau identitas khusus provider.',
)

function clearCredentials(): void {
  mockSimulate.value = ''
  fonnteToken.value = ''
  emailUrl.value = ''
  emailBearerToken.value = ''
  wahaBaseUrl.value = ''
  wahaApiKey.value = ''
  wahaSession.value = 'default'
  resendApiKey.value = ''
  wabaPairs.value = []
}

function resetForm(): void {
  clearCredentials()
  common.name = ''
  common.senderIdentifier = ''
  common.baseDelayMs = 3000
  common.jitterMs = 4000
  common.dailyCap = 100
  error.value = null
}

watch(providerType, () => {
  clearCredentials()
  error.value = null
})

onBeforeUnmount(clearCredentials)

function addWabaPair(): void {
  pairSeq += 1
  wabaPairs.value = [...wabaPairs.value, { id: pairSeq, key: '', value: '' }]
}

function removeWabaPair(id: number): void {
  wabaPairs.value = wabaPairs.value.filter((pair) => pair.id !== id)
}

function buildRequest(): CreateSenderRequest {
  const base = {
    name: common.name.trim(),
    senderIdentifier: common.senderIdentifier.trim(),
    baseDelayMs: common.baseDelayMs,
    jitterMs: common.jitterMs,
    dailyCap: common.dailyCap,
  }

  switch (providerType.value) {
    case 'mock_wa':
      return {
        ...base,
        providerType: 'mock_wa',
        credentials: mockSimulate.value === '' ? {} : { simulate: mockSimulate.value },
      }
    case 'fonnte':
      return { ...base, providerType: 'fonnte', credentials: { token: fonnteToken.value.trim() } }
    case 'email_webhook': {
      const bearerToken = emailBearerToken.value.trim()
      return {
        ...base,
        providerType: 'email_webhook',
        credentials: {
          url: emailUrl.value.trim(),
          ...(bearerToken.length > 0 ? { bearerToken } : {}),
        },
      }
    }
    case 'waha':
      return {
        ...base,
        providerType: 'waha',
        credentials: {
          baseUrl: wahaBaseUrl.value.trim(),
          apiKey: wahaApiKey.value.trim(),
          session: wahaSession.value.trim() || 'default',
        },
      }
    case 'resend':
      return { ...base, providerType: 'resend', credentials: { apiKey: resendApiKey.value.trim() } }
    case 'waba':
      return {
        ...base,
        providerType: 'waba',
        credentials: Object.fromEntries(
          wabaPairs.value
            .filter((pair) => pair.key.trim().length > 0)
            .map((pair) => [pair.key.trim(), pair.value]),
        ),
      }
  }
}

/** Server-side 422 message for one field path (e.g. `credentials.token`). */
function fieldError(path: string): string | null {
  const current = error.value
  if (!isApiError(current)) return null
  return current.fieldErrors.find((field) => field.path === path)?.message ?? null
}

async function submit(): Promise<void> {
  if (submitting.value) return
  submitting.value = true
  error.value = null
  try {
    const { data } = await client.createSender(buildRequest())
    resetForm()
    emit('created', data)
  } catch (caught) {
    error.value = caught
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <form class="flex min-h-full flex-col" autocomplete="off" @submit.prevent="submit">
    <div class="flex-1 space-y-7">
      <ErrorAlert v-if="error" :error="error" permission="channel:write" dismissible @dismiss="error = null" />

      <!-- Provider -->
      <fieldset>
        <legend class="label">Provider</legend>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label
            v-for="type in PROVIDER_TYPES"
            :key="type"
            class="group relative flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition-all has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent"
            :class="
              providerType === type
                ? 'border-ink bg-white shadow-[0_2px_0_0_#1C1917]'
                : 'border-line bg-white shadow-rim hover:border-line-strong active:translate-y-px active:shadow-none'
            "
          >
            <input v-model="providerType" type="radio" name="providerType" :value="type" class="sr-only" />
            <span
              class="grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors"
              :class="providerType === type ? 'border-accent' : 'border-line-strong'"
              aria-hidden="true"
            >
              <span class="h-2 w-2 rounded-full transition-transform" :class="providerType === type ? 'scale-100 bg-accent' : 'scale-0'" />
            </span>
            <span class="min-w-0">
              <span class="block text-[13px] font-semibold text-ink">{{ PROVIDER_LABELS[type] }}</span>
              <ProviderBadge :type="type" class="mt-1" />
            </span>
          </label>
        </div>
        <p class="help">{{ PROVIDER_HINTS[providerType] }}</p>
      </fieldset>

      <!-- Identity -->
      <fieldset class="space-y-4">
        <legend class="eyebrow mb-3">Identitas</legend>
        <div>
          <label class="label" for="sender-name">Nama</label>
          <input
            id="sender-name"
            v-model="common.name"
            class="input"
            :class="{ 'input-invalid': fieldError('name') }"
            required
            :maxlength="LIMITS.name"
            placeholder="WA Utama"
          />
          <p v-if="fieldError('name')" class="field-error">{{ fieldError('name') }}</p>
        </div>
        <div>
          <label class="label" for="sender-identifier">Sender identifier</label>
          <input
            id="sender-identifier"
            v-model="common.senderIdentifier"
            class="input num text-[13px]"
            :class="{ 'input-invalid': fieldError('senderIdentifier') }"
            required
            :maxlength="LIMITS.senderIdentifier"
            :placeholder="identifierPlaceholder"
          />
          <p v-if="fieldError('senderIdentifier')" class="field-error">{{ fieldError('senderIdentifier') }}</p>
          <p v-else class="help">{{ identifierHelp }}</p>
        </div>
      </fieldset>

      <!-- Pacing -->
      <fieldset>
        <legend class="eyebrow mb-3">Pacing</legend>
        <div class="grid grid-cols-3 gap-3">
          <div>
            <label class="label" for="sender-delay">Base delay <span class="font-medium text-muted">ms</span></label>
            <input id="sender-delay" v-model.number="common.baseDelayMs" type="number" class="input num text-right" required min="0" :max="LIMITS.delayMax" step="1" />
            <p v-if="fieldError('baseDelayMs')" class="field-error">{{ fieldError('baseDelayMs') }}</p>
          </div>
          <div>
            <label class="label" for="sender-jitter">Jitter <span class="font-medium text-muted">ms</span></label>
            <input id="sender-jitter" v-model.number="common.jitterMs" type="number" class="input num text-right" required min="0" :max="LIMITS.delayMax" step="1" />
            <p v-if="fieldError('jitterMs')" class="field-error">{{ fieldError('jitterMs') }}</p>
          </div>
          <div>
            <label class="label" for="sender-cap">Daily cap</label>
            <input id="sender-cap" v-model.number="common.dailyCap" type="number" class="input num text-right" required min="1" :max="LIMITS.dailyCapMax" step="1" />
            <p v-if="fieldError('dailyCap')" class="field-error">{{ fieldError('dailyCap') }}</p>
          </div>
        </div>
        <p class="help">Jeda antar kirim = base delay + jitter acak. Daily cap dihitung per hari WIB.</p>
      </fieldset>

      <!-- Credentials -->
      <fieldset class="rounded-xl border border-line bg-canvas p-4">
        <legend class="sr-only">Credentials</legend>
        <div class="mb-4 flex items-center justify-between gap-2">
          <span class="flex items-center gap-2 text-[13px] font-bold text-ink">
            <AppIcon name="key" :size="15" class="text-muted" /> Credentials
          </span>
          <ProviderBadge :type="providerType" />
        </div>

        <Transition
          mode="out-in"
          enter-active-class="transition duration-200 ease-out"
          enter-from-class="translate-y-1 opacity-0"
          leave-active-class="transition duration-100 ease-in"
          leave-to-class="opacity-0"
        >
          <div :key="providerType" class="space-y-4">
            <template v-if="providerType === 'mock_wa'">
              <div>
                <label class="label" for="cred-simulate">Simulasi hasil</label>
                <select id="cred-simulate" v-model="mockSimulate" class="input num text-[13px]">
                  <option value="">default (success)</option>
                  <option v-for="outcome in MOCK_OUTCOMES" :key="outcome" :value="outcome">{{ outcome }}</option>
                </select>
                <p class="help">Hasil deterministik untuk menguji failover & retry.</p>
              </div>
            </template>

            <template v-else-if="providerType === 'fonnte'">
              <div>
                <label class="label" for="cred-token">Device token</label>
                <SecretInput id="cred-token" v-model="fonnteToken" required :maxlength="LIMITS.fonnteToken" :invalid="Boolean(fieldError('credentials.token'))" />
                <p v-if="fieldError('credentials.token')" class="field-error">{{ fieldError('credentials.token') }}</p>
              </div>
            </template>

            <template v-else-if="providerType === 'email_webhook'">
              <div>
                <label class="label" for="cred-url">Webhook URL</label>
                <input
                  id="cred-url"
                  v-model="emailUrl"
                  type="url"
                  class="input num text-[13px]"
                  :class="{ 'input-invalid': fieldError('credentials.url') }"
                  required
                  pattern="https://.+"
                  :maxlength="LIMITS.url"
                  placeholder="https://mailer.example.com/hooks/kuller"
                />
                <p v-if="fieldError('credentials.url')" class="field-error">{{ fieldError('credentials.url') }}</p>
              </div>
              <div>
                <label class="label" for="cred-bearer">Bearer token <span class="font-medium text-muted">opsional</span></label>
                <SecretInput id="cred-bearer" v-model="emailBearerToken" :maxlength="LIMITS.bearerToken" />
              </div>
            </template>

            <template v-else-if="providerType === 'waha'">
              <div>
                <label class="label" for="cred-waha-url">Base URL</label>
                <input
                  id="cred-waha-url"
                  v-model="wahaBaseUrl"
                  type="url"
                  class="input num text-[13px]"
                  :class="{ 'input-invalid': fieldError('credentials.baseUrl') }"
                  required
                  pattern="https://.+"
                  :maxlength="LIMITS.url"
                  placeholder="https://waha.example.com"
                />
                <p v-if="fieldError('credentials.baseUrl')" class="field-error">{{ fieldError('credentials.baseUrl') }}</p>
                <p v-else class="help">Wajib https://, tanpa kredensial, query, atau fragment.</p>
              </div>
              <div class="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_140px]">
                <div>
                  <label class="label" for="cred-waha-key">WAHA API key</label>
                  <SecretInput id="cred-waha-key" v-model="wahaApiKey" required :maxlength="LIMITS.wahaApiKey" :invalid="Boolean(fieldError('credentials.apiKey'))" />
                  <p v-if="fieldError('credentials.apiKey')" class="field-error">{{ fieldError('credentials.apiKey') }}</p>
                </div>
                <div>
                  <label class="label" for="cred-waha-session">Session</label>
                  <input id="cred-waha-session" v-model="wahaSession" class="input num text-[13px]" :maxlength="LIMITS.wahaSession" placeholder="default" />
                </div>
              </div>
            </template>

            <template v-else-if="providerType === 'resend'">
              <div>
                <label class="label" for="cred-resend-key">Resend API key</label>
                <SecretInput
                  id="cred-resend-key"
                  v-model="resendApiKey"
                  required
                  :maxlength="LIMITS.resendApiKey"
                  placeholder="re_…"
                  :invalid="Boolean(fieldError('credentials.apiKey'))"
                />
                <p v-if="fieldError('credentials.apiKey')" class="field-error">{{ fieldError('credentials.apiKey') }}</p>
                <p v-else class="help">Gunakan key dengan izin <em>Sending access</em>. Dikirim sebagai header Authorization: Bearer.</p>
              </div>
            </template>

            <template v-else>
              <div class="space-y-2">
                <div v-for="pair in wabaPairs" :key="pair.id" class="flex items-start gap-2">
                  <input v-model="pair.key" class="input num w-2/5 text-[13px]" placeholder="key" aria-label="Nama credential" autocomplete="off" />
                  <div class="flex-1">
                    <SecretInput :id="`cred-waba-${pair.id}`" v-model="pair.value" placeholder="value" />
                  </div>
                  <button type="button" class="btn btn-ghost btn-icon mt-0.5" aria-label="Hapus credential" @click="removeWabaPair(pair.id)">
                    <AppIcon name="close" :size="15" />
                  </button>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" @click="addWabaPair">
                  <AppIcon name="plus" :size="14" /> Add key
                </button>
                <p class="help">Boleh kosong — API menerima object <code>{}</code>.</p>
              </div>
            </template>
          </div>
        </Transition>

        <p class="mt-4 flex items-center gap-1.5 border-t border-line pt-3 text-[12px] text-muted">
          <AppIcon name="key" :size="13" />
          Dienkripsi saat disimpan. Tidak pernah dikembalikan oleh API.
        </p>
      </fieldset>
    </div>

    <!-- Sticky actions -->
    <div class="sticky bottom-0 -mx-6 -mb-5 mt-8 flex items-center justify-end gap-2 border-t border-line bg-white px-6 py-3.5">
      <button type="button" class="btn btn-ghost" :disabled="submitting" @click="emit('cancel')">Batal</button>
      <button type="submit" class="btn btn-primary" :disabled="submitting">
        <AppIcon v-if="!submitting" name="plus" :size="15" />
        {{ submitting ? 'Menyimpan…' : 'Add Sender' }}
      </button>
    </div>
  </form>
</template>
