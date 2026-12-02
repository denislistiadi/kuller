/**
 * Identity HTTP routes (PRD §4.2).
 *
 * Handlers are deliberately thin: validate (`c.req.valid`) -> one service call
 * -> explicit DTO mapper -> literal status. Authentication and coarse authz are
 * declared on the route so the OpenAPI contract and runtime middleware cannot
 * drift apart.
 */

import { createRoute } from '@hono/zod-openapi'

import { can } from '../../middleware/can'
import { createRouter } from '../../shared/router'
import {
  apiKeyIdParamsSchema,
  apiKeySchema,
  createApiKeyRequestSchema,
  createdApiKeySchema,
  problemSchema,
  toApiKeyDto,
  toCreatedApiKeyDto,
} from './identity.schemas'

function problemResponse(description: string) {
  return {
    description,
    content: {
      'application/problem+json': {
        schema: problemSchema,
      },
    },
  }
}

const createApiKeyRoute = createRoute({
  method: 'post',
  path: '/api-keys',
  tags: ['Identity'],
  summary: 'Create an API key',
  description:
    'Creates an API key for the authenticated tenant. The plaintext key is returned only once.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('identity:manage')] as const,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: createApiKeyRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'API key created',
      content: {
        'application/json': {
          schema: createdApiKeySchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the identity:manage permission'),
    422: problemResponse('The request body failed validation'),
    429: problemResponse('Rate limit exceeded'),
  },
})

const revokeApiKeyRoute = createRoute({
  method: 'delete',
  path: '/api-keys/{id}',
  tags: ['Identity'],
  summary: 'Revoke an API key',
  description:
    'Revokes an API key owned by the authenticated tenant. Keys of other tenants are reported as not found.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('identity:manage')] as const,
  request: {
    params: apiKeyIdParamsSchema,
  },
  responses: {
    200: {
      description: 'API key revoked (idempotent)',
      content: {
        'application/json': {
          schema: apiKeySchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the identity:manage permission'),
    404: problemResponse('The API key does not exist for this tenant'),
    422: problemResponse('The path parameters failed validation'),
    429: problemResponse('Rate limit exceeded'),
  },
})

export const identityRoutes = createRouter()
  .openapi(createApiKeyRoute, async (c) => {
    const created = await c.var.svc.identity.createApiKey(
      c.var.principal,
      c.req.valid('json'),
    )

    return c.json(toCreatedApiKeyDto(created), 201)
  })
  .openapi(revokeApiKeyRoute, async (c) => {
    const apiKey = await c.var.svc.identity.revokeApiKey(
      c.var.principal,
      c.req.valid('param').id,
    )

    return c.json(toApiKeyDto(apiKey), 200)
  })
