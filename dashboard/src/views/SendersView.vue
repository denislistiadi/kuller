<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'

import { isAbortError } from '../api/errors'
import type { Sender } from '../api/types'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorAlert from '../components/ErrorAlert.vue'
import NoticeBox from '../components/NoticeBox.vue'
import PageHeader from '../components/PageHeader.vue'
import ProviderBadge from '../components/ProviderBadge.vue'
import SenderForm from '../components/SenderForm.vue'
import SlideOver from '../components/SlideOver.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { useApiClient } from '../composables/useConnection'
import { useSenderDirectory } from '../composables/useSenderDirectory'
import { formatCompactDateTime, formatMs, formatNumber, shortId } from '../lib/format'

const PAGE_SIZE = 20

const client = useApiClient()
const directory = useSenderDirectory()

const senders = shallowRef<readonly Sender[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = shallowRef<unknown>(null)
const formOpen = ref(false)
const created = shallowRef<Sender | null>(null)
let controller: AbortController | null = null

async function load(append = false): Promise<void> {
  controller?.abort()
  const current = new AbortController()
  controller = current
  error.value = null
  if (append) loadingMore.value = true
  else loading.value = true

  try {
    const { data } = await client.listSenders(
      { limit: PAGE_SIZE, cursor: append ? (nextCursor.value ?? undefined) : undefined },
      current.signal,
    )
    senders.value = append ? [...senders.value, ...data.items] : data.items
    nextCursor.value = data.nextCursor
  } catch (caught) {
    if (!isAbortError(caught)) error.value = caught
  } finally {
    if (controller === current) {
      controller = null
      loading.value = false
      loadingMore.value = false
    }
  }
}

function onCreated(sender: Sender): void {
  formOpen.value = false
  created.value = sender
  senders.value = [sender, ...senders.value.filter((item) => item.id !== sender.id)]
  directory.upsert(sender)
}

onMounted(() => load())
onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div>
    <PageHeader title="Senders" description="Nomor dan akun pengirim per provider. Credentials terenkripsi dan tak pernah ditampilkan lagi.">
      <template #actions>
        <button type="button" class="btn btn-secondary btn-icon" :disabled="loading" aria-label="Refresh" title="Refresh" @click="load()">
          <AppIcon name="refresh" :class="loading ? 'animate-spin' : ''" />
        </button>
        <button type="button" class="btn btn-primary" @click="formOpen = true">
          <AppIcon name="plus" :size="15" /> Add Sender
        </button>
      </template>
    </PageHeader>

    <div class="space-y-4">
      <NoticeBox v-if="created" tone="success">
        <strong>{{ created.name }}</strong> siap. Masukkan ke pipeline di
        <RouterLink :to="{ name: 'routes' }" class="font-semibold underline decoration-ok-200 underline-offset-2 hover:decoration-current">Routing</RouterLink>
        supaya dipakai saat kirim.
      </NoticeBox>

      <ErrorAlert v-if="error" :error="error" permission="channel:read" />

      <div class="panel overflow-hidden">
        <!-- Loading skeleton -->
        <div v-if="loading" class="divide-y divide-line" aria-busy="true">
          <div v-for="row in 4" :key="row" class="flex items-center gap-4 px-4 py-4">
            <div class="skeleton h-4 w-40" />
            <div class="skeleton h-5 w-16 rounded-full" />
            <div class="skeleton h-4 w-32" />
            <div class="skeleton ml-auto h-4 w-20" />
          </div>
        </div>

        <EmptyState
          v-else-if="senders.length === 0 && !error"
          title="Belum ada sender"
          description="Mulai dengan Mock WhatsApp untuk uji lokal, lalu susun pipeline failover."
        >
          <button type="button" class="btn btn-primary btn-sm" @click="formOpen = true">
            <AppIcon name="plus" :size="14" /> Add Sender
          </button>
        </EmptyState>

        <div v-else-if="senders.length > 0" class="overflow-x-auto">
          <table class="min-w-full">
            <thead class="border-b border-line bg-canvas">
              <tr>
                <th class="th">Sender</th>
                <th class="th">Provider</th>
                <th class="th">Identifier</th>
                <th class="th text-right">Pacing</th>
                <th class="th text-right">Daily cap</th>
                <th class="th">Status</th>
                <th class="th text-right">Created</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              <tr v-for="sender in senders" :key="sender.id" class="transition-colors hover:bg-canvas">
                <td class="td py-3.5">
                  <div class="text-[13.5px] font-semibold text-ink">{{ sender.name }}</div>
                  <div class="num mt-0.5 text-[11.5px] text-muted" :title="sender.id">{{ shortId(sender.id) }}</div>
                </td>
                <td class="td"><ProviderBadge :type="sender.providerType" /></td>
                <td class="td num text-[12.5px] text-ink">{{ sender.senderIdentifier }}</td>
                <td class="td num text-right text-[12.5px]">
                  <span class="text-ink">{{ formatMs(sender.baseDelayMs) }}</span>
                  <span class="text-muted"> +≤{{ formatMs(sender.jitterMs) }}</span>
                </td>
                <td class="td num text-right text-[12.5px] text-ink">{{ formatNumber(sender.dailyCap) }}</td>
                <td class="td"><StatusBadge :status="sender.status" /></td>
                <td class="td num text-right text-[12px] text-muted">{{ formatCompactDateTime(sender.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="!loading && senders.length > 0"
          class="flex items-center justify-between border-t border-line bg-canvas px-4 py-2.5 text-[12px] text-muted"
        >
          <span><span class="num text-ink-soft">{{ senders.length }}</span> sender dimuat</span>
          <button v-if="nextCursor" type="button" class="btn btn-secondary btn-sm" :disabled="loadingMore" @click="load(true)">
            {{ loadingMore ? 'Memuat…' : 'Load more' }}
          </button>
        </div>
      </div>

      <p class="flex items-start gap-1.5 px-1 text-[12px] leading-relaxed text-muted">
        <AppIcon name="info" :size="13" class="mt-[3px] shrink-0" />
        <span>Edit &amp; hapus sender belum tersedia — API belum punya <code>PATCH</code>/<code>DELETE</code> sender.</span>
      </p>
    </div>

    <SlideOver :open="formOpen" title="Add Sender" subtitle="POST /v1/channels/senders" @close="formOpen = false">
      <SenderForm v-if="formOpen" @created="onCreated" @cancel="formOpen = false" />
    </SlideOver>
  </div>
</template>
