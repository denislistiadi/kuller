<script setup lang="ts" generic="T extends string">
/** Tactile pill switcher. `null` model = no option selected (e.g. custom URL). */
interface SegmentOption<V extends string> {
  readonly value: V
  readonly label: string
  readonly title?: string
}

withDefaults(
  defineProps<{
    options: readonly SegmentOption<T>[]
    groupLabel: string
    size?: 'sm' | 'md'
    block?: boolean
  }>(),
  { size: 'md', block: false },
)

const model = defineModel<T | null>({ required: true })
</script>

<template>
  <div
    role="radiogroup"
    :aria-label="groupLabel"
    class="items-center gap-0.5 rounded-full border border-line bg-subtle p-[3px]"
    :class="block ? 'flex w-full' : 'inline-flex'"
  >
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      role="radio"
      :aria-checked="model === option.value"
      :title="option.title"
      class="rounded-full px-3.5 font-semibold whitespace-nowrap transition-all focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
      :class="[
        size === 'sm' ? 'h-7 text-[12px]' : 'h-8 text-[13px]',
        block ? 'flex-1' : '',
        model === option.value
          ? 'bg-white text-ink shadow-rim ring-1 ring-line'
          : 'text-ink-soft hover:text-ink active:translate-y-px',
      ]"
      @click="model = option.value"
    >
      {{ option.label }}
    </button>
  </div>
</template>
