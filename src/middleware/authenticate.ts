/**
 * API key authentication middleware (PRD §4.2).
 *
 * Reads the `X-Api-Key` header, resolves it through the identity service and
 * attaches the verified principal. Every rejection surfaces as the same
 * `UNAUTHENTICATED` problem so key existence is never disclosed. The raw key is
 * never logged; the request logger is re-bound to the verified tenant instead.
 */

import { createMiddleware } from 'hono/factory'

import type { Authed } from '../env'

const API_KEY_HEADER = 'X-Api-Key'

/**
 * Typed with `Authed` because this middleware is what guarantees `principal`
 * exists for every handler mounted after it.
 */
export const authenticate = createMiddleware<Authed>(async (c, next) => {
  const rawKey = c.req.header(API_KEY_HEADER)?.trim() ?? ''
  const principal = await c.var.svc.identity.verifyApiKey(rawKey)

  c.set('principal', principal)
  c.set('log', c.var.log.child({ tenant_id: principal.tenantId }))

  await next()
})
