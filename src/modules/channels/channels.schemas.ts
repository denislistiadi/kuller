/**
 * Channels HTTP schemas, DTO types and explicit record -> DTO mappers.
 *
 * Public component names are module-prefixed (`Channels.*`) so they can be
 * merged into the global OpenAPI document without collisions. Sender DTOs are
 * intentionally secret-free: `credentials` / `credentials_enc` never leave the
 * service, and mappers are the only bridge from persistence records to JSON.
 *
 * `createSenderRequestSchema` validates the credential envelope per provider
 * at registration time (fail closed with `422`):
 * - `fonnte`: `{ token }`, header-safe printable ASCII.
 * - `email_webhook`: `{ url, bearerToken? }`, public HTTPS URL only (SSRF
 *   guard) plus a header-safe optional bearer token.
 * - `mock_wa`: `{ simulate? }` restricted to the adapter's simulation modes.
 * - `waba`: arbitrary JSON object (no adapter in this milestone).
 * - `waha`: `{ baseUrl, apiKey, session? }`, public `https://` base URL only
 *   (same SSRF guard, no credentials/query/fragment), header-safe API key and
 *   a session name defaulting to `"default"`.
 * - `resend`: `{ apiKey }`, header-safe Resend API key. The endpoint is fixed
 *   (`https://api.resend.com/emails`), so no URL is accepted.
 */

import { z } from '@hono/zod-openapi'

import { RESEND_MAX_API_KEY_LENGTH } from './adapters/resend.adapter'
import {
  isHeaderSafeToken,
  parsePublicHttpsBaseUrl,
  parsePublicHttpsUrl,
} from './adapters/types'
import {
  WAHA_DEFAULT_SESSION,
  WAHA_MAX_API_KEY_LENGTH,
  WAHA_MAX_SESSION_LENGTH,
} from './adapters/waha.adapter'
import type {
  ChannelPurpose,
  ChannelRouteRecord,
  ListSendersPage,
  SenderRecord,
} from './channels.repo'
import {
  CHANNEL_PURPOSES,
  PROVIDER_TYPES,
  SENDER_STATUSES,
} from './channels.tables'

const MAX_NAME_LENGTH = 100
const MAX_SENDER_IDENTIFIER_LENGTH = 256
const MAX_ID_LENGTH = 128
const MAX_ROUTES = 50
const MAX_DELAY_MS = 3_600_000
const MAX_DAILY_CAP = 100_000
const MAX_URL_LENGTH = 2048
const MAX_CREDENTIALS_BYTES = 4096
// Mirrors the adapter limits; credentials are validated before encryption.
const FONNTE_MAX_TOKEN_LENGTH = 512
const EMAIL_WEBHOOK_MAX_TOKEN_LENGTH = 1024
const MAX_CURSOR_LENGTH = 256

export const providerTypeSchema = z
  .enum(PROVIDER_TYPES)
  .openapi('Channels.ProviderType')

export const senderStatusSchema = z
  .enum(SENDER_STATUSES)
  .openapi('Channels.SenderStatus')

export const channelPurposeSchema = z
  .enum(CHANNEL_PURPOSES)
  .openapi('Channels.ChannelPurpose')

const mockWaCredentialsSchema = z.strictObject({
  simulate: z
    .enum(['success', 'failure', 'rate_limit', 'timeout'])
    .optional()
    .describe('Deterministic mock outcome used by tests and local flows.'),
})

const fonnteCredentialsSchema = z.strictObject({
  token: z
    .string()
    .min(1)
    .max(FONNTE_MAX_TOKEN_LENGTH)
    .refine(
      (value) => isHeaderSafeToken(value, FONNTE_MAX_TOKEN_LENGTH),
      'Token must be a header-safe printable ASCII value',
    )
    .describe('Fonnte device token sent as the Authorization header.'),
})

const emailWebhookCredentialsSchema = z.strictObject({
  url: z
    .string()
    .trim()
    .min(1)
    .max(MAX_URL_LENGTH)
    .refine(
      (value) => parsePublicHttpsUrl(value) !== null,
      'URL must be a public HTTPS endpoint',
    )
    .describe('Public HTTPS receiver for the JSON email payload.'),
  bearerToken: z
    .string()
    .min(1)
    .max(EMAIL_WEBHOOK_MAX_TOKEN_LENGTH)
    .refine(
      (value) =>
        isHeaderSafeToken(value, EMAIL_WEBHOOK_MAX_TOKEN_LENGTH),
      'Bearer token must be a header-safe printable ASCII value',
    )
    .optional()
    .describe('Optional bearer token forwarded to the receiver.'),
})

const wahaCredentialsSchema = z.strictObject({
  baseUrl: z
    .string()
    .trim()
    .min(1)
    .max(MAX_URL_LENGTH)
    .refine(
      (value) => parsePublicHttpsBaseUrl(value) !== null,
      'Base URL must be a public https:// origin without credentials, query or fragment',
    )
    .describe(
      'Public base URL of the WAHA instance; https:// is required, e.g. https://waha.example.com. Private or internal hosts, embedded credentials, query strings and fragments are rejected.',
    ),
  apiKey: z
    .string()
    .min(1)
    .max(WAHA_MAX_API_KEY_LENGTH)
    .refine(
      (value) => isHeaderSafeToken(value, WAHA_MAX_API_KEY_LENGTH),
      'API key must be a header-safe printable ASCII value',
    )
    .describe('WAHA API key sent as the X-Api-Key header.'),
  session: z
    .string()
    .trim()
    .min(1)
    .max(WAHA_MAX_SESSION_LENGTH)
    .default(WAHA_DEFAULT_SESSION)
    .describe('WAHA session name used to send messages.'),
})

const resendCredentialsSchema = z.strictObject({
  apiKey: z
    .string()
    .min(1)
    .max(RESEND_MAX_API_KEY_LENGTH)
    .refine(
      (value) => isHeaderSafeToken(value, RESEND_MAX_API_KEY_LENGTH),
      'API key must be a header-safe printable ASCII value',
    )
    .describe(
      'Resend API key (re_…) sent as Authorization: Bearer. Needs permission to send emails from the sender identifier domain.',
    ),
})

const wabaCredentialsSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
      MAX_CREDENTIALS_BYTES,
    `Credentials must not exceed ${MAX_CREDENTIALS_BYTES} bytes`,
  )

const senderBaseShape = {
  name: z.string().trim().min(1).max(MAX_NAME_LENGTH),
  senderIdentifier: z
    .string()
    .trim()
    .min(1)
    .max(MAX_SENDER_IDENTIFIER_LENGTH)
    .describe('Phone number, email address or provider-specific identity.'),
  baseDelayMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_DELAY_MS)
    .default(3000)
    .describe('Minimum spacing between sends for this sender.'),
  jitterMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_DELAY_MS)
    .default(4000)
    .describe('Random extra spacing added on top of baseDelayMs.'),
  dailyCap: z
    .number()
    .int()
    .min(1)
    .max(MAX_DAILY_CAP)
    .default(100)
    .describe('Maximum sends per WIB day.'),
}

/** Body of `POST /v1/channels/senders`, discriminated by `providerType`. */
export const createSenderRequestSchema = z
  .discriminatedUnion('providerType', [
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('mock_wa'),
      credentials: mockWaCredentialsSchema.default({}),
    }),
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('fonnte'),
      credentials: fonnteCredentialsSchema,
    }),
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('email_webhook'),
      credentials: emailWebhookCredentialsSchema,
    }),
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('waha'),
      credentials: wahaCredentialsSchema,
    }),
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('resend'),
      credentials: resendCredentialsSchema,
    }),
    z.strictObject({
      ...senderBaseShape,
      providerType: z.literal('waba'),
      credentials: wabaCredentialsSchema.default({}),
    }),
  ])
  .openapi('Channels.CreateSenderRequest')

/** Safe, secret-free representation of a sender. */
export const senderSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    providerType: providerTypeSchema,
    senderIdentifier: z.string().min(1),
    baseDelayMs: z.number().int(),
    jitterMs: z.number().int(),
    dailyCap: z.number().int(),
    status: senderStatusSchema,
    createdAt: z.string(),
  })
  .openapi('Channels.Sender')

/** Query string of `GET /v1/channels/senders`. */
export const listSendersQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().trim().min(1).max(MAX_CURSOR_LENGTH).optional(),
  })
  .openapi('Channels.ListSendersQuery')

/** Body of the `200` response for `GET /v1/channels/senders`. */
export const listSendersResponseSchema = z
  .object({
    items: z.array(senderSchema),
    nextCursor: z.string().nullable(),
  })
  .openapi('Channels.ListSendersResponse')

/** One failover route as returned by the API. */
export const channelRouteSchema = z
  .object({
    id: z.string().min(1),
    purpose: channelPurposeSchema,
    priority: z.number().int().min(1),
    senderId: z.string().min(1),
    enabled: z.boolean(),
  })
  .openapi('Channels.ChannelRoute')

const channelRouteInputSchema = z.strictObject({
  senderId: z.string().trim().min(1).max(MAX_ID_LENGTH),
  enabled: z.boolean().default(true),
})

/**
 * Body of `PUT /v1/channels/routes`.
 *
 * Array order is the failover order: index 0 becomes priority 1. A sender may
 * appear at most once per purpose; duplicates are rejected with `422` both
 * here and in the service (defence in depth).
 */
export const replaceRoutesRequestSchema = z
  .strictObject({
    purpose: channelPurposeSchema,
    routes: z.array(channelRouteInputSchema).max(MAX_ROUTES),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>()

    value.routes.forEach((route, index) => {
      if (seen.has(route.senderId)) {
        ctx.addIssue({
          code: 'custom',
          message: 'senderId must be unique within a routes payload',
          path: ['routes', index, 'senderId'],
        })
        return
      }

      seen.add(route.senderId)
    })
  })
  .openapi('Channels.ReplaceRoutesRequest')

/** Body of the `200` response for `PUT /v1/channels/routes`. */
export const replaceRoutesResponseSchema = z
  .object({
    purpose: channelPurposeSchema,
    routes: z.array(channelRouteSchema),
  })
  .openapi('Channels.ReplaceRoutesResponse')

/** One field-level validation issue inside an RFC 9457 problem. */
export const problemFieldErrorSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })
  .openapi('Channels.ProblemFieldError')

/** RFC 9457 Problem Details body used by every channels error response. */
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
  .openapi('Channels.Problem')

export type SenderDto = z.infer<typeof senderSchema>
export type CreateSenderInput = z.infer<typeof createSenderRequestSchema>
export type ListSendersQuery = z.infer<typeof listSendersQuerySchema>
export type ListSendersResponseDto = z.infer<typeof listSendersResponseSchema>
export type ChannelRouteDto = z.infer<typeof channelRouteSchema>
export type ReplaceRoutesInput = z.infer<typeof replaceRoutesRequestSchema>
export type ReplaceRoutesResponseDto = z.infer<
  typeof replaceRoutesResponseSchema
>

/** Map a persistence record to its public, secret-free DTO. */
export function toSenderDto(record: SenderRecord): SenderDto {
  return {
    id: record.id,
    name: record.name,
    providerType: record.providerType,
    senderIdentifier: record.senderIdentifier,
    baseDelayMs: record.baseDelayMs,
    jitterMs: record.jitterMs,
    dailyCap: record.dailyCap,
    status: record.status,
    createdAt: record.createdAt,
  }
}

/** Map a cursor page to the list response body. */
export function toListSendersResponseDto(
  page: ListSendersPage,
): ListSendersResponseDto {
  return {
    items: page.items.map(toSenderDto),
    nextCursor: page.nextCursor,
  }
}

/** Map a route record to its public DTO. */
export function toChannelRouteDto(record: ChannelRouteRecord): ChannelRouteDto {
  return {
    id: record.id,
    purpose: record.purpose,
    priority: record.priority,
    senderId: record.senderId,
    enabled: record.enabled,
  }
}

/** Map the full replacement result to the response body. */
export function toReplaceRoutesResponseDto(
  purpose: ChannelPurpose,
  routes: readonly ChannelRouteRecord[],
): ReplaceRoutesResponseDto {
  return {
    purpose,
    routes: routes.map(toChannelRouteDto),
  }
}
