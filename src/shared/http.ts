/**
 * Outbound HTTP kernel.
 *
 * Every provider/webhook call must go through `fetchWithTimeout()` so that:
 * - a hard timeout is always enforced with `AbortSignal.timeout()`;
 * - `x-request-id` and W3C `traceparent` are propagated.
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

  return fetchImpl(url, { ...init, headers, signal })
}
