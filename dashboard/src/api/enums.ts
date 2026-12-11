/**
 * Runtime lists of contract enums. `allOf<T>()` makes `vue-tsc` fail when the
 * OpenAPI contract gains a value that is not listed here.
 */
import type {
  ChannelPurpose,
  DeliveryAttemptStatus,
  MessageStatus,
  ProviderType,
  SenderStatus,
} from './types'

function allOf<T extends string>() {
  return <const A extends readonly T[]>(
    values: A &
      ([Exclude<T, A[number]>] extends [never]
        ? unknown
        : { missingEnumValues: Exclude<T, A[number]> }),
  ): A => values
}

export const PROVIDER_TYPES = allOf<ProviderType>()([
  'mock_wa',
  'fonnte',
  'waha',
  'email_webhook',
  'resend',
  'waba',
])

export const PROVIDER_LABELS: Readonly<Record<ProviderType, string>> = {
  mock_wa: 'Mock WhatsApp',
  fonnte: 'Fonnte',
  waha: 'WAHA',
  email_webhook: 'Email Webhook',
  resend: 'Resend',
  waba: 'WhatsApp Business API',
}

export const CHANNEL_PURPOSES = allOf<ChannelPurpose>()(['otp', 'notification'])

export const PURPOSE_LABELS: Readonly<Record<ChannelPurpose, string>> = {
  otp: 'OTP',
  notification: 'Notifikasi',
}

export const SENDER_STATUSES = allOf<SenderStatus>()([
  'active',
  'cooling_down',
  'disabled',
])

export const MESSAGE_STATUSES = allOf<MessageStatus>()([
  'QUEUED',
  'PROCESSING',
  'SENT',
  'DELIVERED',
  'FAILED',
])

/** Statuses after which polling stops. `PROCESSING` is still in flight. */
export const TERMINAL_MESSAGE_STATUSES: ReadonlySet<MessageStatus> = new Set<MessageStatus>([
  'SENT',
  'DELIVERED',
  'FAILED',
])

export const ATTEMPT_STATUSES = allOf<DeliveryAttemptStatus>()([
  'SUCCESS',
  'RETRY_PACED',
  'FAILED_PROVIDER',
  'TIMEOUT',
])
