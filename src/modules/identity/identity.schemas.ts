/**
 * Identity HTTP schemas, DTO types and explicit row -> DTO mappers.
 *
 * Public component names are module-prefixed (`Identity.*`) so they can be
 * merged into the global OpenAPI document without collisions. Mappers are the
 * only bridge from persistence records to JSON: `key_hash` and raw Drizzle rows
 * never leave this module, and the plaintext `key` exists only in the `POST`
 * response DTO.
 */

import { z } from '@hono/zod-openapi'

import { PERMISSIONS } from '../../shared/authz'
import type { ApiKeyRecord } from './identity.repo'

/** Every permission understood by the authorization layer. */
export const permissionSchema = z
  .enum(PERMISSIONS)
  .openapi('Identity.Permission')

/** Safe, secret-free representation of an API key. */
export const apiKeySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    prefix: z.string().min(1),
    permissions: z.array(permissionSchema),
    revokedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('Identity.ApiKey')

/** Body of `POST /v1/identity/api-keys`. */
export const createApiKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    permissions: z
      .array(permissionSchema)
      .min(1)
      .max(PERMISSIONS.length),
  })
  .openapi('Identity.CreateApiKeyRequest')

/**
 * Body of the `201` response. `key` is the one-time plaintext secret; it is
 * never persisted and can never be returned by any other operation.
 */
export const createdApiKeySchema = z
  .object({
    apiKey: apiKeySchema,
    key: z
      .string()
      .min(1)
      .describe('Plaintext API key. Returned only once, at creation time.'),
  })
  .openapi('Identity.CreateApiKeyResponse')

/** Path parameters of `DELETE /v1/identity/api-keys/{id}`. */
export const apiKeyIdParamsSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .openapi({ param: { name: 'id', in: 'path' } }),
  })
  .openapi('Identity.ApiKeyIdParams')

/** One field-level validation issue inside an RFC 9457 problem. */
export const problemFieldErrorSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })
  .openapi('Identity.ProblemFieldError')

/** RFC 9457 Problem Details body used by every error response. */
export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    instance: z.string(),
    code: z.string(),
    requestId: z.string(),
    errors: z.array(problemFieldErrorSchema).optional(),
  })
  .openapi('Identity.Problem')

export type ApiKeyDto = z.infer<typeof apiKeySchema>
export type CreateApiKeyInput = z.infer<typeof createApiKeyRequestSchema>
export type CreatedApiKeyDto = z.infer<typeof createdApiKeySchema>
export type ApiKeyIdParams = z.infer<typeof apiKeyIdParamsSchema>

/**
 * Service result for `createApiKey`. The plaintext `key` is returned to the
 * caller exactly once and is never part of `ApiKeyRecord` or the database.
 */
export interface CreatedApiKey {
  readonly apiKey: ApiKeyRecord
  readonly key: string
}

/** Map a persistence record to its public, secret-free DTO. */
export function toApiKeyDto(record: ApiKeyRecord): ApiKeyDto {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    permissions: [...record.permissions],
    revokedAt: record.revokedAt,
    createdAt: record.createdAt,
  }
}

/** Map the one-time creation result, adding the plaintext key. */
export function toCreatedApiKeyDto(created: CreatedApiKey): CreatedApiKeyDto {
  return {
    apiKey: toApiKeyDto(created.apiKey),
    key: created.key,
  }
}
