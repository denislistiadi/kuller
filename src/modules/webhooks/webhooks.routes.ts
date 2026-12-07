/**
 * Webhooks HTTP routes (PRD §4.2).
 *
 * `POST /webhooks/inbound/:provider` is mounted at `/webhooks`, i.e. OUTSIDE
 * `/v1/*`, so it never passes API-key authentication and deliberately declares
 * no `security` requirement. Authentication is the provider HMAC.
 *
 * The handler reads `await c.req.text()` FIRST. No OpenAPI body validator is
 * declared: a JSON validator would consume the body and destroy the exact byte
 * sequence the HMAC must cover. The signature header is declared optional so a
 * missing/empty value reaches the service and becomes `401 INVALID_SIGNATURE`
 * instead of a `422` schema error.
 */

import { createRoute } from '@hono/zod-openapi'

import { createRouter } from '../../shared/router'
import {
  inboundAckResponseSchema,
  inboundProviderParamsSchema,
  problemSchema,
  webhookSignatureHeaderSchema,
} from './webhooks.schemas'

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

const inboundWebhookRoute = createRoute({
  method: 'post',
  path: '/inbound/{provider}',
  tags: ['Webhooks'],
  summary: 'Receive an inbound provider delivery callback',
  description:
    'Public provider callback authenticated by HMAC-SHA256 over the raw request body. The X-Signature-256 header accepts either 64 hex characters or sha256=<64 hex>. A missing or invalid signature, an unknown provider message id, or a tenant without a webhook secret all return 401 INVALID_SIGNATURE. Duplicate (provider, event) ids are acknowledged idempotently with duplicate=true.',
  request: {
    params: inboundProviderParamsSchema,
    headers: webhookSignatureHeaderSchema,
  },
  responses: {
    200: {
      description: 'Callback verified and processed (or acknowledged as duplicate)',
      content: {
        'application/json': {
          schema: inboundAckResponseSchema,
        },
      },
    },
    401: problemResponse(
      'Missing or invalid HMAC signature, unknown provider message id, or tenant without a webhook secret',
    ),
    409: problemResponse(
      'The provider message id is ambiguous or a database constraint conflicts',
    ),
    422: problemResponse(
      'The provider path parameter or the webhook JSON payload failed validation',
    ),
    429: problemResponse('Rate limit exceeded'),
    500: problemResponse('Unexpected internal error'),
  },
})

export const webhooksRoutes = createRouter().openapi(
  inboundWebhookRoute,
  async (c) => {
    // Raw body first: `JSON.parse` happens only inside the service, after the
    // exact bytes have been captured for HMAC verification.
    const rawBody = await c.req.text()
    const signatureHeader =
      c.req.valid('header')['x-signature-256']
    const provider = c.req.valid('param').provider

    const result = await c.var.svc.webhooks.processInbound({
      provider,
      rawBody,
      signatureHeader,
      requestId: c.var.requestId,
    })

    return c.json(result, 200)
  },
)
