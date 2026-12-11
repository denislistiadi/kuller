<script setup lang="ts">
import { computed } from 'vue'

import { PROVIDER_LABELS } from '../api/enums'
import type { ProviderType } from '../api/types'

const props = defineProps<{ type: ProviderType }>()

const TINTS: Readonly<Record<ProviderType, string>> = {
  waha: 'border-teal-200 bg-teal-50 text-teal-800',
  fonnte: 'border-blue-200 bg-blue-50 text-blue-800',
  email_webhook: 'border-apricot-200 bg-apricot-50 text-apricot-800',
  resend: 'border-ink-soft/40 bg-white text-ink',
  mock_wa: 'border-line bg-subtle text-ink-soft',
  waba: 'border-steel-200 bg-steel-50 text-steel-800',
}

const tint = computed(() => TINTS[props.type])
</script>

<template>
  <span
    class="inline-flex h-[22px] items-center rounded-full border px-2 font-mono text-[11.5px] font-medium whitespace-nowrap"
    :class="tint"
    :title="PROVIDER_LABELS[type]"
  >
    {{ type }}
  </span>
</template>
