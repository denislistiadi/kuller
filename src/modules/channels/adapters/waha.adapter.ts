/**
 * WAHA (WhatsApp HTTP API) adapter, engine-agnostic (`GOWS`, `NOWEB`, `WEBJS`).
 *
 * Credentials (decrypted JSON):
 * `{ "baseUrl": string, "apiKey": string, "session"?: string }`.
 * - `baseUrl`: public `https://` origin (optionally with a path prefix) of a
 *   self-hosted WAHA instance, re-validated here with the shared static SSRF
 *   guard (`http://` and other schemes are rejected) and normalized without a
 *   trailing slash, so the API key only ever travels over TLS.
 * - `apiKey`: header-safe token sent as `X-Api-Key`.
 * - `session`: WAHA session name, `"default"` when omitted.
 *
 * Request: `POST {baseUrl}/api/sendText` with a JSON body
 * `{ session, chatId, text }`. Every call goes through `fetchWithTimeout()`, so
 * a hard timeout is always applied and `x-request-id` / `traceparent` are
 * propagated.
 *
 * Recipient normalization (`to` -> WAHA `chatId`):
 * - `…@c.us`, `…@s.whatsapp.net` and `…@lid` JIDs are used as-is;
 * - a phone number (`+628123456789`, `62812-3456-789`) keeps its digits only
 *   and gets the `@c.us` suffix;
 * - anything else (another `@` address, letters) is rejected as
 *   `MISSING_RECIPIENT` instead of being guessed into an unrelated chat.
 *
 * Failure classification follows the shared PRD contract:
 * - timeout / abort / network error -> retryable `TIMEOUT` / `NETWORK_ERROR`
 * - `429` -> retryable `RATE_LIMITED` (the queue consumer puts the sender on
 *   cooldown and fails over)
 * - `5xx` -> retryable `PROVIDER_SERVER_ERROR`; `408` -> retryable `TIMEOUT`
 * - `401` / `403` (wrong API key) -> permanent `INVALID_CREDENTIALS`
 * - other `4xx` such as `400` / `404` / `422` (unknown or not `WORKING`
 *   session, invalid chat id) -> permanent `PROVIDER_REJECTED`
 *
 * A `2xx` is an acceptance: WAHA has already handed the message to WhatsApp,
 * so an empty, non-JSON or oversized body still succeeds with a `waha_`
 * fallback id. Turning it into a failure would fail over and could deliver the
 * same message twice.
 *
 * Provider message ids are stored without PII: serialized WhatsApp ids such as
 * `true_628…@c.us_3EB0…` embed the recipient JID, so only the trailing key id
 * (`3EB0…`) is kept, and any other candidate that still holds a JID is dropped.
 *
 * The API key, base URL, session, recipient, message and provider body are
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
  isHeaderSafeToken,
  isNonEmptyString,
  isPlainRecord,
  parseJsonBody,
  parsePublicHttpsBaseUrl,
  providerFailure,
  providerSuccess,
  readBoundedText,
  resolveTimeoutMs,
  toProviderMessageId,
  type ProviderAdapter,
  type ProviderAdapterOptions,
  type ProviderMessageRequest,
  type ProviderSendResult,
} from './types'

export const WAHA_DEFAULT_SESSION = 'default'
export const WAHA_MAX_API_KEY_LENGTH = 1024
export const WAHA_MAX_SESSION_LENGTH = 128
export const WAHA_SEND_TEXT_PATH = '/api/sendText'

/** JID suffixes WAHA accepts as a direct chat id. */
const WAHA_JID_SUFFIXES: readonly string[] = [
  '@c.us',
  '@s.whatsapp.net',
  '@lid',
]
const MAX_CHAT_ID_LENGTH = 128
/** E.164 allows at most 15 digits. */
const MAX_PHONE_DIGITS = 15
const JID_LOCAL_PART_PATTERN = /^[^\s@]+$/
/** A phone number written with digits and common separators only. */
const PHONE_NUMBER_PATTERN = /^\+?[\d\s().-]+$/

interface WahaCredentials {
  readonly baseUrl: string
  readonly apiKey: string
  readonly session: string
}

function readSession(raw: unknown): string | null {
  if (raw === undefined) return WAHA_DEFAULT_SESSION
  if (typeof raw !== 'string') return null

  const session = raw.trim()
  if (session.length === 0 || session.length > WAHA_MAX_SESSION_LENGTH) {
    return null
  }

  return session
}

/** Fail-closed credential parser; returns `null`, never details. */
function readCredentials(raw: unknown): WahaCredentials | null {
  if (!isPlainRecord(raw)) return null

  const baseUrl = parsePublicHttpsBaseUrl(raw['baseUrl'])
  if (baseUrl === null) return null

  const apiKey = raw['apiKey']
  if (typeof apiKey !== 'string') return null
  if (!isHeaderSafeToken(apiKey, WAHA_MAX_API_KEY_LENGTH)) return null

  const session = readSession(raw['session'])
  if (session === null) return null

  return { baseUrl, apiKey, session }
}

/**
 * Map a Kuller recipient to a WAHA `chatId`; `null` when it is neither a
 * supported JID nor a phone number.
 */
export function toWahaChatId(to: string): string | null {
  const trimmed = to.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_CHAT_ID_LENGTH) return null

  for (const suffix of WAHA_JID_SUFFIXES) {
    if (!trimmed.endsWith(suffix)) continue

    const localPart = trimmed.slice(0, -suffix.length)
    return JID_LOCAL_PART_PATTERN.test(localPart) ? trimmed : null
  }

  // Emails, group/newsletter JIDs or arbitrary text are not phone numbers:
  // stripping them down to digits would target an unrelated chat.
  if (!PHONE_NUMBER_PATTERN.test(trimmed)) return null

  const digits = trimmed.replace(/\D/g, '')
  if (digits.length === 0 || digits.length > MAX_PHONE_DIGITS) return null

  return `${digits}@c.us`
}

/**
 * Reduce one id candidate to a WhatsApp key id that carries no PII.
 *
 * Serialized ids look like `<fromMe>_<chat JID>_<key id>[_<participant>]`;
 * only `<key id>` is kept. A candidate that still contains a JID in any other
 * shape is discarded instead of being persisted.
 */
function toBareMessageId(raw: unknown): string | null {
  const candidate = toProviderMessageId(raw)
  if (candidate === null) return null
  if (!candidate.includes('@')) return candidate

  const [fromMe, chatJid, keyId] = candidate.split('_')
  if (fromMe !== 'true' && fromMe !== 'false') return null
  if (chatJid === undefined || !chatJid.includes('@')) return null
  if (keyId === undefined || keyId.length === 0 || keyId.includes('@')) {
    return null
  }

  return keyId
}

/**
 * Extract the message id from a WAHA `sendText` response, across engines:
 * `{ id: { _serialized, id } }` (WEBJS), `{ id: "<string>" }` (GOWS and newer
 * engines) and `{ key: { id } }` (NOWEB / Baileys).
 */
function extractWahaMessageId(
  body: Readonly<Record<string, unknown>>,
): string | null {
  const id = body['id']

  if (isPlainRecord(id)) {
    const fromSerialized = toBareMessageId(id['_serialized'])
    if (fromSerialized !== null) return fromSerialized

    const fromNestedId = toBareMessageId(id['id'])
    if (fromNestedId !== null) return fromNestedId
  } else {
    const direct = toBareMessageId(id)
    if (direct !== null) return direct
  }

  const key = body['key']
  if (isPlainRecord(key)) {
    const fromKey = toBareMessageId(key['id'])
    if (fromKey !== null) return fromKey
  }

  return null
}

export class WahaAdapter implements ProviderAdapter {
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

    const chatId = toWahaChatId(request.to)
    if (chatId === null) {
      return providerFailure('MISSING_RECIPIENT', false, elapsedMs(startedAtMs))
    }

    const headers = new Headers()
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json')
    headers.set('x-api-key', credentials.apiKey)

    const init: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify({
        session: credentials.session,
        chatId,
        text: request.text,
      }),
      redirect: 'manual',
      signal: signal ?? null,
    }

    const timeoutMs =
      request.timeoutMs === undefined
        ? this.defaultTimeoutMs
        : resolveTimeoutMs(request.timeoutMs)

    try {
      const response = await fetchWithTimeout(
        `${credentials.baseUrl}${WAHA_SEND_TEXT_PATH}`,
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
        (body === null ? null : extractWahaMessageId(body)) ??
        `waha_${crypto.randomUUID()}`

      return providerSuccess(providerMessageId, elapsedMs(startedAtMs))
    } catch (error) {
      return classifyFetchError(error, elapsedMs(startedAtMs))
    }
  }
}
