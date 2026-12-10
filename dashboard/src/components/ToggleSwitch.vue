<script setup lang="ts">
withDefaults(defineProps<{ label?: string; ariaLabel?: string }>(), {
  label: undefined,
  ariaLabel: undefined,
})

const model = defineModel<boolean>({ required: true })
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="model"
    :aria-label="ariaLabel ?? label"
    class="group inline-flex items-center gap-2 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    @click="model = !model"
  >
    <span
      class="relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors"
      :class="model ? 'border-ink bg-ink' : 'border-line-strong bg-subtle group-hover:border-muted'"
    >
      <span
        class="absolute top-1/2 left-[2px] h-[14px] w-[14px] -translate-y-1/2 rounded-full bg-white shadow-[0_1px_0_0_rgba(28,25,23,0.25)] transition-transform duration-150 group-active:scale-90"
        :class="model ? 'translate-x-4' : 'translate-x-0'"
      />
    </span>
    <span v-if="label" class="text-[12px] font-semibold" :class="model ? 'text-ink' : 'text-muted'">
      {{ label }}
    </span>
  </button>
</template>
