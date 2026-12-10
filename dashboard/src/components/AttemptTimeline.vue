<script setup lang="ts">
import { computed } from 'vue'

import type { DeliveryAttempt, Sender } from '../api/types'
import { formatDateTime, formatMs } from '../lib/format'
import ProviderBadge from './ProviderBadge.vue'
import StatusBadge from './StatusBadge.vue'

const props = defineProps<{
  attempts: readonly DeliveryAttempt[]
  senders?: ReadonlyMap<string, Sender>
}>()

const sorted = computed(() => [...props.attempts].sort((a, b) => a.attemptNo - b.attemptNo))

const NODE: Readonly<Record<DeliveryAttempt['status'], string>> = {
  SUCCESS: 'border-ok-500 bg-ok-50',
  RETRY_PACED: 'border-warn-500 bg-warn-50',
  FAILED_PROVIDER: 'border-bad-500 bg-bad-50',
  TIMEOUT: 'border-bad-500 bg-bad-50',
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}
</script>

<template>
  <div
    v-if="sorted.length === 0"
    class="rounded-xl border border-dashed border-line-strong bg-canvas px-4 py-6 text-center text-[13px] text-muted"
  >
    Belum ada attempt — pesan menunggu giliran pacing sender.
  </div>

  <ol v-else class="relative">
    <li v-for="(attempt, index) in sorted" :key="attempt.id" class="relative flex gap-4 pb-4 last:pb-0">
      <!-- rail -->
      <div class="relative flex w-5 shrink-0 justify-center">
        <span
          v-if="index < sorted.length - 1"
          class="absolute top-6 -bottom-1 w-px bg-line"
          aria-hidden="true"
        />
        <span class="relative mt-3 h-3 w-3 rounded-full border-2" :class="NODE[attempt.status]" aria-hidden="true" />
      </div>

      <div class="min-w-0 flex-1 rounded-xl border border-line bg-white px-4 py-3">
        <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <span class="num text-[12px] font-semibold text-muted">#{{ pad(attempt.attemptNo) }}</span>
          <span class="truncate text-[13.5px] font-semibold text-ink">
            {{ senders?.get(attempt.senderId)?.name ?? 'Sender' }}
          </span>
          <ProviderBadge :type="attempt.providerType" />
          <StatusBadge :status="attempt.status" />
          <span class="num ml-auto text-[13px] font-semibold text-ink">{{ formatMs(attempt.latencyMs) }}</span>
        </div>
        <p v-if="attempt.errorSummary" class="num mt-2 rounded-lg bg-bad-50 px-2.5 py-1.5 text-[12px] break-words text-bad-800">
          {{ attempt.errorSummary }}
        </p>
        <p class="num mt-1.5 flex flex-wrap gap-x-3 text-[11.5px] text-muted">
          <span>{{ formatDateTime(attempt.createdAt) }}</span>
          <span class="truncate" :title="attempt.senderId">sender {{ attempt.senderId }}</span>
        </p>
      </div>
    </li>
  </ol>
</template>
