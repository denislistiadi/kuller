<script setup lang="ts">
withDefaults(defineProps<{ size?: 'sm' | 'md' }>(), { size: 'md' })
</script>

<template>
  <span class="inline-flex items-center gap-2.5 select-none">
    <span
      class="grid place-items-center rounded-[9px] bg-accent text-white shadow-accent-rim"
      :class="size === 'sm' ? 'h-7 w-7' : 'h-8 w-8'"
      aria-hidden="true"
    >
      <svg :width="size === 'sm' ? 15 : 17" :height="size === 'sm' ? 15 : 17" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
        <path d="M13.2 2.8 5.2 13.4h6.2l-1 7.8 8.4-11h-6.2z" />
      </svg>
    </span>
    <span class="font-bold tracking-tight text-ink" :class="size === 'sm' ? 'text-[16px]' : 'text-[18px]'">kuller</span>
  </span>
</template>
