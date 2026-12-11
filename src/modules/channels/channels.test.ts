/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Channels module test suite.
 *
 * Part A: provider adapters with an injected `fetchImpl` (zero real network).
 * Part B: `ChannelsService` with an in-memory repo and a capturing logger.
 * Part C: HTTP + real local D1 through `@cloudflare/vitest-pool-workers`.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMiddleware } from 'hono/factory'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppEnv } from '../../env'
import { authenticate } from '../../middleware/authenticate'
import { requestContext } from '../../middleware/request-context'
import type { Permission, Principal } from '../../shared/authz'
import { decryptAesGcm, encryptAesGcm, sha256Hex } from '../../shared/crypto'
import {
  AppError,
  isAppError,
  PROBLEM_CONTENT_TYPE,
  toProblemDetails,
} from '../../shared/errors'
import type { FetchImplementation } from '../../shared/http'
import type { LogFields, Logger, LogLevel } from '../../shared/log'
import { createRouter } from '../../shared/router'
import { D1DispatchRepo, DispatchService, type QueuePublisher } from '../dispatch'
import { D1IdentityRepo, IdentityService } from '../identity'
import { D1LedgerRepo, LedgerService } from '../ledger'
import { D1WebhooksRepo, WebhooksService } from '../webhooks'
import { EmailWebhookAdapter } from './adapters/email-webhook.adapter'
import { FonnteAdapter } from './adapters/fonnte.adapter'
import { MockWaAdapter } from './adapters/mock-wa.adapter'
import { createProviderAdapter } from './adapters/registry'
import {
  RESEND_NOTIFICATION_SUBJECT,
  RESEND_OTP_SUBJECT,
  RESEND_SEND_EMAIL_URL,
  RESEND_USER_AGENT,
  ResendAdapter,
  resendSubjectFor,
} from './adapters/resend.adapter'
import {
  parsePublicHttpsBaseUrl,
  providerDeliveryChannel,
} from './adapters/types'
import { toWahaChatId, WahaAdapter } from './adapters/waha.adapter'
import type {
  ProviderFailureReason,
  ProviderMessageRequest,
  ProviderType,
} from './adapters/types'
import type {
  ActiveChannelRoute,
  ChannelPurpose,
  ChannelRouteRecord,
  ChannelsRepo,
  CreateSenderRecordInput,
  ListSendersInput,
  ListSendersPage,
  ReplaceRouteItemInput,
  SenderRecord,
  SenderStatus,
} from './channels.repo'
import { D1ChannelsRepo } from './channels.repo'
import { channelsRoutes } from './channels.routes'
import type { CreateSenderInput } from './channels.schemas'
import { ChannelsService } from './channels.service'

const AES_KEY_BASE64 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const TRACEPARENT =
  '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

function senderAad(tenantId: string, senderId: string): string {
  return `channels:sender:${tenantId}:${senderId}`
}

function providerRequest(
  overrides: Partial<ProviderMessageRequest> = {},
): ProviderMessageRequest {
  return {
    to: '+628123456789',
    text: 'Your OTP is 123456',
    sender: '+628111111111',
    credentials: { token: 'raw-fonnte-token' },
    requestId: 'req-test-123',
    traceparent: TRACEPARENT,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface CapturedLog {
  readonly level: LogLevel
  readonly msg: string
  readonly fields: LogFields
}

function createFakeLogger(): { logger: Logger; entries: CapturedLog[] } {
  const entries: CapturedLog[] = []

  const build = (bound: LogFields): Logger => {
    const write =
      (level: LogLevel) =>
      (msg: string, fields?: LogFields): void => {
        entries.push({ level, msg, fields: { ...bound, ...fields } })
      }

    return {
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
      child: (fields) => build({ ...bound, ...fields }),
    }
  }

  return { logger: build({}), entries }
}

interface FetchCall {
  readonly input: string | URL | Request
  readonly init: RequestInit | undefined
}

interface FetchHarness {
  readonly fetchImpl: FetchImplementation
  readonly calls: FetchCall[]
}

function createFetchHarness(
  responder: (call: FetchCall) => Response | Promise<Response>,
): FetchHarness {
  const calls: FetchCall[] = []

  const fetchImpl: FetchImplementation = async (input, init) => {
    const call: FetchCall = { input, init }
    calls.push(call)
    return responder(call)
  }

  return { fetchImpl, calls }
}

function getHeader(call: FetchCall, name: string): string | null {
  return new Headers(call.init?.headers).get(name)
}

function getBodyText(call: FetchCall): string {
  const body = call.init?.body
  if (typeof body !== 'string') {
    throw new Error('Expected the outbound request body to be a string')
  }
  return body
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object')
  }
  return parsed as Record<string, unknown>
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface TrackedResponse {
  readonly response: Response
  readonly canceled: () => boolean
}

/**
 * A response backed by an open stream with a spyable `cancel` hook. The stream
 * is intentionally left open so cancelling it really invokes the source hook.
 */
function openStreamResponse(status: number, body: string): TrackedResponse {
  let wasCanceled = false
  const encoded = new TextEncoder().encode(body)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded)
    },
    cancel() {
      wasCanceled = true
    },
  })

  return {
    response: new Response(stream, { status }),
    canceled: () => wasCanceled,
  }
}

/** Like {@link openStreamResponse}, but closes so a bounded read can finish. */
function closedStreamResponse(status: number, body: string): TrackedResponse {
  let wasCanceled = false
  const encoded = new TextEncoder().encode(body)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded)
      controller.close()
    },
    cancel() {
      wasCanceled = true
    },
  })

  return {
    response: new Response(stream, { status }),
    canceled: () => wasCanceled,
  }
}

function firstCall(harness: FetchHarness): FetchCall {
  const call = harness.calls[0]
  if (call === undefined) throw new Error('Expected fetchImpl to be called')
  return call
}

function captureSyncError(action: () => void): unknown {
  try {
    action()
  } catch (error) {
    return error
  }
  throw new Error('Expected the action to throw')
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('Expected the promise to reject')
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Part A: provider adapters
// ---------------------------------------------------------------------------

describe('MockWaAdapter (unit)', () => {
  const adapter = new MockWaAdapter()

  it('fails with retryable SIMULATED_FAILURE for a recipient ending in 0000', async () => {
    const result = await adapter.send(providerRequest({ to: '+628120000' }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'SIMULATED_FAILURE',
      retryable: true,
    })
    expect(result).not.toHaveProperty('providerStatus')
  })

  it('fails with retryable RATE_LIMITED (429) for a recipient ending in 0001', async () => {
    const result = await adapter.send(providerRequest({ to: '+628120001' }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'RATE_LIMITED',
      retryable: true,
      providerStatus: 429,
    })
  })

  it('fails with retryable TIMEOUT for a recipient ending in 0002', async () => {
    const result = await adapter.send(providerRequest({ to: '+628120002' }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
  })

  it('succeeds when 0000 appears in the middle, proving the suffix check', async () => {
    const result = await adapter.send(providerRequest({ to: '+628120000123' }))

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful mock send')
    expect(result.providerMessageId).toMatch(/^mock_/)
  })

  it('honours credentials.simulate over the recipient suffix', async () => {
    const success = await adapter.send(
      providerRequest({
        to: '+628120000',
        credentials: { simulate: 'success' },
      }),
    )
    expect(success).toMatchObject({ ok: true })

    const rateLimited = await adapter.send(
      providerRequest({
        to: '+628123456789',
        credentials: { simulate: 'rate_limit' },
      }),
    )
    expect(rateLimited).toMatchObject({
      ok: false,
      reason: 'RATE_LIMITED',
      retryable: true,
      providerStatus: 429,
    })

    const timedOut = await adapter.send(
      providerRequest({
        to: '+628123456789',
        credentials: { simulate: 'timeout' },
      }),
    )
    expect(timedOut).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
  })

  it('rejects malformed credentials as non-retryable INVALID_CREDENTIALS', async () => {
    const nonObject = await adapter.send(
      providerRequest({ credentials: 'not-an-object' }),
    )
    expect(nonObject).toMatchObject({
      ok: false,
      reason: 'INVALID_CREDENTIALS',
      retryable: false,
    })

    const badMode = await adapter.send(
      providerRequest({ credentials: { simulate: 'explode' } }),
    )
    expect(badMode).toMatchObject({
      ok: false,
      reason: 'INVALID_CREDENTIALS',
      retryable: false,
    })
  })

  it('returns retryable TIMEOUT when the caller signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const result = await adapter.send(
      providerRequest({ to: '+628123456789' }),
      controller.signal,
    )

    expect(result).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
  })

  it('rejects a blank recipient or message before simulating', async () => {
    const missingRecipient = await adapter.send(
      providerRequest({ to: '   ', credentials: { simulate: 'success' } }),
    )
    expect(missingRecipient).toMatchObject({
      ok: false,
      reason: 'MISSING_RECIPIENT',
      retryable: false,
    })

    const missingMessage = await adapter.send(
      providerRequest({ text: '\n\t', credentials: { simulate: 'success' } }),
    )
    expect(missingMessage).toMatchObject({
      ok: false,
      reason: 'MISSING_MESSAGE',
      retryable: false,
    })
  })

  it('supports the explicit failure simulation and omitted credentials', async () => {
    const simulated = await adapter.send(
      providerRequest({ credentials: { simulate: 'failure' } }),
    )
    expect(simulated).toMatchObject({
      ok: false,
      reason: 'SIMULATED_FAILURE',
      retryable: true,
    })

    const omitted = await adapter.send(
      providerRequest({ credentials: undefined }),
    )
    expect(omitted).toMatchObject({ ok: true })
  })

  it('derives the suffix from digits only, ignoring separators', async () => {
    const result = await adapter.send(
      providerRequest({ to: '+62 812-3456-0001' }),
    )
    expect(result).toMatchObject({
      ok: false,
      reason: 'RATE_LIMITED',
      retryable: true,
      providerStatus: 429,
    })
  })
})

describe('FonnteAdapter (unit)', () => {
  const endpoint = 'https://api.example.com/send'

  it('sends the raw token, form body, request id and traceparent', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({ status: true, id: ['123456'] }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(
      providerRequest({
        to: '+628123456789',
        text: 'Hello from Fonnte',
        credentials: { token: 'raw-token-no-bearer' },
        requestId: 'req-abc',
      }),
    )

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: '123456',
    })

    const call = firstCall(harness)
    const headers = new Headers(call.init?.headers)
    expect(headers.get('authorization')).toBe('raw-token-no-bearer')
    expect(headers.get('authorization')?.startsWith('Bearer ')).toBe(false)
    expect(headers.get('x-request-id')).toBe('req-abc')
    expect(headers.get('traceparent')).toBe(TRACEPARENT)
    expect(headers.get('content-type')).toContain(
      'application/x-www-form-urlencoded',
    )

    const form = new URLSearchParams(getBodyText(call))
    expect(form.get('target')).toBe('+628123456789')
    expect(form.get('message')).toBe('Hello from Fonnte')
  })

  it('treats a 2xx { status: false } body as non-retryable PROVIDER_REJECTED', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({ status: false, reason: 'device offline' }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: false,
      reason: 'PROVIDER_REJECTED',
      retryable: false,
      providerStatus: 200,
    })
  })

  it('treats a 2xx non-JSON body as retryable INVALID_RESPONSE', async () => {
    const harness = createFetchHarness(
      () => new Response('<html>gateway</html>', { status: 200 }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
      retryable: true,
      providerStatus: 200,
    })
  })

  it('cancels the stream and returns INVALID_RESPONSE for a body over 65,536 bytes', async () => {
    const tracked = openStreamResponse(200, 'x'.repeat(65_537))
    const harness = createFetchHarness(() => tracked.response)
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
      retryable: true,
      providerStatus: 200,
    })
    expect(tracked.canceled()).toBe(true)
  })

  it('accepts a body of exactly 65,536 bytes without cancelling the stream', async () => {
    const prefix = '{"status":true,"id":"ok","padding":"'
    const suffix = '"}'
    const body = `${prefix}${'x'.repeat(65_536 - prefix.length - suffix.length)}${suffix}`
    expect(body.length).toBe(65_536)

    const tracked = closedStreamResponse(200, body)
    const harness = createFetchHarness(() => tracked.response)
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: 'ok',
    })
    expect(tracked.canceled()).toBe(false)
  })

  it('classifies HTTP failures and cancels every non-ok response body', async () => {
    const cases: ReadonlyArray<{
      readonly status: number
      readonly reason: ProviderFailureReason
      readonly retryable: boolean
    }> = [
      { status: 429, reason: 'RATE_LIMITED', retryable: true },
      { status: 500, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 408, reason: 'TIMEOUT', retryable: true },
      { status: 401, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 403, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 400, reason: 'PROVIDER_REJECTED', retryable: false },
    ]

    let current: TrackedResponse | null = null
    const harness = createFetchHarness(() => {
      if (current === null) throw new Error('No tracked response configured')
      return current.response
    })
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    for (const testCase of cases) {
      const tracked = openStreamResponse(testCase.status, 'provider error')
      current = tracked

      const result = await adapter.send(providerRequest())

      expect(result).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: testCase.retryable,
        providerStatus: testCase.status,
      })
      expect(tracked.canceled()).toBe(true)
    }
  })

  it.each([
    'http://example.com/send',
    'https://localhost/send',
    'https://127.0.0.1/send',
    'https://169.254.169.254/latest',
    'https://10.0.0.1/send',
    'https://172.16.0.1/send',
    'https://192.168.1.1/send',
    'https://[::1]/send',
    'https://[fe80::1]/send',
    'https://[::ffff:127.0.0.1]/send',
    'https://user:password@example.com/send',
    'not-a-url',
    // Residual ranges/suffixes from the SSRF review.
    'https://192.0.0.192/send',
    'https://198.18.0.1/send',
    'https://224.0.0.1/send',
    'https://[::127.0.0.1]/send',
    'https://[64:ff9b::1]/send',
    'https://[ff02::1]/send',
    'https://service.home.arpa/send',
  ])('fails fast for a non-public HTTPS endpoint without leaking it: %s', (badEndpoint) => {
    const error = captureSyncError(() => {
      new FonnteAdapter({ endpoint: badEndpoint })
    })

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('Expected an Error')
    expect(error.message).not.toContain(badEndpoint)
    expect(error.message).not.toContain('127.0.0.1')
    expect(error.message).not.toContain('169.254.169.254')
    expect(error.message).toContain('public HTTPS')
  })

  it('accepts a public HTTPS endpoint override', () => {
    expect(
      () => new FonnteAdapter({ endpoint: 'https://api.example.com/send' }),
    ).not.toThrow()
  })

  it('rejects a blank recipient or message without calling fetch', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({ status: true, id: ['never'] }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const missingRecipient = await adapter.send(providerRequest({ to: ' ' }))
    expect(missingRecipient).toMatchObject({
      ok: false,
      reason: 'MISSING_RECIPIENT',
      retryable: false,
    })

    const missingMessage = await adapter.send(providerRequest({ text: '  ' }))
    expect(missingMessage).toMatchObject({
      ok: false,
      reason: 'MISSING_MESSAGE',
      retryable: false,
    })

    expect(harness.calls).toHaveLength(0)
  })

  it('classifies thrown fetch failures as retryable without leaking the error', async () => {
    const cases: ReadonlyArray<{
      readonly label: string
      readonly error: unknown
      readonly reason: ProviderFailureReason
    }> = [
      {
        label: 'AbortError',
        error: new DOMException('The operation was aborted', 'AbortError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'TimeoutError',
        error: new DOMException('The operation timed out', 'TimeoutError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'network TypeError',
        error: new TypeError('internal host unreachable'),
        reason: 'NETWORK_ERROR',
      },
    ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => {
        throw testCase.error
      })
      const adapter = new FonnteAdapter({
        endpoint,
        fetchImpl: harness.fetchImpl,
      })

      const result = await adapter.send(
        providerRequest({ credentials: { token: 'secret-token' } }),
      )

      expect(result, testCase.label).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: true,
      })
      expect(JSON.stringify(result), testCase.label).not.toContain(
        'internal host unreachable',
      )
    }
  })

  it('treats a 2xx JSON array as INVALID_RESPONSE', async () => {
    const harness = createFetchHarness(() => jsonResponse(['not', 'an', 'object']))
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: false,
      reason: 'INVALID_RESPONSE',
      retryable: true,
      providerStatus: 200,
    })
  })

  it('falls back to a fonnte_ id when a 2xx object has no usable id', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({ status: true, detail: 'accepted' }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful Fonnte send')
    expect(result.providerMessageId).toMatch(/^fonnte_/)
  })

  it('extracts numeric and nested provider ids', async () => {
    const numeric = createFetchHarness(() =>
      jsonResponse({ status: true, messageId: 98765 }),
    )
    const nested = createFetchHarness(() =>
      jsonResponse({ status: true, data: { id: 'nested-id' } }),
    )

    const numericResult = await new FonnteAdapter({
      endpoint,
      fetchImpl: numeric.fetchImpl,
    }).send(providerRequest())
    expect(numericResult).toMatchObject({
      ok: true,
      providerMessageId: '98765',
    })

    const nestedResult = await new FonnteAdapter({
      endpoint,
      fetchImpl: nested.fetchImpl,
    }).send(providerRequest())
    expect(nestedResult).toMatchObject({
      ok: true,
      providerMessageId: 'nested-id',
    })
  })

  it('rejects non-ASCII or whitespace tokens without throwing or leaking data', async () => {
    const tokens = ['token with space', 'tökén', 'token\n', '', 'token\ttab']
    const to = '+628123456789'
    const text = 'super secret message body'

    for (const token of tokens) {
      const harness = createFetchHarness(() =>
        jsonResponse({ status: true, id: ['never'] }),
      )
      const adapter = new FonnteAdapter({
        endpoint,
        fetchImpl: harness.fetchImpl,
      })

      const promise = adapter.send(
        providerRequest({ to, text, credentials: { token } }),
      )
      expect(promise).toBeInstanceOf(Promise)

      const result = await promise
      expect(result).toMatchObject({
        ok: false,
        reason: 'INVALID_CREDENTIALS',
        retryable: false,
      })
      expect(harness.calls).toHaveLength(0)

      const serialized = JSON.stringify(result)
      if (token.length > 0) expect(serialized).not.toContain(token)
      expect(serialized).not.toContain(to)
      expect(serialized).not.toContain(text)
    }
  })

  it('never copies token, recipient, message or provider body into a failure result', async () => {
    const harness = createFetchHarness(
      () => new Response('raw provider body with secrets', { status: 400 }),
    )
    const adapter = new FonnteAdapter({
      endpoint,
      fetchImpl: harness.fetchImpl,
    })

    const result = await adapter.send(
      providerRequest({
        to: '+628199999999',
        text: 'message-that-must-not-leak',
        credentials: { token: 'token-that-must-not-leak' },
      }),
    )

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('token-that-must-not-leak')
    expect(serialized).not.toContain('+628199999999')
    expect(serialized).not.toContain('message-that-must-not-leak')
    expect(serialized).not.toContain('raw provider body')
  })
})

describe('EmailWebhookAdapter (unit)', () => {
  it.each([
    'http://example.com',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest',
    'https://10.0.0.1/hook',
    'https://172.16.0.1/hook',
    'https://192.168.1.1/hook',
    'https://[::1]/hook',
    'https://[fe80::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    // Residual ranges/suffixes from the SSRF review.
    'https://192.0.0.192/hook',
    'https://198.18.0.1/hook',
    'https://224.0.0.1/hook',
    'https://[::127.0.0.1]/hook',
    'https://[64:ff9b::1]/hook',
    'https://[ff02::1]/hook',
    'https://service.home.arpa/hook',
  ])('rejects an SSRF webhook URL without calling fetch: %s', async (url) => {
    const harness = createFetchHarness(() =>
      jsonResponse({ id: 'should-never-happen' }),
    )
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url },
      }),
    )

    expect(result).toMatchObject({
      ok: false,
      reason: 'INVALID_CREDENTIALS',
      retryable: false,
    })
    expect(harness.calls).toHaveLength(0)
  })

  it('sends Idempotency-Key only when request.idempotencyKey is set', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'email-1' }))
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const base = providerRequest({
      to: 'user@example.com',
      sender: 'sender@example.com',
      credentials: {
        url: 'https://hooks.example.com/email',
        bearerToken: 'bearer-secret',
      },
    })

    await adapter.send({ ...base, requestId: 'req-only' })
    await adapter.send({
      ...base,
      requestId: 'req-with-idempotency',
      idempotencyKey: 'idem-123',
    })

    const requestIdOnly = harness.calls[0]
    const withIdempotency = harness.calls[1]
    if (requestIdOnly === undefined || withIdempotency === undefined) {
      throw new Error('Expected two fetch calls')
    }

    expect(getHeader(requestIdOnly, 'idempotency-key')).toBeNull()
    expect(parseJsonRecord(getBodyText(requestIdOnly))['requestId']).toBe(
      'req-only',
    )

    expect(getHeader(withIdempotency, 'idempotency-key')).toBe('idem-123')
    expect(parseJsonRecord(getBodyText(withIdempotency))['requestId']).toBe(
      'req-with-idempotency',
    )
  })

  it('treats an empty 204 as success with an email_ fallback id', async () => {
    const harness = createFetchHarness(
      () => new Response(null, { status: 204 }),
    )
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful email send')
    expect(result.providerMessageId).toMatch(/^email_/)
  })

  it('treats a 2xx non-JSON body as success with an email_ fallback id', async () => {
    const harness = createFetchHarness(
      () => new Response('accepted by receiver', { status: 200 }),
    )
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful email send')
    expect(result.providerMessageId).toMatch(/^email_/)
  })

  it('treats a 2xx oversize body as success and cancels the stream', async () => {
    const tracked = openStreamResponse(200, 'x'.repeat(65_537))
    const harness = createFetchHarness(() => tracked.response)
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful email send')
    expect(result.providerMessageId).toMatch(/^email_/)
    expect(tracked.canceled()).toBe(true)
  })

  it('classifies non-ok responses and cancels their bodies', async () => {
    const cases: ReadonlyArray<{
      readonly status: number
      readonly reason: ProviderFailureReason
      readonly retryable: boolean
    }> = [
      { status: 500, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 429, reason: 'RATE_LIMITED', retryable: true },
      { status: 400, reason: 'PROVIDER_REJECTED', retryable: false },
    ]

    let current: TrackedResponse | null = null
    const harness = createFetchHarness(() => {
      if (current === null) throw new Error('No tracked response configured')
      return current.response
    })
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    for (const testCase of cases) {
      const tracked = openStreamResponse(testCase.status, 'receiver error')
      current = tracked

      const result = await adapter.send(
        providerRequest({
          to: 'user@example.com',
          sender: 'sender@example.com',
          credentials: { url: 'https://hooks.example.com/email' },
        }),
      )

      expect(result).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: testCase.retryable,
        providerStatus: testCase.status,
      })
      expect(tracked.canceled()).toBe(true)
    }
  })

  it('rejects a missing sender without calling fetch', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: '  ',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({
      ok: false,
      reason: 'MISSING_SENDER',
      retryable: false,
    })
    expect(harness.calls).toHaveLength(0)
  })

  it('omits Authorization when no bearer token is configured', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'email-2' }))
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({ ok: true })
    expect(getHeader(firstCall(harness), 'authorization')).toBeNull()
  })

  it('rejects an unsafe bearer token without calling fetch', async () => {
    const tokens = ['bearer with space', 'béarer', 'bearer\n']

    for (const bearerToken of tokens) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

      const result = await adapter.send(
        providerRequest({
          to: 'user@example.com',
          sender: 'sender@example.com',
          credentials: {
            url: 'https://hooks.example.com/email',
            bearerToken,
          },
        }),
      )

      expect(result).toMatchObject({
        ok: false,
        reason: 'INVALID_CREDENTIALS',
        retryable: false,
      })
      expect(harness.calls).toHaveLength(0)
    }
  })

  it('drops an unsafe idempotency key but still sends the message', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'email-3' }))
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
        idempotencyKey: 'key with space',
      }),
    )

    expect(result).toMatchObject({ ok: true })
    const call = firstCall(harness)
    expect(getHeader(call, 'idempotency-key')).toBeNull()

    const payload = parseJsonRecord(getBodyText(call))
    expect(payload).toMatchObject({
      to: 'user@example.com',
      from: 'sender@example.com',
      message: 'Your OTP is 123456',
      requestId: 'req-test-123',
    })
  })

  it('uses a nested data.id from a 2xx JSON body', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({ data: { id: 'nested-email-id' } }),
    )
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: 'nested-email-id',
    })
  })

  it('classifies an aborted fetch as retryable TIMEOUT', async () => {
    const harness = createFetchHarness(() => {
      throw new DOMException('The operation was aborted', 'AbortError')
    })
    const adapter = new EmailWebhookAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      providerRequest({
        to: 'user@example.com',
        sender: 'sender@example.com',
        credentials: { url: 'https://hooks.example.com/email' },
      }),
    )

    expect(result).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
  })
})

describe('WahaAdapter (unit)', () => {
  const WAHA_BASE_URL = 'https://waha.example.com'
  const WAHA_API_KEY = 'waha-api-key-must-not-leak'
  const WAHA_TO = '+628123456789'
  const WAHA_TEXT = 'Your OTP is 918273'

  function wahaRequest(
    overrides: Partial<ProviderMessageRequest> = {},
  ): ProviderMessageRequest {
    return providerRequest({
      to: WAHA_TO,
      text: WAHA_TEXT,
      credentials: { baseUrl: WAHA_BASE_URL, apiKey: WAHA_API_KEY },
      ...overrides,
    })
  }

  function callUrl(call: FetchCall): string {
    const input = call.input
    if (typeof input === 'string') return input
    if (input instanceof URL) return input.toString()
    return input.url
  }

  function expectNoLeak(result: unknown, extra: readonly string[] = []): void {
    const serialized = JSON.stringify(result)
    for (const secret of [
      WAHA_API_KEY,
      WAHA_TO,
      '628123456789',
      WAHA_TEXT,
      '918273',
      'waha.example.com',
      ...extra,
    ]) {
      expect(serialized).not.toContain(secret)
    }
  }

  it('POSTs session, chatId and text to {baseUrl}/api/sendText with X-Api-Key', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse(
        {
          id: {
            fromMe: true,
            remote: '628123456789@c.us',
            id: '3EB0C767D26A1D5A1B2C',
            _serialized: 'true_628123456789@c.us_3EB0C767D26A1D5A1B2C',
          },
        },
        201,
      ),
    )
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      wahaRequest({
        credentials: {
          baseUrl: `${WAHA_BASE_URL}/`,
          apiKey: WAHA_API_KEY,
          session: 'otp-session',
        },
        requestId: 'req-waha',
      }),
    )

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: '3EB0C767D26A1D5A1B2C',
    })

    expect(harness.calls).toHaveLength(1)
    const call = firstCall(harness)
    expect(callUrl(call)).toBe('https://waha.example.com/api/sendText')
    expect(call.init?.method).toBe('POST')
    expect(call.init?.redirect).toBe('manual')
    expect(getHeader(call, 'x-api-key')).toBe(WAHA_API_KEY)
    expect(getHeader(call, 'content-type')).toBe('application/json')
    expect(getHeader(call, 'accept')).toBe('application/json')
    expect(getHeader(call, 'authorization')).toBeNull()
    expect(getHeader(call, 'x-request-id')).toBe('req-waha')
    expect(getHeader(call, 'traceparent')).toBe(TRACEPARENT)
    expect(call.init?.signal).toBeInstanceOf(AbortSignal)

    expect(parseJsonRecord(getBodyText(call))).toEqual({
      session: 'otp-session',
      chatId: '628123456789@c.us',
      text: WAHA_TEXT,
    })
  })

  it('stores only the bare key id from id._serialized, never the recipient JID', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({
        id: { _serialized: 'true_628123456789@c.us_ABCDEF0123456789' },
      }),
    )
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(wahaRequest())

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: 'ABCDEF0123456789',
    })
    expectNoLeak(result)
  })

  it('uses a plain string id as-is and reduces a serialized string id', async () => {
    const plain = createFetchHarness(() =>
      jsonResponse({ id: 'BAE5F0A1B2C3D4E5' }),
    )
    const serialized = createFetchHarness(() =>
      jsonResponse({ id: 'true_628123456789@s.whatsapp.net_3EB0AABBCCDD' }),
    )

    const plainResult = await new WahaAdapter({
      fetchImpl: plain.fetchImpl,
    }).send(wahaRequest())
    expect(plainResult).toMatchObject({
      ok: true,
      providerMessageId: 'BAE5F0A1B2C3D4E5',
    })

    const serializedResult = await new WahaAdapter({
      fetchImpl: serialized.fetchImpl,
    }).send(wahaRequest())
    expect(serializedResult).toMatchObject({
      ok: true,
      providerMessageId: '3EB0AABBCCDD',
    })
    expectNoLeak(serializedResult)
  })

  it('extracts key.id from a NOWEB (Baileys) response', async () => {
    const harness = createFetchHarness(() =>
      jsonResponse({
        key: {
          remoteJid: '628123456789@s.whatsapp.net',
          fromMe: true,
          id: 'BAE594145F4C59B4',
        },
        message: { extendedTextMessage: { text: WAHA_TEXT } },
        status: 'PENDING',
      }),
    )
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(wahaRequest())

    expect(result).toMatchObject({
      ok: true,
      providerMessageId: 'BAE594145F4C59B4',
    })
    expectNoLeak(result)
  })

  it('falls back to a waha_ id for 2xx bodies without a usable id', async () => {
    const responders: ReadonlyArray<() => Response> = [
      () => new Response(null, { status: 201 }),
      () => new Response('<html>accepted</html>', { status: 200 }),
      () => jsonResponse(['not', 'an', 'object']),
      () => jsonResponse({ status: 'PENDING' }),
      // A JID in an unknown shape is dropped rather than persisted.
      () => jsonResponse({ id: '628123456789@c.us' }),
      () => jsonResponse({ id: { _serialized: 'garbage@c.us' } }),
    ]

    for (const responder of responders) {
      const harness = createFetchHarness(responder)
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest())

      expect(result).toMatchObject({ ok: true })
      if (!result.ok) throw new Error('Expected a successful WAHA send')
      expect(result.providerMessageId).toMatch(/^waha_/)
      expectNoLeak(result)
    }
  })

  it('treats a 2xx oversize body as success and cancels the stream', async () => {
    const tracked = openStreamResponse(200, 'x'.repeat(65_537))
    const harness = createFetchHarness(() => tracked.response)
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(wahaRequest())

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful WAHA send')
    expect(result.providerMessageId).toMatch(/^waha_/)
    expect(tracked.canceled()).toBe(true)
  })

  it('defaults session to "default" when credentials omit it', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'ID1' }))
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    await adapter.send(wahaRequest())

    expect(parseJsonRecord(getBodyText(firstCall(harness)))['session']).toBe(
      'default',
    )
  })

  it('normalizes phone numbers to @c.us and passes supported JIDs through', async () => {
    const cases: ReadonlyArray<{ readonly to: string; readonly chatId: string }> =
      [
        { to: '+628123456789', chatId: '628123456789@c.us' },
        { to: '62812-3456-789', chatId: '628123456789@c.us' },
        { to: ' +62 (812) 3456.789 ', chatId: '628123456789@c.us' },
        { to: '628123456789@c.us', chatId: '628123456789@c.us' },
        {
          to: '628123456789@s.whatsapp.net',
          chatId: '628123456789@s.whatsapp.net',
        },
        { to: '123456789012345@lid', chatId: '123456789012345@lid' },
      ]

    for (const testCase of cases) {
      expect(toWahaChatId(testCase.to), testCase.to).toBe(testCase.chatId)

      const harness = createFetchHarness(() => jsonResponse({ id: 'ID1' }))
      await new WahaAdapter({ fetchImpl: harness.fetchImpl }).send(
        wahaRequest({ to: testCase.to }),
      )
      expect(
        parseJsonRecord(getBodyText(firstCall(harness)))['chatId'],
        testCase.to,
      ).toBe(testCase.chatId)
    }
  })

  it('rejects recipients that are not a phone number or supported JID without calling fetch', async () => {
    const recipients = [
      'user@example.com',
      '120363025246125486@g.us',
      '@c.us',
      'has space@c.us',
      '628123456789@C.US',
      'abc628123456789',
      '+',
      '1'.repeat(16),
      '   ',
    ]

    for (const to of recipients) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest({ to }))

      expect(result, to).toMatchObject({
        ok: false,
        reason: 'MISSING_RECIPIENT',
        retryable: false,
      })
      expect(harness.calls, to).toHaveLength(0)
      if (to.trim().length > 0) {
        expect(JSON.stringify(result), to).not.toContain(to)
      }
    }
  })

  it('rejects a blank message without calling fetch', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(wahaRequest({ text: '   ' }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'MISSING_MESSAGE',
      retryable: false,
    })
    expect(harness.calls).toHaveLength(0)
  })

  it('joins a public https:// base URL (path prefix, port, trailing slashes) with /api/sendText', async () => {
    const cases: ReadonlyArray<{ readonly baseUrl: string; readonly url: string }> =
      [
        {
          baseUrl: 'https://gw.example.com/waha//',
          url: 'https://gw.example.com/waha/api/sendText',
        },
        {
          baseUrl: '  https://203.0.114.10:3000  ',
          url: 'https://203.0.114.10:3000/api/sendText',
        },
        {
          baseUrl: 'HTTPS://WAHA.Example.com:8443/',
          url: 'https://waha.example.com:8443/api/sendText',
        },
      ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'ID1' }))
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(
        wahaRequest({
          credentials: { baseUrl: testCase.baseUrl, apiKey: WAHA_API_KEY },
        }),
      )

      expect(result, testCase.baseUrl).toMatchObject({ ok: true })
      expect(callUrl(firstCall(harness)), testCase.baseUrl).toBe(testCase.url)
    }
  })

  it.each([
    'http://waha.example.com',
    'http://waha.example.com/',
    '  HTTP://waha.example.com:3000/waha  ',
    'http://203.0.114.10:3000',
  ])(
    'rejects a plain http:// base URL without calling fetch or leaking the API key: %s',
    async (baseUrl) => {
      expect(parsePublicHttpsBaseUrl(baseUrl)).toBeNull()

      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest({ credentials: { baseUrl, apiKey: WAHA_API_KEY } }))

      expect(result).toMatchObject({
        ok: false,
        reason: 'INVALID_CREDENTIALS',
        retryable: false,
      })
      expect(harness.calls).toHaveLength(0)
      expectNoLeak(result, ['203.0.114.10'])
    },
  )

  it('rejects invalid credentials as non-retryable INVALID_CREDENTIALS without calling fetch', async () => {
    const credentialCases: readonly unknown[] = [
      null,
      'not-an-object',
      ['array'],
      { apiKey: WAHA_API_KEY },
      { baseUrl: WAHA_BASE_URL },
      { baseUrl: WAHA_BASE_URL, apiKey: '' },
      { baseUrl: WAHA_BASE_URL, apiKey: 'key with space' },
      { baseUrl: WAHA_BASE_URL, apiKey: 'kéy' },
      { baseUrl: WAHA_BASE_URL, apiKey: 'x'.repeat(1025) },
      { baseUrl: WAHA_BASE_URL, apiKey: WAHA_API_KEY, session: '   ' },
      { baseUrl: WAHA_BASE_URL, apiKey: WAHA_API_KEY, session: 42 },
      { baseUrl: 'not-a-url', apiKey: WAHA_API_KEY },
      { baseUrl: 'ftp://waha.example.com', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://waha.example.com/?x=1', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://waha.example.com/#frag', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://user:pass@waha.example.com', apiKey: WAHA_API_KEY },
      { baseUrl: 'http://waha.example.com', apiKey: WAHA_API_KEY },
      { baseUrl: 'ws://waha.example.com', apiKey: WAHA_API_KEY },
      // SSRF guard on https:// itself, independent of the scheme check.
      { baseUrl: 'https://localhost:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://127.0.0.1:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://10.0.0.5:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://192.168.1.10:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://169.254.169.254', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://[::1]:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://waha:3000', apiKey: WAHA_API_KEY },
      { baseUrl: 'https://waha.internal', apiKey: WAHA_API_KEY },
    ]

    for (const credentials of credentialCases) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest({ credentials }))

      const label = JSON.stringify(credentials)
      expect(result, label).toMatchObject({
        ok: false,
        reason: 'INVALID_CREDENTIALS',
        retryable: false,
      })
      expect(harness.calls, label).toHaveLength(0)
      expectNoLeak(result, ['key with space', '127.0.0.1', '169.254.169.254'])
    }
  })

  it('classifies HTTP failures for cooldown, retry and failover and cancels every body', async () => {
    const cases: ReadonlyArray<{
      readonly status: number
      readonly reason: ProviderFailureReason
      readonly retryable: boolean
    }> = [
      { status: 429, reason: 'RATE_LIMITED', retryable: true },
      { status: 500, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 502, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 503, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 401, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 403, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 400, reason: 'PROVIDER_REJECTED', retryable: false },
      { status: 404, reason: 'PROVIDER_REJECTED', retryable: false },
      { status: 422, reason: 'PROVIDER_REJECTED', retryable: false },
    ]

    for (const testCase of cases) {
      const tracked = openStreamResponse(
        testCase.status,
        JSON.stringify({
          message: `Session "default" is not working. Status: SCAN_QR_CODE. key=${WAHA_API_KEY} to=${WAHA_TO}`,
        }),
      )
      const harness = createFetchHarness(() => tracked.response)
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest())

      expect(result, String(testCase.status)).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: testCase.retryable,
        providerStatus: testCase.status,
      })
      expect(tracked.canceled(), String(testCase.status)).toBe(true)
      expectNoLeak(result, ['SCAN_QR_CODE', 'not working'])
    }
  })

  it('rejects redirect responses as retryable network failures and cancels the body', async () => {
    const tracked = openStreamResponse(
      302,
      `<html>${WAHA_BASE_URL}/${WAHA_API_KEY}</html>`,
    )
    const harness = createFetchHarness(() => tracked.response)

    const result = await new WahaAdapter({ fetchImpl: harness.fetchImpl }).send(
      wahaRequest(),
    )

    expect(result).toMatchObject({
      ok: false,
      reason: 'NETWORK_ERROR',
      retryable: true,
    })
    expect(firstCall(harness).init?.redirect).toBe('manual')
    expect(tracked.canceled()).toBe(true)
    expectNoLeak(result)
  })

  it('classifies timeouts and network failures as retryable without leaking the error', async () => {
    const cases: ReadonlyArray<{
      readonly label: string
      readonly error: unknown
      readonly reason: ProviderFailureReason
    }> = [
      {
        label: 'AbortError',
        error: new DOMException('The operation was aborted', 'AbortError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'TimeoutError',
        error: new DOMException('The operation timed out', 'TimeoutError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'network TypeError',
        error: new TypeError(`connect failed to ${WAHA_BASE_URL}`),
        reason: 'NETWORK_ERROR',
      },
    ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => {
        throw testCase.error
      })
      const result = await new WahaAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(wahaRequest())

      expect(result, testCase.label).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: true,
      })
      expectNoLeak(result, ['connect failed'])
    }
  })

  it('aborts a hanging WAHA call through the hard fetch timeout', async () => {
    const harness = createFetchHarness(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = call.init?.signal
          if (signal === undefined || signal === null) {
            reject(new Error('Expected a timeout signal'))
            return
          }
          signal.addEventListener('abort', () => {
            reject(signal.reason)
          })
        }),
    )
    const adapter = new WahaAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(wahaRequest({ timeoutMs: 20 }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
    expect(harness.calls).toHaveLength(1)
  })
})

describe('ResendAdapter (unit)', () => {
  const RESEND_API_KEY = 're_resend_api_key_must_not_leak'
  const RESEND_TO = 'budi.santoso@example.co.id'
  const RESEND_FROM = 'Kuller OTP <otp@mail.example.com>'
  const RESEND_OTP_TEXT =
    'Kode OTP Anda adalah 918273. Berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.'
  const RESEND_ID = '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794'

  function resendRequest(
    overrides: Partial<ProviderMessageRequest> = {},
  ): ProviderMessageRequest {
    return providerRequest({
      to: RESEND_TO,
      text: RESEND_OTP_TEXT,
      sender: RESEND_FROM,
      credentials: { apiKey: RESEND_API_KEY },
      ...overrides,
    })
  }

  function callUrl(call: FetchCall): string {
    const input = call.input
    if (typeof input === 'string') return input
    if (input instanceof URL) return input.toString()
    return input.url
  }

  function expectNoLeak(result: unknown, extra: readonly string[] = []): void {
    const serialized = JSON.stringify(result)
    for (const secret of [
      RESEND_API_KEY,
      RESEND_TO,
      'budi.santoso',
      RESEND_OTP_TEXT,
      '918273',
      ...extra,
    ]) {
      expect(serialized).not.toContain(secret)
    }
  }

  it('POSTs from, to[], subject and text to the Resend API with Bearer auth and a User-Agent', async () => {
    const harness = createFetchHarness(() => jsonResponse({ id: RESEND_ID }))
    const adapter = new ResendAdapter({ fetchImpl: harness.fetchImpl })

    const result = await adapter.send(
      resendRequest({
        to: `  ${RESEND_TO}  `,
        sender: `  ${RESEND_FROM}  `,
        requestId: 'req-resend',
        idempotencyKey: 'msg_resend_1:1',
      }),
    )

    expect(result).toMatchObject({ ok: true, providerMessageId: RESEND_ID })

    expect(harness.calls).toHaveLength(1)
    const call = firstCall(harness)
    expect(callUrl(call)).toBe('https://api.resend.com/emails')
    expect(RESEND_SEND_EMAIL_URL).toBe('https://api.resend.com/emails')
    expect(call.init?.method).toBe('POST')
    expect(call.init?.redirect).toBe('manual')
    expect(getHeader(call, 'authorization')).toBe(`Bearer ${RESEND_API_KEY}`)
    expect(getHeader(call, 'content-type')).toBe('application/json')
    expect(getHeader(call, 'accept')).toBe('application/json')
    // Resend answers 403 to requests without a User-Agent.
    expect(getHeader(call, 'user-agent')).toBe(RESEND_USER_AGENT)
    expect(getHeader(call, 'idempotency-key')).toBe('msg_resend_1:1')
    expect(getHeader(call, 'x-request-id')).toBe('req-resend')
    expect(getHeader(call, 'traceparent')).toBe(TRACEPARENT)
    expect(call.init?.signal).toBeInstanceOf(AbortSignal)

    expect(parseJsonRecord(getBodyText(call))).toEqual({
      from: RESEND_FROM,
      to: [RESEND_TO],
      subject: RESEND_OTP_SUBJECT,
      text: RESEND_OTP_TEXT,
    })
  })

  it('picks the OTP subject only for texts carrying an OTP code, "Notifikasi" otherwise', async () => {
    expect(RESEND_OTP_SUBJECT).toBe('Kode Verifikasi OTP')
    expect(RESEND_NOTIFICATION_SUBJECT).toBe('Notifikasi')

    const cases: ReadonlyArray<{ readonly text: string; readonly subject: string }> =
      [
        { text: RESEND_OTP_TEXT, subject: RESEND_OTP_SUBJECT },
        { text: 'Your OTP is 1234', subject: RESEND_OTP_SUBJECT },
        { text: 'Kode verifikasi: 12345678', subject: RESEND_OTP_SUBJECT },
        { text: 'Your verification code is 482913.', subject: RESEND_OTP_SUBJECT },
        { text: 'Pesanan Anda sedang dikirim', subject: RESEND_NOTIFICATION_SUBJECT },
        // Numbers without an OTP keyword are order ids, not codes.
        { text: 'Pesanan 12345 sedang dikirim', subject: RESEND_NOTIFICATION_SUBJECT },
        // Too short / too long to be a 4–8 digit code.
        { text: 'Kode OTP 123', subject: RESEND_NOTIFICATION_SUBJECT },
        { text: 'Kode OTP 123456789', subject: RESEND_NOTIFICATION_SUBJECT },
        { text: 'OTP sudah kedaluwarsa', subject: RESEND_NOTIFICATION_SUBJECT },
      ]

    for (const testCase of cases) {
      expect(resendSubjectFor(testCase.text), testCase.text).toBe(
        testCase.subject,
      )

      const harness = createFetchHarness(() => jsonResponse({ id: RESEND_ID }))
      await new ResendAdapter({ fetchImpl: harness.fetchImpl }).send(
        resendRequest({ text: testCase.text }),
      )
      const body = parseJsonRecord(getBodyText(firstCall(harness)))
      expect(body['subject'], testCase.text).toBe(testCase.subject)
      expect(body['text'], testCase.text).toBe(testCase.text)
    }
  })

  it('forwards Idempotency-Key only when it is header-safe and at most 256 characters', async () => {
    const cases: ReadonlyArray<{
      readonly idempotencyKey: string | undefined
      readonly forwarded: string | null
    }> = [
      { idempotencyKey: undefined, forwarded: null },
      { idempotencyKey: '   ', forwarded: null },
      { idempotencyKey: 'key with space', forwarded: null },
      { idempotencyKey: 'kéy', forwarded: null },
      { idempotencyKey: 'k'.repeat(257), forwarded: null },
      { idempotencyKey: 'k'.repeat(256), forwarded: 'k'.repeat(256) },
      { idempotencyKey: 'welcome-user/123456789', forwarded: 'welcome-user/123456789' },
    ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => jsonResponse({ id: RESEND_ID }))
      const request = resendRequest()
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(
        testCase.idempotencyKey === undefined
          ? request
          : { ...request, idempotencyKey: testCase.idempotencyKey },
      )

      const label = String(testCase.idempotencyKey)
      // An unusable key never blocks the send itself.
      expect(result, label).toMatchObject({ ok: true })
      expect(getHeader(firstCall(harness), 'idempotency-key'), label).toBe(
        testCase.forwarded,
      )
    }
  })

  it('falls back to a resend_ id for 2xx bodies without a usable id', async () => {
    const responders: ReadonlyArray<() => Response> = [
      () => new Response(null, { status: 204 }),
      () => new Response('<html>queued</html>', { status: 200 }),
      () => jsonResponse(['not', 'an', 'object']),
      () => jsonResponse({}),
      () => jsonResponse({ id: '   ' }),
      () => jsonResponse({ data: { id: 'nested-is-not-the-resend-shape' } }),
    ]

    for (const responder of responders) {
      const harness = createFetchHarness(responder)
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(resendRequest())

      expect(result).toMatchObject({ ok: true })
      if (!result.ok) throw new Error('Expected a successful Resend send')
      expect(result.providerMessageId).toMatch(/^resend_/)
      expectNoLeak(result)
    }
  })

  it('treats a 2xx oversize body as success and cancels the stream', async () => {
    const tracked = openStreamResponse(200, 'x'.repeat(65_537))
    const harness = createFetchHarness(() => tracked.response)

    const result = await new ResendAdapter({
      fetchImpl: harness.fetchImpl,
    }).send(resendRequest())

    expect(result).toMatchObject({ ok: true })
    if (!result.ok) throw new Error('Expected a successful Resend send')
    expect(result.providerMessageId).toMatch(/^resend_/)
    expect(tracked.canceled()).toBe(true)
  })

  it('rejects invalid credentials as non-retryable INVALID_CREDENTIALS without calling fetch', async () => {
    const credentialCases: readonly unknown[] = [
      undefined,
      null,
      'not-an-object',
      [RESEND_API_KEY],
      {},
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: 're_key with space' },
      { apiKey: ` ${RESEND_API_KEY}` },
      { apiKey: 're_kéy' },
      { apiKey: 're_key\n' },
      { apiKey: 'r'.repeat(1025) },
      { apiKey: 12345 },
      { token: RESEND_API_KEY },
    ]

    for (const credentials of credentialCases) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(resendRequest({ credentials }))

      const label = JSON.stringify(credentials) ?? 'undefined'
      expect(result, label).toMatchObject({
        ok: false,
        reason: 'INVALID_CREDENTIALS',
        retryable: false,
      })
      expect(harness.calls, label).toHaveLength(0)
      expectNoLeak(result, ['re_key with space', 're_kéy'])
    }
  })

  it('rejects a missing or non-single-address recipient, message or sender without calling fetch', async () => {
    const cases: ReadonlyArray<{
      readonly label: string
      readonly overrides: Partial<ProviderMessageRequest>
      readonly reason: ProviderFailureReason
    }> = [
      { label: 'blank to', overrides: { to: '   ' }, reason: 'MISSING_RECIPIENT' },
      { label: 'WhatsApp number', overrides: { to: '+628123456789' }, reason: 'MISSING_RECIPIENT' },
      { label: 'two recipients', overrides: { to: `${RESEND_TO}, other@example.com` }, reason: 'MISSING_RECIPIENT' },
      { label: 'semicolon list', overrides: { to: `${RESEND_TO};other@example.com` }, reason: 'MISSING_RECIPIENT' },
      { label: 'display name', overrides: { to: `Budi <${RESEND_TO}>` }, reason: 'MISSING_RECIPIENT' },
      { label: 'inner space', overrides: { to: 'budi santoso@example.co.id' }, reason: 'MISSING_RECIPIENT' },
      { label: 'two @', overrides: { to: 'budi@santoso@example.co.id' }, reason: 'MISSING_RECIPIENT' },
      { label: 'over 254 chars', overrides: { to: `${'a'.repeat(250)}@example.com` }, reason: 'MISSING_RECIPIENT' },
      { label: 'blank text', overrides: { text: '   ' }, reason: 'MISSING_MESSAGE' },
      { label: 'blank sender', overrides: { sender: '  ' }, reason: 'MISSING_SENDER' },
    ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => jsonResponse({ id: 'never' }))
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(resendRequest(testCase.overrides))

      expect(result, testCase.label).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: false,
      })
      expect(harness.calls, testCase.label).toHaveLength(0)
      expectNoLeak(result)
    }
  })

  it('classifies HTTP failures for cooldown, retry and failover and never reads the error body', async () => {
    const cases: ReadonlyArray<{
      readonly status: number
      readonly reason: ProviderFailureReason
      readonly retryable: boolean
    }> = [
      { status: 429, reason: 'RATE_LIMITED', retryable: true },
      { status: 408, reason: 'TIMEOUT', retryable: true },
      { status: 500, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 503, reason: 'PROVIDER_SERVER_ERROR', retryable: true },
      { status: 401, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 403, reason: 'INVALID_CREDENTIALS', retryable: false },
      { status: 400, reason: 'PROVIDER_REJECTED', retryable: false },
      { status: 409, reason: 'PROVIDER_REJECTED', retryable: false },
      { status: 422, reason: 'PROVIDER_REJECTED', retryable: false },
    ]

    for (const testCase of cases) {
      const tracked = openStreamResponse(
        testCase.status,
        JSON.stringify({
          statusCode: testCase.status,
          name: 'validation_error',
          message: `You can only send testing emails to ${RESEND_TO}. key=${RESEND_API_KEY}`,
        }),
      )
      const harness = createFetchHarness(() => tracked.response)
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(resendRequest())

      expect(result, String(testCase.status)).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: testCase.retryable,
        providerStatus: testCase.status,
      })
      expect(tracked.canceled(), String(testCase.status)).toBe(true)
      expectNoLeak(result, ['validation_error', 'testing emails'])
    }
  })

  it('rejects redirect responses as retryable network failures and cancels the body', async () => {
    const tracked = openStreamResponse(302, `<html>${RESEND_API_KEY}</html>`)
    const harness = createFetchHarness(() => tracked.response)

    const result = await new ResendAdapter({
      fetchImpl: harness.fetchImpl,
    }).send(resendRequest())

    expect(result).toMatchObject({
      ok: false,
      reason: 'NETWORK_ERROR',
      retryable: true,
    })
    expect(firstCall(harness).init?.redirect).toBe('manual')
    expect(tracked.canceled()).toBe(true)
    expectNoLeak(result)
  })

  it('classifies timeouts and network failures as retryable without leaking the error', async () => {
    const cases: ReadonlyArray<{
      readonly label: string
      readonly error: unknown
      readonly reason: ProviderFailureReason
    }> = [
      {
        label: 'AbortError',
        error: new DOMException('The operation was aborted', 'AbortError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'TimeoutError',
        error: new DOMException('The operation timed out', 'TimeoutError'),
        reason: 'TIMEOUT',
      },
      {
        label: 'network TypeError',
        error: new TypeError(`connect failed for ${RESEND_TO} ${RESEND_API_KEY}`),
        reason: 'NETWORK_ERROR',
      },
    ]

    for (const testCase of cases) {
      const harness = createFetchHarness(() => {
        throw testCase.error
      })
      const result = await new ResendAdapter({
        fetchImpl: harness.fetchImpl,
      }).send(resendRequest())

      expect(result, testCase.label).toMatchObject({
        ok: false,
        reason: testCase.reason,
        retryable: true,
      })
      expectNoLeak(result, ['connect failed'])
    }
  })

  it('aborts a hanging Resend call through the hard fetch timeout', async () => {
    const harness = createFetchHarness(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = call.init?.signal
          if (signal === undefined || signal === null) {
            reject(new Error('Expected a timeout signal'))
            return
          }
          signal.addEventListener('abort', () => {
            reject(signal.reason)
          })
        }),
    )

    const result = await new ResendAdapter({
      fetchImpl: harness.fetchImpl,
    }).send(resendRequest({ timeoutMs: 20 }))

    expect(result).toMatchObject({
      ok: false,
      reason: 'TIMEOUT',
      retryable: true,
    })
    expect(harness.calls).toHaveLength(1)
  })
})

describe('createProviderAdapter registry (unit)', () => {
  it('resolves all six ProviderType values to an adapter', () => {
    const noNetwork = createFetchHarness(() => {
      throw new Error('Registry tests must not perform network I/O')
    })
    const providerTypes: readonly ProviderType[] = [
      'mock_wa',
      'fonnte',
      'waba',
      'email_webhook',
      'waha',
      'resend',
    ]

    for (const providerType of providerTypes) {
      const adapter = createProviderAdapter(providerType, {
        fetchImpl: noNetwork.fetchImpl,
      })
      expect(adapter).toBeDefined()
      expect(typeof adapter.send).toBe('function')
    }

    expect(createProviderAdapter('mock_wa')).toBeInstanceOf(MockWaAdapter)
    expect(
      createProviderAdapter('fonnte', { fetchImpl: noNetwork.fetchImpl }),
    ).toBeInstanceOf(FonnteAdapter)
    expect(
      createProviderAdapter('email_webhook', {
        fetchImpl: noNetwork.fetchImpl,
      }),
    ).toBeInstanceOf(EmailWebhookAdapter)
    expect(
      createProviderAdapter('waha', { fetchImpl: noNetwork.fetchImpl }),
    ).toBeInstanceOf(WahaAdapter)
    expect(
      createProviderAdapter('resend', { fetchImpl: noNetwork.fetchImpl }),
    ).toBeInstanceOf(ResendAdapter)
    expect(noNetwork.calls).toHaveLength(0)
  })

  it('returns a structured non-retryable PROVIDER_NOT_IMPLEMENTED for waba', async () => {
    const noNetwork = createFetchHarness(() => {
      throw new Error('Registry tests must not perform network I/O')
    })
    const adapter = createProviderAdapter('waba')
    const result = await adapter.send(providerRequest())

    expect(result).toMatchObject({
      ok: false,
      retryable: false,
      reason: 'PROVIDER_NOT_IMPLEMENTED',
    })
    expect(noNetwork.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Part B: ChannelsService with an in-memory repo
// ---------------------------------------------------------------------------

const PRINCIPAL_A: Principal = {
  tenantId: 'ten_a',
  apiKeyId: 'key_a',
  permissions: ['channel:write'],
}

function toSenderRecord(input: CreateSenderRecordInput): SenderRecord {
  return {
    id: input.id,
    tenantId: input.tenantId,
    name: input.name,
    providerType: input.providerType,
    senderIdentifier: input.senderIdentifier,
    baseDelayMs: input.baseDelayMs,
    jitterMs: input.jitterMs,
    dailyCap: input.dailyCap,
    status: input.status,
    createdAt: input.createdAt,
  }
}

function storedSender(
  id: string,
  tenantId: string,
  providerType: ProviderType = 'mock_wa',
  status: SenderStatus = 'active',
): CreateSenderRecordInput {
  return {
    id,
    tenantId,
    name: `Sender ${id}`,
    providerType,
    senderIdentifier: '+628123456789',
    credentialsEnc: 'v1.dummy.dummy',
    baseDelayMs: 3000,
    jitterMs: 4000,
    dailyCap: 100,
    status,
    createdAt: '2026-12-01T00:00:00.000Z',
  }
}

function fonnteSenderInput(token: string): CreateSenderInput {
  return {
    name: 'Unit sender',
    providerType: 'fonnte',
    senderIdentifier: '+628123456789',
    baseDelayMs: 3000,
    jitterMs: 4000,
    dailyCap: 100,
    credentials: { token },
  }
}

function activeRoute(input: {
  readonly routeId: string
  readonly tenantId: string
  readonly senderId: string
  readonly priority: number
  readonly credentialsEnc: string
  readonly purpose?: ChannelPurpose
  readonly providerType?: ProviderType
}): ActiveChannelRoute {
  return {
    routeId: input.routeId,
    tenantId: input.tenantId,
    purpose: input.purpose ?? 'otp',
    priority: input.priority,
    senderId: input.senderId,
    senderName: `Sender ${input.senderId}`,
    providerType: input.providerType ?? 'mock_wa',
    senderIdentifier: '+628123456789',
    credentialsEnc: input.credentialsEnc,
    baseDelayMs: 3000,
    jitterMs: 4000,
    dailyCap: 100,
  }
}

class FakeChannelsRepo implements ChannelsRepo {
  readonly senders = new Map<string, CreateSenderRecordInput>()
  readonly routes = new Map<string, ChannelRouteRecord[]>()
  activeRoutes: ActiveChannelRoute[] = []
  createCalls = 0
  replaceCalls = 0
  lastReplaceItems: readonly ReplaceRouteItemInput[] | null = null

  seedSender(input: CreateSenderRecordInput): void {
    this.senders.set(input.id, input)
  }

  async createSender(input: CreateSenderRecordInput): Promise<SenderRecord> {
    this.createCalls += 1
    this.senders.set(input.id, input)
    return toSenderRecord(input)
  }

  async findSenderById(
    tenantId: string,
    senderId: string,
  ): Promise<SenderRecord | null> {
    const input = this.senders.get(senderId)
    if (input === undefined || input.tenantId !== tenantId) return null
    return toSenderRecord(input)
  }

  async findSendersByIds(
    tenantId: string,
    senderIds: readonly string[],
  ): Promise<SenderRecord[]> {
    const records: SenderRecord[] = []
    for (const senderId of senderIds) {
      const input = this.senders.get(senderId)
      if (input !== undefined && input.tenantId === tenantId) {
        records.push(toSenderRecord(input))
      }
    }
    return records
  }

  async listSenders(
    tenantId: string,
    input: ListSendersInput,
  ): Promise<ListSendersPage> {
    const items: SenderRecord[] = []
    for (const stored of this.senders.values()) {
      if (stored.tenantId === tenantId) items.push(toSenderRecord(stored))
    }
    return { items: items.slice(0, input.limit), nextCursor: null }
  }

  async replaceRoutes(
    tenantId: string,
    purpose: ChannelPurpose,
    items: readonly ReplaceRouteItemInput[],
  ): Promise<ChannelRouteRecord[]> {
    this.replaceCalls += 1
    this.lastReplaceItems = items
    const records: ChannelRouteRecord[] = items.map((item, index) => ({
      id: item.id,
      tenantId,
      purpose,
      priority: index + 1,
      senderId: item.senderId,
      enabled: item.enabled,
    }))
    this.routes.set(`${tenantId}:${purpose}`, records)
    return records
  }

  async listActiveRoutesOrdered(
    tenantId: string,
    purpose: ChannelPurpose,
  ): Promise<ActiveChannelRoute[]> {
    return this.activeRoutes.filter(
      (route) => route.tenantId === tenantId && route.purpose === purpose,
    )
  }

  async hasActiveRoute(
    tenantId: string,
    purpose: ChannelPurpose,
  ): Promise<boolean> {
    return this.activeRoutes.some(
      (route) => route.tenantId === tenantId && route.purpose === purpose,
    )
  }
}

describe('ChannelsService (unit)', () => {
  describe('createSender', () => {
    it('encrypts credentials with the tenant+sender AAD and never logs secrets', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const token = 'unit-secret-token-value'

      const created = await service.createSender(
        PRINCIPAL_A,
        fonnteSenderInput(token),
      )

      expect(created.tenantId).toBe(PRINCIPAL_A.tenantId)
      expect(created.status).toBe('active')

      const stored = repo.senders.get(created.id)
      if (stored === undefined) throw new Error('Expected a stored sender')
      expect(stored.credentialsEnc).toMatch(/^v1\./)
      expect(stored.credentialsEnc).not.toContain(token)

      const plaintext = await decryptAesGcm(
        stored.credentialsEnc,
        AES_KEY_BASE64,
        senderAad(PRINCIPAL_A.tenantId, created.id),
      )
      expect(JSON.parse(plaintext)).toEqual({ token })

      await expect(
        decryptAesGcm(
          stored.credentialsEnc,
          AES_KEY_BASE64,
          senderAad('ten_b', created.id),
        ),
      ).rejects.toThrow()

      const logText = JSON.stringify(entries)
      expect(logText).not.toContain(token)
      expect(logText).not.toContain(stored.credentialsEnc)
      expect(logText).toContain('channels.sender.created')
    })

    it('rejects credentials larger than 4096 bytes with VALIDATION', async () => {
      const repo = new FakeChannelsRepo()
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      await expect(
        service.createSender(PRINCIPAL_A, fonnteSenderInput('x'.repeat(4096))),
      ).rejects.toMatchObject({
        name: 'AppError',
        code: 'VALIDATION',
        status: 422,
      })
      expect(repo.createCalls).toBe(0)
    })

    it('accepts credentials at exactly 4096 bytes and rejects 4097', async () => {
      const repo = new FakeChannelsRepo()
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      // `{"token":"` + 4084 characters + `"}` = exactly 4096 UTF-8 bytes.
      const atLimit = await service.createSender(
        PRINCIPAL_A,
        fonnteSenderInput('x'.repeat(4084)),
      )
      expect(atLimit.tenantId).toBe(PRINCIPAL_A.tenantId)
      expect(repo.createCalls).toBe(1)

      await expect(
        service.createSender(PRINCIPAL_A, fonnteSenderInput('x'.repeat(4085))),
      ).rejects.toMatchObject({
        name: 'AppError',
        code: 'VALIDATION',
        status: 422,
      })
      expect(repo.createCalls).toBe(1)
    })
  })

  describe('listActiveRoutesWithCredentials', () => {
    it('decrypts credentials for the matching tenant and sender', async () => {
      const repo = new FakeChannelsRepo()
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )
      const ciphertext = await encryptAesGcm(
        JSON.stringify({ token: 'active-secret' }),
        AES_KEY_BASE64,
        senderAad('ten_a', 'sender-a'),
      )
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-a',
          tenantId: 'ten_a',
          senderId: 'sender-a',
          priority: 2,
          credentialsEnc: ciphertext,
        }),
      ]

      const result = await service.listActiveRoutesWithCredentials(
        'ten_a',
        'otp',
      )

      expect(result).toHaveLength(1)
      const route = result[0]
      if (route === undefined) throw new Error('Expected one active route')
      expect(route).toMatchObject({
        routeId: 'route-a',
        senderId: 'sender-a',
        priority: 2,
        credentials: { token: 'active-secret' },
      })
      expect(route).not.toHaveProperty('credentialsEnc')
    })

    it('fails closed on corrupted ciphertext without leaking it', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const corrupted = 'v1.corrupted.ciphertext'
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-corrupt',
          tenantId: 'ten_a',
          senderId: 'sender-a',
          priority: 1,
          credentialsEnc: corrupted,
        }),
      ]

      const error = await captureRejection(
        service.listActiveRoutesWithCredentials('ten_a', 'otp'),
      )

      expect(error).toMatchObject({
        name: 'AppError',
        code: 'INTERNAL',
        status: 500,
      })
      if (error instanceof Error) {
        expect(error.message).not.toContain(corrupted)
      }
      const logText = JSON.stringify(entries)
      expect(logText).not.toContain(corrupted)
      expect(logText).toContain('channels.sender.credentials_decrypt_failed')
    })

    it('fails closed when ciphertext is replayed under another tenant', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const ciphertext = await encryptAesGcm(
        JSON.stringify({ token: 'tenant-a-secret' }),
        AES_KEY_BASE64,
        senderAad('ten_a', 'sender-a'),
      )
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-moved-tenant',
          tenantId: 'ten_b',
          senderId: 'sender-a',
          priority: 1,
          credentialsEnc: ciphertext,
        }),
      ]

      const error = await captureRejection(
        service.listActiveRoutesWithCredentials('ten_b', 'otp'),
      )

      expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
      const logText = JSON.stringify(entries)
      expect(logText).not.toContain(ciphertext)
    })

    it('fails closed when ciphertext is replayed under another sender id', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const ciphertext = await encryptAesGcm(
        JSON.stringify({ token: 'sender-a-secret' }),
        AES_KEY_BASE64,
        senderAad('ten_a', 'sender-a'),
      )
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-moved-sender',
          tenantId: 'ten_a',
          senderId: 'sender-b',
          priority: 1,
          credentialsEnc: ciphertext,
        }),
      ]

      const error = await captureRejection(
        service.listActiveRoutesWithCredentials('ten_a', 'otp'),
      )

      expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
      const logText = JSON.stringify(entries)
      expect(logText).not.toContain(ciphertext)
    })

    it('fails closed when the decrypted plaintext is not valid JSON', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const ciphertext = await encryptAesGcm(
        'this is not json',
        AES_KEY_BASE64,
        senderAad('ten_a', 'sender-a'),
      )
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-unparseable',
          tenantId: 'ten_a',
          senderId: 'sender-a',
          priority: 1,
          credentialsEnc: ciphertext,
        }),
      ]

      const error = await captureRejection(
        service.listActiveRoutesWithCredentials('ten_a', 'otp'),
      )

      expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
      const logText = JSON.stringify(entries)
      expect(logText).toContain('channels.sender.credentials_parse_failed')
      expect(logText).not.toContain(ciphertext)
      expect(logText).not.toContain('this is not json')
    })

    it('fails closed when the decrypted plaintext is a JSON array', async () => {
      const repo = new FakeChannelsRepo()
      const { logger, entries } = createFakeLogger()
      const service = new ChannelsService(repo, AES_KEY_BASE64, logger)
      const ciphertext = await encryptAesGcm(
        JSON.stringify(['not', 'an', 'object']),
        AES_KEY_BASE64,
        senderAad('ten_a', 'sender-a'),
      )
      repo.activeRoutes = [
        activeRoute({
          routeId: 'route-array',
          tenantId: 'ten_a',
          senderId: 'sender-a',
          priority: 1,
          credentialsEnc: ciphertext,
        }),
      ]

      const error = await captureRejection(
        service.listActiveRoutesWithCredentials('ten_a', 'otp'),
      )

      expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
      const logText = JSON.stringify(entries)
      expect(logText).toContain('channels.sender.credentials_invalid_shape')
      expect(logText).not.toContain(ciphertext)
    })
  })

  describe('replaceRoutes', () => {
    it('rejects duplicate senderId with VALIDATION before touching the repo', async () => {
      const repo = new FakeChannelsRepo()
      repo.seedSender(storedSender('sender-a1', 'ten_a'))
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      await expect(
        service.replaceRoutes(PRINCIPAL_A, {
          purpose: 'otp',
          routes: [
            { senderId: 'sender-a1', enabled: true },
            { senderId: 'sender-a1', enabled: false },
          ],
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 })
      expect(repo.replaceCalls).toBe(0)
    })

    it('rejects a foreign or missing sender with NOT_FOUND before replacing', async () => {
      const repo = new FakeChannelsRepo()
      repo.seedSender(storedSender('sender-a1', 'ten_a'))
      repo.seedSender(storedSender('sender-b1', 'ten_b'))
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      await expect(
        service.replaceRoutes(PRINCIPAL_A, {
          purpose: 'otp',
          routes: [{ senderId: 'sender-b1', enabled: true }],
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })

      await expect(
        service.replaceRoutes(PRINCIPAL_A, {
          purpose: 'otp',
          routes: [{ senderId: 'does-not-exist', enabled: true }],
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
      expect(repo.replaceCalls).toBe(0)
    })

    it('supports clearing all routes with an empty array', async () => {
      const repo = new FakeChannelsRepo()
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      const cleared = await service.replaceRoutes(PRINCIPAL_A, {
        purpose: 'otp',
        routes: [],
      })

      expect(cleared).toEqual([])
      expect(repo.replaceCalls).toBe(1)
      expect(repo.lastReplaceItems).toEqual([])
    })

    it('assigns priorities from array order', async () => {
      const repo = new FakeChannelsRepo()
      repo.seedSender(storedSender('sender-a1', 'ten_a'))
      repo.seedSender(storedSender('sender-a2', 'ten_a'))
      const service = new ChannelsService(
        repo,
        AES_KEY_BASE64,
        createFakeLogger().logger,
      )

      const routes = await service.replaceRoutes(PRINCIPAL_A, {
        purpose: 'otp',
        routes: [
          { senderId: 'sender-a1', enabled: true },
          { senderId: 'sender-a2', enabled: false },
        ],
      })

      expect(routes.map((route) => route.priority)).toEqual([1, 2])
      expect(routes.map((route) => route.senderId)).toEqual([
        'sender-a1',
        'sender-a2',
      ])
      expect(routes[1]?.enabled).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// Part C: HTTP contract + real local D1 (vitest-pool-workers)
// ---------------------------------------------------------------------------

const ISO_NOW = '2026-12-03T00:00:00.000Z'

const TENANT_A = '11111111-aaaa-4aaa-8aaa-111111111111'
const TENANT_B = '22222222-bbbb-4bbb-8bbb-222222222222'

const KEY_A = `klr_live_${'1'.repeat(64)}`
const KEY_B = `klr_live_${'2'.repeat(64)}`
const KEY_READ = `klr_live_${'3'.repeat(64)}`
const KEY_MESSAGE_READ = `klr_live_${'4'.repeat(64)}`
const KEY_REVOKED = `klr_live_${'5'.repeat(64)}`

const KEY_ID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const KEY_ID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const KEY_ID_READ = 'cccccccc-3333-4333-8333-cccccccccccc'
const KEY_ID_MESSAGE_READ = 'dddddddd-4444-4444-8444-dddddddddddd'
const KEY_ID_REVOKED = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee'

const FONNTE_TOKEN = 'fonnte-secret-token-abcdef123456'
const EMAIL_URL = 'https://hooks.example.com/email'
const EMAIL_BEARER = 'email-bearer-secret-abcdef'

interface SenderBody {
  id: string
  name: string
  providerType: string
  senderIdentifier: string
  baseDelayMs: number
  jitterMs: number
  dailyCap: number
  status: string
  createdAt: string
}

interface ListSendersBody {
  items: SenderBody[]
  nextCursor: string | null
}

interface RouteBody {
  id: string
  purpose: string
  priority: number
  senderId: string
  enabled: boolean
}

interface ReplaceRoutesBody {
  purpose: string
  routes: RouteBody[]
}

interface ProblemBody {
  type: string
  title: string
  status: number
  detail: string
  instance: string
  code: string
  requestId: string
  errors?: Array<{ path: string; message: string; code?: string }>
}

interface SenderCredentialsRow {
  credentials_enc: string
}

interface RouteRow {
  id: string
  tenant_id: string
  purpose: string
  priority: number
  sender_id: string
  enabled: number
}

const noopQueuePublisher: QueuePublisher = {
  async enqueueOtp(): Promise<void> {},
  async enqueueNotif(): Promise<void> {},
}

const servicesMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const db = drizzle(c.env.DB)
  const identity = new IdentityService(new D1IdentityRepo(db), c.var.log)
  const channels = new ChannelsService(
    new D1ChannelsRepo(db),
    c.env.OTP_ENC_KEY,
    c.var.log,
  )
  const ledger = new LedgerService(new D1LedgerRepo(db), c.var.log)
  const dispatch = new DispatchService(
    new D1DispatchRepo(db),
    channels,
    ledger,
    noopQueuePublisher,
    c.env.OTP_ENC_KEY,
    c.var.log,
  )

  c.set('svc', {
    identity,
    channels,
    ledger,
    dispatch,
    webhooks: new WebhooksService(
      new D1WebhooksRepo(db),
      dispatch,
      identity,
      c.var.log,
    ),
  })
  await next()
})

const testApp = createRouter()
  .use('*', requestContext)
  .use('/v1/*', servicesMiddleware)
  .use('/v1/*', authenticate)
  .route('/v1/channels', channelsRoutes)

testApp.onError((error, c) => {
  const context = {
    requestId: c.get('requestId'),
    instance: c.req.path,
  }

  if (isAppError(error)) {
    const problem = toProblemDetails(error, context)
    return new Response(JSON.stringify(problem), {
      status: error.status,
      headers: {
        'content-type': PROBLEM_CONTENT_TYPE,
        ...error.ext?.headers,
      },
    })
  }

  const internal = new AppError('INTERNAL')
  const problem = toProblemDetails(internal, context)
  return new Response(JSON.stringify(problem), {
    status: internal.status,
    headers: { 'content-type': PROBLEM_CONTENT_TYPE },
  })
})

function jsonInit(
  method: string,
  body: unknown,
  apiKey?: string,
): RequestInit {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (apiKey !== undefined) headers.set('X-Api-Key', apiKey)
  return { method, headers, body: JSON.stringify(body) }
}

function keyedInit(apiKey: string, init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers)
  headers.set('X-Api-Key', apiKey)
  return { ...init, headers }
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function seedTenant(
  id: string,
  status: 'active' | 'suspended' = 'active',
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  )
    .bind(id, `Tenant ${id}`, status, ISO_NOW)
    .run()
}

async function seedApiKey(input: {
  id: string
  tenantId: string
  key: string
  permissions: readonly Permission[]
  revokedAt?: string | null
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, permissions_json, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      'Seeded channels key',
      input.key.slice(0, 17),
      await sha256Hex(input.key),
      JSON.stringify(input.permissions),
      input.revokedAt ?? null,
      ISO_NOW,
    )
    .run()
}

async function seedSender(input: {
  id: string
  tenantId: string
  credentialsEnc: string
  providerType?: ProviderType
  status?: SenderStatus
  name?: string
  senderIdentifier?: string
  createdAt?: string
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO senders (id, tenant_id, name, provider_type, sender_identifier, credentials_enc, base_delay_ms, jitter_ms, daily_cap, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.name ?? `Sender ${input.id}`,
      input.providerType ?? 'mock_wa',
      input.senderIdentifier ?? '+628123456789',
      input.credentialsEnc,
      3000,
      4000,
      100,
      input.status ?? 'active',
      input.createdAt ?? ISO_NOW,
    )
    .run()
}

async function seedRoute(input: {
  id: string
  tenantId: string
  purpose: ChannelPurpose
  priority: number
  senderId: string
  enabled?: boolean
}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO channel_routes (id, tenant_id, purpose, priority, sender_id, enabled) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(
      input.id,
      input.tenantId,
      input.purpose,
      input.priority,
      input.senderId,
      input.enabled === false ? 0 : 1,
    )
    .run()
}

async function selectSenderCredentials(
  id: string,
  tenantId: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT credentials_enc FROM senders WHERE id = ? AND tenant_id = ?',
  )
    .bind(id, tenantId)
    .first<SenderCredentialsRow>()
  return row?.credentials_enc ?? null
}

async function selectRoutes(
  tenantId: string,
  purpose: ChannelPurpose,
): Promise<RouteRow[]> {
  const result = await env.DB.prepare(
    'SELECT id, tenant_id, purpose, priority, sender_id, enabled FROM channel_routes WHERE tenant_id = ? AND purpose = ? ORDER BY priority ASC',
  )
    .bind(tenantId, purpose)
    .all<RouteRow>()
  return result.results
}

async function countSendersByName(
  tenantId: string,
  name: string,
): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM senders WHERE tenant_id = ? AND name = ?',
  )
    .bind(tenantId, name)
    .first<{ count: number }>()
  return row?.count ?? 0
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

describe('Channels HTTP + D1', () => {
  beforeEach(async () => {
    await env.DB.prepare(
      'DELETE FROM channel_routes WHERE tenant_id IN (?, ?)',
    )
      .bind(TENANT_A, TENANT_B)
      .run()
    await env.DB.prepare(
      'DELETE FROM senders WHERE tenant_id IN (?, ?)',
    )
      .bind(TENANT_A, TENANT_B)
      .run()
    await env.DB.prepare(
      'DELETE FROM api_keys WHERE tenant_id IN (?, ?)',
    )
      .bind(TENANT_A, TENANT_B)
      .run()
    await env.DB.prepare('DELETE FROM tenants WHERE id IN (?, ?)')
      .bind(TENANT_A, TENANT_B)
      .run()

    await seedTenant(TENANT_A)
    await seedTenant(TENANT_B)

    await seedApiKey({
      id: KEY_ID_A,
      tenantId: TENANT_A,
      key: KEY_A,
      permissions: ['channel:read', 'channel:write', 'message:read'],
    })
    await seedApiKey({
      id: KEY_ID_B,
      tenantId: TENANT_B,
      key: KEY_B,
      permissions: ['channel:read', 'channel:write'],
    })
    await seedApiKey({
      id: KEY_ID_READ,
      tenantId: TENANT_A,
      key: KEY_READ,
      permissions: ['channel:read'],
    })
    await seedApiKey({
      id: KEY_ID_MESSAGE_READ,
      tenantId: TENANT_A,
      key: KEY_MESSAGE_READ,
      permissions: ['message:read'],
    })
    await seedApiKey({
      id: KEY_ID_REVOKED,
      tenantId: TENANT_A,
      key: KEY_REVOKED,
      permissions: ['channel:read', 'channel:write'],
      revokedAt: '2026-01-01T00:00:00.000Z',
    })
  })

  describe('POST /v1/channels/senders', () => {
    it('returns a secret-free 201 DTO and stores only AES-GCM ciphertext', async () => {
      const response = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Fonnte sender',
            providerType: 'fonnte',
            senderIdentifier: '+628123456789',
            credentials: { token: FONNTE_TOKEN },
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(201)
      const body = await readJson<SenderBody>(response)
      expect(body).toMatchObject({
        name: 'Fonnte sender',
        providerType: 'fonnte',
        senderIdentifier: '+628123456789',
        status: 'active',
      })
      expect(body.id.length).toBeGreaterThan(0)
      expect(body).not.toHaveProperty('credentials')
      expect(body).not.toHaveProperty('credentialsEnc')
      expect(body).not.toHaveProperty('credentials_enc')
      expect(JSON.stringify(body)).not.toContain(FONNTE_TOKEN)

      const ciphertext = await selectSenderCredentials(body.id, TENANT_A)
      if (ciphertext === null) throw new Error('Expected stored credentials')
      expect(ciphertext).toMatch(/^v1\./)
      expect(ciphertext).not.toContain(FONNTE_TOKEN)
      expect(JSON.stringify(ciphertext)).not.toContain('fonnte-secret')

      const plaintext = await decryptAesGcm(
        ciphertext,
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, body.id),
      )
      expect(JSON.parse(plaintext)).toEqual({ token: FONNTE_TOKEN })
    })

    it('trims an email webhook URL before encryption', async () => {
      const response = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Email sender',
            providerType: 'email_webhook',
            senderIdentifier: '  sender@example.com  ',
            credentials: {
              url: `  ${EMAIL_URL}  `,
              bearerToken: EMAIL_BEARER,
            },
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(201)
      const body = await readJson<SenderBody>(response)
      expect(body.senderIdentifier).toBe('sender@example.com')

      const ciphertext = await selectSenderCredentials(body.id, TENANT_A)
      if (ciphertext === null) throw new Error('Expected stored credentials')
      const plaintext = await decryptAesGcm(
        ciphertext,
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, body.id),
      )
      expect(JSON.parse(plaintext)).toEqual({
        url: EMAIL_URL,
        bearerToken: EMAIL_BEARER,
      })
      expect(plaintext).not.toContain(`  ${EMAIL_URL}`)
    })

    it('registers a waha sender with a defaulted session and stores only ciphertext', async () => {
      const wahaApiKey = 'waha-secret-api-key-0123456789'
      const response = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'WAHA sender',
            providerType: 'waha',
            senderIdentifier: '+628123456789',
            credentials: {
              baseUrl: '  https://waha.example.com/  ',
              apiKey: wahaApiKey,
            },
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(201)
      const body = await readJson<SenderBody>(response)
      expect(body).toMatchObject({
        name: 'WAHA sender',
        providerType: 'waha',
        senderIdentifier: '+628123456789',
        status: 'active',
      })
      expect(body).not.toHaveProperty('credentials')
      expect(body).not.toHaveProperty('credentialsEnc')
      expect(JSON.stringify(body)).not.toContain(wahaApiKey)
      expect(JSON.stringify(body)).not.toContain('waha.example.com')

      const ciphertext = await selectSenderCredentials(body.id, TENANT_A)
      if (ciphertext === null) throw new Error('Expected stored credentials')
      expect(ciphertext).toMatch(/^v1\./)
      expect(ciphertext).not.toContain(wahaApiKey)
      expect(ciphertext).not.toContain('waha.example.com')

      const plaintext = await decryptAesGcm(
        ciphertext,
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, body.id),
      )
      expect(JSON.parse(plaintext)).toEqual({
        baseUrl: 'https://waha.example.com/',
        apiKey: wahaApiKey,
        session: 'default',
      })

      const listResponse = await testApp.request(
        '/v1/channels/senders',
        keyedInit(KEY_A),
        env,
      )
      expect(listResponse.status).toBe(200)
      const listText = await listResponse.text()
      expect(listText).toContain('"providerType":"waha"')
      expect(listText).not.toContain(wahaApiKey)
      expect(listText).not.toContain('waha.example.com')
    })

    it('rejects invalid waha credentials with 422 and stores nothing', async () => {
      const valid = {
        baseUrl: 'https://waha.example.com',
        apiKey: 'waha-secret-api-key',
      }
      const cases: ReadonlyArray<{
        readonly label: string
        readonly credentials: unknown
      }> = [
        { label: 'plain http:// public URL', credentials: { ...valid, baseUrl: 'http://waha.example.com' } },
        { label: 'plain http:// public IP', credentials: { ...valid, baseUrl: 'http://203.0.114.10:3000' } },
        { label: 'SSRF loopback', credentials: { ...valid, baseUrl: 'https://127.0.0.1:3000' } },
        { label: 'SSRF private range', credentials: { ...valid, baseUrl: 'https://192.168.1.10:3000' } },
        { label: 'SSRF metadata', credentials: { ...valid, baseUrl: 'https://169.254.169.254' } },
        { label: 'single-label host', credentials: { ...valid, baseUrl: 'https://waha:3000' } },
        { label: 'non-HTTP scheme', credentials: { ...valid, baseUrl: 'ftp://waha.example.com' } },
        { label: 'query string', credentials: { ...valid, baseUrl: 'https://waha.example.com/?a=1' } },
        { label: 'embedded credentials', credentials: { ...valid, baseUrl: 'https://u:p@waha.example.com' } },
        { label: 'not a URL', credentials: { ...valid, baseUrl: 'not-a-url' } },
        { label: 'empty API key', credentials: { ...valid, apiKey: '' } },
        { label: 'API key with a space', credentials: { ...valid, apiKey: 'bad key' } },
        { label: 'blank session', credentials: { ...valid, session: '   ' } },
        { label: 'missing baseUrl', credentials: { apiKey: valid.apiKey } },
        { label: 'missing apiKey', credentials: { baseUrl: valid.baseUrl } },
        { label: 'unknown credential field', credentials: { ...valid, token: 'x' } },
      ]

      for (const testCase of cases) {
        const name = `Invalid WAHA ${testCase.label}`
        const response = await testApp.request(
          '/v1/channels/senders',
          jsonInit(
            'POST',
            {
              name,
              providerType: 'waha',
              senderIdentifier: '+628123456789',
              credentials: testCase.credentials,
            },
            KEY_A,
          ),
          env,
        )

        expect(response.status, testCase.label).toBe(422)
        const problem = await readJson<ProblemBody>(response)
        expect(problem.code, testCase.label).toBe('VALIDATION')
        expect(JSON.stringify(problem), testCase.label).not.toContain(
          valid.apiKey,
        )
        if (testCase.label.startsWith('plain http://')) {
          // The field error states the https:// requirement explicitly.
          const baseUrlError = problem.errors?.find((error) =>
            error.path.includes('baseUrl'),
          )
          expect(baseUrlError?.message, testCase.label).toContain('https://')
        }
        expect(await countSendersByName(TENANT_A, name), testCase.label).toBe(
          0,
        )
      }
    })

    it('registers a resend sender and stores the API key only as ciphertext', async () => {
      const resendApiKey = 're_live_secret_api_key_0123456789'
      const response = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Resend sender',
            providerType: 'resend',
            senderIdentifier: '  Kuller OTP <otp@mail.example.com>  ',
            credentials: { apiKey: resendApiKey },
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(201)
      const body = await readJson<SenderBody>(response)
      expect(body).toMatchObject({
        name: 'Resend sender',
        providerType: 'resend',
        senderIdentifier: 'Kuller OTP <otp@mail.example.com>',
        status: 'active',
      })
      expect(body).not.toHaveProperty('credentials')
      expect(body).not.toHaveProperty('credentialsEnc')
      expect(JSON.stringify(body)).not.toContain(resendApiKey)

      const ciphertext = await selectSenderCredentials(body.id, TENANT_A)
      if (ciphertext === null) throw new Error('Expected stored credentials')
      expect(ciphertext).toMatch(/^v1\./)
      expect(ciphertext).not.toContain(resendApiKey)

      const plaintext = await decryptAesGcm(
        ciphertext,
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, body.id),
      )
      expect(JSON.parse(plaintext)).toEqual({ apiKey: resendApiKey })

      const listResponse = await testApp.request(
        '/v1/channels/senders',
        keyedInit(KEY_A),
        env,
      )
      expect(listResponse.status).toBe(200)
      const listText = await listResponse.text()
      expect(listText).toContain('"providerType":"resend"')
      expect(listText).not.toContain(resendApiKey)
    })

    it('rejects invalid resend credentials with 422 and stores nothing', async () => {
      const resendApiKey = 're_valid_but_rejected_alongside'
      const cases: ReadonlyArray<{
        readonly label: string
        readonly credentials: unknown
      }> = [
        { label: 'empty API key', credentials: { apiKey: '' } },
        { label: 'API key with a space', credentials: { apiKey: 're_bad key' } },
        { label: 'API key with non-ASCII', credentials: { apiKey: 're_kéy' } },
        { label: 'oversize API key', credentials: { apiKey: 'r'.repeat(1025) } },
        { label: 'numeric API key', credentials: { apiKey: 12345 } },
        { label: 'missing apiKey', credentials: {} },
        { label: 'unknown credential field', credentials: { apiKey: resendApiKey, url: 'https://api.resend.com' } },
        { label: 'missing credentials', credentials: undefined },
      ]

      for (const testCase of cases) {
        const name = `Invalid Resend ${testCase.label}`
        const response = await testApp.request(
          '/v1/channels/senders',
          jsonInit(
            'POST',
            {
              name,
              providerType: 'resend',
              senderIdentifier: 'otp@mail.example.com',
              credentials: testCase.credentials,
            },
            KEY_A,
          ),
          env,
        )

        expect(response.status, testCase.label).toBe(422)
        const problem = await readJson<ProblemBody>(response)
        expect(problem.code, testCase.label).toBe('VALIDATION')
        expect(JSON.stringify(problem), testCase.label).not.toContain(
          resendApiKey,
        )
        expect(await countSendersByName(TENANT_A, name), testCase.label).toBe(
          0,
        )
      }
    })

    it('rejects SSRF URLs, invalid Fonnte tokens and oversize WABA credentials with 422', async () => {
      const cases: ReadonlyArray<{
        readonly label: string
        readonly name: string
        readonly payload: unknown
      }> = [
        {
          label: 'SSRF loopback',
          name: 'Invalid SSRF',
          payload: {
            name: 'Invalid SSRF',
            providerType: 'email_webhook',
            senderIdentifier: 'sender@example.com',
            credentials: { url: 'https://127.0.0.1/hook' },
          },
        },
        {
          label: 'plain HTTP URL',
          name: 'Invalid HTTP URL',
          payload: {
            name: 'Invalid HTTP URL',
            providerType: 'email_webhook',
            senderIdentifier: 'sender@example.com',
            credentials: { url: 'http://example.com/hook' },
          },
        },
        {
          label: 'Fonnte token with a space',
          name: 'Invalid Fonnte token',
          payload: {
            name: 'Invalid Fonnte token',
            providerType: 'fonnte',
            senderIdentifier: '+628123456789',
            credentials: { token: 'bad token' },
          },
        },
        {
          label: 'Fonnte token with non-ASCII',
          name: 'Invalid Fonnte non-ascii',
          payload: {
            name: 'Invalid Fonnte non-ascii',
            providerType: 'fonnte',
            senderIdentifier: '+628123456789',
            credentials: { token: 'tökén' },
          },
        },
        {
          label: 'oversize WABA credentials',
          name: 'Oversize WABA',
          payload: {
            name: 'Oversize WABA',
            providerType: 'waba',
            senderIdentifier: '+628123456789',
            credentials: { blob: 'x'.repeat(5000) },
          },
        },
      ]

      for (const testCase of cases) {
        const response = await testApp.request(
          '/v1/channels/senders',
          jsonInit('POST', testCase.payload, KEY_A),
          env,
        )

        expect(response.status, testCase.label).toBe(422)
        expect(response.headers.get('content-type'), testCase.label).toContain(
          PROBLEM_CONTENT_TYPE,
        )
        const problem = await readJson<ProblemBody>(response)
        expect(problem.code, testCase.label).toBe('VALIDATION')
        expect(problem.status, testCase.label).toBe(422)
        expect(
          problem.errors?.length ?? 0,
          testCase.label,
        ).toBeGreaterThan(0)
        expect(
          await countSendersByName(TENANT_A, testCase.name),
          testCase.label,
        ).toBe(0)
      }
    })

    it('rejects unknown fields and a missing credentials envelope with 422', async () => {
      const payloads: readonly unknown[] = [
        {
          name: 'Unknown field sender',
          providerType: 'mock_wa',
          senderIdentifier: '+628123456789',
          unexpected: 'nope',
        },
        {
          name: 'Missing credentials sender',
          providerType: 'fonnte',
          senderIdentifier: '+628123456789',
        },
      ]

      for (const payload of payloads) {
        const response = await testApp.request(
          '/v1/channels/senders',
          jsonInit('POST', payload, KEY_A),
          env,
        )

        expect(response.status).toBe(422)
        const problem = await readJson<ProblemBody>(response)
        expect(problem.code).toBe('VALIDATION')
        expect(problem.status).toBe(422)
      }
    })

    it('creates a mock_wa sender with defaulted credentials and limits', async () => {
      const response = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Mock sender',
            providerType: 'mock_wa',
            senderIdentifier: '+628123456789',
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(201)
      const body = await readJson<SenderBody>(response)
      expect(body).toMatchObject({
        name: 'Mock sender',
        providerType: 'mock_wa',
        baseDelayMs: 3000,
        jitterMs: 4000,
        dailyCap: 100,
        status: 'active',
      })

      const ciphertext = await selectSenderCredentials(body.id, TENANT_A)
      if (ciphertext === null) throw new Error('Expected stored credentials')
      const plaintext = await decryptAesGcm(
        ciphertext,
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, body.id),
      )
      expect(JSON.parse(plaintext)).toEqual({})
    })
  })

  describe('GET /v1/channels/senders', () => {
    async function seedCursorFixtures(): Promise<void> {
      const fixtures = [
        { id: 'sender-a1', createdAt: '2026-12-01T00:00:00.000Z' },
        { id: 'sender-a2', createdAt: '2026-12-01T00:00:00.000Z' },
        { id: 'sender-a3', createdAt: '2026-12-01T00:00:00.000Z' },
        { id: 'sender-a4', createdAt: '2026-12-02T00:00:00.000Z' },
        { id: 'sender-a5', createdAt: '2026-11-30T00:00:00.000Z' },
      ]

      for (const fixture of fixtures) {
        await seedSender({
          id: fixture.id,
          tenantId: TENANT_A,
          credentialsEnc: 'v1.dummy.dummy',
          createdAt: fixture.createdAt,
        })
      }

      await seedSender({
        id: 'sender-b1',
        tenantId: TENANT_B,
        credentialsEnc: 'v1.dummy.dummy',
        createdAt: '2026-12-03T00:00:00.000Z',
      })
    }

    it('paginates created_at DESC, id DESC without duplicates or gaps', async () => {
      await seedCursorFixtures()

      const seen: string[] = []
      let cursor: string | null = null
      let pages = 0

      while (true) {
        pages += 1
        if (pages > 10) throw new Error('Pagination did not terminate')

        const query =
          cursor === null
            ? '?limit=2'
            : `?limit=2&cursor=${encodeURIComponent(cursor)}`
        const response = await testApp.request(
          `/v1/channels/senders${query}`,
          keyedInit(KEY_A),
          env,
        )

        expect(response.status).toBe(200)
        const body = await readJson<ListSendersBody>(response)
        expect(body.items.length).toBeLessThanOrEqual(2)

        for (const item of body.items) seen.push(item.id)

        if (body.nextCursor === null) break
        cursor = body.nextCursor
      }

      expect(seen).toEqual([
        'sender-a4',
        'sender-a3',
        'sender-a2',
        'sender-a1',
        'sender-a5',
      ])
      expect(new Set(seen).size).toBe(seen.length)
      expect(seen).not.toContain('sender-b1')
      expect(pages).toBe(3)
    })

    it('isolates senders by tenant', async () => {
      await seedCursorFixtures()

      const tenantAResponse = await testApp.request(
        '/v1/channels/senders?limit=50',
        keyedInit(KEY_A),
        env,
      )
      expect(tenantAResponse.status).toBe(200)
      const tenantABody = await readJson<ListSendersBody>(tenantAResponse)
      expect(tenantABody.items.map((item) => item.id)).toEqual([
        'sender-a4',
        'sender-a3',
        'sender-a2',
        'sender-a1',
        'sender-a5',
      ])

      const tenantBResponse = await testApp.request(
        '/v1/channels/senders?limit=50',
        keyedInit(KEY_B),
        env,
      )
      expect(tenantBResponse.status).toBe(200)
      const tenantBBody = await readJson<ListSendersBody>(tenantBResponse)
      expect(tenantBBody.items.map((item) => item.id)).toEqual(['sender-b1'])
    })

    it.each(['', 'not-a-cursor', 'AAAA', 'v1.bad', '%20'])(
      'rejects a malformed cursor with 422: %s',
      async (cursor) => {
        await seedCursorFixtures()

        const response = await testApp.request(
          `/v1/channels/senders?limit=2&cursor=${encodeURIComponent(cursor)}`,
          keyedInit(KEY_A),
          env,
        )

        expect(response.status).toBe(422)
        expect(response.headers.get('content-type')).toContain(
          PROBLEM_CONTENT_TYPE,
        )
        const problem = await readJson<ProblemBody>(response)
        expect(problem.code).toBe('VALIDATION')
        expect(problem.status).toBe(422)
      },
    )

    it.each([
      ['empty', ''],
      ['zero', '0'],
      ['above maximum', '51'],
    ])('rejects limit=%s with 422', async (_label, limit) => {
      const response = await testApp.request(
        `/v1/channels/senders?limit=${limit}`,
        keyedInit(KEY_A),
        env,
      )

      expect(response.status).toBe(422)
      const problem = await readJson<ProblemBody>(response)
      expect(problem.code).toBe('VALIDATION')
      expect(problem.status).toBe(422)
    })
  })

  describe('PUT /v1/channels/routes', () => {
    async function seedRouteFixtures(): Promise<void> {
      await seedSender({
        id: 'route-a1',
        tenantId: TENANT_A,
        credentialsEnc: 'v1.dummy.dummy',
      })
      await seedSender({
        id: 'route-a2',
        tenantId: TENANT_A,
        credentialsEnc: 'v1.dummy.dummy',
      })
      await seedSender({
        id: 'route-a3',
        tenantId: TENANT_A,
        credentialsEnc: 'v1.dummy.dummy',
      })
      await seedSender({
        id: 'route-b1',
        tenantId: TENANT_B,
        credentialsEnc: 'v1.dummy.dummy',
      })

      await seedRoute({
        id: 'old-otp-a1',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'route-a1',
      })
      await seedRoute({
        id: 'old-notif-a1',
        tenantId: TENANT_A,
        purpose: 'notification',
        priority: 1,
        senderId: 'route-a1',
      })
    }

    it('atomically replaces old routes with priorities 1..n', async () => {
      await seedRouteFixtures()

      const first = await testApp.request(
        '/v1/channels/routes',
        jsonInit(
          'PUT',
          {
            purpose: 'otp',
            routes: [
              { senderId: 'route-a1' },
              { senderId: 'route-a2', enabled: false },
            ],
          },
          KEY_A,
        ),
        env,
      )

      expect(first.status).toBe(200)
      const firstBody = await readJson<ReplaceRoutesBody>(first)
      expect(firstBody.purpose).toBe('otp')
      expect(firstBody.routes.map((route) => route.priority)).toEqual([1, 2])
      expect(firstBody.routes.map((route) => route.senderId)).toEqual([
        'route-a1',
        'route-a2',
      ])
      expect(firstBody.routes.map((route) => route.enabled)).toEqual([
        true,
        false,
      ])

      const firstRows = await selectRoutes(TENANT_A, 'otp')
      expect(firstRows.map((row) => row.sender_id)).toEqual([
        'route-a1',
        'route-a2',
      ])
      expect(firstRows.map((row) => row.priority)).toEqual([1, 2])
      expect(firstRows.map((row) => row.enabled)).toEqual([1, 0])
      expect(firstRows.some((row) => row.id === 'old-otp-a1')).toBe(false)

      // Another purpose is untouched by the atomic replacement.
      const notificationRows = await selectRoutes(TENANT_A, 'notification')
      expect(notificationRows.map((row) => row.id)).toEqual(['old-notif-a1'])

      const second = await testApp.request(
        '/v1/channels/routes',
        jsonInit(
          'PUT',
          {
            purpose: 'otp',
            routes: [{ senderId: 'route-a3' }],
          },
          KEY_A,
        ),
        env,
      )

      expect(second.status).toBe(200)
      const secondRows = await selectRoutes(TENANT_A, 'otp')
      expect(secondRows).toHaveLength(1)
      expect(secondRows[0]?.sender_id).toBe('route-a3')
      expect(secondRows[0]?.priority).toBe(1)
      expect(secondRows.some((row) => row.sender_id === 'route-a1')).toBe(false)
      expect(secondRows.some((row) => row.sender_id === 'route-a2')).toBe(false)
    })

    it('clears all routes for a purpose with routes: []', async () => {
      await seedRouteFixtures()

      const response = await testApp.request(
        '/v1/channels/routes',
        jsonInit('PUT', { purpose: 'otp', routes: [] }, KEY_A),
        env,
      )

      expect(response.status).toBe(200)
      const body = await readJson<ReplaceRoutesBody>(response)
      expect(body).toEqual({ purpose: 'otp', routes: [] })
      expect(await selectRoutes(TENANT_A, 'otp')).toEqual([])

      // The notification purpose must remain intact.
      const notificationRows = await selectRoutes(TENANT_A, 'notification')
      expect(notificationRows.map((row) => row.id)).toEqual(['old-notif-a1'])
    })

    it.each([
      [
        'top-level unknown field',
        {
          purpose: 'otp',
          routes: [{ senderId: 'route-a1' }],
          unexpected: 'nope',
        },
      ],
      [
        'route-item unknown field',
        {
          purpose: 'otp',
          routes: [{ senderId: 'route-a1', unexpected: 'nope' }],
        },
      ],
    ])('rejects %s with 422 and keeps old routes', async (_label, payload) => {
      await seedRouteFixtures()

      const response = await testApp.request(
        '/v1/channels/routes',
        jsonInit('PUT', payload, KEY_A),
        env,
      )

      expect(response.status).toBe(422)
      const problem = await readJson<ProblemBody>(response)
      expect(problem.code).toBe('VALIDATION')
      expect(problem.status).toBe(422)

      const rows = await selectRoutes(TENANT_A, 'otp')
      expect(rows.map((row) => row.id)).toEqual(['old-otp-a1'])
    })

    it('rejects duplicate senderId with 422 and keeps old routes', async () => {
      await seedRouteFixtures()

      const response = await testApp.request(
        '/v1/channels/routes',
        jsonInit(
          'PUT',
          {
            purpose: 'otp',
            routes: [
              { senderId: 'route-a1' },
              { senderId: 'route-a1' },
            ],
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(422)
      const problem = await readJson<ProblemBody>(response)
      expect(problem.code).toBe('VALIDATION')
      expect(problem.status).toBe(422)

      const rows = await selectRoutes(TENANT_A, 'otp')
      expect(rows.map((row) => row.id)).toEqual(['old-otp-a1'])
    })

    it('returns 404 for a cross-tenant sender and leaves tenant A routes intact', async () => {
      await seedRouteFixtures()
      const before = await selectRoutes(TENANT_A, 'otp')

      const response = await testApp.request(
        '/v1/channels/routes',
        jsonInit(
          'PUT',
          {
            purpose: 'otp',
            routes: [{ senderId: 'route-b1' }],
          },
          KEY_A,
        ),
        env,
      )

      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toContain(
        PROBLEM_CONTENT_TYPE,
      )
      const problem = await readJson<ProblemBody>(response)
      expect(problem.code).toBe('NOT_FOUND')
      expect(problem.status).toBe(404)

      const after = await selectRoutes(TENANT_A, 'otp')
      expect(after).toEqual(before)
      expect(after.map((row) => row.id)).toEqual(['old-otp-a1'])
      expect(after.some((row) => row.sender_id === 'route-b1')).toBe(false)
    })
  })

  describe('ChannelsService + D1 listActiveRoutesWithCredentials', () => {
    it('returns only enabled routes with active senders, ordered by priority, decrypted', async () => {
      const credentialsActiveOne = await encryptAesGcm(
        JSON.stringify({ token: 'active-one' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, 'active-1'),
      )
      const credentialsActiveTwo = await encryptAesGcm(
        JSON.stringify({ token: 'active-two' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, 'active-2'),
      )
      const credentialsCooling = await encryptAesGcm(
        JSON.stringify({ token: 'cooling' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, 'cooling-sender'),
      )
      const credentialsDisabled = await encryptAesGcm(
        JSON.stringify({ token: 'disabled' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, 'disabled-sender'),
      )
      const credentialsRouteDisabled = await encryptAesGcm(
        JSON.stringify({ token: 'route-disabled' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_A, 'route-disabled-sender'),
      )
      const credentialsTenantB = await encryptAesGcm(
        JSON.stringify({ token: 'tenant-b' }),
        env.OTP_ENC_KEY,
        senderAad(TENANT_B, 'active-b'),
      )

      await seedSender({
        id: 'active-1',
        tenantId: TENANT_A,
        credentialsEnc: credentialsActiveOne,
        status: 'active',
      })
      await seedSender({
        id: 'active-2',
        tenantId: TENANT_A,
        credentialsEnc: credentialsActiveTwo,
        status: 'active',
      })
      await seedSender({
        id: 'cooling-sender',
        tenantId: TENANT_A,
        credentialsEnc: credentialsCooling,
        status: 'cooling_down',
      })
      await seedSender({
        id: 'disabled-sender',
        tenantId: TENANT_A,
        credentialsEnc: credentialsDisabled,
        status: 'disabled',
      })
      await seedSender({
        id: 'route-disabled-sender',
        tenantId: TENANT_A,
        credentialsEnc: credentialsRouteDisabled,
        status: 'active',
      })
      await seedSender({
        id: 'active-b',
        tenantId: TENANT_B,
        credentialsEnc: credentialsTenantB,
        status: 'active',
      })

      await seedRoute({
        id: 'route-1',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'disabled-sender',
      })
      await seedRoute({
        id: 'route-2',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 2,
        senderId: 'active-2',
      })
      await seedRoute({
        id: 'route-3',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 3,
        senderId: 'cooling-sender',
      })
      await seedRoute({
        id: 'route-4',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 4,
        senderId: 'active-1',
      })
      await seedRoute({
        id: 'route-5',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 5,
        senderId: 'route-disabled-sender',
        enabled: false,
      })
      await seedRoute({
        id: 'route-b1',
        tenantId: TENANT_B,
        purpose: 'otp',
        priority: 1,
        senderId: 'active-b',
      })

      const service = new ChannelsService(
        new D1ChannelsRepo(drizzle(env.DB)),
        env.OTP_ENC_KEY,
        createFakeLogger().logger,
      )

      const routes = await service.listActiveRoutesWithCredentials(
        TENANT_A,
        'otp',
      )

      expect(routes.map((route) => route.senderId)).toEqual([
        'active-2',
        'active-1',
      ])
      expect(routes.map((route) => route.priority)).toEqual([2, 4])
      expect(routes.map((route) => route.credentials)).toEqual([
        { token: 'active-two' },
        { token: 'active-one' },
      ])
      expect(routes.every((route) => !('credentialsEnc' in route))).toBe(true)
      expect(routes.some((route) => route.tenantId === TENANT_B)).toBe(false)
    })
  })

  describe('ChannelsService + D1 hasActiveRoute', () => {
    function d1ChannelsService(): ChannelsService {
      return new ChannelsService(
        new D1ChannelsRepo(drizzle(env.DB)),
        env.OTP_ENC_KEY,
        createFakeLogger().logger,
      )
    }

    it('returns true for an enabled route with an active sender', async () => {
      await seedSender({
        id: 'has-active-route-sender',
        tenantId: TENANT_A,
        // Never decrypted on this path: the column is intentionally opaque.
        credentialsEnc: 'unused-has-active-route-ciphertext',
        status: 'active',
      })
      await seedRoute({
        id: 'has-active-route',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'has-active-route-sender',
      })

      await expect(
        d1ChannelsService().hasActiveRoute(TENANT_A, 'otp'),
      ).resolves.toBe(true)
    })

    it('returns false for disabled routes, non-active senders and other tenants', async () => {
      await seedSender({
        id: 'has-active-route-active',
        tenantId: TENANT_A,
        credentialsEnc: 'unused-has-active-route-active',
        status: 'active',
      })
      await seedSender({
        id: 'has-active-route-cooling',
        tenantId: TENANT_A,
        credentialsEnc: 'unused-has-active-route-cooling',
        status: 'cooling_down',
      })
      await seedRoute({
        id: 'has-active-route-cooling-route',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'has-active-route-cooling',
      })
      await seedRoute({
        id: 'has-active-route-disabled-route',
        tenantId: TENANT_A,
        purpose: 'notification',
        priority: 1,
        senderId: 'has-active-route-active',
        enabled: false,
      })

      const service = d1ChannelsService()

      // Enabled route whose sender is cooling down.
      await expect(
        service.hasActiveRoute(TENANT_A, 'otp'),
      ).resolves.toBe(false)
      // Disabled route whose sender is active.
      await expect(
        service.hasActiveRoute(TENANT_A, 'notification'),
      ).resolves.toBe(false)
      // Another tenant can never see TENANT_A's routes.
      await expect(
        service.hasActiveRoute(TENANT_B, 'otp'),
      ).resolves.toBe(false)
    })

    it('counts only senders whose provider serves the requested recipient channel', async () => {
      await seedSender({
        id: 'has-active-route-wa',
        tenantId: TENANT_A,
        providerType: 'waha',
        credentialsEnc: 'unused-has-active-route-wa',
      })
      await seedSender({
        id: 'has-active-route-email',
        tenantId: TENANT_A,
        providerType: 'email_webhook',
        senderIdentifier: 'otp@hooks.example.com',
        credentialsEnc: 'unused-has-active-route-email',
      })
      // otp: WhatsApp only. notification: email only.
      await seedRoute({
        id: 'has-active-route-wa-otp',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'has-active-route-wa',
      })
      await seedRoute({
        id: 'has-active-route-email-notif',
        tenantId: TENANT_A,
        purpose: 'notification',
        priority: 1,
        senderId: 'has-active-route-email',
      })

      const service = d1ChannelsService()

      await expect(
        service.hasActiveRoute(TENANT_A, 'otp', 'whatsapp'),
      ).resolves.toBe(true)
      await expect(
        service.hasActiveRoute(TENANT_A, 'otp', 'email'),
      ).resolves.toBe(false)
      await expect(
        service.hasActiveRoute(TENANT_A, 'notification', 'email'),
      ).resolves.toBe(true)
      await expect(
        service.hasActiveRoute(TENANT_A, 'notification', 'whatsapp'),
      ).resolves.toBe(false)
      // Without a channel any active route counts (backwards compatible).
      await expect(
        service.hasActiveRoute(TENANT_A, 'otp'),
      ).resolves.toBe(true)
      await expect(
        service.hasActiveRoute(TENANT_A, 'notification'),
      ).resolves.toBe(true)
      // The channel filter never widens tenant scope.
      await expect(
        service.hasActiveRoute(TENANT_B, 'notification', 'email'),
      ).resolves.toBe(false)
    })
    it('counts a resend sender as an email route', async () => {
      await seedSender({
        id: 'has-active-route-resend',
        tenantId: TENANT_A,
        providerType: 'resend',
        senderIdentifier: 'otp@mail.example.com',
        credentialsEnc: 'unused-has-active-route-resend',
      })
      await seedRoute({
        id: 'has-active-route-resend-otp',
        tenantId: TENANT_A,
        purpose: 'otp',
        priority: 1,
        senderId: 'has-active-route-resend',
      })

      const service = d1ChannelsService()

      await expect(
        service.hasActiveRoute(TENANT_A, 'otp', 'email'),
      ).resolves.toBe(true)
      await expect(
        service.hasActiveRoute(TENANT_A, 'otp', 'whatsapp'),
      ).resolves.toBe(false)
      await expect(
        service.hasActiveRoute(TENANT_B, 'otp', 'email'),
      ).resolves.toBe(false)
    })
  })

  describe('providerDeliveryChannel', () => {
    it('maps every provider to exactly one recipient channel', () => {
      const mapping = Object.fromEntries(
        (
          ['mock_wa', 'fonnte', 'waba', 'waha', 'email_webhook', 'resend'] as const
        ).map(
          (providerType) => [providerType, providerDeliveryChannel(providerType)],
        ),
      )

      expect(mapping).toEqual({
        mock_wa: 'whatsapp',
        fonnte: 'whatsapp',
        waba: 'whatsapp',
        waha: 'whatsapp',
        email_webhook: 'email',
        resend: 'email',
      })
    })
  })

  describe('security matrix & observability', () => {
    it('returns 401 without a key and for a revoked key', async () => {
      const endpoints: ReadonlyArray<{
        readonly label: string
        readonly method: string
        readonly path: string
        readonly body?: unknown
      }> = [
        {
          label: 'POST sender',
          method: 'POST',
          path: '/v1/channels/senders',
          body: {
            name: 'Unauthorized sender',
            providerType: 'mock_wa',
            senderIdentifier: '+628123456789',
            credentials: {},
          },
        },
        {
          label: 'GET senders',
          method: 'GET',
          path: '/v1/channels/senders',
        },
        {
          label: 'PUT routes',
          method: 'PUT',
          path: '/v1/channels/routes',
          body: { purpose: 'otp', routes: [] },
        },
      ]

      for (const endpoint of endpoints) {
        for (const apiKey of [undefined, KEY_REVOKED] as const) {
          const init =
            endpoint.body === undefined
              ? apiKey === undefined
                ? { method: endpoint.method }
                : keyedInit(apiKey, { method: endpoint.method })
              : jsonInit(endpoint.method, endpoint.body, apiKey)

          const response = await testApp.request(endpoint.path, init, env)

          expect(response.status, `${endpoint.label} (${String(apiKey)})`).toBe(
            401,
          )
          expect(response.headers.get('content-type')).toContain(
            PROBLEM_CONTENT_TYPE,
          )
          const problem = await readJson<ProblemBody>(response)
          expect(problem.code).toBe('UNAUTHENTICATED')
          expect(problem.status).toBe(401)
        }
      }
    })

    it('returns 403 when channel:read writes or message:read reads channels', async () => {
      const postResponse = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Forbidden sender',
            providerType: 'mock_wa',
            senderIdentifier: '+628123456789',
            credentials: {},
          },
          KEY_READ,
        ),
        env,
      )
      expect(postResponse.status).toBe(403)
      expect((await readJson<ProblemBody>(postResponse)).code).toBe('FORBIDDEN')

      const putResponse = await testApp.request(
        '/v1/channels/routes',
        jsonInit('PUT', { purpose: 'otp', routes: [] }, KEY_READ),
        env,
      )
      expect(putResponse.status).toBe(403)
      expect((await readJson<ProblemBody>(putResponse)).code).toBe('FORBIDDEN')

      const getResponse = await testApp.request(
        '/v1/channels/senders',
        keyedInit(KEY_MESSAGE_READ),
        env,
      )
      expect(getResponse.status).toBe(403)
      expect((await readJson<ProblemBody>(getResponse)).code).toBe('FORBIDDEN')
    })

    it('never logs credentials, ciphertext or API keys', async () => {
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      const fonnteResponse = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Observed Fonnte sender',
            providerType: 'fonnte',
            senderIdentifier: '+628123456789',
            credentials: { token: FONNTE_TOKEN },
          },
          KEY_A,
        ),
        env,
      )
      expect(fonnteResponse.status).toBe(201)
      const fonnteSender = await readJson<SenderBody>(fonnteResponse)

      const emailResponse = await testApp.request(
        '/v1/channels/senders',
        jsonInit(
          'POST',
          {
            name: 'Observed email sender',
            providerType: 'email_webhook',
            senderIdentifier: 'sender@example.com',
            credentials: { url: EMAIL_URL, bearerToken: EMAIL_BEARER },
          },
          KEY_A,
        ),
        env,
      )
      expect(emailResponse.status).toBe(201)
      const emailSender = await readJson<SenderBody>(emailResponse)

      const listResponse = await testApp.request(
        '/v1/channels/senders?limit=2',
        keyedInit(KEY_A),
        env,
      )
      expect(listResponse.status).toBe(200)

      const routesResponse = await testApp.request(
        '/v1/channels/routes',
        jsonInit(
          'PUT',
          {
            purpose: 'otp',
            routes: [
              { senderId: fonnteSender.id },
              { senderId: emailSender.id },
            ],
          },
          KEY_A,
        ),
        env,
      )
      expect(routesResponse.status).toBe(200)

      const fonnteCiphertext = await selectSenderCredentials(
        fonnteSender.id,
        TENANT_A,
      )
      const emailCiphertext = await selectSenderCredentials(
        emailSender.id,
        TENANT_A,
      )

      const lines = [
        ...debug.mock.calls,
        ...info.mock.calls,
        ...warn.mock.calls,
        ...error.mock.calls,
      ]
        .map((call) => call[0])
        .filter((value): value is string => typeof value === 'string')

      const serialized = lines.join('\n')
      expect(serialized).toContain('request.completed')
      expect(serialized).toContain('channels.sender.created')
      expect(serialized).toContain('channels.routes.replaced')

      expect(serialized).not.toContain(KEY_A)
      expect(serialized).not.toContain(KEY_B)
      expect(serialized).not.toContain(KEY_READ)
      expect(serialized).not.toContain(KEY_MESSAGE_READ)
      expect(serialized).not.toContain(KEY_REVOKED)
      expect(serialized).not.toContain(FONNTE_TOKEN)
      expect(serialized).not.toContain(EMAIL_URL)
      expect(serialized).not.toContain(EMAIL_BEARER)
      expect(serialized).not.toContain('credentials_enc')
      expect(serialized).not.toContain('credentialsEnc')

      expect(fonnteCiphertext).not.toBeNull()
      expect(emailCiphertext).not.toBeNull()
      expect(serialized).not.toContain(fonnteCiphertext)
      expect(serialized).not.toContain(emailCiphertext)
    })
  })

})
