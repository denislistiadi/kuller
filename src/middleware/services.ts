/**
 * Per-request service graph middleware.
 *
 * The only bridge between the HTTP layer and the composition root: it hands
 * the Worker bindings and the request-scoped logger to `buildServices()` and
 * exposes the result as `c.var.svc`. It never instantiates repositories or
 * services itself (`src/container.ts` is the sole caller of `new XRepo` /
 * `new XService`), and nothing survives the request, so no state leaks
 * between tenants sharing an isolate.
 */

import { createMiddleware } from 'hono/factory'

import { buildServices } from '../container'
import type { AppEnv } from '../env'

export const services = createMiddleware<AppEnv>(async (c, next) => {
  c.set('svc', buildServices(c.env, c.var.log))
  await next()
})
