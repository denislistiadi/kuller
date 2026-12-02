/**
 * Global request context middleware.
 *
 * Sets a correlation id, binds a PII-safe logger to the request and records the
 * request duration once the response is ready. The route template always comes
 * from `routePath(c)` so raw URLs (and their query strings) never reach logs.
 */

import { createMiddleware } from 'hono/factory'
import { routePath } from 'hono/route'

import type { AppEnv } from '../env'
import { isAppError } from '../shared/errors'
import { createLogger, type LogFields } from '../shared/log'

const REQUEST_ID_HEADER = 'X-Request-Id'

export const requestContext = createMiddleware<AppEnv>(async (c, next) => {
  const upstreamRequestId: string | undefined = c.get('requestId')
  const requestId =
    upstreamRequestId && upstreamRequestId.length > 0
      ? upstreamRequestId
      : crypto.randomUUID()
  const cfRay = c.req.header('cf-ray') ?? ''

  c.set('requestId', requestId)
  c.header(REQUEST_ID_HEADER, requestId)

  c.set('log', createLogger({ request_id: requestId, cf_ray: cfRay }))

  const startedAt = performance.now()
  let status = 500
  let errorCode: string | undefined

  try {
    await next()
    status = c.res.status
  } catch (error) {
    status = isAppError(error) ? error.status : 500
    errorCode = isAppError(error) ? error.code : 'INTERNAL'
    throw error
  } finally {
    // `app.onError` normally converts thrown errors into a response before
    // control returns here, so inspect `c.error` too. A non-`AppError` only
    // becomes `INTERNAL` for 5xx; mapped 4xx responses (413, 409, ...) keep
    // their status and are logged at warn level instead.
    if (errorCode === undefined && c.error !== undefined) {
      if (isAppError(c.error)) {
        errorCode = c.error.code
        status = c.error.status
      } else if (status >= 500) {
        errorCode = 'INTERNAL'
      }
    }

    // Re-read the context logger: downstream middleware may have replaced it
    // with a child logger carrying `tenant_id` (and other request fields).
    const activeLog = c.get('log')

    const fields: LogFields = {
      // `routePath` is intentionally read after `next()` settles so it reflects
      // the final matched route template, never the raw request URL.
      route: routePath(c),
      method: c.req.method,
      status,
      duration_ms: Math.round(performance.now() - startedAt),
    }
    if (errorCode !== undefined) {
      // `error_code` (not `code`) avoids the central redaction rules in log.ts.
      fields['error_code'] = errorCode
    }

    if (status >= 500) activeLog.error('request.completed', fields)
    else if (status >= 400) activeLog.warn('request.completed', fields)
    else activeLog.info('request.completed', fields)
  }
})
