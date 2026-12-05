/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * T14 — `SenderPacerDO` against the real `SENDER_PACER` binding.
 *
 * Every test talks to an actual Durable Object instance through
 * `@cloudflare/vitest-pool-workers`; nothing is mocked and no test waits on a
 * real timer. Pacing windows are asserted through `retryAfterSec`, day rollover
 * is asserted by moving the system clock, and sender isolation is asserted by
 * using separate stub names.
 */

import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'

const PACER_ORIGIN = 'https://pacer.internal'
const JSON_HEADERS = { 'content-type': 'application/json' }

interface AcquireInput {
  readonly baseDelayMs: number
  readonly jitterMs: number
  readonly dailyCap: number
}

function pacerFor(senderId: string): DurableObjectStub {
  return env.SENDER_PACER.getByName(senderId)
}

function requestFor(path: string, init?: RequestInit): Request {
  return new Request(`${PACER_ORIGIN}${path}`, init)
}

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('Value is not JSON serializable')
  return encoded
}

function postJson(
  stub: DurableObjectStub,
  path: string,
  body: unknown,
): Promise<Response> {
  return stub.fetch(
    requestFor(path, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: encodeJson(body),
    }),
  )
}

function acquire(
  stub: DurableObjectStub,
  input: AcquireInput,
): Promise<Response> {
  return postJson(stub, '/acquire', input)
}

function getStatus(stub: DurableObjectStub): Promise<Response> {
  return stub.fetch(requestFor('/status'))
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonObject(
  response: Response,
): Promise<Record<string, unknown>> {
  const value: unknown = await response.json()
  if (!isJsonObject(value)) throw new Error('Expected a JSON object response')
  return value
}

function readNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected a finite number, received ${String(value)}`)
  }
  return value
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SenderPacerDO', () => {
  it('allows the first acquire and paces the immediate second one', async () => {
    const stub = pacerFor('pacer-acquire-pacing')
    const input: AcquireInput = {
      baseDelayMs: 5000,
      jitterMs: 0,
      dailyCap: 10,
    }

    const first = await acquire(stub, input)
    expect(first.status).toBe(200)
    expect(await readJsonObject(first)).toEqual({ allowed: true })

    const second = await acquire(stub, input)
    expect(second.status).toBe(200)

    const body = await readJsonObject(second)
    expect(body.allowed).toBe(false)
    expect(body.reason).toBe('PACING')

    const retryAfterSec = readNumber(body.retryAfterSec)
    expect(retryAfterSec).toBeGreaterThanOrEqual(5)
    expect(retryAfterSec).toBeGreaterThanOrEqual(1)
  })

  it('rejects over-cap acquires with DAILY_CAP before checking pacing', async () => {
    const stub = pacerFor('pacer-daily-cap')
    const input: AcquireInput = {
      baseDelayMs: 5000,
      jitterMs: 0,
      dailyCap: 1,
    }

    const first = await acquire(stub, input)
    expect(await readJsonObject(first)).toEqual({ allowed: true })

    const second = await acquire(stub, input)
    expect(second.status).toBe(200)

    const body = await readJsonObject(second)
    expect(body.allowed).toBe(false)
    expect(body.reason).toBe('DAILY_CAP')
    expect(body.retryAfterSec).toBe(3600)
  })

  it('applies crypto jitter within the inclusive configured window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z')
    vi.setSystemTime(new Date(nowMs))

    const stub = pacerFor('pacer-jitter')
    const acquired = await acquire(stub, {
      baseDelayMs: 1000,
      jitterMs: 5000,
      dailyCap: 10,
    })
    expect(await readJsonObject(acquired)).toEqual({ allowed: true })

    const status = await readJsonObject(await getStatus(stub))
    const nextAvailableAtMs = readNumber(status.nextAvailableAtMs)
    expect(nextAvailableAtMs).toBeGreaterThanOrEqual(nowMs + 1000)
    expect(nextAvailableAtMs).toBeLessThanOrEqual(nowMs + 6000)
  })

  it('denies acquires during cooldown and never shortens an active cooldown', async () => {
    const stub = pacerFor('pacer-cooldown')

    const initial = await postJson(stub, '/cooldown', { durationMs: 60_000 })
    expect(initial.status).toBe(200)

    const initialStatus = await readJsonObject(initial)
    const initialUntilMs = readNumber(initialStatus.cooldownUntilMs)
    const nowMs = Date.now()
    expect(initialUntilMs).toBeGreaterThanOrEqual(nowMs + 59_000)
    expect(initialUntilMs).toBeLessThanOrEqual(nowMs + 61_000)

    const denied = await acquire(stub, {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 10,
    })
    expect(denied.status).toBe(200)

    const deniedBody = await readJsonObject(denied)
    expect(deniedBody.allowed).toBe(false)
    expect(deniedBody.reason).toBe('COOLDOWN')
    expect(readNumber(deniedBody.retryAfterSec)).toBeGreaterThanOrEqual(1)

    const shorter = await postJson(stub, '/cooldown', { durationMs: 1000 })
    expect(shorter.status).toBe(200)

    const shorterStatus = await readJsonObject(shorter)
    expect(readNumber(shorterStatus.cooldownUntilMs)).toBe(initialUntilMs)
  })

  it('persists status across requests and isolates different sender stubs', async () => {
    const senderA = pacerFor('pacer-isolation-a')
    const senderB = pacerFor('pacer-isolation-b')
    const input: AcquireInput = {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 10,
    }

    const initialA = await readJsonObject(await getStatus(senderA))
    expect(initialA.dailySentCount).toBe(0)
    expect(initialA.nextAvailableAtMs).toBe(0)
    expect(initialA.cooldownUntilMs).toBe(0)

    expect(await readJsonObject(await acquire(senderA, input))).toEqual({
      allowed: true,
    })

    const statusA = await readJsonObject(await getStatus(senderA))
    expect(statusA.dailySentCount).toBe(1)
    expect(statusA.dailyDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(readNumber(statusA.nextAvailableAtMs)).toBeGreaterThan(0)

    const statusB = await readJsonObject(await getStatus(senderB))
    expect(statusB.dailySentCount).toBe(0)
    expect(statusB.nextAvailableAtMs).toBe(0)
    expect(statusB.cooldownUntilMs).toBe(0)

    expect(await readJsonObject(await acquire(senderB, input))).toEqual({
      allowed: true,
    })

    const persistedA = await readJsonObject(await getStatus(senderA))
    expect(persistedA.dailySentCount).toBe(1)
    expect(persistedA.nextAvailableAtMs).toBe(statusA.nextAvailableAtMs)
  })

  it('resets the daily counter at the WIB (UTC+7) midnight boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stub = pacerFor('pacer-wib-rollover')

    // 2026-12-04T16:59:59Z === 2026-12-04 23:59:59 WIB.
    vi.setSystemTime(new Date('2026-12-04T16:59:59.000Z'))

    const first = await acquire(stub, {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 1,
    })
    expect(await readJsonObject(first)).toEqual({ allowed: true })

    const before = await readJsonObject(await getStatus(stub))
    expect(before.dailyDate).toBe('2026-12-04')
    expect(before.dailySentCount).toBe(1)

    // 2026-12-04T17:00:00Z === 2026-12-05 00:00:00 WIB.
    vi.setSystemTime(new Date('2026-12-04T17:00:00.000Z'))

    const after = await readJsonObject(await getStatus(stub))
    expect(after.dailyDate).toBe('2026-12-05')
    expect(after.dailySentCount).toBe(0)

    const second = await acquire(stub, {
      baseDelayMs: 0,
      jitterMs: 0,
      dailyCap: 1,
    })
    expect(await readJsonObject(second)).toEqual({ allowed: true })
  })

  it('fails closed for malformed JSON and invalid acquire input', async () => {
    const stub = pacerFor('pacer-validation')

    const malformed = await stub.fetch(
      requestFor('/acquire', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{"baseDelayMs":',
      }),
    )
    expect(malformed.status).toBe(400)
    expect((await readJsonObject(malformed)).error).toBe('INVALID_JSON')

    const invalidBodies: readonly unknown[] = [
      { baseDelayMs: 5000, jitterMs: 0, dailyCap: 0 },
      { baseDelayMs: -1, jitterMs: 0, dailyCap: 10 },
      { baseDelayMs: 1.5, jitterMs: 0, dailyCap: 10 },
      { baseDelayMs: 5000, jitterMs: -1, dailyCap: 10 },
      { baseDelayMs: Number.MAX_SAFE_INTEGER + 1, jitterMs: 0, dailyCap: 10 },
      { baseDelayMs: '5000', jitterMs: 0, dailyCap: 10 },
      { baseDelayMs: 5000, jitterMs: 0, dailyCap: 10, extra: true },
    ]

    for (const body of invalidBodies) {
      const response = await postJson(stub, '/acquire', body)
      expect(response.status).toBe(400)
      expect((await readJsonObject(response)).error).toBe('INVALID_INPUT')
    }
  })

  it('fails closed for invalid cooldown input, paths and methods', async () => {
    const stub = pacerFor('pacer-invalid-routes')

    const invalidDurations: readonly unknown[] = [
      { durationMs: 0 },
      { durationMs: -1 },
      { durationMs: 1.5 },
      { durationMs: '60000' },
      { durationMs: Number.MAX_SAFE_INTEGER + 1 },
      { durationMs: 1000, extra: true },
    ]

    for (const body of invalidDurations) {
      const response = await postJson(stub, '/cooldown', body)
      expect(response.status).toBe(400)
      expect((await readJsonObject(response)).error).toBe('INVALID_INPUT')
    }

    const malformed = await stub.fetch(
      requestFor('/cooldown', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: 'not-json',
      }),
    )
    expect(malformed.status).toBe(400)
    expect((await readJsonObject(malformed)).error).toBe('INVALID_JSON')

    const unknownPath = await stub.fetch(requestFor('/unknown'))
    expect(unknownPath.status).toBe(404)
    expect((await readJsonObject(unknownPath)).error).toBe('NOT_FOUND')

    const wrongAcquireMethod = await stub.fetch(requestFor('/acquire'))
    expect(wrongAcquireMethod.status).toBe(405)
    expect(wrongAcquireMethod.headers.get('allow')).toBe('POST')
    expect((await readJsonObject(wrongAcquireMethod)).error).toBe(
      'METHOD_NOT_ALLOWED',
    )

    const wrongStatusMethod = await postJson(stub, '/status', {})
    expect(wrongStatusMethod.status).toBe(405)
    expect(wrongStatusMethod.headers.get('allow')).toBe('GET')
    expect((await readJsonObject(wrongStatusMethod)).error).toBe(
      'METHOD_NOT_ALLOWED',
    )
  })
})
