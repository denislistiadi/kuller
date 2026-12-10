<script setup lang="ts">
import { computed } from 'vue'

type Tone = 'ok' | 'warn' | 'bad' | 'neutral'

const props = withDefaults(
  defineProps<{ status: string; label?: string; size?: 'sm' | 'md' }>(),
  { label: undefined, size: 'sm' },
)

const TONE_OF: Readonly<Record<string, Tone>> = {
  // Sender
  active: 'ok',
  cooling_down: 'warn',
  disabled: 'neutral',
  // Message
  QUEUED: 'warn',
  PROCESSING: 'warn',
  SENT: 'ok',
  DELIVERED: 'ok',
  FAILED: 'bad',
  // Delivery attempt
  SUCCESS: 'ok',
  RETRY_PACED: 'warn',
  FAILED_PROVIDER: 'bad',
  TIMEOUT: 'bad',
  // Ledger-derived
  RESERVE: 'warn',
  SETTLE: 'ok',
  RELEASE: 'bad',
}

const TONES: Readonly<Record<Tone, { pill: string; dot: string }>> = {
  ok: { pill: 'border-ok-200 bg-ok-50 text-ok-800', dot: 'bg-ok-500 text-ok-500' },
  warn: { pill: 'border-warn-200 bg-warn-50 text-warn-800', dot: 'bg-warn-500 text-warn-500' },
  bad: { pill: 'border-bad-200 bg-bad-50 text-bad-800', dot: 'bg-bad-500 text-bad-500' },
  neutral: { pill: 'border-line bg-subtle text-ink-soft', dot: 'bg-muted text-muted' },
}

const tone = computed(() => TONES[TONE_OF[props.status] ?? 'neutral'])
const live = computed(() => props.status === 'QUEUED' || props.status === 'PROCESSING')
const text = computed(() => {
  if (props.label) return props.label
  const words = props.status.replace(/_/g, ' ').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
})
</script>

<template>
  <span
    class="inline-flex items-center gap-1.5 rounded-full border font-semibold whitespace-nowrap"
    :class="[tone.pill, size === 'md' ? 'h-7 px-3 text-[12.5px]' : 'h-[22px] px-2 text-[11.5px]']"
  >
    <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="[tone.dot, live ? 'animate-soft-pulse' : '']" />
    {{ text }}
  </span>
</template>
