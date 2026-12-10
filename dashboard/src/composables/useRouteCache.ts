/**
 * Last route order saved through this dashboard tab, per purpose.
 *
 * The API has no `GET /v1/channels/routes`, so the active server-side order
 * cannot be read back; this cache only reflects `PUT` responses seen here.
 */
import { shallowRef } from 'vue'

import type { ChannelPurpose, ChannelRoute } from '../api/types'
import { isRecord, readSession, writeSession } from '../lib/storage'
import { onConnectionReset } from './useConnection'

export interface SavedRoutes {
  readonly routes: readonly ChannelRoute[]
  readonly savedAt: string
}

type RouteCache = Partial<Record<ChannelPurpose, SavedRoutes>>

const STORAGE_KEY = 'routes.v1'

function parseRoute(value: unknown): ChannelRoute | null {
  if (!isRecord(value)) return null
  const { id, purpose, priority, senderId, enabled } = value
  if (
    typeof id === 'string' &&
    (purpose === 'otp' || purpose === 'notification') &&
    typeof priority === 'number' &&
    typeof senderId === 'string' &&
    typeof enabled === 'boolean'
  ) {
    return { id, purpose, priority, senderId, enabled }
  }
  return null
}

function parseSaved(value: unknown): SavedRoutes | undefined {
  if (!isRecord(value) || !Array.isArray(value.routes) || typeof value.savedAt !== 'string') {
    return undefined
  }
  const routes = value.routes
    .map(parseRoute)
    .filter((route): route is ChannelRoute => route !== null)
  return { routes, savedAt: value.savedAt }
}

function parseCache(value: unknown): RouteCache | null {
  if (!isRecord(value)) return null
  const cache: RouteCache = {}
  const otp = parseSaved(value.otp)
  const notification = parseSaved(value.notification)
  if (otp) cache.otp = otp
  if (notification) cache.notification = notification
  return cache
}

const cache = shallowRef<RouteCache>(readSession(STORAGE_KEY, parseCache) ?? {})

onConnectionReset(() => {
  cache.value = {}
})

export function useRouteCache() {
  return {
    cache,
    save(purpose: ChannelPurpose, routes: readonly ChannelRoute[]): void {
      const next: RouteCache = {
        ...cache.value,
        [purpose]: { routes, savedAt: new Date().toISOString() },
      }
      cache.value = next
      writeSession(STORAGE_KEY, next)
    },
  }
}
