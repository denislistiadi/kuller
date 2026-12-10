/**
 * Every sender of the tenant (all cursor pages), shared across views for
 * `senderId → name` lookups and the Routing picker. Dropped on (dis)connect.
 */
import { computed, ref, shallowRef } from 'vue'

import type { Sender } from '../api/types'
import { getApiClient, onConnectionReset } from './useConnection'

const PAGE_SIZE = 50
const MAX_PAGES = 20

const senders = shallowRef<readonly Sender[]>([])
const loaded = ref(false)
const loading = ref(false)
const error = shallowRef<unknown>(null)
let inflight: Promise<void> | null = null
let generation = 0

onConnectionReset(() => {
  generation += 1
  senders.value = []
  loaded.value = false
  loading.value = false
  error.value = null
  inflight = null
})

async function fetchAll(force: boolean): Promise<void> {
  if (inflight) return inflight
  if (loaded.value && !force) return
  const client = getApiClient()
  if (client === null) return

  const startedAt = generation
  loading.value = true
  error.value = null

  inflight = (async () => {
    try {
      const all: Sender[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const { data } = await client.listSenders({ limit: PAGE_SIZE, cursor })
        all.push(...data.items)
        if (data.nextCursor === null) break
        cursor = data.nextCursor
      }
      if (startedAt !== generation) return
      senders.value = all
      loaded.value = true
    } catch (caught) {
      if (startedAt === generation) error.value = caught
    } finally {
      if (startedAt === generation) {
        loading.value = false
        inflight = null
      }
    }
  })()

  return inflight
}

export function useSenderDirectory() {
  return {
    senders,
    byId: computed(() => new Map(senders.value.map((sender) => [sender.id, sender]))),
    loaded,
    loading,
    error,
    ensureLoaded: () => fetchAll(false),
    reload: () => fetchAll(true),
    /** Insert a freshly created sender without refetching every page. */
    upsert(sender: Sender): void {
      const rest = senders.value.filter((item) => item.id !== sender.id)
      senders.value = [sender, ...rest]
    },
  }
}
