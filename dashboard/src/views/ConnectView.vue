<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { InvalidBaseUrlError, normalizeBaseUrl } from '../api/client'
import { isApiError } from '../api/errors'
import AppIcon from '../components/AppIcon.vue'
import BrandMark from '../components/BrandMark.vue'
import ErrorAlert from '../components/ErrorAlert.vue'
import SecretInput from '../components/SecretInput.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import {
  probeConnection,
  useConnection,
  type ProbeResult,
} from '../composables/useConnection'
import { API_PRESETS, type ApiPreset } from '../config'
import { safeRedirect } from '../router'

const route = useRoute()
const router = useRouter()
const { connect } = useConnection()

const baseUrl = ref(API_PRESETS[0]?.baseUrl ?? '')
const apiKey = ref('')
const testing = ref(false)
const error = shallowRef<unknown>(null)
const urlError = ref<string | null>(null)

/** Successful probe for exactly this `{ baseUrl, apiKey }` pair. */
const verified = shallowRef<{ baseUrl: string; apiKey: string; probe: ProbeResult } | null>(null)
let controller: AbortController | null = null

const isVerified = computed(
  () =>
    verified.value !== null &&
    verified.value.baseUrl === safeNormalize(baseUrl.value) &&
    verified.value.apiKey === apiKey.value.trim(),
)

const currentOrigin = window.location.origin

function safeNormalize(raw: string): string | null {
  try {
    return normalizeBaseUrl(raw)
  } catch {
    return null
  }
}

// ----- preset switcher (null = custom URL) ---------------------------------

const presetOptions = API_PRESETS.map((preset) => ({
  value: preset.id,
  label: preset.label,
  title: preset.baseUrl,
}))

const activePreset = computed<ApiPreset['id'] | null>({
  get: () => {
    const current = safeNormalize(baseUrl.value)
    return API_PRESETS.find((preset) => safeNormalize(preset.baseUrl) === current)?.id ?? null
  },
  set: (id) => {
    const preset = API_PRESETS.find((item) => item.id === id)
    if (preset) baseUrl.value = preset.baseUrl
  },
})

// ----- connection checklist -------------------------------------------------

type CheckState = 'idle' | 'pending' | 'ok' | 'warn' | 'fail'

const reachState = computed<CheckState>(() => {
  if (testing.value) return 'pending'
  if (isVerified.value) return 'ok'
  const current = error.value
  if (!isApiError(current)) return 'idle'
  if (current.kind === 'network' || current.kind === 'parse') return 'fail'
  return current.status === 401 ? 'ok' : 'idle'
})

const keyState = computed<CheckState>(() => {
  if (testing.value) return 'pending'
  if (isVerified.value) return verified.value?.probe.authProbe === 'limited' ? 'warn' : 'ok'
  const current = error.value
  return isApiError(current) && current.kind === 'http' && current.status === 401 ? 'fail' : 'idle'
})

const checks = computed(() => [
  {
    id: 'health',
    label: 'GET /health',
    state: reachState.value,
    note: { idle: '—', pending: 'checking', ok: 'reachable', warn: '', fail: 'unreachable / CORS' }[reachState.value],
  },
  {
    id: 'key',
    label: 'X-Api-Key',
    state: keyState.value,
    note: { idle: '—', pending: 'checking', ok: 'valid', warn: 'valid · scope terbatas', fail: 'ditolak (401)' }[keyState.value],
  },
])

const showChecks = computed(() => testing.value || isVerified.value || error.value !== null)

const CHECK_DOT: Readonly<Record<CheckState, string>> = {
  idle: 'bg-line-strong',
  pending: 'bg-warn-500 text-warn-500 animate-soft-pulse',
  ok: 'bg-ok-500',
  warn: 'bg-warn-500',
  fail: 'bg-bad-500',
}

const CHECK_TEXT: Readonly<Record<CheckState, string>> = {
  idle: 'text-muted',
  pending: 'text-warn-800',
  ok: 'text-ok-800',
  warn: 'text-warn-800',
  fail: 'text-bad-800',
}

// ----- actions (unchanged behaviour) ----------------------------------------

async function testConnection(): Promise<boolean> {
  controller?.abort()
  error.value = null
  urlError.value = null
  verified.value = null

  let normalized: string
  try {
    normalized = normalizeBaseUrl(baseUrl.value)
  } catch (caught) {
    urlError.value =
      caught instanceof InvalidBaseUrlError ? caught.message : 'Base URL tidak valid.'
    return false
  }

  const key = apiKey.value.trim()
  if (key.length === 0) {
    error.value = new Error('API key wajib diisi.')
    return false
  }

  const current = new AbortController()
  controller = current
  testing.value = true
  try {
    const probe = await probeConnection({ baseUrl: normalized, apiKey: key }, current.signal)
    baseUrl.value = normalized
    verified.value = { baseUrl: normalized, apiKey: key, probe }
    return true
  } catch (caught) {
    if (!current.signal.aborted) error.value = caught
    return false
  } finally {
    if (controller === current) {
      controller = null
      testing.value = false
    }
  }
}

async function onSubmit(): Promise<void> {
  if (!isVerified.value && !(await testConnection())) return
  const result = verified.value
  if (result === null) return
  connect({ baseUrl: result.baseUrl, apiKey: result.apiKey }, result.probe)
  apiKey.value = ''
  await router.replace(safeRedirect(route.query.redirect))
}

onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div class="dot-grid flex min-h-screen items-center justify-center px-4 py-12">
    <div class="w-full max-w-[440px]">
      <div class="mb-6 flex justify-center">
        <BrandMark />
      </div>

      <form
        class="space-y-5 rounded-2xl border border-line bg-white p-6 shadow-rim-lg sm:p-7"
        autocomplete="off"
        @submit.prevent="onSubmit"
      >
        <div>
          <h1 class="text-[20px] leading-tight font-bold tracking-tight text-ink">Connect to your API</h1>
          <p class="mt-1 text-[13px] text-ink-soft">Bawa API key sendiri. Disimpan hanya di tab ini.</p>
        </div>

        <div>
          <span class="label">Environment</span>
          <SegmentedControl v-model="activePreset" :options="presetOptions" group-label="Preset API" block />
        </div>

        <div>
          <label class="label" for="base-url">API Base URL</label>
          <input
            id="base-url"
            v-model="baseUrl"
            type="url"
            class="input num text-[13px]"
            :class="{ 'input-invalid': urlError }"
            required
            placeholder="https://kuller-api.example.workers.dev"
            spellcheck="false"
          />
          <p v-if="urlError" class="field-error">{{ urlError }}</p>
          <p v-else-if="activePreset === null" class="help">Custom URL — tanpa <code>/v1</code> dan tanpa slash di akhir.</p>
        </div>

        <div>
          <label class="label" for="api-key">X-Api-Key</label>
          <SecretInput id="api-key" v-model="apiKey" required placeholder="klr_live_…" autocomplete="off" />
        </div>

        <ul v-if="showChecks" class="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas" aria-live="polite">
          <li v-for="check in checks" :key="check.id" class="flex items-center gap-2.5 px-3.5 py-2.5 text-[12.5px]">
            <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="CHECK_DOT[check.state]" />
            <span class="num font-medium text-ink">{{ check.label }}</span>
            <span class="ml-auto font-semibold" :class="CHECK_TEXT[check.state]">{{ check.note }}</span>
          </li>
        </ul>

        <ErrorAlert v-if="error" :error="error" />

        <div class="flex gap-2 pt-1">
          <button type="button" class="btn btn-secondary btn-lg" :disabled="testing" @click="testConnection">
            Test
          </button>
          <button type="submit" class="btn btn-primary btn-lg flex-1" :disabled="testing">
            <template v-if="testing">Checking…</template>
            <template v-else>
              Connect
              <AppIcon name="arrow-right" :size="16" />
            </template>
          </button>
        </div>
      </form>

      <p class="mt-5 text-center text-[12px] leading-relaxed text-muted">
        Origin <code class="num text-ink-soft">{{ currentOrigin }}</code> harus terdaftar di
        <code class="num text-ink-soft">ALLOWED_ORIGINS</code> Worker.
      </p>
    </div>
  </div>
</template>
