/**
 * HTTP application root (T17).
 *
 * Global middleware runs in this exact order (skill `hono-cf-workers` §4,
 * PRD T17), and every `use()` is registered BEFORE the routes are mounted:
 *
 *   1. `requestContext`     request id (`X-Request-Id`), request-bound logger,
 *                           access log. It generates the request id itself;
 *                           `hono/request-id` is deliberately not used because
 *                           it augments `ContextVariableMap` globally.
 *   2. `secureHeaders`
 *   3. `cors`               allowlist parsed from `c.env.ALLOWED_ORIGINS` on
 *                           every request; never `*`, never credentials.
 *   4. `bodyLimit`          100 KiB; overflow becomes a `413` problem.
 *   5. `ipRateLimit`        keyed by `CF-Connecting-IP`.
 *   6. `services`           `/v1/*` and `/webhooks/*` only (`/health` and
 *                           `/openapi.json` never build the D1 graph).
 *   7. `authenticate`       `/v1/*` only. Webhooks authenticate by HMAC.
 *   8. `principalRateLimit` `/v1/*` only, after `authenticate`.
 *
 * Routes are mounted in ONE chained expression so `AppType` keeps the complete
 * route tree for `hc` (see `src/client.ts`). `notFound` and `onError` exist
 * only here and always answer with RFC 9457 `application/problem+json`.
 */

import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import { secureHeaders } from 'hono/secure-headers'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import type { AppEnv } from './env'
import { authenticate } from './middleware/authenticate'
import { ipRateLimit, principalRateLimit } from './middleware/rate-limit'
import { requestContext } from './middleware/request-context'
import { services } from './middleware/services'
import { channelsRoutes } from './modules/channels'
import { dispatchRoutes } from './modules/dispatch'
import { identityRoutes } from './modules/identity'
import { ledgerRoutes } from './modules/ledger'
import { webhooksRoutes } from './modules/webhooks'
import {
  AppError,
  isAppError,
  PROBLEM_CONTENT_TYPE,
  PROBLEM_TYPE_BASE_URL,
  toProblemDetails,
  type ProblemDetails,
  type ProblemDetailsContext,
} from './shared/errors'
import { createLogger, type Logger } from './shared/log'
import { createRouter } from './shared/router'

/** Global request body cap (128 MB isolate; nothing legitimate is larger). */
export const MAX_BODY_BYTES = 100 * 1024

/** Name of the OpenAPI security scheme every `/v1/*` operation declares. */
export const API_KEY_SECURITY_SCHEME = 'ApiKeyAuth'

/**
 * Shared by `GET /openapi.json` and the OpenAPI contract tests. Frozen so no
 * importer can mutate the served document metadata at module scope.
 */
export const openApiConfig = Object.freeze({
  openapi: '3.1.0',
  info: Object.freeze({
    title: 'Kuller API',
    version: '1.0.0',
    description:
      'WhatsApp OTP & notification orchestrator. Every /v1/* operation requires the X-Api-Key header; /webhooks/* callbacks authenticate with an HMAC signature.',
  }),
})

const MALFORMED_PAYLOAD_DETAIL =
  'The request payload is malformed and could not be parsed.'
const MAX_ERROR_CHAIN_DEPTH = 8
const MAX_LOGGED_STACK_FRAMES = 10

/**
 * SQLite/D1 constraint failures that escaped a repository's own mapping. A
 * primary-key collision is also reported as `UNIQUE constraint failed`.
 */
const CONSTRAINT_VIOLATION_MARKERS = [
  'unique constraint failed',
  'foreign key constraint failed',
] as const

// ---------------------------------------------------------------------------
// RFC 9457 helpers
// ---------------------------------------------------------------------------

/**
 * Transport-level problem for statuses outside the `AppError` map (§4.3),
 * e.g. `413` from `bodyLimit`. Same shape as `ProblemDetails`.
 */
interface HttpProblem {
  readonly type: string
  readonly title: string
  readonly status: ContentfulStatusCode
  readonly detail: string
  readonly instance: string
  readonly code: string
  readonly requestId: string
}

function problemContext(c: Context<AppEnv>): ProblemDetailsContext {
  // `requestContext` is the first middleware, so this is always set in
  // practice; the fallback only keeps the error path itself crash-free.
  const requestId: string | undefined = c.get('requestId')
  return {
    requestId: requestId ?? crypto.randomUUID(),
    // Path only: the query string never reaches a client-visible body.
    instance: c.req.path,
  }
}

function requestLog(c: Context<AppEnv>): Logger {
  const log: Logger | undefined = c.get('log')
  return log ?? createLogger({ request_id: problemContext(c).requestId })
}

/**
 * `c.body()` (not `new Response`) so headers already prepared by earlier
 * middleware (`X-Request-Id`, CORS) survive on error responses.
 */
function problemResponse(
  c: Context<AppEnv>,
  problem: ProblemDetails | HttpProblem,
  headers?: Readonly<Record<string, string>>,
): Response {
  return c.body(JSON.stringify(problem), problem.status, {
    ...headers,
    'Content-Type': PROBLEM_CONTENT_TYPE,
  })
}

function appErrorResponse(c: Context<AppEnv>, error: AppError): Response {
  return problemResponse(
    c,
    toProblemDetails(error, problemContext(c)),
    error.ext?.headers,
  )
}

function httpProblem(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  title: string,
  detail: string,
): HttpProblem {
  const { requestId, instance } = problemContext(c)
  return {
    type: `${PROBLEM_TYPE_BASE_URL}${code.toLowerCase()}`,
    title,
    status,
    detail,
    instance,
    code,
    requestId,
  }
}

// ---------------------------------------------------------------------------
// Error classification & safe logging
// ---------------------------------------------------------------------------

function readErrorMessage(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message

  if (typeof value === 'object' && value !== null && 'message' in value) {
    const message: unknown = value.message
    if (typeof message === 'string') return message
  }

  return null
}

function readErrorCause(value: unknown): unknown {
  if (value instanceof Error) return value.cause

  if (typeof value === 'object' && value !== null && 'cause' in value) {
    return value.cause
  }

  return undefined
}

/** Walk the Drizzle -> D1 cause chain looking for a SQLite constraint error. */
function isConstraintViolation(error: unknown): boolean {
  let current: unknown = error

  for (let depth = 0; depth < MAX_ERROR_CHAIN_DEPTH; depth += 1) {
    if (current === undefined || current === null) return false

    const message = readErrorMessage(current)?.toLowerCase()
    if (
      message !== undefined &&
      CONSTRAINT_VIOLATION_MARKERS.some((marker) => message.includes(marker))
    ) {
      return true
    }

    const next = readErrorCause(current)
    if (next === current) return false
    current = next
  }

  return false
}

/**
 * Stack frames only. The first stack line repeats `error.message`, which may
 * embed SQL, request values or provider responses, so it is never logged.
 */
function stackFrames(error: Error): readonly string[] {
  if (typeof error.stack !== 'string') return []

  return error.stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_LOGGED_STACK_FRAMES)
}

function logInternalError(
  c: Context<AppEnv>,
  error: Error,
  errorCode: string,
): void {
  requestLog(c).error('request.unhandled_error', {
    error_code: errorCode,
    error_name: error.name,
    stack: stackFrames(error),
  })
}

function internalErrorResponse(c: Context<AppEnv>, error: Error): Response {
  logInternalError(c, error, 'INTERNAL')
  return appErrorResponse(c, new AppError('INTERNAL'))
}

/**
 * Hono `HTTPException` -> RFC 9457. Hono's own message and `res` are dropped
 * so framework internals never reach the client.
 */
function httpExceptionResponse(
  c: Context<AppEnv>,
  error: HTTPException,
): Response {
  switch (error.status) {
    case 400:
      // Malformed JSON body from the validator: §4.3 has no `400`, so it is
      // reported exactly like a schema failure.
      return appErrorResponse(
        c,
        new AppError('VALIDATION', MALFORMED_PAYLOAD_DETAIL),
      )
    case 401:
      return appErrorResponse(c, new AppError('UNAUTHENTICATED'))
    case 403:
      return appErrorResponse(c, new AppError('FORBIDDEN'))
    case 404:
      return appErrorResponse(c, new AppError('NOT_FOUND'))
    case 409:
      return appErrorResponse(c, new AppError('CONFLICT'))
    case 413:
      return problemResponse(
        c,
        httpProblem(
          c,
          413,
          'PAYLOAD_TOO_LARGE',
          'Payload Too Large',
          `The request body exceeds the ${MAX_BODY_BYTES}-byte limit.`,
        ),
      )
    case 422:
      return appErrorResponse(c, new AppError('VALIDATION'))
    case 429:
      return appErrorResponse(c, new AppError('RATE_LIMITED'))
    default:
      break
  }

  if (error.status >= 500) return internalErrorResponse(c, error)

  return problemResponse(
    c,
    httpProblem(
      c,
      error.status,
      'REQUEST_REJECTED',
      'Request Rejected',
      'The request could not be processed.',
    ),
  )
}

/**
 * Root `onError`. Exported only so tests can exercise the constraint (`409`)
 * and unexpected (`500`) branches without adding routes to the shared `app`.
 */
export function handleError(error: Error, c: Context<AppEnv>): Response {
  if (isAppError(error)) {
    if (error.status >= 500) logInternalError(c, error, error.code)
    return appErrorResponse(c, error)
  }

  if (error instanceof HTTPException) {
    return httpExceptionResponse(c, error)
  }

  if (isConstraintViolation(error)) {
    // 4xx: warn without stack or the raw SQLite message (table/column names).
    requestLog(c).warn('request.constraint_conflict', {
      error_code: 'CONFLICT',
    })
    return appErrorResponse(c, new AppError('CONFLICT'))
  }

  return internalErrorResponse(c, error)
}

// ---------------------------------------------------------------------------
// Global middleware factories
// ---------------------------------------------------------------------------

function parseAllowedOrigins(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== '*')
}

/**
 * Exact-match allowlist, re-read from the binding on every request so there
 * is no module-scope cache. Unknown or missing origins get no CORS headers.
 */
function resolveCorsOrigin(origin: string, c: Context<AppEnv>): string | null {
  if (origin.length === 0) return null
  return parseAllowedOrigins(c.env.ALLOWED_ORIGINS).includes(origin)
    ? origin
    : null
}

// ---------------------------------------------------------------------------
// System routes
// ---------------------------------------------------------------------------

const healthResponseSchema = z
  .object({ status: z.literal('ok') })
  .openapi('System.Health')

const systemProblemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    instance: z.string(),
    code: z.string(),
    requestId: z.string(),
  })
  .openapi('System.Problem')

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['System'],
  summary: 'Liveness probe',
  description:
    'Public liveness probe. No authentication, no database access and no binding calls besides the global IP rate limit.',
  responses: {
    200: {
      description: 'The worker is serving requests',
      content: {
        'application/json': {
          schema: healthResponseSchema,
        },
      },
    },
    429: {
      description: 'Rate limit exceeded',
      content: {
        'application/problem+json': {
          schema: systemProblemSchema,
        },
      },
    },
  },
})

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

export const app = createRouter()

app.use('*', requestContext)
app.use('*', secureHeaders())
app.use(
  '*',
  cors({
    origin: resolveCorsOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowHeaders: [
      'Content-Type',
      'X-Api-Key',
      'Idempotency-Key',
      'X-Request-Id',
      'traceparent',
    ],
    exposeHeaders: ['X-Request-Id', 'Retry-After', 'Idempotency-Replayed'],
    maxAge: 600,
  }),
)
app.use(
  '*',
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: () => {
      throw new HTTPException(413, { message: 'Payload Too Large' })
    },
  }),
)
app.use('*', ipRateLimit())
app.use('/v1/*', services)
app.use('/webhooks/*', services)
app.use('/v1/*', authenticate)
app.use('/v1/*', principalRateLimit())

app.openAPIRegistry.registerComponent(
  'securitySchemes',
  API_KEY_SECURITY_SCHEME,
  {
    type: 'apiKey',
    in: 'header',
    name: 'X-Api-Key',
    description:
      'Tenant API key (`klr_live_…`). Required on every /v1/* operation.',
  },
)

export const routes = app
  .openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200))
  .route('/v1/identity', identityRoutes)
  .route('/v1/channels', channelsRoutes)
  .route('/v1/ledger', ledgerRoutes)
  .route('/v1', dispatchRoutes)
  .route('/webhooks', webhooksRoutes)

export type AppType = typeof routes

app.doc31('/openapi.json', openApiConfig)

app.notFound((c) => appErrorResponse(c, new AppError('NOT_FOUND')))
app.onError(handleError)
