<script setup lang="ts">
withDefaults(
  defineProps<{ title: string; description?: string; art?: 'list' | 'trace' | 'inbox' | 'route' }>(),
  { description: undefined, art: 'list' },
)
</script>

<template>
  <div class="flex flex-col items-center justify-center gap-1.5 px-6 py-12 text-center">
    <!-- Geometric line art: line-strong strokes, one accent detail. -->
    <svg
      class="mb-3 h-[72px] w-[150px] text-line-strong"
      viewBox="0 0 150 72"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <template v-if="art === 'trace'">
        <rect x="6" y="24" width="24" height="24" rx="7" />
        <path d="M30 36h28" stroke-dasharray="2 6" />
        <circle cx="75" cy="36" r="12" />
        <path d="M87 36h28" stroke-dasharray="2 6" />
        <rect x="120" y="24" width="24" height="24" rx="7" />
        <path d="M70 36h10" />
        <circle cx="44" cy="36" r="3.5" class="text-accent" fill="currentColor" stroke="none" />
      </template>
      <template v-else-if="art === 'inbox'">
        <rect x="35" y="12" width="80" height="50" rx="10" />
        <path d="M35 40h20l5 8h30l5-8h20" />
        <path d="M60 26h30" />
        <circle cx="113" cy="14" r="5" class="text-accent" fill="currentColor" stroke="none" />
      </template>
      <template v-else-if="art === 'route'">
        <rect x="55" y="4" width="18" height="18" rx="6" class="text-accent" />
        <path d="M64 22v10" stroke-dasharray="2 5" />
        <rect x="55" y="32" width="18" height="18" rx="6" />
        <path d="M64 50v10" stroke-dasharray="2 5" />
        <path d="M80 13h22M80 41h22" />
        <circle cx="64" cy="66" r="3" />
      </template>
      <template v-else>
        <rect x="30" y="8" width="90" height="14" rx="7" />
        <rect x="30" y="29" width="90" height="14" rx="7" />
        <rect x="30" y="50" width="62" height="14" rx="7" />
        <circle cx="38" cy="15" r="3" class="text-accent" fill="currentColor" stroke="none" />
      </template>
    </svg>
    <p class="text-[14px] font-semibold text-ink">{{ title }}</p>
    <p v-if="description" class="max-w-sm text-[13px] text-ink-soft">{{ description }}</p>
    <div v-if="$slots.default" class="mt-3">
      <slot />
    </div>
  </div>
</template>
