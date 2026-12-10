<script setup lang="ts">
defineProps<{ label?: string }>()
</script>

<template>
  <span class="inline-flex items-center gap-2 text-[12.5px] font-medium text-muted" role="status">
    <svg class="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.75" class="text-line" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" class="text-accent" />
    </svg>
    <span v-if="label !== ''">{{ label ?? 'Memuat…' }}</span>
  </span>
</template>
