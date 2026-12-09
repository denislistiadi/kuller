/**
 * Fonnte WhatsApp gateway adapter.
 *
 * Credentials (decrypted JSON): `{ "token": string }`. The endpoint is NOT
 * tenant-controlled: it is a constructor option validated as a public HTTPS
 * URL, so a sender configuration cannot point the adapter at an internal host.
 * Every outbound call goes through `fetchWithTimeout()` so a hard timeout is
 * always applied and `x-request-id` / `traceparent` are propagated.
 *
 * Failure classification follows the PRD contract:
 * - timeout / abort / network error -> retryable `TIMEOUT` / `NETWORK_ERROR`
 * - `429` -> retryable `RATE_LIMITED`
 * - `5xx` -> retryable `PROVIDER_SERVER_ERROR`
 * - `408` -> retryable `TIMEOUT`
 * - other `4xx` -> permanent `PROVIDER_REJECTED` (auth is `INVALID_CREDENTIALS`)
 * - 2xx with unusable body -> retryable `INVALID_RESPONSE`
 *
 * The token, endpoint, recipient, message and provider body are never copied
 * into a result, error message or log.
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

export const FONNTE_DEFAULT_ENDPOINT = 'https://api.fonnte.com/send'

const MAX_TOKEN_LENGTH = 512

export interface FonnteAdapterOptions extends ProviderAdapterOptions {
  /** Test-only override; must be a public HTTPS URL. */
  readonly endpoint?: string
}

interface FonnteCredentials {
  readonly token: string
}

/** Fail-closed credential parser; returns `null`, never details. */
function readCredentials(raw: unknown): FonnteCredentials | null {
  if (!isPlainRecord(raw)) return null

  const tokenValue = raw['token']
  if (typeof tokenValue !== 'string') return null
  if (!isHeaderSafeToken(tokenValue, MAX_TOKEN_LENGTH)) return null

  return { token: tokenValue }
}

/** Resolve the optional endpoint override, failing fast on unsafe URLs. */
function resolveEndpoint(value: string | undefined): string {
  if (value === undefined) return FONNTE_DEFAULT_ENDPOINT

  const endpoint = parsePublicHttpsUrl(value)
  if (endpoint === null) {
    throw new Error(
      'Invalid Fonnte adapter endpoint: expected a public HTTPS URL',
    )
  }

  return endpoint
}

export class FonnteAdapter implements ProviderAdapter {
  private readonly fetchImpl: FetchImplementation
  private readonly defaultTimeoutMs: number
  private readonly endpoint: string

  constructor(options: FonnteAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.defaultTimeoutMs = resolveTimeoutMs(options.timeoutMs)
    this.endpoint = resolveEndpoint(options.endpoint)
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

    const form = new URLSearchParams()
    form.set('target', request.to.trim())
    form.set('message', request.text)

    const headers = new Headers()
    headers.set('authorization', credentials.token)
    headers.set('content-type', 'application/x-www-form-urlencoded')
    headers.set('accept', 'application/json')

    const init: RequestInit = {
      method: 'POST',
      headers,
      body: form.toString(),
      redirect: 'manual',
      signal: signal ?? null,
    }

    const timeoutMs =
      request.timeoutMs === undefined
        ? this.defaultTimeoutMs
        : resolveTimeoutMs(request.timeoutMs)

    try {
      const response = await fetchWithTimeout(
        this.endpoint,
        init,
        timeoutMs,
        { requestId: request.requestId, traceparent: request.traceparent },
        this.fetchImpl,
      )

      if (!response.ok) {
        await cancelResponseBody(response)
        return classifyHttpStatus(response.status, elapsedMs(startedAtMs))
      }

      // Bounded read + guarded JSON.parse: never throws on empty/HTML/huge.
      const rawBody = await readBoundedText(response)
      if (rawBody === null) {
        return providerFailure(
          'INVALID_RESPONSE',
          true,
          elapsedMs(startedAtMs),
          response.status,
        )
      }

      const parsed = parseJsonBody(rawBody)
      if (!parsed.parsed || !isPlainRecord(parsed.value)) {
        return providerFailure(
          'INVALID_RESPONSE',
          true,
          elapsedMs(startedAtMs),
          response.status,
        )
      }

      const body = parsed.value
      if (body['status'] === false) {
        return providerFailure(
          'PROVIDER_REJECTED',
          false,
          elapsedMs(startedAtMs),
          response.status,
        )
      }

      const providerMessageId =
        extractProviderMessageId(body) ?? `fonnte_${crypto.randomUUID()}`

      return providerSuccess(providerMessageId, elapsedMs(startedAtMs))
    } catch (error) {
      return classifyFetchError(error, elapsedMs(startedAtMs))
    }
  }
}
