/**
 * Dispatch HTTP routes (PRD §4.2).
 *
 * Paths are relative to the `/v1` mount point. Handlers are deliberately thin:
 * validate (`c.req.valid`) -> one service call -> explicit DTO mapper ->
 * literal status. Authentication and coarse authorization are declared on each
 * route so the OpenAPI contract and runtime middleware cannot drift.
 *
 * Every send operation requires `Idempotency-Key`; a replay sets
 * `Idempotency-Replayed: true` without changing the status code.
 */

import { createRoute } from '@hono/zod-openapi'

import { can } from '../../middleware/can'
import { createRouter } from '../../shared/router'
import {
  idempotencyKeyHeaderSchema,
  messageAcceptedResponseSchema,
  messageIdParamsSchema,
  messageStatusResponseSchema,
  problemSchema,
  sendMessageRequestSchema,
  sendOtpRequestSchema,
  toMessageStatusDto,
} from './dispatch.schemas'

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

const sendOtpRoute = createRoute({
  method: 'post',
  path: '/otp/send',
  tags: ['Dispatch'],
  summary: 'Send a WhatsApp OTP',
  description:
    'Validates an Indonesian WhatsApp recipient, reserves one credit, stores the recipient and OTP encrypted with AES-256-GCM and enqueues a ciphertext-free OTP job. Replaying the same Idempotency-Key with the same body returns the original response.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('message:send')] as const,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: {
      required: true,
      content: {
        'application/json': {
          schema: sendOtpRequestSchema,
        },
      },
    },
  },
  responses: {
    202: {
      description: 'OTP accepted for asynchronous delivery',
      content: {
        'application/json': {
          schema: messageAcceptedResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    402: problemResponse('The tenant has insufficient available credits'),
    403: problemResponse('The caller lacks the message:send permission'),
    409: problemResponse(
      'The Idempotency-Key was already used with a different request payload',
    ),
    422: problemResponse(
      'The Idempotency-Key header or request body failed validation, or no active OTP route exists',
    ),
    429: problemResponse('Rate limit exceeded'),
    500: problemResponse('Unexpected internal error'),
  },
})

const sendMessageRoute = createRoute({
  method: 'post',
  path: '/messages/send',
  tags: ['Dispatch'],
  summary: 'Send a notification',
  description:
    'Validates an Indonesian WhatsApp recipient, reserves one credit, stores the recipient and notification text encrypted with AES-256-GCM and enqueues a ciphertext-free notification job. Replaying the same Idempotency-Key with the same body returns the original response.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('message:send')] as const,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: {
      required: true,
      content: {
        'application/json': {
          schema: sendMessageRequestSchema,
        },
      },
    },
  },
  responses: {
    202: {
      description: 'Notification accepted for asynchronous delivery',
      content: {
        'application/json': {
          schema: messageAcceptedResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    402: problemResponse('The tenant has insufficient available credits'),
    403: problemResponse('The caller lacks the message:send permission'),
    409: problemResponse(
      'The Idempotency-Key was already used with a different request payload',
    ),
    422: problemResponse(
      'The Idempotency-Key header or request body failed validation, or no active notification route exists',
    ),
    429: problemResponse('Rate limit exceeded'),
    500: problemResponse('Unexpected internal error'),
  },
})

const getMessageRoute = createRoute({
  method: 'get',
  path: '/messages/{id}',
  tags: ['Dispatch'],
  summary: 'Get a message and its delivery attempts',
  description:
    'Returns a tenant-owned message with its masked recipient and delivery attempts. Ciphertext, recipient hashes and OTP plaintext are never returned. Messages of other tenants are reported as not found.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('message:read')] as const,
  request: {
    params: messageIdParamsSchema,
  },
  responses: {
    200: {
      description: 'Message status and delivery attempts',
      content: {
        'application/json': {
          schema: messageStatusResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the message:read permission'),
    404: problemResponse('The message does not exist for this tenant'),
    422: problemResponse('The message id failed validation'),
    429: problemResponse('Rate limit exceeded'),
    500: problemResponse('Unexpected internal error'),
  },
})

export const dispatchRoutes = createRouter()
  .openapi(sendOtpRoute, async (c) => {
    const result = await c.var.svc.dispatch.sendOtp(
      c.var.principal,
      c.req.valid('header')['idempotency-key'],
      c.req.valid('json'),
      c.var.requestId,
      c.req.valid('header').traceparent,
    )

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true')
    }

    return c.json(result.body, 202)
  })
  .openapi(sendMessageRoute, async (c) => {
    const result = await c.var.svc.dispatch.sendMessage(
      c.var.principal,
      c.req.valid('header')['idempotency-key'],
      c.req.valid('json'),
      c.var.requestId,
      c.req.valid('header').traceparent,
    )

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true')
    }

    return c.json(result.body, 202)
  })
  .openapi(getMessageRoute, async (c) => {
    const detail = await c.var.svc.dispatch.getMessage(
      c.var.principal,
      c.req.valid('param').id,
    )

    return c.json(
      toMessageStatusDto(detail.message, detail.attempts),
      200,
    )
  })
