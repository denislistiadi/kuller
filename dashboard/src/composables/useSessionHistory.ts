/** Messages sent from the Playground in this tab (max 50, newest first). */
import { shallowRef } from 'vue'

import { MESSAGE_STATUSES } from '../api/enums'
import type { MessagePurpose, MessageStatus } from '../api/types'
import { isRecord, readSession, writeSession } from '../lib/storage'
import { onConnectionReset } from './useConnection'

export interface HistoryEntry {
  readonly id: string
  readonly purpose: MessagePurpose
  readonly recipientMasked: string
  readonly createdAt: string
  readonly status: MessageStatus
}

const STORAGE_KEY = 'history.v1'
const MAX_ENTRIES = 50

function isStatus(value: unknown): value is MessageStatus {
  return (MESSAGE_STATUSES as readonly unknown[]).includes(value)
}

function parseHistory(value: unknown): HistoryEntry[] | null {
  if (!Array.isArray(value)) return null
  const entries: HistoryEntry[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const { id, purpose, recipientMasked, createdAt, status } = item
    if (
      typeof id === 'string' &&
      (purpose === 'otp' || purpose === 'notification') &&
      typeof recipientMasked === 'string' &&
      typeof createdAt === 'string' &&
      isStatus(status)
    ) {
      entries.push({ id, purpose, recipientMasked, createdAt, status })
    }
  }
  return entries
}

const entries = shallowRef<readonly HistoryEntry[]>(
  readSession(STORAGE_KEY, parseHistory) ?? [],
)

onConnectionReset(() => {
  entries.value = []
})

function persist(next: readonly HistoryEntry[]): void {
  entries.value = next
  writeSession(STORAGE_KEY, next)
}

export function useSessionHistory() {
  return {
    entries,
    record(entry: HistoryEntry): void {
      const rest = entries.value.filter((item) => item.id !== entry.id)
      persist([entry, ...rest].slice(0, MAX_ENTRIES))
    },
    updateStatus(id: string, status: MessageStatus): void {
      if (!entries.value.some((item) => item.id === id && item.status !== status)) return
      persist(entries.value.map((item) => (item.id === id ? { ...item, status } : item)))
    },
    clear(): void {
      persist([])
    },
  }
}
