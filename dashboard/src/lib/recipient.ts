import { INDONESIAN_WA_PATTERN, normalizeIndonesianPhone } from './phone'

/**
 * Mirrors the email branch of `Dispatch.SendOtpRequest.to` /
 * `Dispatch.SendMessageRequest.to` (`anyOf[1].pattern`) in openapi.json.
 */
export const EMAIL_RECIPIENT_PATTERN =
  /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])$/

/** `anyOf[1].maxLength` of the same field. */
export const EMAIL_RECIPIENT_MAX = 254

/** Which sender family may deliver the recipient (matches the API guard). */
export type RecipientKind = 'whatsapp' | 'email'

export interface NormalizedRecipient {
  /** Value to send: `+628…`, or a trimmed + lowercased email address. */
  readonly value: string
  /** `null` when the value is neither a valid number nor a valid email. */
  readonly kind: RecipientKind | null
}

/**
 * Normalise the `to` field the same way the API does: anything containing
 * `@` is an email (trimmed + lowercased), everything else a phone number
 * (`08…`, `62…`, `8…`, spaces/dashes → `+628…`).
 */
export function normalizeRecipient(raw: string): NormalizedRecipient {
  const trimmed = raw.trim()

  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase()
    const valid = email.length <= EMAIL_RECIPIENT_MAX && EMAIL_RECIPIENT_PATTERN.test(email)
    return { value: email, kind: valid ? 'email' : null }
  }

  const phone = normalizeIndonesianPhone(trimmed)
  return { value: phone, kind: INDONESIAN_WA_PATTERN.test(phone) ? 'whatsapp' : null }
}
