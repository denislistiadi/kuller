/**
 * BYOK connection state: `{ baseUrl, apiKey }` lives only in this tab's
 * `sessionStorage` (never `localStorage`, never a `VITE_*` variable) and is
 * wiped on Disconnect together with every other dashboard key.
 */
import { computed, shallowRef } from 'vue'

import { createApiClient, type ApiClient, type ApiConnection } from '../api/client'
import { isForbidden } from '../api/errors'
import {
  clearSessionNamespace,
  isRecord,
  readSession,
  writeSession,
} from '../lib/storage'

/** `limited`: the key is valid but lacks `channel:read` (probe got 403). */
export type AuthProbe = 'ok' | 'limited'

export interface StoredConnection extends ApiConnection {
  readonly connectedAt: string
  readonly authProbe: AuthProbe
}

const STORAGE_KEY = 'connection.v1'

function parseStoredConnection(value: unknown): StoredConnection | null {
  if (!isRecord(value)) return null
  const { baseUrl, apiKey, connectedAt, authProbe } = value
  if (
    typeof baseUrl !== 'string' ||
    typeof apiKey !== 'string' ||
    typeof connectedAt !== 'string' ||
    (authProbe !== 'ok' && authProbe !== 'limited') ||
    baseUrl.length === 0 ||
    apiKey.length === 0
  ) {
    return null
  }
  return { baseUrl, apiKey, connectedAt, authProbe }
}

const state = shallowRef<StoredConnection | null>(
  readSession(STORAGE_KEY, parseStoredConnection),
)

const client = computed<ApiClient | null>(() =>
  state.value === null ? null : createApiClient(state.value),
)

const resetListeners = new Set<() => void>()

/** Register module-level caches that must be dropped on (dis)connect. */
export function onConnectionReset(listener: () => void): void {
  resetListeners.add(listener)
}

function resetAll(): void {
  clearSessionNamespace()
  for (const listener of resetListeners) listener()
}

export function hasConnection(): boolean {
  return state.value !== null
}

export function getApiClient(): ApiClient | null {
  return client.value
}

/** For views behind the router guard: the client is guaranteed to exist. */
export function useApiClient(): ApiClient {
  const current = client.value
  if (current === null) throw new Error('Dashboard is not connected to an API')
  return current
}

export interface ProbeResult {
  readonly authProbe: AuthProbe
}

/**
 * Test Connection: `GET /health` proves reachability + CORS, then
 * `GET /v1/channels/senders?limit=1` proves the key. 401 → invalid key
 * (thrown); 403 → valid key without `channel:read` (`limited`).
 */
export async function probeConnection(
  connection: ApiConnection,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const probeClient = createApiClient(connection)
  await probeClient.health(signal)
  try {
    await probeClient.listSenders({ limit: 1 }, signal)
    return { authProbe: 'ok' }
  } catch (error) {
    if (isForbidden(error)) return { authProbe: 'limited' }
    throw error
  }
}

export function useConnection() {
  return {
    connection: computed(() => state.value),
    isConnected: computed(() => state.value !== null),
    client,
    connect(connection: ApiConnection, probe: ProbeResult): void {
      resetAll()
      const next: StoredConnection = {
        baseUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        connectedAt: new Date().toISOString(),
        authProbe: probe.authProbe,
      }
      state.value = next
      writeSession(STORAGE_KEY, next)
    },
    disconnect(): void {
      state.value = null
      resetAll()
    },
  }
}
