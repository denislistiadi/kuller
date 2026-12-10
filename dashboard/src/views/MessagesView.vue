<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'

import { PURPOSE_LABELS } from '../api/enums'
import { isAbortError, isForbidden } from '../api/errors'
import type { LedgerEntry, LedgerEntryType } from '../api/types'
import AppIcon from '../components/AppIcon.vue'
import CopyButton from '../components/CopyButton.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorAlert from '../components/ErrorAlert.vue'
import LoadingSpinner from '../components/LoadingSpinner.vue'
import MessageDetail from '../components/MessageDetail.vue'
import NoticeBox from '../components/NoticeBox.vue'
import PageHeader from '../components/PageHeader.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import SlideOver from '../components/SlideOver.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { useApiClient } from '../composables/useConnection'
import { useMessagePolling } from '../composables/useMessagePolling'
import { useSenderDirectory } from '../composables/useSenderDirectory'
import { useSessionHistory } from '../composables/useSessionHistory'
import { useTopUp } from '../composables/useTopUp'
import { formatCompactDateTime, formatNumber, shortId } from '../lib/format'

const props = defineProps<{ id?: string }>()

/** `GET /v1/ledger/entries` `limit` maximum. */
const LEDGER_PAGE_SIZE = 50

const router = useRouter()
const client = useApiClient()
const directory = useSenderDirectory()
const history = useSessionHistory()
const detail = useMessagePolling()

// ----- lookup by ID ---------------------------------------------------------

const lookupId = ref('')

function openMessage(id: string): void {
  const trimmed = id.trim()
  if (trimmed.length === 0) return
  void router.push({ name: 'messages', params: { id: trimmed } })
}

function closeDetail(): void {
  detail.stop()
  void router.push({ name: 'messages' })
}

function refreshDetail(): void {
  if (props.id) void detail.start(client, props.id)
}

watch(
  () => props.id,
  (id) => {
    if (id) {
      lookupId.value = id
      void detail.start(client, id)
      void directory.ensureLoaded()
    } else {
      detail.stop()
    }
  },
  { immediate: true },
)

watch(detail.message, (message) => {
  if (message) history.updateStatus(message.id, message.status)
})

// ----- list derived from the ledger (needs ledger:read) ---------------------
//
// There is no `GET /v1/messages` list endpoint. Every dispatch reserves one
// credit, so each message has a `RESERVE` entry carrying its `messageId`, later
// followed by `SETTLE` (delivered) or `RELEASE` (failed/cancelled).

type LedgerState = Extract<LedgerEntryType, 'RESERVE' | 'SETTLE' | 'RELEASE'>

const LEDGER_STATE_LABELS: Readonly<Record<LedgerState, string>> = {
  RESERVE: 'Reserved',
  SETTLE: 'Settled',
  RELEASE: 'Released',
}

interface LedgerMessageRow {
  readonly messageId: string
  reservedAt: string | null
  lastActivityAt: string
  state: LedgerState
  amount: number | null
}

const entries = shallowRef<readonly LedgerEntry[]>([])
const nextCursor = ref<string | null>(null)
const ledgerLoading = ref(false)
const ledgerLoaded = ref(false)
const ledgerForbidden = ref(false)
const ledgerError = shallowRef<unknown>(null)
let ledgerController: AbortController | null = null

const ledgerRows = computed<LedgerMessageRow[]>(() => {
  const rows = new Map<string, LedgerMessageRow>()
  // Entries arrive newest first (`created_at DESC, id DESC`).
  for (const entry of entries.value) {
    if (entry.messageId === null || entry.entryType === 'TOPUP') continue
    let row = rows.get(entry.messageId)
    if (row === undefined) {
      row = {
        messageId: entry.messageId,
        reservedAt: null,
        lastActivityAt: entry.createdAt,
        state: 'RESERVE',
        amount: null,
      }
      rows.set(entry.messageId, row)
    }
    if (entry.entryType === 'RESERVE') {
      row.reservedAt = entry.createdAt
      row.amount = entry.amount
    } else {
      row.state = entry.entryType
    }
  }
  return [...rows.values()]
})

async function loadLedger(append = false): Promise<void> {
  ledgerController?.abort()
  const current = new AbortController()
  ledgerController = current
  ledgerLoading.value = true
  ledgerError.value = null

  try {
    const { data } = await client.listLedgerEntries(
      { limit: LEDGER_PAGE_SIZE, cursor: append ? (nextCursor.value ?? undefined) : undefined },
      current.signal,
    )
    entries.value = append ? [...entries.value, ...data.items] : data.items
    nextCursor.value = data.nextCursor
    ledgerForbidden.value = false
    ledgerLoaded.value = true
  } catch (caught) {
    if (isAbortError(caught)) return
    // 403 = key without ledger:read: degrade to an informational notice,
    // lookup by ID and the session history keep working.
    if (isForbidden(caught)) ledgerForbidden.value = true
    else ledgerError.value = caught
  } finally {
    if (ledgerController === current) {
      ledgerController = null
      ledgerLoading.value = false
    }
  }
}

// ----- unified log (session history + ledger) -------------------------------

type Bucket = 'flight' | 'done' | 'failed'
type Filter = 'all' | Bucket

interface LogRow {
  readonly id: string
  readonly status: string
  readonly statusLabel?: string
  readonly source: 'session' | 'ledger'
  readonly detail: string
  readonly time: string | null
}

const BUCKET_OF: Readonly<Record<string, Bucket>> = {
  QUEUED: 'flight',
  PROCESSING: 'flight',
  RESERVE: 'flight',
  SENT: 'done',
  DELIVERED: 'done',
  SETTLE: 'done',
  FAILED: 'failed',
  RELEASE: 'failed',
}

const FILTER_OPTIONS: ReadonlyArray<{ value: Filter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'flight', label: 'In flight' },
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed' },
]

const filter = ref<Filter>('all')
const filterModel = computed<Filter | null>({
  get: () => filter.value,
  set: (next) => {
    if (next !== null) filter.value = next
  },
})

const logRows = computed<LogRow[]>(() => {
  const rows = new Map<string, LogRow>()
  for (const entry of history.entries.value) {
    rows.set(entry.id, {
      id: entry.id,
      status: entry.status,
      source: 'session',
      detail: `${PURPOSE_LABELS[entry.purpose]} · ${entry.recipientMasked}`,
      time: entry.createdAt,
    })
  }
  for (const row of ledgerRows.value) {
    if (rows.has(row.messageId)) continue
    rows.set(row.messageId, {
      id: row.messageId,
      status: row.state,
      statusLabel: LEDGER_STATE_LABELS[row.state],
      source: 'ledger',
      detail: row.amount === null ? 'ledger' : `${formatNumber(row.amount)} cr`,
      time: row.reservedAt ?? row.lastActivityAt,
    })
  }
  return [...rows.values()].sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''))
})

const filteredRows = computed(() =>
  filter.value === 'all' ? logRows.value : logRows.value.filter((row) => BUCKET_OF[row.status] === filter.value),
)

const initialLoading = computed(() => ledgerLoading.value && !ledgerLoaded.value && history.entries.value.length === 0)

// A top-up from the top bar appends a TOPUP entry: reload the first page so
// the loaded entries and cursor match the ledger again.
watch(useTopUp().revision, () => {
  if (!ledgerForbidden.value) void loadLedger()
})

onMounted(() => loadLedger())
onBeforeUnmount(() => ledgerController?.abort())
</script>

<template>
  <div>
    <PageHeader title="Messages" description="Cari pesan lewat ID, atau telusuri log gabungan dari sesi ini dan mutasi ledger." />

    <div class="space-y-4">
      <!-- Toolbar -->
      <div class="flex flex-col gap-2 sm:flex-row">
        <form class="flex flex-1 gap-2" @submit.prevent="openMessage(lookupId)">
          <div class="relative flex-1">
            <AppIcon name="search" :size="15" class="pointer-events-none absolute inset-y-0 left-3 my-auto text-muted" />
            <input
              v-model="lookupId"
              class="input num pl-9 text-[13px]"
              maxlength="128"
              placeholder="Lookup by Message ID"
              aria-label="Lookup by Message ID"
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          <button type="submit" class="btn btn-primary" :disabled="lookupId.trim().length === 0">Lookup</button>
        </form>
        <button type="button" class="btn btn-secondary" :disabled="ledgerLoading" @click="loadLedger()">
          <AppIcon name="refresh" :size="15" :class="ledgerLoading ? 'animate-spin' : ''" /> Refresh
        </button>
      </div>

      <NoticeBox v-if="ledgerForbidden" compact>
        Daftar dari ledger butuh <code>ledger:read</code>. Lookup by ID dan riwayat sesi ini tetap jalan.
      </NoticeBox>
      <ErrorAlert v-if="ledgerError" :error="ledgerError" permission="ledger:read" dismissible @dismiss="ledgerError = null" />

      <div class="panel overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <SegmentedControl v-model="filterModel" :options="FILTER_OPTIONS" group-label="Filter status" size="sm" />
          <div class="flex items-center gap-3 text-[12px] text-muted">
            <span><span class="num text-ink-soft">{{ filteredRows.length }}</span> pesan</span>
            <button
              v-if="history.entries.value.length > 0"
              type="button"
              class="btn btn-ghost btn-sm"
              title="Hapus riwayat kiriman sesi ini"
              @click="history.clear()"
            >
              Clear session
            </button>
          </div>
        </div>

        <div v-if="initialLoading" class="divide-y divide-line" aria-busy="true">
          <div v-for="row in 5" :key="row" class="flex items-center gap-4 px-4 py-3.5">
            <div class="skeleton h-5 w-20 rounded-full" />
            <div class="skeleton h-4 w-36" />
            <div class="skeleton h-4 w-28" />
            <div class="skeleton ml-auto h-4 w-24" />
          </div>
        </div>

        <EmptyState
          v-else-if="filteredRows.length === 0"
          art="inbox"
          :title="logRows.length === 0 ? 'Belum ada pesan' : 'Tidak ada yang cocok'"
          :description="
            logRows.length === 0
              ? 'Kirim dari Playground, atau lookup message ID di atas.'
              : nextCursor
                ? 'Coba muat entri ledger berikutnya.'
                : 'Ganti filter untuk melihat pesan lain.'
          "
        >
          <RouterLink v-if="logRows.length === 0" :to="{ name: 'playground' }" class="btn btn-secondary btn-sm">
            Open Playground
          </RouterLink>
        </EmptyState>

        <div v-else class="overflow-x-auto">
          <table class="min-w-full">
            <thead class="border-b border-line bg-canvas">
              <tr>
                <th class="th w-[130px]">Status</th>
                <th class="th">Message ID</th>
                <th class="th">Source / Type</th>
                <th class="th text-right">Time</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              <tr
                v-for="row in filteredRows"
                :key="row.id"
                class="cursor-pointer transition-colors hover:bg-canvas focus-visible:bg-canvas focus-visible:outline-none"
                :class="row.id === id ? 'bg-accent-soft/50' : ''"
                tabindex="0"
                @click="openMessage(row.id)"
                @keydown.enter="openMessage(row.id)"
              >
                <td class="td"><StatusBadge :status="row.status" :label="row.statusLabel" /></td>
                <td class="td">
                  <span class="inline-flex items-center gap-1">
                    <span class="num text-[12.5px] font-medium text-ink" :title="row.id">{{ shortId(row.id) }}</span>
                    <CopyButton :value="row.id" compact label="Copy" />
                  </span>
                </td>
                <td class="td">
                  <span class="inline-flex items-center gap-2">
                    <span
                      class="rounded-full border px-2 py-px text-[11px] font-semibold"
                      :class="row.source === 'session' ? 'border-accent/30 bg-accent-soft text-accent-hover' : 'border-line bg-subtle text-ink-soft'"
                    >
                      {{ row.source === 'session' ? 'Session' : 'Ledger' }}
                    </span>
                    <span class="num text-[12px] text-ink-soft">{{ row.detail }}</span>
                  </span>
                </td>
                <td class="td num text-right text-[12px] text-muted">{{ formatCompactDateTime(row.time) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="ledgerLoaded || history.entries.value.length > 0"
          class="flex items-center justify-between gap-2 border-t border-line bg-canvas px-4 py-2.5 text-[12px] text-muted"
        >
          <span>
            <template v-if="ledgerLoaded">
              <span class="num text-ink-soft">{{ entries.length }}</span> entri ledger dimuat
            </template>
            <template v-else-if="ledgerForbidden">Hanya riwayat sesi</template>
          </span>
          <button v-if="nextCursor" type="button" class="btn btn-secondary btn-sm" :disabled="ledgerLoading" @click="loadLedger(true)">
            {{ ledgerLoading ? 'Memuat…' : 'Load more' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Inspection drawer -->
    <SlideOver :open="Boolean(id)" title="Message inspection" :subtitle="id ? `GET /v1/messages/${id}` : undefined" wide @close="closeDetail">
      <template #actions>
        <button type="button" class="btn btn-secondary btn-sm" :disabled="detail.polling.value" @click="refreshDetail">
          <AppIcon name="refresh" :size="14" :class="detail.polling.value ? 'animate-spin' : ''" /> Refresh
        </button>
      </template>

      <div class="space-y-4">
        <LoadingSpinner v-if="detail.polling.value && !detail.message.value" label="Memuat pesan…" />
        <ErrorAlert v-if="detail.error.value" :error="detail.error.value" permission="message:read" />
        <NoticeBox v-if="detail.timedOut.value" tone="warning" compact>
          Status masih berjalan. Klik Refresh untuk memantau lagi.
        </NoticeBox>
        <MessageDetail v-if="detail.message.value" :message="detail.message.value" :senders="directory.byId.value" />
      </div>
    </SlideOver>
  </div>
</template>
