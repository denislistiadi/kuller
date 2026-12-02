/**
 * Router factory for every Kuller router.
 *
 * All routers MUST be created via `createRouter()` so the OpenAPI document can
 * be merged correctly and so Zod validation failures become RFC 9457
 * `VALIDATION` responses handled centrally by `app.onError`.
 */

import { OpenAPIHono } from '@hono/zod-openapi'

import type { AppEnv } from '../env'
import { AppError, type ProblemFieldError } from './errors'

/** Minimal subset of a Zod issue; never includes the received (possibly sensitive) input. */
interface ValidationIssue {
  readonly path: readonly PropertyKey[]
  readonly message: string
  readonly code: string
}

function toFieldErrors(
  issues: readonly ValidationIssue[],
  target: string,
): ProblemFieldError[] {
  return issues.map((issue) => {
    const path = issue.path.map((segment) => String(segment)).join('.')
    return {
      path: path.length > 0 ? path : target,
      message: issue.message,
      code: issue.code,
    }
  })
}

/**
 * Create a typed OpenAPI router with the shared validation hook.
 *
 * The hook only forwards `path`, `message` and `code` from Zod issues; raw
 * values from `input` are deliberately dropped so sensitive payloads can never
 * leak through an error response or a log line.
 */
export function createRouter(): OpenAPIHono<AppEnv> {
  return new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (result.success) return undefined

      throw new AppError('VALIDATION', undefined, {
        errors: toFieldErrors(result.error.issues, result.target),
      })
    },
  })
}
