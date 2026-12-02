/**
 * Shared error kernel.
 *
 * Services throw `AppError`; the root Hono `onError` handler converts it into
 * an RFC 9457 Problem Details response with `toProblemDetails()`.
 */

/** Single source of truth for `AppErrorCode -> HTTP status` (PRD §4.3). */
export const APP_ERROR_STATUS = {
  VALIDATION: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INSUFFICIENT_CREDITS: 402,
  NO_ACTIVE_CHANNEL: 422,
  INVALID_SIGNATURE: 401,
  RATE_LIMITED: 429,
  INTERNAL: 500,
} as const

export type AppErrorCode = keyof typeof APP_ERROR_STATUS
export type AppErrorStatus = (typeof APP_ERROR_STATUS)[AppErrorCode]

/** Human-readable title used by RFC 9457 Problem Details. */
export const APP_ERROR_TITLES: Readonly<Record<AppErrorCode, string>> = {
  VALIDATION: 'Validation Failed',
  UNAUTHENTICATED: 'Unauthenticated',
  FORBIDDEN: 'Forbidden',
  NOT_FOUND: 'Not Found',
  CONFLICT: 'Conflict',
  INSUFFICIENT_CREDITS: 'Insufficient Credits',
  NO_ACTIVE_CHANNEL: 'No Active Channel',
  INVALID_SIGNATURE: 'Invalid Signature',
  RATE_LIMITED: 'Rate Limited',
  INTERNAL: 'Internal Server Error',
}

/** Safe default `detail` for every code. Never derived from raw exceptions. */
export const APP_ERROR_DETAILS: Readonly<Record<AppErrorCode, string>> = {
  VALIDATION: 'The request payload failed validation.',
  UNAUTHENTICATED: 'A valid API key is required.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  NOT_FOUND: 'The requested resource was not found.',
  CONFLICT: 'The request conflicts with the current state of the resource.',
  INSUFFICIENT_CREDITS: 'The tenant does not have enough available credits.',
  NO_ACTIVE_CHANNEL: 'No active channel route is configured for this purpose.',
  INVALID_SIGNATURE: 'The request signature could not be verified.',
  RATE_LIMITED: 'Too many requests. Please retry later.',
  INTERNAL: 'An unexpected error occurred.',
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json'
export const PROBLEM_TYPE_BASE_URL = 'https://kuller.dev/problems/'

/** One field-level validation issue, safe to return to API clients. */
export interface ProblemFieldError {
  readonly path: string
  readonly message: string
  readonly code?: string
}

/** Structured extras that never get merged blindly into the response body. */
export interface AppErrorExt {
  readonly errors?: readonly ProblemFieldError[]
  readonly headers?: Readonly<Record<string, string>>
}

/** RFC 9457 Problem Details body. */
export interface ProblemDetails {
  readonly type: string
  readonly title: string
  readonly status: AppErrorStatus
  readonly detail: string
  readonly instance: string
  readonly code: AppErrorCode
  readonly requestId: string
  readonly errors?: readonly ProblemFieldError[]
}

export interface ProblemDetailsContext {
  /** Correlation id from `requestId` middleware. */
  readonly requestId: string
  /** Request path or URI reference, never the raw query string. */
  readonly instance: string
  /** Optional caller-supplied detail (ignored for 5xx responses). */
  readonly detail?: string
}

export class AppError extends Error {
  readonly code: AppErrorCode
  readonly status: AppErrorStatus
  readonly detail: string
  readonly ext: AppErrorExt | undefined

  constructor(code: AppErrorCode, detail?: string, ext?: AppErrorExt) {
    const safeDetail =
      detail && detail.length > 0 ? detail : APP_ERROR_DETAILS[code]
    super(safeDetail)
    this.name = 'AppError'
    this.code = code
    this.status = APP_ERROR_STATUS[code]
    this.detail = safeDetail
    this.ext = ext
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError
}

/**
 * Build a JSON-safe Problem Details body.
 *
 * 5xx responses always use the generic `INTERNAL` text so that stacks, SQL
 * statements and provider secrets can never leak to clients.
 */
export function toProblemDetails(
  error: AppError,
  context: ProblemDetailsContext,
): ProblemDetails {
  const detail =
    error.status >= 500
      ? APP_ERROR_DETAILS.INTERNAL
      : (context.detail ?? error.detail)

  const problem: ProblemDetails = {
    type: `${PROBLEM_TYPE_BASE_URL}${error.code.toLowerCase()}`,
    title: APP_ERROR_TITLES[error.code],
    status: error.status,
    detail,
    instance: context.instance,
    code: error.code,
    requestId: context.requestId,
  }

  if (error.status < 500 && error.ext?.errors !== undefined && error.ext.errors.length > 0) {
    return { ...problem, errors: error.ext.errors }
  }

  return problem
}
