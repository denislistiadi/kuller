/** RFC 4122 v4 UUID; falls back to `getRandomValues` outside secure contexts. */
export function randomUuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()

  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
    .slice(6, 8)
    .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
}

/** Fresh `Idempotency-Key` for one dispatch request. */
export function newIdempotencyKey(): string {
  return `dash-${randomUuid()}`
}

/** Uniform random numeric OTP (rejection sampling, no modulo bias). */
export function randomOtp(length = 6): string {
  const digits: number[] = []
  while (digits.length < length) {
    const [byte = 255] = crypto.getRandomValues(new Uint8Array(1))
    if (byte < 250) digits.push(byte % 10)
  }
  return digits.join('')
}
