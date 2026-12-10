<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'

import AppIcon from './AppIcon.vue'

const props = withDefaults(defineProps<{ value: string; label?: string; compact?: boolean }>(), {
  label: 'Copy',
  compact: false,
})

const copied = ref(false)
let timer: number | undefined

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.value)
    copied.value = true
    window.clearTimeout(timer)
    timer = window.setTimeout(() => (copied.value = false), 1400)
  } catch {
    copied.value = false
  }
}

onBeforeUnmount(() => window.clearTimeout(timer))
</script>

<template>
  <!-- `.stop` keeps a copy click from also opening a clickable table row. -->
  <button
    type="button"
    class="inline-flex shrink-0 items-center gap-1 rounded-md font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
    :class="[
      compact ? 'h-6 px-1.5 text-[11px]' : 'h-7 px-2 text-[12px]',
      copied ? 'bg-ok-50 text-ok-800' : 'text-muted hover:bg-subtle hover:text-ink',
    ]"
    :aria-label="copied ? 'Copied' : `${label} ke clipboard`"
    @click.stop="copy"
    @keydown.enter.stop
  >
    <AppIcon :name="copied ? 'check' : 'copy'" :size="compact ? 13 : 14" />
    <span v-if="!compact || copied">{{ copied ? 'Copied' : label }}</span>
  </button>
</template>
