/**
 * Authorization kernel shared by middleware, routes and services.
 */

/** Every API permission from PRD §4.1. This list is the runtime source of truth. */
export const PERMISSIONS = [
  'identity:manage',
  'channel:read',
  'channel:write',
  'ledger:read',
  'ledger:topup',
  'message:send',
  'message:read',
] as const

export type Permission = (typeof PERMISSIONS)[number]

/**
 * Verified caller identity.
 *
 * `tenantId` comes only from the verified API key, never from a request body,
 * query parameter or header.
 */
export interface Principal {
  readonly tenantId: string
  readonly apiKeyId: string
  readonly permissions: readonly Permission[]
}
