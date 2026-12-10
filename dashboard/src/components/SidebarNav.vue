<script setup lang="ts">
import { computed } from 'vue'

import { useConnection } from '../composables/useConnection'
import AppIcon from './AppIcon.vue'
import BrandMark from './BrandMark.vue'
import type { IconName } from './icons'

defineEmits<{ navigate: [] }>()

const { connection } = useConnection()

const NAV_ITEMS: ReadonlyArray<{ name: string; label: string; icon: IconName; hint: string }> = [
  { name: 'senders', label: 'Senders', icon: 'senders', hint: 'Nomor & akun pengirim' },
  { name: 'routes', label: 'Routing', icon: 'routes', hint: 'Urutan failover' },
  { name: 'playground', label: 'Playground', icon: 'playground', hint: 'Uji kirim & trace' },
  { name: 'messages', label: 'Messages', icon: 'messages', hint: 'Log & inspeksi' },
]

const openApiUrl = computed(() => (connection.value ? `${connection.value.baseUrl}/openapi.json` : null))
</script>

<template>
  <div class="flex h-full flex-col">
    <div class="flex h-14 shrink-0 items-center px-5">
      <RouterLink :to="{ name: 'senders' }" class="rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent" @click="$emit('navigate')">
        <BrandMark />
      </RouterLink>
    </div>

    <nav class="flex-1 space-y-0.5 px-3 pt-3" aria-label="Navigasi utama">
      <p class="eyebrow px-2.5 pb-2">Console</p>
      <RouterLink v-for="item in NAV_ITEMS" :key="item.name" v-slot="{ href, navigate, isActive }" :to="{ name: item.name }" custom>
        <a
          :href="href"
          :aria-current="isActive ? 'page' : undefined"
          :title="item.hint"
          class="group flex h-9 items-center gap-2.5 rounded-lg border px-2.5 text-[13.5px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
          :class="
            isActive
              ? 'border-line bg-white text-ink shadow-rim'
              : 'border-transparent text-ink-soft hover:bg-subtle hover:text-ink'
          "
          @click="navigate($event); $emit('navigate')"
        >
          <AppIcon :name="item.icon" :size="17" :class="isActive ? 'text-ink' : 'text-muted group-hover:text-ink-soft'" />
          <span>{{ item.label }}</span>
          <span v-if="isActive" class="ml-auto h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
        </a>
      </RouterLink>
    </nav>

    <div class="space-y-2 p-3">
      <a
        v-if="openApiUrl"
        :href="openApiUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="flex h-8 items-center gap-2 rounded-lg px-2.5 text-[12.5px] font-medium text-ink-soft transition-colors hover:bg-subtle hover:text-ink"
      >
        <AppIcon name="external" :size="14" class="text-muted" />
        <span class="num">openapi.json</span>
      </a>
      <div class="rounded-xl border border-line bg-white px-3 py-2.5 text-[11.5px] leading-relaxed text-muted">
        <span class="flex items-center gap-1.5 font-semibold text-ink-soft">
          <AppIcon name="key" :size="13" /> Session-only
        </span>
        API key hanya disimpan di tab ini dan hilang saat Disconnect.
      </div>
    </div>
  </div>
</template>
