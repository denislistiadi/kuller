/**
 * Generic email webhook adapter.
 *
 * Credentials (decrypted JSON): `{ "url": string, "bearerToken"?: string }`.
 * The receiver gets a JSON POST of `{ to, from, message, requestId? }`.
 * Every outbound call goes through `fetchWithTimeout()` so a hard timeout is
 * always applied and `x-request-id` / `traceparent` are propagated.
 *
 * A 2xx response is an acceptance even when the body is empty (for example a
 * `204 No Content`), so non-JSON bodies never cause an unhandled
 * `SyntaxError`. Non-2xx responses use the same failover classification as
 * Fonnte (`429`/`5xx`/`408` retryable, other `4xx` permanent).
 *
 * The bearer token, webhook URL, recipient, message and response body are
 * never copied into a result, error message or log.
 */

import {
  fetchWithTimeout,
  type FetchImplementation,
} from '../../../shared/http'
import {
  cancelResponseBody,
  classifyFetchError,
  classifyHttpStatus,
  elapsedMs,
  extractProviderMessageId,
  isHeaderSafeToken,
  isNonEmptyString,
  isPlainRecord,
  parseJsonBody,
  parsePublicHttpsUrl,
  providerFailure,
  providerSuccess,
  readBoundedText,
  resolveTimeoutMs,
  type ProviderAdapter,
  type ProviderAdapterOptions,
  type ProviderMessageRequest,
  type ProviderSendResult,
} from './types'

const MAX_BEARER_TOKEN_LENGTH = 1024
const MAX_IDEMPOTENCY_KEY_LENGTH = 255

interface EmailWebhookCredentials {
  readonly url: string
  readonly bearerToken: string | null
}

/** Fail-closed credential parser; returns `null`, never details. */
function readCredentials(raw: unknown): EmailWebhookCredentials | null {
  if (!isPlainRecord(raw)) return null

  const url = parsePublicHttpsUrl(raw['url'])
  if (url === null) return null

  const tokenValue = raw['bearerToken']
  if (tokenValue === undefined || tokenValue === null) {
    return { url, bearerToken: null }
  }
  if (typeof tokenValue !== 'string') return null
  if (!isHeaderSafeToken(tokenValue, MAX_BEARER_TOKEN_LENGTH)) return null

  return { url, bearerToken: tokenValue }
}

function buildPayload(
  request: ProviderMessageRequest,
): Readonly<Record<string, unknown>> {
  const payload: Record<string, unknown> = {
    to: request.to.trim(),
    from: request.sender.trim(),
    message: request.text,
  }

  if (isNonEmptyString(request.requestId)) {
    payload['requestId'] = request.requestId
  }

  return payload
}

export class EmailWebhookAdapter implements ProviderAdapter {
  private readonly fetchImpl: FetchImplementation
  private readonly defaultTimeoutMs: number

  constructor(options: ProviderAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs)
  }

  async send(
    request: ProviderMessageRequest,
    signal?: AbortSignal,
  ): Promise<ProviderSendResult> {
    const startedAtMs = Date.now()

    const credentials = readCredentials(request.credentials)
    if (credentials === null) {
      return providerFailure('INVALID_CREDENTIALS', false, elapsedMs(startedAtMs))
    }
    if (!isNonEmptyString(request.to)) {
      return providerFailure('MISSING_RECIPIENT', false, elapsedMs(startedAtMs))
    }
    if (!isNonEmptyString(request.text)) {
      return providerFailure('MISSING_MESSAGE', false, elapsedMs(startedAtMs))
    }
    if (!isNonEmptyString(request.sender)) {
      return providerFailure('MISSING_SENDER', false, elapsedMs(startedAtMs))
    }

    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json')
    if (credentials.bearerToken !== null) {
      headers.set('authorization', `Bearer ${credentials.bearerToken}`)
    }
    if (
      isNonEmptyString(request.idempotencyKey) &&
      isHeaderSafeToken(request.idempotencyKey, MAX_IDEMPOTENCY_KEY_LENGTH)
    ) {
      headers.set('idempotency-key', request.idempotencyKey)
    }

    const init: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify(buildPayload(request)),
      redirect: 'manual',
      signal: signal ?? null,
    }

    const timeoutMs =
      request.timeoutMs === undefined
        ? this.defaultTimeoutMs
        : resolveTimeoutMs(request.timeoutMs)

    try {
      const response = await fetchWithTimeout(
        credentials.url,
        init,
        timeoutMs,
        { requestId: request.requestId, traceparent: request.traceparent },
        this.fetchImpl,
      )

      if (!response.ok) {
        await cancelResponseBody(response)
        return classifyHttpStatus(response.status, elapsedMs(startedAtMs))
      }

      // A 2xx is an acceptance. Read the body only to harvest an id; empty,
      // non-JSON or oversized bodies must not make the send fail or throw.
      const rawBody = await readBoundedText(response)
      const parsed = rawBody === null ? null : parseJsonBody(rawBody)
      const body =
        parsed !== null && parsed.parsed && isPlainRecord(parsed.value)
          ? parsed.value
          : null
      const providerMessageId =
        (body === null ? null : extractProviderMessageId(body)) ??
        `email_${crypto.randomUUID()}`

      return providerSuccess(providerMessageId, elapsedMs(startedAtMs))
    } catch (error) {
      return classifyFetchError(error, elapsedMs(startedAtMs))
    }
  }
}
