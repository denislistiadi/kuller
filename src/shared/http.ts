/**
 * Outbound HTTP kernel.
 *
 * Every provider/webhook call must go through `fetchWithTimeout()` so that:
 * - a hard timeout is always enforced with `AbortSignal.timeout()`;
 * - `x-request-id` and W3C `traceparent` are propagated;
 * - manual redirects fail closed without leaking the response body.
 */

export interface TraceContext {
  readonly requestId?: string
  readonly traceparent?: string
}

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000

export type FetchImplementation = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export async function fetchWithTimeout(
  url: string | URL | Request,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
  traceCtx: TraceContext = {},
  fetchImpl: FetchImplementation = fetch,
): Promise<Response> {
  const baseHeaders =
    init.headers ?? (url instanceof Request ? url.headers : undefined)
  const headers = new Headers(baseHeaders)

  if (traceCtx.requestId !== undefined && traceCtx.requestId.length > 0) {
    headers.set('x-request-id', traceCtx.requestId)
  }
  if (traceCtx.traceparent !== undefined && traceCtx.traceparent.length > 0) {
    headers.set('traceparent', traceCtx.traceparent)
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const callerSignal =
    init.signal ?? (url instanceof Request ? url.signal : undefined)
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal

  const response = await fetchImpl(url, { ...init, headers, signal })

  // Callers that opt into `redirect: 'manual'` must never follow a redirect
  // hop. Reject it here so every adapter classifies the failure consistently
  // as a retryable NETWORK_ERROR, and cancel the unread body first.
  if (
    init.redirect === 'manual' &&
    response.status >= 300 &&
    response.status < 400
  ) {
    await response.body?.cancel().catch(() => {})
    throw new TypeError('Unexpected redirect response')
  }

  return response
}
