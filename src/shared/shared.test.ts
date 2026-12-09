/// <reference types="@cloudflare/vitest-pool-workers" />

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  APP_ERROR_DETAILS,
  APP_ERROR_STATUS,
  AppError,
  isAppError,
  toProblemDetails,
} from './errors'
import {
  createLogger,
  maskPhone,
  redactLogFields,
  REDACTED_VALUE,
} from './log'
import {
  decryptAesGcm,
  encryptAesGcm,
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqualStr,
} from './crypto'
import { fetchWithTimeout, type FetchImplementation } from './http'

const AES_KEY_BASE64 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

function aesKey(fill: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)))
}

describe('errors', () => {
  it('maps every AppError code to the RFC 9457 status from the PRD', () => {
    expect(APP_ERROR_STATUS).toEqual({
      VALIDATION: 422,
      UNAUTHENTICATED: 401,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409,
      INSUFFICIENT_CREDITS: 402,
      NO_ACTIVE_CHANNEL: 422,
      INVALID_SIGNATURE: 401,
      RATE_LIMITED: 429,
      INTERNAL: 500,
    })
  })

  it('creates AppError instances with a derived status and safe default detail', () => {
    const error = new AppError('INSUFFICIENT_CREDITS')

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('AppError')
    expect(error.code).toBe('INSUFFICIENT_CREDITS')
    expect(error.status).toBe(402)
    expect(error.detail).toBe(APP_ERROR_DETAILS.INSUFFICIENT_CREDITS)
    expect(isAppError(error)).toBe(true)
    expect(isAppError(new Error('nope'))).toBe(false)
  })

  it('builds an RFC 9457 Problem Details body with field errors', () => {
    const error = new AppError('VALIDATION', 'Recipient is invalid', {
      errors: [{ path: 'to', message: 'Must be an Indonesian E.164 number' }],
    })

    expect(
      toProblemDetails(error, {
        requestId: 'req_123',
        instance: '/v1/otp/send',
      }),
    ).toEqual({
      type: 'https://kuller.dev/problems/validation',
      title: 'Validation Failed',
      status: 422,
      detail: 'Recipient is invalid',
      instance: '/v1/otp/send',
      code: 'VALIDATION',
      requestId: 'req_123',
      errors: [{ path: 'to', message: 'Must be an Indonesian E.164 number' }],
    })
  })

  it('never exposes internal details for 5xx responses', () => {
    const error = new AppError('INTERNAL', 'D1_ERROR: UNIQUE constraint failed: api_keys.key_hash')

    const problem = toProblemDetails(error, {
      requestId: 'req_500',
      instance: '/v1/messages',
    })

    expect(problem.status).toBe(500)
    expect(problem.detail).toBe(APP_ERROR_DETAILS.INTERNAL)
    expect(JSON.stringify(problem)).not.toContain('UNIQUE constraint')
  })
})

describe('log', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('masks Indonesian phone numbers for display', () => {
    expect(maskPhone('+628123456789')).toBe('+62812****789')
    expect(maskPhone('+62 812-3456-789')).toBe('+62812****789')
    expect(maskPhone('+62812')).toBe('+*****')
    expect(maskPhone('')).toBe('')
  })

  it('redacts sensitive keys recursively and case-insensitively', () => {
    const input = {
      authorization: 'Bearer secret-token',
      headers: {
        'X-Api-Key': 'klr_live_abc',
        Cookie: 'session=abc',
      },
      nested: {
        Otp: '123456',
        otp_code: '654321',
        profile: {
          Phone: '+628123456789',
          to: '+628123456789',
          password: 'hunter2',
          TOKEN: 'tok',
          secret: 'shh',
          code: '999999',
          safe: 'visible',
        },
      },
      list: [{ 'X-API-KEY': 'another-key' }, { safe: 'keep-me' }],
      apiKey: 'klr_live_xyz',
      credentials_enc: 'encrypted-blob',
      safe: 42,
    }

    const redacted = redactLogFields(input)

    expect(redacted).toMatchObject({
      authorization: REDACTED_VALUE,
      headers: {
        'X-Api-Key': REDACTED_VALUE,
        Cookie: REDACTED_VALUE,
      },
      nested: {
        Otp: REDACTED_VALUE,
        otp_code: REDACTED_VALUE,
        profile: {
          Phone: REDACTED_VALUE,
          to: REDACTED_VALUE,
          password: REDACTED_VALUE,
          TOKEN: REDACTED_VALUE,
          secret: REDACTED_VALUE,
          code: REDACTED_VALUE,
          safe: 'visible',
        },
      },
      apiKey: REDACTED_VALUE,
      credentials_enc: REDACTED_VALUE,
      safe: 42,
    })
    expect(redacted['list']).toEqual([
      { 'X-API-KEY': REDACTED_VALUE },
      { safe: 'keep-me' },
    ])
    // Redaction must not mutate the caller's object.
    expect(input.authorization).toBe('Bearer secret-token')
  })

  it('keeps diagnostic *_code fields and recipient_masked visible', () => {
    const redacted = redactLogFields({
      error_code: 'VALIDATION',
      failure_code: 'TIMEOUT',
      status_code: 429,
      recipient_masked: '+62812****789',
    })

    expect(redacted).toEqual({
      error_code: 'VALIDATION',
      failure_code: 'TIMEOUT',
      status_code: 429,
      recipient_masked: '+62812****789',
    })
  })

  it('redacts exact sensitive keys, OTP variants and sensitive Map entries', () => {
    const redacted = redactLogFields({
      code: '123456',
      otp: '123456',
      otp_code: '123456',
      verification_code: '123456',
      to: '+628123456789',
      phone: '+628123456789',
      recipient: '+628123456789',
      map: new Map([['otp', '123456']]),
    })

    expect(redacted).toMatchObject({
      code: REDACTED_VALUE,
      otp: REDACTED_VALUE,
      otp_code: REDACTED_VALUE,
      verification_code: REDACTED_VALUE,
      to: REDACTED_VALUE,
      phone: REDACTED_VALUE,
      recipient: REDACTED_VALUE,
    })
    expect(redacted['map']).toEqual([{ key: 'otp', value: REDACTED_VALUE }])
  })

  it('handles circular references, Error values and bigint without throwing', () => {
    const circular: Record<string, unknown> = { safe: 1 }
    circular['self'] = circular

    const redacted = redactLogFields({
      circular,
      error: new Error('boom'),
      big: 10n,
    })

    expect(redacted).toMatchObject({
      circular: { safe: 1, self: '[Circular]' },
      error: { name: 'Error', message: 'boom' },
      big: '10',
    })
  })

  it('emits a single flat JSON line with level, message and bound fields', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const log = createLogger({ request_id: 'req_1', phone: '+628123456789' })

    log.info('message.created', {
      tenant_id: 'ten_1',
      nested: { Authorization: 'Bearer abc' },
    })

    expect(infoSpy).toHaveBeenCalledTimes(1)
    const line = infoSpy.mock.calls[0]?.[0]
    expect(typeof line).toBe('string')

    const parsed = JSON.parse(String(line)) as Record<string, unknown>
    expect(parsed).toMatchObject({
      level: 'info',
      msg: 'message.created',
      request_id: 'req_1',
      tenant_id: 'ten_1',
      phone: REDACTED_VALUE,
      nested: { Authorization: REDACTED_VALUE },
    })
  })
})

describe('crypto', () => {
  it('computes SHA-256 hex digests', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('computes HMAC-SHA256 hex signatures', async () => {
    expect(
      await hmacSha256Hex('key', 'The quick brown fox jumps over the lazy dog'),
    ).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8')
  })

  it('compares strings in constant time and safely handles length differences', () => {
    expect(timingSafeEqualStr('same-value', 'same-value')).toBe(true)
    expect(timingSafeEqualStr('same-value', 'diff-value')).toBe(false)
    expect(timingSafeEqualStr('short', 'much-longer')).toBe(false)
    expect(timingSafeEqualStr('é', 'e')).toBe(false)
  })

  it('treats two empty strings as equal', () => {
    expect(timingSafeEqualStr('', '')).toBe(true)
  })

  it('encrypts and decrypts AES-256-GCM payloads', async () => {
    const plaintext = 'Kode OTP Anda: 123456 — jangan dibagikan.'

    const ciphertext = await encryptAesGcm(plaintext, AES_KEY_BASE64)
    expect(ciphertext.startsWith('v1.')).toBe(true)
    expect(ciphertext).not.toContain(plaintext)
    expect(await decryptAesGcm(ciphertext, AES_KEY_BASE64)).toBe(plaintext)
  })

  it('uses a fresh IV for every encryption', async () => {
    const first = await encryptAesGcm('same plaintext', AES_KEY_BASE64)
    const second = await encryptAesGcm('same plaintext', AES_KEY_BASE64)

    expect(first).not.toBe(second)
  })

  it('binds additional authenticated data', async () => {
    const ciphertext = await encryptAesGcm('secret', AES_KEY_BASE64, 'sender_1')

    expect(await decryptAesGcm(ciphertext, AES_KEY_BASE64, 'sender_1')).toBe('secret')
    await expect(decryptAesGcm(ciphertext, AES_KEY_BASE64, 'sender_2')).rejects.toThrow()
  })

  it('rejects tampered ciphertext and wrong keys', async () => {
    const ciphertext = await encryptAesGcm('secret', AES_KEY_BASE64)
    const [version, iv, encrypted] = ciphertext.split('.')
    if (version === undefined || iv === undefined || encrypted === undefined) {
      throw new Error('Unexpected ciphertext format')
    }

    const firstChar = encrypted.charAt(0)
    const tampered = `${version}.${iv}.${firstChar === 'A' ? 'B' : 'A'}${encrypted.slice(1)}`

    await expect(decryptAesGcm(tampered, AES_KEY_BASE64)).rejects.toThrow()
    await expect(decryptAesGcm(ciphertext, aesKey(1))).rejects.toThrow()
  })

  it('rejects malformed payloads and invalid key lengths', async () => {
    await expect(decryptAesGcm('not-a-payload', AES_KEY_BASE64)).rejects.toThrow(
      'Invalid encrypted payload',
    )
    await expect(
      encryptAesGcm('secret', btoa(String.fromCharCode(...new Uint8Array(16)))),
    ).rejects.toThrow('32-byte')
  })
})

describe('http', () => {
  it('propagates request id and traceparent while preserving init headers', async () => {
    let receivedInput: string | URL | Request | undefined
    let receivedInit: RequestInit | undefined

    const fakeFetch: FetchImplementation = async (input, init) => {
      receivedInput = input
      receivedInit = init

      return new Response(JSON.stringify({ id: 'msg_1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    }

    const response = await fetchWithTimeout(
      'https://provider.test/messages',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: '+628123456789' }),
      },
      1_000,
      {
        requestId: 'req_123',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
      fakeFetch,
    )

    const sentHeaders = new Headers(receivedInit?.headers)

    expect(receivedInput).toBe('https://provider.test/messages')
    expect(receivedInit?.method).toBe('POST')
    expect(receivedInit?.signal).toBeInstanceOf(AbortSignal)
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: 'msg_1' })
    expect(sentHeaders.get('content-type')).toBe('application/json')
    expect(sentHeaders.get('x-request-id')).toBe('req_123')
    expect(sentHeaders.get('traceparent')).toBe(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    )
  })

  it('rejects manual redirect responses and cancels the unread body', async () => {
    let canceled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('redirecting'))
      },
      cancel() {
        canceled = true
      },
    })
    const fakeFetch: FetchImplementation = async () =>
      new Response(body, {
        status: 302,
        headers: { location: 'https://elsewhere.test/' },
      })

    await expect(
      fetchWithTimeout(
        'https://provider.test/redirect',
        { method: 'POST', redirect: 'manual' },
        1_000,
        {},
        fakeFetch,
      ),
    ).rejects.toThrow('Unexpected redirect response')

    expect(canceled).toBe(true)
  })

  it('aborts requests that exceed the timeout', async () => {
    const fakeFetch: FetchImplementation = (_input, init) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) {
        return Promise.reject(new Error('fetchWithTimeout did not provide a signal'))
      }

      return new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }

    try {
      await fetchWithTimeout('https://provider.test/slow', {}, 20, {}, fakeFetch)
      expect.unreachable('fetchWithTimeout should have timed out')
    } catch (error) {
      expect(error).toBeInstanceOf(DOMException)
      expect((error as DOMException).name).toBe('TimeoutError')
    }
  })

  it('also honours a caller-provided abort signal', async () => {
    const controller = new AbortController()
    const fakeFetch: FetchImplementation = (_input, init) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) {
        return Promise.reject(new Error('fetchWithTimeout did not provide a signal'))
      }

      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }

    const pending = fetchWithTimeout(
      'https://provider.test/abort',
      { signal: controller.signal },
      5_000,
      {},
      fakeFetch,
    )
    controller.abort(new DOMException('stop', 'AbortError'))

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
