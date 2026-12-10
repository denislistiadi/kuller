<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

import AppIcon from './AppIcon.vue'

const props = withDefaults(
  defineProps<{ open: boolean; title: string; subtitle?: string; wide?: boolean }>(),
  { subtitle: undefined, wide: false },
)
const emit = defineEmits<{ close: [] }>()

const panel = ref<HTMLElement | null>(null)

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close')
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      document.addEventListener('keydown', onKeydown)
      document.body.style.overflow = 'hidden'
      await nextTick()
      panel.value?.focus()
    } else {
      document.removeEventListener('keydown', onKeydown)
      document.body.style.overflow = ''
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  document.body.style.overflow = ''
})
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition-opacity duration-200"
      enter-from-class="opacity-0"
      leave-active-class="transition-opacity duration-150"
      leave-to-class="opacity-0"
    >
      <div v-if="open" class="fixed inset-0 z-40 bg-ink/20" aria-hidden="true" @click="emit('close')" />
    </Transition>
    <Transition
      enter-active-class="transition-transform duration-250 ease-out"
      enter-from-class="translate-x-full"
      leave-active-class="transition-transform duration-150 ease-in"
      leave-to-class="translate-x-full"
    >
      <aside
        v-if="open"
        ref="panel"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        class="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-line bg-white shadow-drawer outline-none"
        :class="wide ? 'sm:max-w-[720px]' : 'sm:max-w-[560px]'"
      >
        <header class="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-line px-6">
          <div class="min-w-0">
            <h2 class="text-[16px] font-bold tracking-tight text-ink">{{ title }}</h2>
            <p v-if="subtitle" class="num truncate text-[11.5px] text-muted">{{ subtitle }}</p>
          </div>
          <div class="flex items-center gap-1.5">
            <slot name="actions" />
            <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Tutup panel" @click="emit('close')">
              <AppIcon name="close" />
            </button>
          </div>
        </header>
        <!-- Padding lives on an inner wrapper so `sticky bottom-0` footers in the slot pin flush to the panel edge. -->
        <div class="flex-1 overflow-y-auto">
          <div class="min-h-full px-6 py-5">
            <slot />
          </div>
        </div>
      </aside>
    </Transition>
  </Teleport>
</template>
