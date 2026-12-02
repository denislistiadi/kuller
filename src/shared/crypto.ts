/**
 * Web Crypto helpers. Pure Web Standards only: no Node APIs, no Buffer.
 */

export type BinaryInput = string | ArrayBuffer | ArrayBufferView

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const AES_GCM_ALGORITHM = 'AES-GCM'
const AES_KEY_BYTES = 32
const AES_GCM_IV_BYTES = 12
const ENCRYPTED_PAYLOAD_VERSION = 'v1'

function toBytes(input: BinaryInput): Uint8Array {
  if (typeof input === 'string') return textEncoder.encode(input)
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  // Exhaustiveness guard for callers compiled without strict narrowing.
  throw new TypeError('Unsupported binary input')
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** SHA-256 digest as lowercase hex. */
export async function sha256Hex(input: BinaryInput): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toBytes(input))
  return bytesToHex(new Uint8Array(digest))
}

/** HMAC-SHA256 signature as lowercase hex. */
export async function hmacSha256Hex(
  secret: BinaryInput,
  message: BinaryInput,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toBytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )

  const signature = await crypto.subtle.sign('HMAC', key, toBytes(message))
  return bytesToHex(new Uint8Array(signature))
}

/**
 * Constant-time comparison of two UTF-8 strings.
 *
 * `crypto.subtle.timingSafeEqual` throws when buffer lengths differ, so the
 * length check must happen first. Length itself is not treated as secret.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const aBytes = textEncoder.encode(a)
  const bBytes = textEncoder.encode(b)

  if (aBytes.byteLength !== bBytes.byteLength) return false
  // `crypto.subtle.timingSafeEqual` throws on zero-length buffers, while two
  // empty strings are trivially equal.
  if (aBytes.byteLength === 0) return true
  return crypto.subtle.timingSafeEqual(aBytes, bBytes)
}

async function importAesGcmKey(keyBase64: string): Promise<CryptoKey> {
  const keyBytes = base64ToBytes(keyBase64)
  if (keyBytes.byteLength !== AES_KEY_BYTES) {
    throw new Error('Invalid AES-256-GCM key: expected a Base64-encoded 32-byte key')
  }

  return crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: AES_GCM_ALGORITHM },
    false,
    ['encrypt', 'decrypt'],
  )
}

function aesGcmParams(
  iv: Uint8Array,
  aad: string | undefined,
): SubtleCryptoEncryptAlgorithm {
  if (aad === undefined) {
    return { name: AES_GCM_ALGORITHM, iv }
  }
  return { name: AES_GCM_ALGORITHM, iv, additionalData: textEncoder.encode(aad) }
}

/**
 * AES-256-GCM encryption with a fresh 96-bit IV.
 *
 * Output format: `v1.<base64(iv)>.<base64(ciphertext + auth tag)>`.
 * `aad` is optional additional authenticated data (not encrypted, but bound).
 */
export async function encryptAesGcm(
  plaintext: string,
  keyBase64: string,
  aad?: string,
): Promise<string> {
  const key = await importAesGcmKey(keyBase64)
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const ciphertext = await crypto.subtle.encrypt(
    aesGcmParams(iv, aad),
    key,
    textEncoder.encode(plaintext),
  )

  return [
    ENCRYPTED_PAYLOAD_VERSION,
    bytesToBase64(iv),
    bytesToBase64(new Uint8Array(ciphertext)),
  ].join('.')
}

/** Decrypt a payload produced by {@link encryptAesGcm}. */
export async function decryptAesGcm(
  payload: string,
  keyBase64: string,
  aad?: string,
): Promise<string> {
  const parts = payload.split('.')
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload')
  }

  const [version, ivBase64, ciphertextBase64] = parts
  if (
    version !== ENCRYPTED_PAYLOAD_VERSION ||
    ivBase64 === undefined ||
    ivBase64.length === 0 ||
    ciphertextBase64 === undefined ||
    ciphertextBase64.length === 0
  ) {
    throw new Error('Invalid encrypted payload')
  }

  const iv = base64ToBytes(ivBase64)
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error('Invalid encrypted payload IV')
  }

  const key = await importAesGcmKey(keyBase64)
  const plaintext = await crypto.subtle.decrypt(
    aesGcmParams(iv, aad),
    key,
    base64ToBytes(ciphertextBase64),
  )

  return textDecoder.decode(plaintext)
}
