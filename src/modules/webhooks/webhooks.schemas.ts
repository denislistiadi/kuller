/**
 * Webhooks HTTP schemas and DTO types.
 *
 * Public OpenAPI components are module-prefixed (`Webhooks.*`) so they can be
 * merged into the global document without collisions.
 *
 * Contract notes:
 * - `POST /webhooks/inbound/:provider` is public but authenticated by an
 *   HMAC-SHA256 of the RAW request body. The signature header is declared as
 *   optional on purpose: a missing, empty or malformed header must surface as
 *   `401 INVALID_SIGNATURE` from the service, never as a `422` validation
 *   error. The handler reads `await c.req.text()` itself before any JSON
 *   parsing, so no Hono body validator may consume the payload first.
 * - The payload schema documents the accepted JSON shape. It is intentionally
 *   NOT wired into `createRoute({ request: { body } })` for the same reason,
 *   and it is a non-strict object because providers may attach extra metadata
 *   (e.g. timestamps) that the service safely ignores.
 */

import { z } from '@hono/zod-openapi'

import { WEBHOOK_PROVIDER_TYPES } from './webhooks.tables'

const MAX_EXTERNAL_EVENT_ID_LENGTH = 128
const MAX_PROVIDER_MESSAGE_ID_LENGTH = 256
const MAX_FAILURE_CODE_LENGTH = 64

/** Delivery statuses accepted from a provider callback. */
export const DELIVERY_CALLBACK_STATUSES = ['DELIVERED', 'FAILED'] as const

export const deliveryCallbackStatusSchema = z
  .enum(DELIVERY_CALLBACK_STATUSES)
  .openapi('Webhooks.DeliveryStatus')

/** Path params of `POST /webhooks/inbound/:provider`. */
export const inboundProviderParamsSchema = z
  .object({
    provider: z
      .enum(WEBHOOK_PROVIDER_TYPES)
      .describe('Provider identifier that signed the callback.'),
  })
  .openapi('Webhooks.InboundProviderParams')

/**
 * `X-Signature-256` header.
 *
 * Deliberately optional: validation middleware must not turn a missing or
 * empty signature into `422`. The service normalizes `sha256=<64 hex>` /
 * `<64 hex>` and rejects anything else as `INVALID_SIGNATURE` (`401`).
 */
export const webhookSignatureHeaderSchema = z
  .object({
    'x-signature-256': z
      .string()
      .optional()
      .describe(
        'Required HMAC-SHA256 of the raw body, either 64 lowercase/uppercase hex characters or sha256=<64 hex>. Missing or invalid values are rejected with 401 INVALID_SIGNATURE.',
      ),
  })
  .openapi('Webhooks.SignatureHeader')

/** Accepted inbound callback JSON body (documentation only; not validated by middleware). */
export const inboundWebhookPayloadSchema = z
  .object({
    eventId: z
      .string()
      .trim()
      .min(1)
      .max(MAX_EXTERNAL_EVENT_ID_LENGTH)
      .describe('Provider-scoped event id used for atomic deduplication.'),
    providerMessageId: z
      .string()
      .trim()
      .min(1)
      .max(MAX_PROVIDER_MESSAGE_ID_LENGTH)
      .describe('Provider message id used to correlate the local message.'),
    status: deliveryCallbackStatusSchema,
    failureCode: z
      .string()
      .trim()
      .min(1)
      .max(MAX_FAILURE_CODE_LENGTH)
      .optional()
      .nullable()
      .describe('Provider failure code; only meaningful when status is FAILED.'),
  })
  .openapi('Webhooks.InboundPayload')

/** `200` acknowledgement shared by fresh and duplicate callbacks. */
export const inboundAckResponseSchema = z
  .object({
    received: z.literal(true),
    duplicate: z.boolean(),
    messageId: z.string().min(1),
    status: z.string().min(1),
  })
  .openapi('Webhooks.InboundAckResponse')

/** One field-level validation issue inside an RFC 9457 problem. */
export const problemFieldErrorSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })
  .openapi('Webhooks.ProblemFieldError')

/** RFC 9457 Problem Details body used by every webhooks error response. */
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
  .openapi('Webhooks.Problem')

export type DeliveryCallbackStatusDto = z.infer<
  typeof deliveryCallbackStatusSchema
>
export type InboundProviderParams = z.infer<
  typeof inboundProviderParamsSchema
>
export type InboundWebhookPayload = z.infer<
  typeof inboundWebhookPayloadSchema
>
export type InboundAckResponse = z.infer<typeof inboundAckResponseSchema>
