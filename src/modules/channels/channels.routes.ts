/**
 * Channels HTTP routes (PRD §4.2).
 *
 * Handlers are deliberately thin: validate (`c.req.valid`) -> one service call
 * -> explicit DTO mapper -> literal status. Authentication and coarse authz are
 * declared on the route so the OpenAPI contract and runtime middleware cannot
 * drift apart. `PUT /routes` additionally documents `404` for cross-tenant
 * sender references.
 */

import { createRoute } from '@hono/zod-openapi'

import { can } from '../../middleware/can'
import { createRouter } from '../../shared/router'
import {
  createSenderRequestSchema,
  listSendersQuerySchema,
  listSendersResponseSchema,
  problemSchema,
  replaceRoutesRequestSchema,
  replaceRoutesResponseSchema,
  senderSchema,
  toListSendersResponseDto,
  toReplaceRoutesResponseDto,
  toSenderDto,
} from './channels.schemas'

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

const createSenderRoute = createRoute({
  method: 'post',
  path: '/senders',
  tags: ['Channels'],
  summary: 'Register a sender',
  description:
    'Registers a sender for the authenticated tenant and encrypts its provider credentials at rest. Credentials are never returned by any endpoint.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('channel:write')] as const,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: createSenderRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Sender registered',
      content: {
        'application/json': {
          schema: senderSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the channel:write permission'),
    422: problemResponse('The request body failed validation'),
    429: problemResponse('Rate limit exceeded'),
  },
})

const listSendersRoute = createRoute({
  method: 'get',
  path: '/senders',
  tags: ['Channels'],
  summary: 'List senders',
  description:
    'Lists senders owned by the authenticated tenant with cursor pagination. Credentials are never included in the response.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('channel:read')] as const,
  request: {
    query: listSendersQuerySchema,
  },
  responses: {
    200: {
      description: 'A cursor page of senders',
      content: {
        'application/json': {
          schema: listSendersResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the channel:read permission'),
    422: problemResponse('The query parameters failed validation'),
    429: problemResponse('Rate limit exceeded'),
  },
})

const replaceRoutesRoute = createRoute({
  method: 'put',
  path: '/routes',
  tags: ['Channels'],
  summary: 'Replace the failover route order',
  description:
    'Atomically replaces the failover order for one purpose. Array order is priority order (index 0 = primary). Every referenced sender must belong to the authenticated tenant; foreign senders are reported as not found.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('channel:write')] as const,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: replaceRoutesRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Routes replaced',
      content: {
        'application/json': {
          schema: replaceRoutesResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the channel:write permission'),
    404: problemResponse(
      'One or more referenced senders do not exist for this tenant',
    ),
    422: problemResponse('The request body failed validation'),
    429: problemResponse('Rate limit exceeded'),
  },
})

export const channelsRoutes = createRouter()
  .openapi(createSenderRoute, async (c) => {
    const sender = await c.var.svc.channels.createSender(
      c.var.principal,
      c.req.valid('json'),
    )

    return c.json(toSenderDto(sender), 201)
  })
  .openapi(listSendersRoute, async (c) => {
    const page = await c.var.svc.channels.listSenders(
      c.var.principal,
      c.req.valid('query'),
    )

    return c.json(toListSendersResponseDto(page), 200)
  })
  .openapi(replaceRoutesRoute, async (c) => {
    const input = c.req.valid('json')
    const routes = await c.var.svc.channels.replaceRoutes(
      c.var.principal,
      input,
    )

    return c.json(toReplaceRoutesResponseDto(input.purpose, routes), 200)
  })
