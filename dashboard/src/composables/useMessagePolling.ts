/**
 * Poll `GET /v1/messages/{id}` until a terminal status (`SENT`, `DELIVERED`,
 * `FAILED`). Exponential backoff (1 s → 5 s) keeps a session well below the
 * 100 req/min per-tenant and per-IP limits; `Retry-After` is honoured.
 */
import { onScopeDispose, ref, shallowRef } from 'vue'

import type { ApiClient } from '../api/client'
import { TERMINAL_MESSAGE_STATUSES } from '../api/enums'
import { isAbortError, isApiError } from '../api/errors'
import type { MessageStatusResponse } from '../api/types'

const INITIAL_DELAY_MS = 1000
const MAX_DELAY_MS = 5000
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_CONSECUTIVE_FAILURES = 3

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      window.clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

function isRetryable(error: unknown): boolean {
  if (!isApiError(error)) return false
  if (error.kind === 'network') return true
  return error.status === 429 || error.status >= 500
}

export function useMessagePolling() {
  const message = shallowRef<MessageStatusResponse | null>(null)
  const error = shallowRef<unknown>(null)
  const polling = ref(false)
  const timedOut = ref(false)
  const polls = ref(0)
  let controller: AbortController | null = null

  function stop(): void {
    controller?.abort()
    controller = null
    polling.value = false
  }

  async function start(
    client: ApiClient,
    id: string,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    stop()
    const current = new AbortController()
    controller = current
    message.value = null
    error.value = null
    timedOut.value = false
    polls.value = 0
    polling.value = true

    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    let delay = INITIAL_DELAY_MS
    let failures = 0

    try {
      while (!current.signal.aborted) {
        try {
          const { data } = await client.getMessage(id, current.signal)
          polls.value += 1
          message.value = data
          error.value = null
          failures = 0
          if (TERMINAL_MESSAGE_STATUSES.has(data.status)) return
        } catch (caught) {
          if (isAbortError(caught)) return
          error.value = caught
          failures += 1
          if (!isRetryable(caught) || failures >= MAX_CONSECUTIVE_FAILURES) return
          if (isApiError(caught) && caught.retryAfterSeconds !== null) {
            delay = Math.max(delay, caught.retryAfterSeconds * 1000)
          }
        }

        if (Date.now() + delay > deadline) {
          timedOut.value = true
          return
        }
        await sleep(delay, current.signal)
        delay = Math.min(Math.round(delay * 1.5), MAX_DELAY_MS)
      }
    } catch (caught) {
      if (!isAbortError(caught)) error.value = caught
    } finally {
      if (controller === current) {
        controller = null
        polling.value = false
      }
    }
  }

  onScopeDispose(stop)

  return { message, error, polling, timedOut, polls, start, stop }
}
