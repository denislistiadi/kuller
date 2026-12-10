<script setup lang="ts">
import { computed } from 'vue'

import AppIcon from './AppIcon.vue'
import type { IconName } from './icons'

const props = withDefaults(
  defineProps<{ tone?: 'info' | 'warning' | 'success'; title?: string; compact?: boolean }>(),
  { tone: 'info', title: undefined, compact: false },
)

const look = computed<{ box: string; icon: IconName; iconClass: string }>(() => {
  switch (props.tone) {
    case 'warning':
      return { box: 'border-warn-200 bg-warn-50/70 text-warn-800', icon: 'alert', iconClass: 'text-warn-500' }
    case 'success':
      return { box: 'border-ok-200 bg-ok-50 text-ok-800', icon: 'check-circle', iconClass: 'text-ok-500' }
    default:
      return { box: 'border-line bg-subtle/60 text-ink-soft', icon: 'info', iconClass: 'text-muted' }
  }
})
</script>

<template>
  <div
    class="flex items-start gap-2.5 rounded-xl border"
    :class="[look.box, compact ? 'px-3 py-2 text-[12.5px]' : 'px-4 py-3 text-[13px]']"
    role="note"
  >
    <AppIcon :name="look.icon" :size="compact ? 15 : 16" :class="['mt-[2px]', look.iconClass]" />
    <div class="min-w-0 leading-relaxed">
      <p v-if="title" class="font-semibold">{{ title }}</p>
      <div :class="title ? 'opacity-90' : ''"><slot /></div>
    </div>
  </div>
</template>
