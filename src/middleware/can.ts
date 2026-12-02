/**
 * Coarse-grained route authorization (PRD §4.1).
 *
 * Runs after `authenticate` and fails closed: a missing principal is
 * `UNAUTHENTICATED`, a principal without the required permission is
 * `FORBIDDEN`. Object-level tenant ownership is still enforced in services.
 */

import { createMiddleware } from 'hono/factory'

import type { Authed } from '../env'
import type { Permission } from '../shared/authz'
import { AppError } from '../shared/errors'

export const can = (perm: Permission) =>
  createMiddleware<Authed>(async (c, next) => {
    const principal = c.get('principal')

    if (!principal) {
      throw new AppError('UNAUTHENTICATED')
    }

    if (!principal.permissions.includes(perm)) {
      throw new AppError('FORBIDDEN')
    }

    await next()
  })
