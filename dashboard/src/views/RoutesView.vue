<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef } from 'vue'

import { CHANNEL_PURPOSES, PURPOSE_LABELS } from '../api/enums'
import type { ChannelPurpose, ChannelRoute, Sender } from '../api/types'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorAlert from '../components/ErrorAlert.vue'
import LoadingSpinner from '../components/LoadingSpinner.vue'
import NoticeBox from '../components/NoticeBox.vue'
import PageHeader from '../components/PageHeader.vue'
import ProviderBadge from '../components/ProviderBadge.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import StatusBadge from '../components/StatusBadge.vue'
import ToggleSwitch from '../components/ToggleSwitch.vue'
import { useApiClient } from '../composables/useConnection'
import { useRouteCache } from '../composables/useRouteCache'
import { useSenderDirectory } from '../composables/useSenderDirectory'
import { formatCompactDateTime } from '../lib/format'

/** `Channels.ReplaceRoutesRequest.routes.maxItems`. */
const MAX_ROUTES = 50

interface DraftItem {
  readonly senderId: string
  enabled: boolean
}

const client = useApiClient()
const directory = useSenderDirectory()
const routeCache = useRouteCache()

function fromSaved(routes: readonly ChannelRoute[] | undefined): DraftItem[] {
  return [...(routes ?? [])]
    .sort((a, b) => a.priority - b.priority)
    .map((route) => ({ senderId: route.senderId, enabled: route.enabled }))
}

const purpose = ref<ChannelPurpose>('otp')
const drafts = reactive<Record<ChannelPurpose, DraftItem[]>>({
  otp: fromSaved(routeCache.cache.value.otp?.routes),
  notification: fromSaved(routeCache.cache.value.notification?.routes),
})

const saving = ref(false)
const saveError = shallowRef<unknown>(null)
const savedNotice = shallowRef<{ purpose: ChannelPurpose; count: number } | null>(null)

const draft = computed(() => drafts[purpose.value])
const saved = computed(() => routeCache.cache.value[purpose.value])

const dirty = computed(() => {
  const baseline = fromSaved(saved.value?.routes)
  return (
    baseline.length !== draft.value.length ||
    baseline.some(
      (item, index) =>
        item.senderId !== draft.value[index]?.senderId ||
        item.enabled !== draft.value[index]?.enabled,
    )
  )
})

const available = computed<readonly Sender[]>(() => {
  const used = new Set(draft.value.map((item) => item.senderId))
  return directory.senders.value.filter((sender) => !used.has(sender.id))
})

const enabledCount = computed(() => draft.value.filter((item) => item.enabled).length)

const rows = computed(() =>
  draft.value.map((item) => ({ item, sender: directory.byId.value.get(item.senderId) })),
)

function selectPurpose(next: ChannelPurpose): void {
  purpose.value = next
  saveError.value = null
  savedNotice.value = null
}

const purposeOptions = CHANNEL_PURPOSES.map((value) => ({ value, label: PURPOSE_LABELS[value] }))
const purposeModel = computed<ChannelPurpose | null>({
  get: () => purpose.value,
  set: (next) => {
    if (next !== null && next !== purpose.value) selectPurpose(next)
  },
})

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function move(index: number, delta: -1 | 1): void {
  const list = drafts[purpose.value]
  const target = index + delta
  const item = list[index]
  const other = list[target]
  if (item === undefined || other === undefined) return
  list[index] = other
  list[target] = item
}

function remove(index: number): void {
  drafts[purpose.value].splice(index, 1)
}

function add(senderId: string): void {
  if (drafts[purpose.value].length >= MAX_ROUTES) return
  drafts[purpose.value].push({ senderId, enabled: true })
}

function resetToSaved(): void {
  drafts[purpose.value] = fromSaved(saved.value?.routes)
  saveError.value = null
}

async function save(): Promise<void> {
  const target = purpose.value
  const items = drafts[target]
  if (
    items.length === 0 &&
    !window.confirm(
      `Simpan route ${PURPOSE_LABELS[target]} kosong? Pengiriman untuk purpose ini akan gagal dengan NO_ACTIVE_CHANNEL.`,
    )
  ) {
    return
  }

  saving.value = true
  saveError.value = null
  savedNotice.value = null
  try {
    const { data } = await client.replaceRoutes({
      purpose: target,
      routes: items.map((item) => ({ senderId: item.senderId, enabled: item.enabled })),
    })
    routeCache.save(data.purpose, data.routes)
    drafts[data.purpose] = fromSaved(data.routes)
    savedNotice.value = { purpose: data.purpose, count: data.routes.length }
  } catch (caught) {
    saveError.value = caught
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void directory.ensureLoaded()
})
</script>

<template>
  <div>
    <PageHeader title="Routing" description="Urutan sender per purpose. Langkah 01 dicoba lebih dulu; berikutnya dipakai saat gagal atau cooling down.">
      <template #actions>
        <SegmentedControl v-model="purposeModel" :options="purposeOptions" group-label="Purpose" />
      </template>
    </PageHeader>

    <div class="space-y-4">
      <div class="flex items-start gap-2.5 rounded-xl border border-warn-200 bg-warn-50/70 px-4 py-2.5 text-[12.5px] leading-relaxed text-warn-800">
        <AppIcon name="alert" :size="15" class="mt-[2px] text-warn-500" />
        <p>
          <strong class="font-semibold">Replace-only.</strong>
          API belum punya <code>GET /v1/channels/routes</code>, jadi urutan aktif di server tak bisa dibaca —
          menyimpan akan mengganti seluruh pipeline purpose ini.
        </p>
      </div>

      <ErrorAlert v-if="directory.error.value" :error="directory.error.value" permission="channel:read" />

      <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <!-- Pipeline -->
        <section class="panel overflow-hidden lg:col-span-7 xl:col-span-8">
          <header class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div class="min-w-0">
              <h2 class="text-[14px] font-bold text-ink">
                Failover pipeline <span class="font-medium text-muted">· {{ PURPOSE_LABELS[purpose] }}</span>
              </h2>
              <p class="mt-0.5 text-[12px] text-muted">
                <template v-if="saved">Tersimpan dari tab ini <span class="num">{{ formatCompactDateTime(saved.savedAt) }}</span></template>
                <template v-else>Belum pernah disimpan dari tab ini.</template>
              </p>
            </div>
            <span
              v-if="dirty"
              class="inline-flex h-[22px] items-center gap-1.5 rounded-full border border-warn-200 bg-warn-50 px-2 text-[11.5px] font-semibold text-warn-800"
            >
              <span class="h-1.5 w-1.5 rounded-full bg-warn-500" /> Unsaved
            </span>
          </header>

          <div class="px-5 py-5">
            <div v-if="directory.loading.value && !directory.loaded.value" class="flex justify-center py-8">
              <LoadingSpinner label="Memuat sender…" />
            </div>

            <EmptyState
              v-else-if="draft.length === 0"
              art="route"
              title="Pipeline kosong"
              description="Tambahkan sender dari panel kanan. Yang pertama jadi sender utama."
            />

            <ol v-else>
              <li v-for="({ item, sender }, index) in rows" :key="item.senderId" class="relative flex gap-3.5 pb-3 last:pb-0">
                <!-- step badge + connector -->
                <div class="relative flex w-9 shrink-0 justify-center">
                  <span
                    v-if="index < rows.length - 1"
                    class="absolute top-10 -bottom-0.5 w-px border-l border-dashed border-line-strong"
                    aria-hidden="true"
                  />
                  <span
                    class="num relative grid h-9 w-9 place-items-center rounded-[11px] text-[12px] font-semibold"
                    :class="index === 0 ? 'bg-accent text-white shadow-accent-rim' : 'border border-line bg-white text-ink-soft shadow-rim'"
                    :title="`Prioritas ${index + 1}`"
                  >
                    {{ pad(index + 1) }}
                  </span>
                </div>

                <div
                  class="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border px-4 py-3 transition-colors"
                  :class="item.enabled ? 'border-line bg-white shadow-rim' : 'border-dashed border-line-strong bg-canvas'"
                >
                  <div class="min-w-0 flex-1" :class="item.enabled ? '' : 'opacity-60'">
                    <template v-if="sender">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="truncate text-[13.5px] font-semibold text-ink">{{ sender.name }}</span>
                        <StatusBadge :status="sender.status" />
                      </div>
                      <div class="mt-1 flex flex-wrap items-center gap-2">
                        <ProviderBadge :type="sender.providerType" />
                        <span class="num truncate text-[12px] text-ink-soft">{{ sender.senderIdentifier }}</span>
                      </div>
                    </template>
                    <template v-else>
                      <div class="text-[13.5px] font-semibold text-ink-soft">
                        {{ directory.loaded.value ? 'Sender tidak ditemukan' : 'Sender' }}
                      </div>
                      <div class="num mt-1 truncate text-[12px] text-muted">{{ item.senderId }}</div>
                    </template>
                  </div>

                  <div class="flex items-center gap-3">
                    <ToggleSwitch v-model="item.enabled" label="Enabled" :aria-label="`Enabled, prioritas ${index + 1}`" />
                    <span class="h-5 w-px bg-line" aria-hidden="true" />
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        class="btn btn-secondary btn-icon btn-sm"
                        :disabled="index === 0"
                        :aria-label="`Naikkan prioritas ${index + 1}`"
                        @click="move(index, -1)"
                      >
                        <AppIcon name="arrow-up" :size="15" />
                      </button>
                      <button
                        type="button"
                        class="btn btn-secondary btn-icon btn-sm"
                        :disabled="index === rows.length - 1"
                        :aria-label="`Turunkan prioritas ${index + 1}`"
                        @click="move(index, 1)"
                      >
                        <AppIcon name="arrow-down" :size="15" />
                      </button>
                      <button
                        type="button"
                        class="btn btn-danger btn-icon btn-sm"
                        :aria-label="`Keluarkan prioritas ${index + 1} dari pipeline`"
                        @click="remove(index)"
                      >
                        <AppIcon name="close" :size="15" />
                      </button>
                    </div>
                  </div>
                </div>
              </li>
            </ol>
          </div>

          <footer class="space-y-3 border-t border-line bg-canvas px-5 py-3.5">
            <NoticeBox v-if="draft.length > 0 && enabledCount === 0" tone="warning" compact>
              Tidak ada sender yang enabled — kirim {{ PURPOSE_LABELS[purpose] }} akan gagal <code>NO_ACTIVE_CHANNEL</code>.
            </NoticeBox>
            <NoticeBox v-if="savedNotice && savedNotice.purpose === purpose" tone="success" compact>
              Pipeline {{ PURPOSE_LABELS[savedNotice.purpose] }} tersimpan · <span class="num">{{ savedNotice.count }}</span> sender.
            </NoticeBox>
            <ErrorAlert v-if="saveError" :error="saveError" permission="channel:write" dismissible @dismiss="saveError = null" />

            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[12px] text-muted">
                <span class="num text-ink-soft">{{ draft.length }}/{{ MAX_ROUTES }}</span> sender ·
                <span class="num text-ink-soft">{{ enabledCount }}</span> enabled
              </span>
              <div class="flex gap-2">
                <button type="button" class="btn btn-ghost btn-sm" :disabled="!dirty || saving" @click="resetToSaved">Reset</button>
                <button type="button" class="btn btn-primary btn-sm" :disabled="saving" @click="save">
                  {{ saving ? 'Menyimpan…' : `Save ${PURPOSE_LABELS[purpose]} pipeline` }}
                </button>
              </div>
            </div>
          </footer>
        </section>

        <!-- Available senders -->
        <section class="panel self-start lg:col-span-5 xl:col-span-4">
          <header class="flex items-center justify-between gap-2 border-b border-line px-5 py-3.5">
            <div>
              <h2 class="text-[14px] font-bold text-ink">Available</h2>
              <p class="mt-0.5 text-[12px] text-muted">Klik Add untuk menaruh di akhir pipeline.</p>
            </div>
            <button
              type="button"
              class="btn btn-ghost btn-icon btn-sm"
              :disabled="directory.loading.value"
              aria-label="Muat ulang sender"
              title="Muat ulang sender"
              @click="directory.reload()"
            >
              <AppIcon name="refresh" :size="15" :class="directory.loading.value ? 'animate-spin' : ''" />
            </button>
          </header>

          <div v-if="directory.loading.value && !directory.loaded.value" class="flex justify-center py-10">
            <LoadingSpinner />
          </div>
          <EmptyState
            v-else-if="directory.loaded.value && directory.senders.value.length === 0"
            title="Belum ada sender"
            description="Buat sender dulu."
          >
            <RouterLink :to="{ name: 'senders' }" class="btn btn-secondary btn-sm">Ke Senders</RouterLink>
          </EmptyState>
          <p v-else-if="directory.loaded.value && available.length === 0" class="px-5 py-8 text-center text-[13px] text-muted">
            Semua sender sudah ada di pipeline ini.
          </p>
          <ul v-else class="divide-y divide-line">
            <li v-for="sender in available" :key="sender.id" class="flex items-center gap-3 px-5 py-3 transition-colors hover:bg-canvas">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="truncate text-[13px] font-semibold text-ink">{{ sender.name }}</span>
                  <StatusBadge :status="sender.status" />
                </div>
                <div class="mt-1 flex items-center gap-2">
                  <ProviderBadge :type="sender.providerType" />
                  <span class="num truncate text-[11.5px] text-muted">{{ sender.senderIdentifier }}</span>
                </div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" :disabled="draft.length >= MAX_ROUTES" @click="add(sender.id)">
                <AppIcon name="plus" :size="14" /> Add
              </button>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </div>
</template>
