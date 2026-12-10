<script setup lang="ts">
import { computed } from 'vue'

import { PURPOSE_LABELS } from '../api/enums'
import type { MessageStatus, MessageStatusResponse, Sender } from '../api/types'
import { formatDateTime, formatMs, formatNumber } from '../lib/format'
import AttemptTimeline from './AttemptTimeline.vue'
import CopyButton from './CopyButton.vue'

const props = defineProps<{
  message: MessageStatusResponse
  /** Optional `senderId → Sender` map to show names instead of raw ids. */
  senders?: ReadonlyMap<string, Sender>
}>()

const HERO: Readonly<Record<MessageStatus, { dot: string; text: string; line: string }>> = {
  QUEUED: { dot: 'bg-warn-500 text-warn-500', text: 'text-warn-800', line: 'Menunggu giliran pacing sender.' },
  PROCESSING: { dot: 'bg-warn-500 text-warn-500', text: 'text-warn-800', line: 'Sedang dikirim ke provider.' },
  SENT: { dot: 'bg-ok-500 text-ok-500', text: 'text-ok-800', line: 'Diterima provider.' },
  DELIVERED: { dot: 'bg-ok-500 text-ok-500', text: 'text-ok-800', line: 'Sampai di perangkat penerima.' },
  FAILED: { dot: 'bg-bad-500 text-bad-500', text: 'text-bad-800', line: 'Pengiriman gagal.' },
}

const hero = computed(() => HERO[props.message.status])
const live = computed(() => props.message.status === 'QUEUED' || props.message.status === 'PROCESSING')
const totalLatency = computed(() =>
  props.message.attempts.reduce((sum, attempt) => sum + attempt.latencyMs, 0),
)
const statusWord = computed(
  () => props.message.status.charAt(0) + props.message.status.slice(1).toLowerCase(),
)
</script>

<template>
  <div class="space-y-5">
    <!-- Status hero -->
    <div class="flex items-start gap-3">
      <span class="mt-[9px] h-2.5 w-2.5 shrink-0 rounded-full" :class="[hero.dot, live ? 'animate-soft-pulse' : '']" />
      <Transition
        mode="out-in"
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="translate-y-1 opacity-0"
        leave-active-class="transition duration-100 ease-in"
        leave-to-class="-translate-y-1 opacity-0"
      >
        <div :key="message.status" class="min-w-0">
          <p class="flex flex-wrap items-center gap-2">
            <span class="text-[20px] leading-tight font-bold tracking-tight" :class="hero.text">{{ statusWord }}</span>
            <span class="rounded-full border border-line bg-subtle px-2 py-px text-[11.5px] font-semibold text-ink-soft">
              {{ PURPOSE_LABELS[message.purpose] }}
            </span>
          </p>
          <p class="mt-0.5 text-[13px] text-ink-soft">
            {{ message.failureCode ? `${hero.line} ` : hero.line }}
            <code v-if="message.failureCode" class="num text-bad-800">{{ message.failureCode }}</code>
          </p>
        </div>
      </Transition>
    </div>

    <!-- Metadata grid -->
    <dl class="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-4">
      <div class="col-span-2 bg-white px-3.5 py-3">
        <dt class="eyebrow">Message ID</dt>
        <dd class="mt-1 flex items-center gap-1">
          <span class="num truncate text-[12.5px] text-ink" :title="message.id">{{ message.id }}</span>
          <CopyButton :value="message.id" compact label="Copy" />
        </dd>
      </div>
      <div class="col-span-2 bg-white px-3.5 py-3">
        <dt class="eyebrow">Provider ID</dt>
        <dd class="num mt-1 truncate text-[12.5px]" :class="message.providerMessageId ? 'text-ink' : 'text-muted'" :title="message.providerMessageId ?? ''">
          {{ message.providerMessageId ?? '—' }}
        </dd>
      </div>
      <div class="bg-white px-3.5 py-3">
        <dt class="eyebrow">Latency</dt>
        <dd class="num mt-1 text-[15px] font-semibold text-ink">{{ message.attempts.length ? formatMs(totalLatency) : '—' }}</dd>
      </div>
      <div class="bg-white px-3.5 py-3">
        <dt class="eyebrow">Credits</dt>
        <dd class="num mt-1 text-[15px] font-semibold text-ink">{{ formatNumber(message.costCredits) }}</dd>
      </div>
      <div class="bg-white px-3.5 py-3">
        <dt class="eyebrow">Recipient</dt>
        <dd class="num mt-1 truncate text-[12.5px] text-ink">{{ message.recipientMasked }}</dd>
      </div>
      <div class="bg-white px-3.5 py-3">
        <dt class="eyebrow">Failure</dt>
        <dd
          class="num mt-1 truncate text-[12.5px]"
          :class="message.failureCode ? 'text-bad-800' : 'text-muted'"
          :title="message.failureCode ?? ''"
        >
          {{ message.failureCode ?? '—' }}
        </dd>
      </div>
      <div class="col-span-2 bg-white px-3.5 py-3">
        <dt class="eyebrow">Created</dt>
        <dd class="num mt-1 text-[12.5px] text-ink">{{ formatDateTime(message.createdAt) }}</dd>
      </div>
      <div class="col-span-2 bg-white px-3.5 py-3">
        <dt class="eyebrow">Updated</dt>
        <dd class="num mt-1 text-[12.5px] text-ink">{{ formatDateTime(message.updatedAt) }}</dd>
      </div>
    </dl>

    <!-- Attempts -->
    <section>
      <div class="mb-3 flex items-baseline justify-between">
        <h3 class="text-[13.5px] font-bold text-ink">
          Delivery attempts <span class="num font-medium text-muted">{{ message.attempts.length }}</span>
        </h3>
        <span class="eyebrow">Oldest first</span>
      </div>
      <AttemptTimeline :attempts="message.attempts" :senders="senders" />
    </section>
  </div>
</template>
