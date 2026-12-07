/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Root application wiring (T17).
 *
 * Exercises the REAL `app` from `src/app.ts` (global middleware order, RFC 9457
 * `notFound` / `onError`, secure headers, CORS, body limit) and the
 * pre-compiled RPC client inside `@cloudflare/vitest-pool-workers`, against
 * the local D1 database created by `applyD1Migrations`. Nothing is mocked.
 */

import { applyD1Migrations, env } from 'cloudflare:test'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest'

import { app, handleError, MAX_BODY_BYTES } from '../src/app'
import { hcWithType, type Client } from '../src/client'
import { requestContext } from '../src/middleware/request-context'
import type { Permission } from '../src/shared/authz'
import { sha256Hex } from '../src/shared/crypto'
import { PROBLEM_CONTENT_TYPE } from '../src/shared/errors'
import { createRouter } from '../src/shared/router'

const ISO_NOW = '2026-12-07T00:00:00.000Z'
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const TENANT_ID = 'tenant-app-errors'
const API_KEY_ID = 'key-app-errors'
const API_KEY = `klr_live_${'ab'.repeat(32)}`
const API_KEY_PERMISSIONS: readonly Permission[] = [
  'identity:manage',
  'message:send',
]

/** First entry of `ALLOWED_ORIGINS` in `wrangler.jsonc`. */
const ALLOWED_ORIGIN = 'http://localhost:3000'
const DISALLOWED_ORIGIN = 'https://evil.example'

const MALFORMED_JSON = '{invalid json'
const LEAKY_ERROR_MESSAGE =
  'SELECT * FROM api_keys WHERE key_hash = deadbeef /* +628123456789 */'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ProblemBody {
  readonly type: string
  readonly title: string
  readonly status: number
  readonly detail: string
  readonly instance: string
  readonly code: string
  readonly requestId: string
}

interface ExpectedProblem {
  readonly status: number
  readonly code: string
  readonly instance: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse and shape-check an RFC 9457 body without any type assertion. */
async function readProblem(response: Response): Promise<ProblemBody> {
  expect(response.headers.get('content-type')).toBe(PROBLEM_CONTENT_TYPE)

  const body: unknown = await response.json()
  if (!isRecord(body)) throw new Error('Problem body must be a JSON object')

  const { type, title, status, detail, instance, code, requestId } = body
  if (
    typeof type !== 'string' ||
    typeof title !== 'string' ||
    typeof status !== 'number' ||
    typeof detail !== 'string' ||
    typeof instance !== 'string' ||
    typeof code !== 'string' ||
    typeof requestId !== 'string'
  ) {
    throw new Error('Problem body is missing RFC 9457 members')
  }

  return { type, title, status, detail, instance, code, requestId }
}

async function expectProblem(
  response: Response,
  expected: ExpectedProblem,
): Promise<ProblemBody> {
  expect(response.status).toBe(expected.status)

  const problem = await readProblem(response)
  expect(problem).toMatchObject({
    type: `https://kuller.dev/problems/${expected.code.toLowerCase()}`,
    status: expected.status,
    code: expected.code,
    instance: expected.instance,
  })
  expect(problem.title.length).toBeGreaterThan(0)
  expect(problem.detail.length).toBeGreaterThan(0)
  expect(problem.requestId).toMatch(UUID_PATTERN)
  // The correlation id set by `requestContext` survives error responses.
  expect(response.headers.get('x-request-id')).toBe(problem.requestId)

  return problem
}

function jsonHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({ 'content-type': 'application/json', ...extra })
}

async function seedTenant(): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tenants (id, name, status, webhook_url, webhook_secret_enc, created_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  )
    .bind(TENANT_ID, 'App wiring tenant', 'active', ISO_NOW)
    .run()
}

async function seedApiKey(): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, permissions_json, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
  )
    .bind(
      API_KEY_ID,
      TENANT_ID,
      'App wiring key',
      API_KEY.slice(0, 17),
      await sha256Hex(API_KEY),
      JSON.stringify(API_KEY_PERMISSIONS),
      ISO_NOW,
    )
    .run()
}

async function countRows(table: 'api_keys' | 'messages' | 'idempotency_keys'): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM ${table} WHERE tenant_id = ?`,
  )
    .bind(TENANT_ID)
    .first<{ total: number }>()
  return row?.total ?? 0
}

/**
 * Test-only probe that reuses the real root error handler. Routes are never
 * added to the shared `app`, so the production route tree stays untouched.
 */
const errorProbe = createRouter()
  .use('*', requestContext)
  .get('/probe/constraint', () => {
    throw new Error('Failed query: insert into "api_keys" ...', {
      cause: new Error(
        'D1_ERROR: UNIQUE constraint failed: api_keys.key_hash: SQLITE_CONSTRAINT',
      ),
    })
  })
  .get('/probe/foreign-key', () => {
    throw new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT')
  })
  .get('/probe/unexpected', () => {
    throw new TypeError(LEAKY_ERROR_MESSAGE)
  })
errorProbe.onError(handleError)

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

beforeEach(async () => {
  await seedTenant()
  await seedApiKey()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Malformed JSON -> 422 VALIDATION (§4.3)
// ---------------------------------------------------------------------------

describe('malformed JSON bodies on validated routes', () => {
  it('POST /v1/identity/api-keys answers 422 VALIDATION problem+json', async () => {
    const response = await app.request(
      '/v1/identity/api-keys',
      {
        method: 'POST',
        headers: jsonHeaders({ 'x-api-key': API_KEY }),
        body: MALFORMED_JSON,
      },
      env,
    )

    const problem = await expectProblem(response, {
      status: 422,
      code: 'VALIDATION',
      instance: '/v1/identity/api-keys',
    })
    // Hono's internal parser message never reaches the client.
    expect(problem.detail).not.toMatch(/malformed json in request body/i)
    expect(await countRows('api_keys')).toBe(1)
  })

  it('POST /v1/otp/send answers 422 VALIDATION and persists nothing', async () => {
    const response = await app.request(
      '/v1/otp/send',
      {
        method: 'POST',
        headers: jsonHeaders({
          'x-api-key': API_KEY,
          'idempotency-key': 'idem-malformed-json',
        }),
        body: MALFORMED_JSON,
      },
      env,
    )

    await expectProblem(response, {
      status: 422,
      code: 'VALIDATION',
      instance: '/v1/otp/send',
    })
    expect(await countRows('messages')).toBe(0)
    expect(await countRows('idempotency_keys')).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// notFound
// ---------------------------------------------------------------------------

describe('notFound', () => {
  it('GET /unknown answers 404 NOT_FOUND problem+json', async () => {
    const response = await app.request('/unknown', {}, env)

    await expectProblem(response, {
      status: 404,
      code: 'NOT_FOUND',
      instance: '/unknown',
    })
  })

  it('GET /v1/does-not-exist answers 404 NOT_FOUND for an authenticated caller', async () => {
    const response = await app.request(
      '/v1/does-not-exist',
      { headers: { 'x-api-key': API_KEY } },
      env,
    )

    await expectProblem(response, {
      status: 404,
      code: 'NOT_FOUND',
      instance: '/v1/does-not-exist',
    })
  })

  it('denies unknown /v1/* paths with 401 before route resolution when no key is sent', async () => {
    const response = await app.request('/v1/does-not-exist', {}, env)

    await expectProblem(response, {
      status: 401,
      code: 'UNAUTHENTICATED',
      instance: '/v1/does-not-exist',
    })
  })
})

// ---------------------------------------------------------------------------
// Root onError mapping
// ---------------------------------------------------------------------------

describe('root onError', () => {
  it('maps an oversized body to a 413 PAYLOAD_TOO_LARGE problem before authentication runs', async () => {
    const response = await app.request(
      '/v1/identity/api-keys',
      {
        method: 'POST',
        headers: jsonHeaders(),
        body: 'x'.repeat(MAX_BODY_BYTES + 1),
      },
      env,
    )

    const problem = await expectProblem(response, {
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      instance: '/v1/identity/api-keys',
    })
    expect(problem.detail).toContain(String(MAX_BODY_BYTES))
  })

  it('maps a UNIQUE constraint failure in the D1 cause chain to 409 CONFLICT', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const response = await errorProbe.request('/probe/constraint', {}, env)

    const problem = await expectProblem(response, {
      status: 409,
      code: 'CONFLICT',
      instance: '/probe/constraint',
    })
    expect(problem.detail).not.toMatch(/constraint|api_keys/i)
  })

  it('maps a FOREIGN KEY constraint failure to 409 CONFLICT', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const response = await errorProbe.request('/probe/foreign-key', {}, env)

    await expectProblem(response, {
      status: 409,
      code: 'CONFLICT',
      instance: '/probe/foreign-key',
    })
  })

  it('answers 500 INTERNAL generically and logs without the raw error message', async () => {
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)

    const response = await errorProbe.request('/probe/unexpected', {}, env)

    const problem = await expectProblem(response, {
      status: 500,
      code: 'INTERNAL',
      instance: '/probe/unexpected',
    })
    expect(problem.detail).toBe('An unexpected error occurred.')
    expect(JSON.stringify(problem)).not.toContain('key_hash')

    const lines = errorSpy.mock.calls.map((call) => String(call[0]))
    const unhandled = lines.find((line) =>
      line.includes('"request.unhandled_error"'),
    )
    expect(unhandled).toBeDefined()

    const entry: unknown = JSON.parse(unhandled ?? '{}')
    expect(entry).toMatchObject({
      level: 'error',
      msg: 'request.unhandled_error',
      error_code: 'INTERNAL',
      error_name: 'TypeError',
      request_id: problem.requestId,
    })
    if (!isRecord(entry)) throw new Error('Log entry must be a JSON object')
    expect(Array.isArray(entry['stack'])).toBe(true)

    for (const line of lines) {
      expect(line).not.toContain('key_hash')
      expect(line).not.toContain('628123456789')
    }
  })
})

// ---------------------------------------------------------------------------
// Public surface: /health, secure headers, CORS, webhooks
// ---------------------------------------------------------------------------

describe('public surface and global middleware', () => {
  it('GET /health answers 200 with secure headers and ignores API keys', async () => {
    const response = await app.request(
      '/health',
      { headers: { 'x-api-key': 'klr_live_not-a-real-key' } },
      env,
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
    expect(response.headers.get('x-request-id')).toMatch(UUID_PATTERN)

    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('strict-transport-security')).toContain(
      'max-age=',
    )
    expect(response.headers.get('cross-origin-opener-policy')).toBe(
      'same-origin',
    )
  })

  it('keeps secure headers on error responses', async () => {
    const response = await app.request('/unknown', {}, env)

    expect(response.status).toBe(404)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  })

  it('reflects only allowlisted origins from ALLOWED_ORIGINS, never with credentials', async () => {
    const allowed = await app.request(
      '/health',
      { headers: { origin: ALLOWED_ORIGIN } },
      env,
    )
    expect(allowed.headers.get('access-control-allow-origin')).toBe(
      ALLOWED_ORIGIN,
    )
    expect(allowed.headers.get('access-control-allow-credentials')).toBeNull()
    expect(allowed.headers.get('vary')).toContain('Origin')

    const denied = await app.request(
      '/health',
      { headers: { origin: DISALLOWED_ORIGIN } },
      env,
    )
    expect(denied.status).toBe(200)
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers CORS preflight for /v1/* without requiring an API key', async () => {
    const response = await app.request(
      '/v1/otp/send',
      {
        method: 'OPTIONS',
        headers: {
          origin: ALLOWED_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers':
            'content-type,x-api-key,idempotency-key',
        },
      },
      env,
    )

    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(
      ALLOWED_ORIGIN,
    )
    expect(response.headers.get('access-control-allow-headers')).toContain(
      'X-Api-Key',
    )
    expect(response.headers.get('access-control-allow-methods')).toContain(
      'POST',
    )
  })

  it('POST /webhooks/inbound/fonnte reaches the webhooks service without API-key authentication', async () => {
    const response = await app.request(
      '/webhooks/inbound/fonnte',
      {
        method: 'POST',
        // Well-formed signature, unknown provider message id: the service gets
        // past the header check and performs the D1 correlation lookup.
        headers: jsonHeaders({ 'x-signature-256': `sha256=${'0'.repeat(64)}` }),
        body: JSON.stringify({
          eventId: 'evt-app-wiring',
          providerMessageId: 'provider-msg-app-wiring',
          status: 'DELIVERED',
        }),
      },
      env,
    )

    // `UNAUTHENTICATED` would mean `authenticate` ran on /webhooks/*; a `500`
    // would mean `services` did not attach the D1-backed `c.var.svc`. The
    // webhooks service itself rejects the unknown callback (anti-enumeration).
    const problem = await expectProblem(response, {
      status: 401,
      code: 'INVALID_SIGNATURE',
      instance: '/webhooks/inbound/fonnte',
    })
    expect(problem.code).not.toBe('UNAUTHENTICATED')
  })
})

// ---------------------------------------------------------------------------
// Pre-compiled RPC client
// ---------------------------------------------------------------------------

describe('hcWithType RPC client', () => {
  const client = hcWithType('http://kuller.test', {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      app.request(input, init, env),
  })

  it('is typed from AppType', () => {
    expectTypeOf(client).toEqualTypeOf<Client>()
    expectTypeOf(client.health.$get).toBeFunction()
    expectTypeOf(client.v1.otp.send.$post).toBeFunction()
    expectTypeOf(client.v1.messages[':id'].$get).toBeFunction()
    expectTypeOf(client.v1.identity['api-keys'].$post).toBeFunction()
    expectTypeOf(client.webhooks.inbound[':provider'].$post).toBeFunction()
  })

  it('calls GET /health with a typed JSON body', async () => {
    const response = await client.health.$get()

    expect(response.status).toBe(200)
    // `/health` also documents a `429` problem body; narrowing on the status
    // proves the client carries the per-status response types.
    if (response.status !== 200) throw new Error('Expected 200 OK')

    const body = await response.json()
    expectTypeOf(body).toEqualTypeOf<{ status: 'ok' }>()
    expect(body).toEqual({ status: 'ok' })
  })

  it('calls an authenticated /v1 route through the typed client', async () => {
    const response = await client.v1.identity['api-keys'].$post(
      { json: { name: 'rpc smoke key', permissions: ['message:read'] } },
      { headers: { 'X-Api-Key': API_KEY } },
    )

    expect(response.status).toBe(201)
    if (response.status !== 201) throw new Error('Expected 201 Created')

    const created = await response.json()
    expect(created.key).toMatch(/^klr_live_[0-9a-f]{64}$/)
    expect(created.apiKey.permissions).toEqual(['message:read'])
  })
})
