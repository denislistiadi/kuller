/**
 * Thin, typed `fetch` wrapper around the Kuller API.
 *
 * Every request/response type comes from `schema.d.ts` (generated from
 * `../openapi.json`) through `./types`, so the dashboard breaks at typecheck
 * time — not at runtime — when the contract changes.
 *
 * Security notes:
 * - The API key only ever travels in the `X-Api-Key` header of requests to the
 *   user-supplied base URL. It is never logged, never put in a URL and never
 *   copied into an `ApiError`.
 * - `credentials: 'omit'`: the API is cookie-less and CORS is configured
 *   without credentials.
 */
import { ApiError } from './errors'
import type {
  CreateSenderRequest,
  HealthResponse,
  ListEntriesQuery,
  ListEntriesResponse,
  ListSendersQuery,
  ListSendersResponse,
  MessageAcceptedResponse,
  MessageStatusResponse,
  Problem,
  ReplaceRoutesRequest,
  ReplaceRoutesResponse,
  SendMessageRequest,
  SendOtpRequest,
  Sender,
  TopUpRequest,
  TopUpResponse,
  WalletBalance,
} from './types'

export interface ApiConnection {
  readonly baseUrl: string
  readonly apiKey: string
}

export interface ApiResponse<T> {
  readonly data: T
  readonly status: number
  readonly headers: Headers
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'
type QueryValue = string | number | boolean | null | undefined

interface RequestOptions {
  readonly query?: Readonly<Record<string, QueryValue>>
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  /** Send `X-Api-Key`. Defaults to `true`; `/health` is public. */
  readonly auth?: boolean
  readonly signal?: AbortSignal
}

/** Thrown by `normalizeBaseUrl`; `message` is user-facing. */
export class InvalidBaseUrlError extends Error {
  override readonly name = 'InvalidBaseUrlError'
}

/**
 * Validate and normalise a user-entered base URL: http(s) only, no embedded
 * credentials, query or fragment, no trailing slash. Throws on invalid input.
 */
export function normalizeBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new InvalidBaseUrlError('Base URL tidak valid. Contoh: https://api.example.com')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new InvalidBaseUrlError('Base URL harus memakai http:// atau https://')
  }
  if (url.username !== '' || url.password !== '') {
    throw new InvalidBaseUrlError('Base URL tidak boleh berisi kredensial')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new InvalidBaseUrlError('Base URL tidak boleh berisi query string atau fragment')
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

function buildUrl(
  baseUrl: string,
  path: string,
  query: RequestOptions['query'],
): string {
  const search = new URLSearchParams()
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        search.set(key, String(value))
      }
    }
  }
  const qs = search.toString()
  return `${baseUrl}${path}${qs ? `?${qs}` : ''}`
}

function isProblem(value: unknown): value is Problem {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.status === 'number' &&
    typeof candidate.code === 'string' &&
    typeof candidate.detail === 'string'
  )
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null
  const seconds = Number.parseInt(value, 10)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null
}

const PARSE_FAILED = Symbol('parse-failed')

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return PARSE_FAILED
  }
}

async function request<T>(
  connection: ApiConnection,
  method: HttpMethod,
  path: string,
  options: RequestOptions = {},
): Promise<ApiResponse<T>> {
  const headers = new Headers({
    Accept: 'application/json, application/problem+json',
    ...options.headers,
  })
  if (options.auth !== false) headers.set('X-Api-Key', connection.apiKey)
  if (options.body !== undefined) headers.set('Content-Type', 'application/json')

  let response: Response
  try {
    response = await fetch(buildUrl(connection.baseUrl, path, options.query), {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: options.signal,
    })
  } catch (error) {
    // Aborts propagate untouched so callers can ignore them.
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError({ kind: 'network' })
  }

  const body = await readJson(response)
  const requestId = response.headers.get('X-Request-Id')

  if (!response.ok) {
    throw new ApiError({
      kind: 'http',
      status: response.status,
      problem: body !== PARSE_FAILED && isProblem(body) ? body : null,
      requestId,
      retryAfterSeconds: parseRetryAfter(response.headers.get('Retry-After')),
    })
  }

  if (body === PARSE_FAILED || body === null) {
    throw new ApiError({ kind: 'parse', status: response.status, requestId })
  }

  return { data: body as T, status: response.status, headers: response.headers }
}

export interface DispatchOptions {
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

/** One client per connection; every method maps 1:1 to an OpenAPI operation. */
export function createApiClient(connection: ApiConnection) {
  return {
    /** `GET /health` — public, no API key. */
    health: (signal?: AbortSignal) =>
      request<HealthResponse>(connection, 'GET', '/health', { auth: false, signal }),

    /** `GET /v1/channels/senders` — `channel:read`. */
    listSenders: (query: ListSendersQuery = {}, signal?: AbortSignal) =>
      request<ListSendersResponse>(connection, 'GET', '/v1/channels/senders', {
        query,
        signal,
      }),

    /** `POST /v1/channels/senders` — `channel:write`. */
    createSender: (body: CreateSenderRequest) =>
      request<Sender>(connection, 'POST', '/v1/channels/senders', { body }),

    /** `PUT /v1/channels/routes` — `channel:write`. Array order = priority. */
    replaceRoutes: (body: ReplaceRoutesRequest) =>
      request<ReplaceRoutesResponse>(connection, 'PUT', '/v1/channels/routes', {
        body,
      }),

    /** `GET /v1/ledger/balance` — `ledger:read`. */
    getBalance: (signal?: AbortSignal) =>
      request<WalletBalance>(connection, 'GET', '/v1/ledger/balance', { signal }),

    /** `GET /v1/ledger/entries` — `ledger:read`. */
    listLedgerEntries: (query: ListEntriesQuery = {}, signal?: AbortSignal) =>
      request<ListEntriesResponse>(connection, 'GET', '/v1/ledger/entries', {
        query,
        signal,
      }),

    /**
     * `POST /v1/ledger/topup` — `ledger:topup`. Same key + same amount replays
     * the original entry (`201` + `Idempotency-Replayed: true`); same key with
     * a different amount is a `409`.
     */
    topUp: (body: TopUpRequest, options: DispatchOptions) =>
      request<TopUpResponse>(connection, 'POST', '/v1/ledger/topup', {
        body,
        headers: { 'Idempotency-Key': options.idempotencyKey },
        signal: options.signal,
      }),

    /** `POST /v1/otp/send` — `message:send`. */
    sendOtp: (body: SendOtpRequest, options: DispatchOptions) =>
      request<MessageAcceptedResponse>(connection, 'POST', '/v1/otp/send', {
        body,
        headers: { 'Idempotency-Key': options.idempotencyKey },
        signal: options.signal,
      }),

    /** `POST /v1/messages/send` — `message:send`. */
    sendMessage: (body: SendMessageRequest, options: DispatchOptions) =>
      request<MessageAcceptedResponse>(connection, 'POST', '/v1/messages/send', {
        body,
        headers: { 'Idempotency-Key': options.idempotencyKey },
        signal: options.signal,
      }),

    /** `GET /v1/messages/{id}` — `message:read`. */
    getMessage: (id: string, signal?: AbortSignal) =>
      request<MessageStatusResponse>(
        connection,
        'GET',
        `/v1/messages/${encodeURIComponent(id)}`,
        { signal },
      ),
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
