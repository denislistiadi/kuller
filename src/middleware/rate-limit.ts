/**
 * Workers Rate Limiting binding middleware (PRD §4.3 `RATE_LIMITED`).
 *
 * `ipRateLimit()` protects unauthenticated/public traffic using the trusted
 * `CF-Connecting-IP` header. `principalRateLimit()` runs after `authenticate`
 * and scopes the same binding per tenant, which stays stable behind NAT and
 * proxies (unlike an IP key).
 */

import { createMiddleware } from 'hono/factory'

import type { AppEnv, Authed } from '../env'
import { AppError } from '../shared/errors'

/** The `RL` binding uses a 60-second period (wrangler.jsonc). */
const RETRY_AFTER_SECONDS = 60
const RETRY_AFTER_HEADER = 'Retry-After'

function rateLimitedError(): AppError {
  return new AppError('RATE_LIMITED', undefined, {
    // `onError` reads `ext.headers` when building the Problem Details response,
    // so the retry hint is not lost when a new Response is created.
    headers: { [RETRY_AFTER_HEADER]: String(RETRY_AFTER_SECONDS) },
  })
}

export const ipRateLimit = () =>
  createMiddleware<AppEnv>(async (c, next) => {
    // NEVER trust X-Forwarded-For / X-Real-IP; Cloudflare guarantees this header.
    const clientIp = c.req.header('cf-connecting-ip')?.trim() || 'unknown'
    const outcome = await c.env.RL.limit({ key: `ip:${clientIp}` })

    if (!outcome.success) {
      c.header(RETRY_AFTER_HEADER, String(RETRY_AFTER_SECONDS))
      throw rateLimitedError()
    }

    await next()
  })

export const principalRateLimit = () =>
  createMiddleware<Authed>(async (c, next) => {
    const principal = c.get('principal')

    if (!principal) {
      throw new AppError('UNAUTHENTICATED')
    }

    const outcome = await c.env.RL.limit({ key: `tenant:${principal.tenantId}` })

    if (!outcome.success) {
      c.header(RETRY_AFTER_HEADER, String(RETRY_AFTER_SECONDS))
      throw rateLimitedError()
    }

    await next()
  })
