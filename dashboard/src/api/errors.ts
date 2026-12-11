import type { Permission, Problem, ProblemFieldError } from './types'

export type ApiErrorKind = 'network' | 'http' | 'parse'

interface ApiErrorInit {
  readonly kind: ApiErrorKind
  readonly status?: number
  readonly problem?: Problem | null
  readonly requestId?: string | null
  readonly retryAfterSeconds?: number | null
}

/**
 * Error thrown by the API client. Carries only server-provided, non-secret
 * data (RFC 9457 fields, request id, Retry-After) — never request headers or
 * payloads, so it is always safe to render.
 */
export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number
  readonly code: string | null
  readonly title: string | null
  readonly detail: string | null
  readonly fieldErrors: readonly ProblemFieldError[]
  readonly requestId: string | null
  readonly retryAfterSeconds: number | null

  constructor(init: ApiErrorInit) {
    const problem = init.problem ?? null
    super(problem?.detail ?? defaultMessage(init.kind, init.status ?? 0))
    this.name = 'ApiError'
    this.kind = init.kind
    this.status = init.status ?? 0
    this.code = problem?.code ?? null
    this.title = problem?.title ?? null
    this.detail = problem?.detail ?? null
    this.fieldErrors = problem?.errors ?? []
    this.requestId = problem?.requestId ?? init.requestId ?? null
    this.retryAfterSeconds = init.retryAfterSeconds ?? null
  }
}

function defaultMessage(kind: ApiErrorKind, status: number): string {
  if (kind === 'network') return 'Network request failed'
  if (kind === 'parse') return 'Unexpected response body'
  return `HTTP ${status}`
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}

export function isAbortError(value: unknown): boolean {
  return value instanceof DOMException && value.name === 'AbortError'
}

/** `true` for a 403 — the key is valid but lacks the scope for this call. */
export function isForbidden(value: unknown): boolean {
  return isApiError(value) && value.kind === 'http' && value.status === 403
}

export interface ErrorDescription {
  readonly title: string
  readonly message: string
  readonly hint: string | null
  readonly requestId: string | null
  readonly fieldErrors: readonly ProblemFieldError[]
}

export interface DescribeOptions {
  /** Permission the failing call needs; shown on 403. */
  readonly permission?: Permission
}

/** Turn any thrown value into user-facing copy (Bahasa Indonesia). */
export function describeError(
  error: unknown,
  options: DescribeOptions = {},
): ErrorDescription {
  if (!isApiError(error)) {
    return {
      title: 'Terjadi kesalahan',
      message: error instanceof Error ? error.message : 'Kesalahan tidak dikenal.',
      hint: null,
      requestId: null,
      fieldErrors: [],
    }
  }

  const base = {
    requestId: error.requestId,
    fieldErrors: error.fieldErrors,
  }

  if (error.kind === 'network') {
    return {
      ...base,
      title: 'Tidak dapat menghubungi API',
      message:
        'Request gagal sebelum mendapat response. Browser melaporkan penolakan CORS dengan cara yang sama seperti gangguan jaringan.',
      hint: `Periksa Base URL, pastikan Worker berjalan, dan origin ${window.location.origin} terdaftar di ALLOWED_ORIGINS Worker.`,
    }
  }

  if (error.kind === 'parse') {
    return {
      ...base,
      title: 'Response tidak dikenali',
      message: `Server menjawab HTTP ${error.status} tetapi body-nya bukan JSON yang valid.`,
      hint: 'Pastikan Base URL mengarah ke Kuller API, bukan ke halaman lain.',
    }
  }

  const detail = error.detail ?? error.message

  switch (error.status) {
    case 401:
      return {
        ...base,
        title: 'API key ditolak (401)',
        message: detail,
        hint: 'API key salah, sudah dicabut, atau tidak dikirim. Putuskan koneksi lalu masukkan key yang valid.',
      }
    case 403:
      return {
        ...base,
        title: 'Akses ditolak (403)',
        message: detail,
        hint: options.permission
          ? `API key ini tidak memiliki permission "${options.permission}".`
          : 'API key ini tidak memiliki permission untuk aksi ini.',
      }
    case 402:
      return {
        ...base,
        title: 'Kredit tidak cukup (402)',
        message: detail,
        hint: 'Top up saldo tenant melalui POST /v1/ledger/topup.',
      }
    case 404:
      return {
        ...base,
        title: 'Tidak ditemukan (404)',
        message: detail,
        hint: null,
      }
    case 409:
      return {
        ...base,
        title: 'Konflik (409)',
        message: detail,
        hint: 'Jika memakai Idempotency-Key manual: key yang sama tidak boleh dipakai dengan payload berbeda.',
      }
    case 413:
      return {
        ...base,
        title: 'Payload terlalu besar (413)',
        message: detail,
        hint: null,
      }
    case 422:
      return {
        ...base,
        title:
          error.code === 'NO_ACTIVE_CHANNEL'
            ? 'Belum ada route aktif (422)'
            : 'Validasi gagal (422)',
        message: detail,
        hint:
          error.code === 'NO_ACTIVE_CHANNEL'
            ? 'Atur sender aktif yang cocok di halaman Routing untuk purpose ini: sender WhatsApp untuk nomor +628…, sender email (email_webhook atau resend) untuk alamat email.'
            : null,
      }
    case 429:
      return {
        ...base,
        title: 'Terlalu banyak request (429)',
        message: detail,
        hint:
          error.retryAfterSeconds !== null
            ? `Coba lagi dalam ${error.retryAfterSeconds} detik.`
            : 'Coba lagi sebentar lagi.',
      }
    default:
      return {
        ...base,
        title:
          error.status >= 500
            ? `Kesalahan server (${error.status})`
            : `Request gagal (${error.status})`,
        message: detail,
        hint: null,
      }
  }
}
