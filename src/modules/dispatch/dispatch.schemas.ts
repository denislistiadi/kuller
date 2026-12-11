/**
 * Dispatch HTTP schemas, DTO types and explicit record -> DTO mappers.
 *
 * Public OpenAPI components are module-prefixed (`Dispatch.*`) so they can be
 * merged into the global document without collisions. Response DTOs are
 * deliberately secret-free: ciphertext, recipient hashes, raw phone numbers
 * and OTP codes never leave the service through an HTTP mapper.
 *
 * OTP request shape (PRD §5.1): `to` must be either an Indonesian E.164
 * WhatsApp number (`^\+628[1-9][0-9]{7,11}$`) or an email address (trimmed,
 * lowercased, at most 254 characters), `code` is 4–8 digits and `ttlSeconds`
 * is capped at 300. The notification body accepts `text` (the canonical field
 * used by provider adapters) and `message` as a compatible alias; exactly one
 * value is required.
 *
 * The recipient kind decides which senders may deliver it: WhatsApp numbers
 * only go to WhatsApp providers, email addresses only to email providers
 * (`email_webhook`, `resend`).
 */

import { z } from '@hono/zod-openapi'

import type {
  DeliveryAttemptRecord,
  MessageRecord,
} from './dispatch.repo'
import {
  DELIVERY_ATTEMPT_STATUSES,
  DISPATCH_PROVIDER_TYPES,
  DISPATCH_PURPOSES,
  MESSAGE_STATUSES,
} from './dispatch.tables'

/** PRD §4.3: Indonesian E.164 mobile number. */
export const INDONESIAN_WHATSAPP_NUMBER_PATTERN =
  /^\+628[1-9][0-9]{7,11}$/

/**
 * Pragmatic email address shape: a dot-atom local part limited to
 * `A-Z a-z 0-9 _ ' + -`, then at least two DNS labels with a letter-led TLD.
 * Mixed case is accepted here because the schema lowercases before checking;
 * the stored and delivered address is always lowercase. Keep in sync with
 * `EMAIL_RECIPIENT_PATTERN` in `dispatch.service.ts`.
 */
export const EMAIL_RECIPIENT_PATTERN =
  /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])$/

/** RFC 5321 path limit for a full address. */
export const MAX_EMAIL_RECIPIENT_LENGTH = 254

const MAX_IDEMPOTENCY_KEY_LENGTH = 256
const MAX_MESSAGE_ID_LENGTH = 128
const MAX_MESSAGE_TEXT_LENGTH = 4096
const MIN_OTP_CODE_LENGTH = 4
const MAX_OTP_CODE_LENGTH = 8
const MAX_OTP_TTL_SECONDS = 300
const DEFAULT_OTP_TTL_SECONDS = 300

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_IDEMPOTENCY_KEY_LENGTH)

/**
 * Required `Idempotency-Key` header for both send endpoints.
 *
 * Not a `strictObject`: header maps also contain unrelated transport headers
 * (`content-type`, `x-api-key`, `traceparent`, …) that must not be rejected.
 */
export const idempotencyKeyHeaderSchema = z
  .object({
    'idempotency-key': idempotencyKeySchema,
    /** W3C trace context, optional and never trusted without validation. */
    traceparent: z.string().optional(),
  })
  .openapi('Dispatch.IdempotencyKeyHeader')

const indonesianWhatsAppNumberSchema = z
  .string()
  .trim()
  .regex(
    INDONESIAN_WHATSAPP_NUMBER_PATTERN,
    'Recipient must be an Indonesian WhatsApp number in +628… E.164 format',
  )

const emailRecipientSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(MAX_EMAIL_RECIPIENT_LENGTH)
  .regex(EMAIL_RECIPIENT_PATTERN, 'Recipient must be a valid email address')
  .openapi({ format: 'email' })

const RECIPIENT_ERROR_MESSAGE = `Recipient must be an Indonesian WhatsApp number in +628… E.164 format or an email address of at most ${MAX_EMAIL_RECIPIENT_LENGTH} characters`

const RECIPIENT_DESCRIPTION = `Recipient: an Indonesian WhatsApp number in +628… E.164 format, or an email address (trimmed and lowercased, at most ${MAX_EMAIL_RECIPIENT_LENGTH} characters). WhatsApp numbers are delivered only through WhatsApp senders, email addresses only through email senders (email_webhook, resend).`

/** `to` of both send endpoints: WhatsApp number OR email address. */
const recipientSchema = z.union(
  [indonesianWhatsAppNumberSchema, emailRecipientSchema],
  { error: RECIPIENT_ERROR_MESSAGE },
)

const otpCodeSchema = z
  .string()
  .trim()
  .regex(
    new RegExp(`^[0-9]{${MIN_OTP_CODE_LENGTH},${MAX_OTP_CODE_LENGTH}}$`),
    `OTP code must contain ${MIN_OTP_CODE_LENGTH}–${MAX_OTP_CODE_LENGTH} digits`,
  )

const messageTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_MESSAGE_TEXT_LENGTH)

/** Body of `POST /v1/otp/send`. */
export const sendOtpRequestSchema = z
  .strictObject({
    to: recipientSchema.describe(RECIPIENT_DESCRIPTION),
    code: otpCodeSchema.describe(
      'One-time code delivered to the recipient. Never logged or returned.',
    ),
    ttlSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_OTP_TTL_SECONDS)
      .default(DEFAULT_OTP_TTL_SECONDS)
      .describe('Lifetime of the OTP in seconds (maximum 300).'),
  })
  .openapi('Dispatch.SendOtpRequest')

/** Body of `POST /v1/messages/send`. */
export const sendMessageRequestSchema = z
  .strictObject({
    to: recipientSchema.describe(RECIPIENT_DESCRIPTION),
    text: messageTextSchema
      .optional()
      .describe('Notification body. Provide exactly one of text/message.'),
    message: messageTextSchema
      .optional()
      .describe('Alias for text. Provide exactly one of text/message.'),
  })
  .superRefine((value, ctx) => {
    if (value.text === undefined && value.message === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'A notification text or message is required',
      })
      return
    }

    if (
      value.text !== undefined &&
      value.message !== undefined &&
      value.text !== value.message
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'text and message must match when both are provided',
      })
    }
  })
  .openapi('Dispatch.SendMessageRequest')

export const messagePurposeSchema = z
  .enum(DISPATCH_PURPOSES)
  .openapi('Dispatch.MessagePurpose')

export const messageStatusSchema = z
  .enum(MESSAGE_STATUSES)
  .openapi('Dispatch.MessageStatus')

export const dispatchProviderTypeSchema = z
  .enum(DISPATCH_PROVIDER_TYPES)
  .openapi('Dispatch.ProviderType')

const messageIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_MESSAGE_ID_LENGTH)

/** Path params of `GET /v1/messages/:id`. */
export const messageIdParamsSchema = z
  .object({
    id: messageIdSchema,
  })
  .openapi('Dispatch.MessageIdParams')

/** `202 Accepted` body shared by both send endpoints. */
export const messageAcceptedResponseSchema = z
  .object({
    id: messageIdSchema,
    status: messageStatusSchema,
    recipientMasked: z.string().min(1),
    createdAt: z.string().min(1),
  })
  .openapi('Dispatch.MessageAcceptedResponse')

/** One safe delivery attempt; never includes ciphertext or provider secrets. */
export const deliveryAttemptSchema = z
  .object({
    id: z.string().min(1),
    attemptNo: z.number().int().min(1),
    senderId: z.string().min(1),
    providerType: dispatchProviderTypeSchema,
    status: z
      .enum(DELIVERY_ATTEMPT_STATUSES)
      .openapi('Dispatch.DeliveryAttemptStatus'),
    latencyMs: z.number().int().min(0),
    errorSummary: z.string().nullable(),
    createdAt: z.string().min(1),
  })
  .openapi('Dispatch.DeliveryAttempt')

/** `200` body of `GET /v1/messages/:id`. */
export const messageStatusResponseSchema = z
  .object({
    id: messageIdSchema,
    purpose: messagePurposeSchema,
    status: messageStatusSchema,
    recipientMasked: z.string().min(1),
    providerMessageId: z.string().nullable(),
    costCredits: z.number().int().min(0),
    failureCode: z.string().nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    attempts: z.array(deliveryAttemptSchema),
  })
  .openapi('Dispatch.MessageStatusResponse')

/** One field-level validation issue inside an RFC 9457 problem. */
export const problemFieldErrorSchema = z
  .object({
    path: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })
  .openapi('Dispatch.ProblemFieldError')

/** RFC 9457 Problem Details body used by every dispatch error response. */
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
  .openapi('Dispatch.Problem')

export type SendOtpInput = z.infer<typeof sendOtpRequestSchema>
export type SendMessageInput = z.infer<typeof sendMessageRequestSchema>
export type MessagePurposeDto = z.infer<typeof messagePurposeSchema>
export type MessageStatusDto = z.infer<typeof messageStatusResponseSchema>
export type MessageAcceptedDto = z.infer<typeof messageAcceptedResponseSchema>
export type DeliveryAttemptDto = z.infer<typeof deliveryAttemptSchema>
export type MessageIdParams = z.infer<typeof messageIdParamsSchema>

/**
 * Map a just-created message to the `202` body.
 *
 * Only `id`, `status`, `recipientMasked` and `createdAt` are exposed. The
 * ignored fields (`recipientEnc`, `payloadEnc`, `recipientHash`) never exist on
 * `MessageRecord` in the first place, which makes the omission structural.
 */
export function toMessageAcceptedDto(
  record: MessageRecord,
): MessageAcceptedDto {
  return {
    id: record.id,
    status: record.status,
    recipientMasked: record.recipientMasked,
    createdAt: record.createdAt,
  }
}

/** Map one attempt to its PII-free public DTO. */
export function toDeliveryAttemptDto(
  record: DeliveryAttemptRecord,
): DeliveryAttemptDto {
  return {
    id: record.id,
    attemptNo: record.attemptNo,
    senderId: record.senderId,
    providerType: record.providerType,
    status: record.status,
    latencyMs: record.latencyMs,
    errorSummary: record.errorSummary,
    createdAt: record.createdAt,
  }
}

/** Map a stored message plus its attempts to the status response. */
export function toMessageStatusDto(
  record: MessageRecord,
  attempts: readonly DeliveryAttemptRecord[],
): MessageStatusDto {
  return {
    id: record.id,
    purpose: record.purpose,
    status: record.status,
    recipientMasked: record.recipientMasked,
    providerMessageId: record.providerMessageId,
    costCredits: record.costCredits,
    failureCode: record.failureCode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    attempts: attempts.map(toDeliveryAttemptDto),
  }
}
