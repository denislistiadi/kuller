/**
 * Resend email adapter: delivers straight to the Resend REST API, so no
 * external relay Worker is needed for email.
 *
 * Credentials (decrypted JSON): `{ "apiKey": string }`, a header-safe token
 * sent as `Authorization: Bearer <apiKey>`.
 *
 * Request: `POST https://api.resend.com/emails` with a JSON body
 * `{ from, to: [to], subject, text }`:
 * - `from` is the sender identifier (`noreply@example.com` or
 *   `Name <noreply@example.com>`; the domain must be verified in Resend);
 * - `subject` is {@link RESEND_OTP_SUBJECT} when the text carries an OTP code
 *   (an OTP keyword plus a standalone 4–8 digit code), otherwise
 *   {@link RESEND_NOTIFICATION_SUBJECT}; see {@link resendSubjectFor}.
 *
 * Headers: Resend rejects requests without a `User-Agent` with `403` (and the
 * Workers runtime does not add one), so {@link RESEND_USER_AGENT} is always
 * sent. The caller's idempotency key is forwarded as `Idempotency-Key` when it
 * is header-safe and within Resend's 256-character limit, so a redelivered
 * queue attempt never sends the same email twice. Every call goes through
 * `fetchWithTimeout()`: a hard timeout is always applied and `x-request-id` /
 * `traceparent` are propagated.
 *
 * Failure classification follows the shared PRD contract
 * (`classifyHttpStatus` / `classifyFetchError`):
 * - timeout / abort / network error / redirect -> retryable
 * - `429` (rate limit, daily or monthly quota) -> retryable `RATE_LIMITED`
 *   (the queue consumer puts the sender on cooldown and fails over)
 * - `5xx` -> retryable `PROVIDER_SERVER_ERROR`
 * - `401` / `403` (missing, invalid or restricted key, unverified domain) ->
 *   permanent `INVALID_CREDENTIALS`
 * - other `4xx` (`400`, `409` idempotency conflict, `422` invalid `from`) ->
 *   permanent `PROVIDER_REJECTED`
 *
 * A `2xx` is an acceptance: Resend has queued the email, so an empty, non-JSON
 * or oversized body still succeeds with a `resend_` fallback id. Turning it
 * into a failure would fail over and could deliver the same email twice.
 *
 * The API key, recipient, message text and provider body are never copied into
 * a result, error message or log.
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

export const RESEND_SEND_EMAIL_URL = 'https://api.resend.com/emails'
export const RESEND_MAX_API_KEY_LENGTH = 1024
/** Resend accepts idempotency keys of 1–256 characters. */
export const RESEND_MAX_IDEMPOTENCY_KEY_LENGTH = 256
/** Resend answers `403` to requests without a `User-Agent` header. */
export const RESEND_USER_AGENT = 'kuller-resend-adapter/1.0'
export const RESEND_OTP_SUBJECT = 'Kode Verifikasi OTP'
export const RESEND_NOTIFICATION_SUBJECT = 'Notifikasi'

/** RFC 5321 path limit for a full address. */
const MAX_RECIPIENT_LENGTH = 254
/**
 * Exactly one bare address: no whitespace, display name, angle brackets or
 * list separators, so one recipient can never fan out to several mailboxes.
 */
const SINGLE_EMAIL_ADDRESS_PATTERN = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/
const OTP_KEYWORD_PATTERN = /\b(?:otp|kode|code|verifikasi|verification)\b/i
/** A 4–8 digit run that is not part of a longer number. */
const OTP_CODE_PATTERN = /(?:^|\D)\d{4,8}(?!\d)/

interface ResendCredentials {
  readonly apiKey: string
}

/** Fail-closed credential parser; returns `null`, never details. */
function readCredentials(raw: unknown): ResendCredentials | null {
  if (!isPlainRecord(raw)) return null

  const apiKey = raw['apiKey']
  if (typeof apiKey !== 'string') return null
  if (!isHeaderSafeToken(apiKey, RESEND_MAX_API_KEY_LENGTH)) return null

  return { apiKey }
}

function isSingleEmailAddress(value: string): boolean {
  return (
    value.length <= MAX_RECIPIENT_LENGTH &&
    SINGLE_EMAIL_ADDRESS_PATTERN.test(value)
  )
}

/**
 * Pick the email subject from the provider-bound text.
 *
 * OTP texts (Kuller renders `Kode OTP Anda adalah 123456. …`) get
 * {@link RESEND_OTP_SUBJECT}; everything else is a notification. Both an OTP
 * keyword and a standalone 4–8 digit code are required, so a notification such
 * as `Pesanan 12345 sedang dikirim` is not mislabelled as a verification code.
 */
export function resendSubjectFor(text: string): string {
  return OTP_KEYWORD_PATTERN.test(text) && OTP_CODE_PATTERN.test(text)
    ? RESEND_OTP_SUBJECT
    : RESEND_NOTIFICATION_SUBJECT
}

export class ResendAdapter implements ProviderAdapter {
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

    const to = request.to.trim()
    if (!isSingleEmailAddress(to)) {
      return providerFailure('MISSING_RECIPIENT', false, elapsedMs(startedAtMs))
    }

    const headers = new Headers()
    headers.set('authorization', `Bearer ${credentials.apiKey}`)
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json')
    headers.set('user-agent', RESEND_USER_AGENT)
    if (
      isNonEmptyString(request.idempotencyKey) &&
      isHeaderSafeToken(
        request.idempotencyKey,
        RESEND_MAX_IDEMPOTENCY_KEY_LENGTH,
      )
    ) {
      headers.set('idempotency-key', request.idempotencyKey)
    }

    const init: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: request.sender.trim(),
        to: [to],
        subject: resendSubjectFor(request.text),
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
        RESEND_SEND_EMAIL_URL,
        init,
        timeoutMs,
        { requestId: request.requestId, traceparent: request.traceparent },
        this.fetchImpl,
      )

      if (!response.ok) {
        // Resend error bodies may echo the address or the request: never read.
        await cancelResponseBody(response)
        return classifyHttpStatus(response.status, elapsedMs(startedAtMs))
      }

      // A 2xx is an acceptance. Read the body only to harvest `{ id }`; empty,
      // non-JSON or oversized bodies must not make the send fail or throw.
      const rawBody = await readBoundedText(response)
      const parsed = rawBody === null ? null : parseJsonBody(rawBody)
      const body =
        parsed !== null && parsed.parsed && isPlainRecord(parsed.value)
          ? parsed.value
          : null
      const providerMessageId =
        (body === null ? null : toProviderMessageId(body['id'])) ??
        `resend_${crypto.randomUUID()}`

      return providerSuccess(providerMessageId, elapsedMs(startedAtMs))
    } catch (error) {
      return classifyFetchError(error, elapsedMs(startedAtMs))
    }
  }
}
