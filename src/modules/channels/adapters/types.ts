/**
 * Provider adapter contract (PRD T08).
 *
 * This module is plain TypeScript plus Web Standards only: no Hono, no
 * Drizzle, no Node built-ins. Expected delivery failures are represented by a
 * discriminated result instead of exceptions so the queue consumer can branch
 * deterministically:
 *
 * - `{ ok: true }` -> the provider accepted the message and returned (or was
 *   assigned) a `providerMessageId`.
 * - `{ ok: false, retryable: true }` -> timeout / abort / network error /
 *   `429` / `5xx`: the same provider may be retried, otherwise fail over.
 * - `{ ok: false, retryable: false }` -> permanent `4xx` (except `429`),
 *   invalid credentials or a provider rejection: fail over immediately.
 *
 * The PRD names the port `MessageProvider` and the throwable error
 * `ProviderError`; both are exported below so callers can use either style.
 * Error reasons are closed codes only: they never carry tokens, endpoints,
 * recipient numbers, message bodies or provider response bodies.
 */

import type { FetchImplementation, TraceContext } from '../../../shared/http'

/** Mirrors `channels.tables.ts` / PRD §3.2 without importing Drizzle. */
export type ProviderType = 'mock_wa' | 'fonnte' | 'waba' | 'email_webhook'

/** Closed, PII-free failure vocabulary shared by every adapter. */
export type ProviderFailureReason =
  | 'MISSING_RECIPIENT'
  | 'MISSING_MESSAGE'
  | 'MISSING_SENDER'
  | 'INVALID_CREDENTIALS'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'RATE_LIMITED'
  | 'PROVIDER_SERVER_ERROR'
  | 'PROVIDER_REJECTED'
  | 'INVALID_RESPONSE'
  | 'UNEXPECTED_HTTP_STATUS'
  | 'SIMULATED_FAILURE'
  | 'PROVIDER_NOT_IMPLEMENTED'
  | 'UNKNOWN_PROVIDER'

/** Provider accepted the message. */
export interface ProviderSendSuccess {
  readonly ok: true
  readonly providerMessageId: string
  readonly latencyMs: number
}

/** Provider did not accept the message. */
export interface ProviderSendFailure {
  readonly ok: false
  /** `true` only for timeout/abort/network/`429`/`5xx` style failures. */
  readonly retryable: boolean
  readonly reason: ProviderFailureReason
  readonly latencyMs: number
  /** HTTP status when the failure came from a response; never a body. */
  readonly providerStatus?: number
}

export type ProviderSendResult = ProviderSendSuccess | ProviderSendFailure

/**
 * One outbound message. `credentials` is the decrypted, still-untrusted JSON
 * from `senders.credentials_enc`; every adapter validates its own shape.
 */
export interface ProviderMessageRequest extends TraceContext {
  readonly to: string
  readonly text: string
  /** Sender identifier from `senders.sender_identifier` (phone or email). */
  readonly sender: string
  readonly credentials: unknown
  /** Caller idempotency key, forwarded only when header-safe. */
  readonly idempotencyKey?: string
  /** Per-call override; clamped to `MAX_PROVIDER_TIMEOUT_MS`. */
  readonly timeoutMs?: number
}

/** The port every provider implements (PRD T08 `MessageProvider`). */
export interface ProviderAdapter {
  send(
    request: ProviderMessageRequest,
    signal?: AbortSignal,
  ): Promise<ProviderSendResult>
}

/** PRD T08 name for {@link ProviderAdapter}. */
export type MessageProvider = ProviderAdapter

export interface ProviderAdapterOptions {
  /** Injectable for tests; defaults to the Workers global `fetch`. */
  readonly fetchImpl?: FetchImplementation
  readonly timeoutMs?: number
}

/** Matches the 4 s budget in PRD §5.2. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 4000
export const MAX_PROVIDER_TIMEOUT_MS = 30_000

const MAX_URL_LENGTH = 2048
const MAX_PROVIDER_MESSAGE_ID_LENGTH = 256
export const DEFAULT_MAX_RESPONSE_BYTES = 65_536
const HEADER_TOKEN_PATTERN = /^[\x21-\x7E]+$/
const PROVIDER_MESSAGE_ID_KEYS: readonly string[] = [
  'id',
  'messageId',
  'message_id',
]

/**
 * Throwable bridge for callers that prefer the PRD's `throw ProviderError`
 * shape. It carries only the closed reason code, never provider output.
 */
export class ProviderError extends Error {
  readonly retryable: boolean
  readonly reason: ProviderFailureReason
  readonly latencyMs: number
  readonly providerStatus: number | undefined

  constructor(
    retryable: boolean,
    reason: ProviderFailureReason,
    latencyMs: number = 0,
    providerStatus?: number,
  ) {
    super(reason)
    this.name = 'ProviderError'
    this.retryable = retryable
    this.reason = reason
    this.latencyMs = latencyMs
    this.providerStatus = providerStatus
  }
}

/** Return the success payload or throw a {@link ProviderError}. */
export function unwrapProviderResult(
  result: ProviderSendResult,
): ProviderSendSuccess {
  if (result.ok) return result
  throw new ProviderError(
    result.retryable,
    result.reason,
    result.latencyMs,
    result.providerStatus,
  )
}

/** Clamp a requested timeout to a safe, finite range. */
export function resolveTimeoutMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_PROVIDER_TIMEOUT_MS
  }

  const truncated = Math.trunc(value)
  if (truncated < 1) return DEFAULT_PROVIDER_TIMEOUT_MS
  if (truncated > MAX_PROVIDER_TIMEOUT_MS) return MAX_PROVIDER_TIMEOUT_MS
  return truncated
}

/** Wall-clock latency measurement for diagnostics; never a secret. */
export function elapsedMs(startedAtMs: number): number {
  return Math.max(0, Date.now() - startedAtMs)
}

export function providerSuccess(
  providerMessageId: string,
  latencyMs: number,
): ProviderSendSuccess {
  return { ok: true, providerMessageId, latencyMs }
}

export function providerFailure(
  reason: ProviderFailureReason,
  retryable: boolean,
  latencyMs: number,
  providerStatus?: number,
): ProviderSendFailure {
  if (providerStatus === undefined) {
    return { ok: false, retryable, reason, latencyMs }
  }

  return { ok: false, retryable, reason, latencyMs, providerStatus }
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** JSON-shaped object guard: rejects `null`, arrays and primitives. */
export function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Check that a value can be passed to `Headers.set()` without throwing:
 * non-empty, bounded, printable ASCII and no whitespace.
 */
export function isHeaderSafeToken(
  value: string,
  maxLength: number,
): boolean {
  if (!Number.isFinite(maxLength) || maxLength < 1) return false
  if (value.length === 0 || value.length > maxLength) return false
  return HEADER_TOKEN_PATTERN.test(value)
}

/** Cancel an unread response body without ever throwing. */
export async function cancelResponseBody(response: Response): Promise<void> {
  const body = response.body
  if (body === null) return

  try {
    await body.cancel()
  } catch {
    // A body that is already closed/locked is safe to ignore here.
  }
}

/**
 * Read a response body with a hard byte budget.
 *
 * Returns `null` when the body exceeds `maxBytes` (the stream is cancelled),
 * or when reading fails. A missing body (`204`) yields an empty string.
 */
export async function readBoundedText(
  response: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string | null> {
  const body = response.body
  if (body === null) return ''

  const limit =
    Number.isFinite(maxBytes) && maxBytes >= 0
      ? Math.trunc(maxBytes)
      : DEFAULT_MAX_RESPONSE_BYTES
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let receivedBytes = 0
  let text = ''

  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        text += decoder.decode()
        return text
      }

      receivedBytes += chunk.value.byteLength
      if (receivedBytes > limit) {
        try {
          await reader.cancel()
        } catch {
          // The stream may already be errored; the result is still `null`.
        }
        return null
      }

      text += decoder.decode(chunk.value, { stream: true })
    }
  } catch {
    try {
      await reader.cancel()
    } catch {
      // Ignore secondary cancellation failures.
    }
    return null
  }
}

/** Normalize `URL.hostname` for SSRF checks (lowercase, no brackets/dot). */
function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase()
  const withoutTrailingDot = lower.endsWith('.') ? lower.slice(0, -1) : lower

  if (
    withoutTrailingDot.startsWith('[') &&
    withoutTrailingDot.endsWith(']')
  ) {
    return withoutTrailingDot.slice(1, -1)
  }

  return withoutTrailingDot
}

function parseIpv4(
  hostname: string,
): [number, number, number, number] | null {
  const parts = hostname.split('.')
  if (parts.length !== 4) return null

  const first = parts[0]
  const second = parts[1]
  const third = parts[2]
  const fourth = parts[3]
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined
  ) {
    return null
  }

  const octets: number[] = []
  for (const part of [first, second, third, fourth]) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    octets.push(octet)
  }

  const a = octets[0]
  const b = octets[1]
  const c = octets[2]
  const d = octets[3]
  if (a === undefined || b === undefined || c === undefined || d === undefined) {
    return null
  }

  return [a, b, c, d]
}

function isBlockedIpv4(hostname: string): boolean {
  const octets = parseIpv4(hostname)
  if (octets === null) return false

  const [a, b] = octets

  // 0.0.0.0/8 (this host), 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8,
  // 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16.
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true

  return false
}

function isBlockedIpv6(bareHostname: string): boolean {
  // Not an IPv6 literal.
  if (!bareHostname.includes(':')) return false

  if (bareHostname === '::' || bareHostname === '::1') return true
  if (
    bareHostname === '0:0:0:0:0:0:0:0' ||
    bareHostname === '0:0:0:0:0:0:0:1'
  ) {
    return true
  }

  // Unique-local (fc00::/7) and link-local (fe80::/10).
  if (bareHostname.startsWith('fc') || bareHostname.startsWith('fd')) {
    return true
  }
  if (
    bareHostname.startsWith('fe8') ||
    bareHostname.startsWith('fe9') ||
    bareHostname.startsWith('fea') ||
    bareHostname.startsWith('feb')
  ) {
    return true
  }

  // IPv4-mapped addresses (WHATWG URL may render them as hex groups).
  if (bareHostname.startsWith('::ffff:')) return true

  return false
}

function isBlockedHostname(hostname: string): boolean {
  const bareHostname = normalizeHostname(hostname)
  if (bareHostname.length === 0) return true

  if (isBlockedIpv6(bareHostname)) return true
  if (isBlockedIpv4(bareHostname)) return true

  if (bareHostname === 'localhost') return true
  if (bareHostname.endsWith('.localhost')) return true
  if (bareHostname.endsWith('.local')) return true
  if (bareHostname.endsWith('.internal')) return true

  // Single-label internal hostnames (for example `metadata`). Public IPv6
  // literals contain `:` and are evaluated by the rules above instead.
  if (!bareHostname.includes(':') && !bareHostname.includes('.')) return true

  return false
}

/**
 * Validate a provider endpoint: HTTPS only, no embedded credentials and no
 * private/link-local/loopback destinations (basic SSRF protection).
 */
export function parsePublicHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }

  if (url.protocol !== 'https:') return null
  if (url.username.length > 0 || url.password.length > 0) return null
  if (isBlockedHostname(url.hostname)) return null

  return url.toString()
}

export type JsonBodyParseResult =
  | { readonly parsed: true; readonly value: unknown }
  | { readonly parsed: false }

/**
 * Parse a provider response body without ever throwing.
 *
 * Empty bodies and invalid JSON are reported as `{ parsed: false }` instead of
 * surfacing a `SyntaxError` (`await response.json()` would throw).
 */
export function parseJsonBody(raw: string): JsonBodyParseResult {
  if (raw.trim().length === 0) return { parsed: false }

  try {
    const value: unknown = JSON.parse(raw)
    return { parsed: true, value }
  } catch {
    return { parsed: false }
  }
}

function toProviderMessageId(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (
      trimmed.length > 0 &&
      trimmed.length <= MAX_PROVIDER_MESSAGE_ID_LENGTH
    ) {
      return trimmed
    }
    return null
  }

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw)
  }

  // Fonnte and some webhooks return ids as a non-empty array.
  if (Array.isArray(raw) && raw.length > 0) {
    return toProviderMessageId(raw[0])
  }

  return null
}

function extractIdFromRecord(
  record: Readonly<Record<string, unknown>>,
): string | null {
  for (const key of PROVIDER_MESSAGE_ID_KEYS) {
    const providerMessageId = toProviderMessageId(record[key])
    if (providerMessageId !== null) return providerMessageId
  }

  return null
}

/** Extract a provider id from `{ id }`, `{ messageId }` or `{ data: { id } }`. */
export function extractProviderMessageId(body: unknown): string | null {
  if (!isPlainRecord(body)) return null

  const direct = extractIdFromRecord(body)
  if (direct !== null) return direct

  const nested = body['data']
  if (!isPlainRecord(nested)) return null
  return extractIdFromRecord(nested)
}

/**
 * Classify a non-2xx HTTP response (PRD T08 failover contract):
 * `429` and `5xx` are retryable; `401`/`403` and other `4xx` are permanent;
 * `408` is a retryable timeout.
 */
export function classifyHttpStatus(
  status: number,
  latencyMs: number,
): ProviderSendFailure {
  if (status === 429) {
    return providerFailure('RATE_LIMITED', true, latencyMs, status)
  }
  if (status === 408) {
    return providerFailure('TIMEOUT', true, latencyMs, status)
  }
  if (status === 401 || status === 403) {
    return providerFailure('INVALID_CREDENTIALS', false, latencyMs, status)
  }
  if (status >= 500) {
    return providerFailure('PROVIDER_SERVER_ERROR', true, latencyMs, status)
  }
  if (status >= 400) {
    return providerFailure('PROVIDER_REJECTED', false, latencyMs, status)
  }

  return providerFailure('UNEXPECTED_HTTP_STATUS', true, latencyMs, status)
}

function readErrorName(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  if (!('name' in error)) return null
  return typeof error.name === 'string' ? error.name : null
}

/**
 * Classify a thrown fetch failure: `AbortError` / `TimeoutError` (from
 * `AbortSignal.timeout()` or the caller's signal) and any other network error
 * are retryable. The raw error is intentionally not surfaced.
 */
export function classifyFetchError(
  error: unknown,
  latencyMs: number,
): ProviderSendFailure {
  const name = readErrorName(error)
  if (name === 'AbortError' || name === 'TimeoutError') {
    return providerFailure('TIMEOUT', true, latencyMs)
  }

  return providerFailure('NETWORK_ERROR', true, latencyMs)
}
