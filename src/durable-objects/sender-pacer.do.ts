/**
 * `SenderPacerDO` — per-sender anti-ban pacing and daily warm-up cap.
 *
 * One Durable Object instance is addressed by `senderId` (see PRD §5.2), so
 * every read/modify/write below is serialized by the object's input gate.
 * There is deliberately no `fetch`, timer, or other non-storage `await`
 * between `loadState()` and `storage.put()`: that is what makes
 * `POST /acquire` atomic without an explicit storage transaction.
 *
 * Contract (PRD §5.3):
 *   POST /acquire  { baseDelayMs, jitterMs, dailyCap }
 *     -> 200 { allowed: true }
 *     -> 200 { allowed: false, retryAfterSec, reason: 'COOLDOWN' | 'DAILY_CAP' | 'PACING' }
 *   POST /cooldown { durationMs } -> 200 status snapshot
 *   GET  /status                 -> 200 status snapshot
 */

import { DurableObject } from 'cloudflare:workers'

const PACER_STATE_KEY = 'pacer_state'

/** WIB is UTC+7 with no daylight saving time. */
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000

/** Mirrors the sender limits enforced by the channels module. */
const MAX_DELAY_MS = 3_600_000
const MIN_DAILY_CAP = 1
const MAX_DAILY_CAP = 100_000

/** Bounds for `POST /cooldown`; one day is the longest useful cooldown. */
const MIN_COOLDOWN_MS = 1
const MAX_COOLDOWN_MS = 86_400_000

const DAILY_CAP_RETRY_SEC = 3600

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'

const ACQUIRE_KEYS: readonly string[] = ['baseDelayMs', 'jitterMs', 'dailyCap']
const COOLDOWN_KEYS: readonly string[] = ['durationMs']

interface PacerState {
  nextAvailableAtMs: number
  dailyDate: string
  dailySentCount: number
  cooldownUntilMs: number
}

export interface AcquireInput {
  readonly baseDelayMs: number
  readonly jitterMs: number
  readonly dailyCap: number
}

export interface CooldownInput {
  readonly durationMs: number
}

export interface PacerStatusSnapshot {
  readonly nextAvailableAtMs: number
  readonly dailyDate: string
  readonly dailySentCount: number
  readonly cooldownUntilMs: number
}

export type AcquireDenialReason = 'COOLDOWN' | 'DAILY_CAP' | 'PACING'

export interface AcquireAllowedResponse {
  readonly allowed: true
}

export interface AcquireDeniedResponse {
  readonly allowed: false
  readonly retryAfterSec: number
  readonly reason: AcquireDenialReason
}

export type AcquireResponse = AcquireAllowedResponse | AcquireDeniedResponse

type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false }

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isBoundedInteger(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return isNonNegativeSafeInteger(value) && value >= min && value <= max
}

function hasExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[],
): boolean {
  const actualKeys = Object.keys(value)
  return (
    actualKeys.length === expectedKeys.length &&
    expectedKeys.every((key) => Object.hasOwn(value, key))
  )
}

function isWibDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function wibDate(nowMs: number): string {
  return new Date(nowMs + WIB_OFFSET_MS).toISOString().slice(0, 10)
}

function createEmptyState(nowMs: number): PacerState {
  return {
    nextAvailableAtMs: 0,
    dailyDate: wibDate(nowMs),
    dailySentCount: 0,
    cooldownUntilMs: 0,
  }
}

function isPacerState(value: unknown): value is PacerState {
  if (!isJsonObject(value)) return false

  return (
    isNonNegativeSafeInteger(value.nextAvailableAtMs) &&
    isWibDate(value.dailyDate) &&
    isNonNegativeSafeInteger(value.dailySentCount) &&
    isNonNegativeSafeInteger(value.cooldownUntilMs)
  )
}

function parseAcquireInput(value: unknown): AcquireInput | null {
  if (!isJsonObject(value) || !hasExactKeys(value, ACQUIRE_KEYS)) return null

  const baseDelayMs = value.baseDelayMs
  const jitterMs = value.jitterMs
  const dailyCap = value.dailyCap

  if (!isBoundedInteger(baseDelayMs, 0, MAX_DELAY_MS)) return null
  if (!isBoundedInteger(jitterMs, 0, MAX_DELAY_MS)) return null
  if (!isBoundedInteger(dailyCap, MIN_DAILY_CAP, MAX_DAILY_CAP)) return null

  return { baseDelayMs, jitterMs, dailyCap }
}

function parseCooldownInput(value: unknown): CooldownInput | null {
  if (!isJsonObject(value) || !hasExactKeys(value, COOLDOWN_KEYS)) return null

  const durationMs = value.durationMs
  if (!isBoundedInteger(durationMs, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS)) {
    return null
  }

  return { durationMs }
}

/**
 * Uniform float in `[0, 1)` derived from 32 random bits (never `Math.random`).
 * Scaling by `jitterMs + 1` and flooring yields an integer in
 * `[0, jitterMs]`, so a zero jitter is always exactly zero.
 */
function randomJitterMs(jitterMs: number): number {
  if (jitterMs === 0) return 0

  const buffer = new Uint32Array(1)
  crypto.getRandomValues(buffer)

  const random = buffer[0]
  if (random === undefined) return 0

  return Math.floor((random / 0x1_0000_0000) * (jitterMs + 1))
}

function toStatusSnapshot(
  state: PacerState,
  nowMs: number,
): PacerStatusSnapshot {
  const todayWib = wibDate(nowMs)
  const dayChanged = state.dailyDate !== todayWib

  return {
    nextAvailableAtMs: state.nextAvailableAtMs,
    dailyDate: dayChanged ? todayWib : state.dailyDate,
    dailySentCount: dayChanged ? 0 : state.dailySentCount,
    cooldownUntilMs: state.cooldownUntilMs,
  }
}

async function readJsonBody(request: Request): Promise<JsonParseResult> {
  try {
    const value: unknown = await request.json()
    return { ok: true, value }
  } catch {
    return { ok: false }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': JSON_CONTENT_TYPE },
  })
}

function invalidJsonResponse(): Response {
  return jsonResponse({ error: 'INVALID_JSON' }, 400)
}

function invalidInputResponse(): Response {
  return jsonResponse({ error: 'INVALID_INPUT' }, 400)
}

function notFoundResponse(): Response {
  return jsonResponse({ error: 'NOT_FOUND' }, 404)
}

function methodNotAllowedResponse(allow: 'POST' | 'GET'): Response {
  return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
    status: 405,
    headers: {
      'content-type': JSON_CONTENT_TYPE,
      allow,
    },
  })
}

export class SenderPacerDO extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)

    if (pathname === '/acquire') {
      if (request.method !== 'POST') return methodNotAllowedResponse('POST')
      return this.handleAcquire(request)
    }

    if (pathname === '/cooldown') {
      if (request.method !== 'POST') return methodNotAllowedResponse('POST')
      return this.handleCooldown(request)
    }

    if (pathname === '/status') {
      if (request.method !== 'GET') return methodNotAllowedResponse('GET')
      return this.handleStatus()
    }

    return notFoundResponse()
  }

  private async handleAcquire(request: Request): Promise<Response> {
    const parsed = await readJsonBody(request)
    if (!parsed.ok) return invalidJsonResponse()

    const input = parseAcquireInput(parsed.value)
    if (input === null) return invalidInputResponse()

    const nowMs = Date.now()
    const state = await this.loadState(nowMs)

    if (state.cooldownUntilMs > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((state.cooldownUntilMs - nowMs) / 1000),
      )
      const denied: AcquireDeniedResponse = {
        allowed: false,
        retryAfterSec,
        reason: 'COOLDOWN',
      }
      return jsonResponse(denied)
    }

    const todayWib = wibDate(nowMs)
    if (state.dailyDate !== todayWib) {
      state.dailyDate = todayWib
      state.dailySentCount = 0
    }

    if (state.dailySentCount >= input.dailyCap) {
      const denied: AcquireDeniedResponse = {
        allowed: false,
        retryAfterSec: DAILY_CAP_RETRY_SEC,
        reason: 'DAILY_CAP',
      }
      return jsonResponse(denied)
    }

    if (state.nextAvailableAtMs > nowMs) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((state.nextAvailableAtMs - nowMs) / 1000),
      )
      const denied: AcquireDeniedResponse = {
        allowed: false,
        retryAfterSec,
        reason: 'PACING',
      }
      return jsonResponse(denied)
    }

    const jitter = randomJitterMs(input.jitterMs)
    state.nextAvailableAtMs = nowMs + input.baseDelayMs + jitter
    state.dailySentCount += 1

    await this.ctx.storage.put(PACER_STATE_KEY, state)

    const allowed: AcquireAllowedResponse = { allowed: true }
    return jsonResponse(allowed)
  }

  private async handleCooldown(request: Request): Promise<Response> {
    const parsed = await readJsonBody(request)
    if (!parsed.ok) return invalidJsonResponse()

    const input = parseCooldownInput(parsed.value)
    if (input === null) return invalidInputResponse()

    const nowMs = Date.now()
    const state = await this.loadState(nowMs)
    const requestedUntilMs = nowMs + input.durationMs

    // A short cooldown must never shorten a longer active cooldown.
    if (requestedUntilMs > state.cooldownUntilMs) {
      state.cooldownUntilMs = requestedUntilMs
      await this.ctx.storage.put(PACER_STATE_KEY, state)
    }

    return jsonResponse(toStatusSnapshot(state, nowMs))
  }

  private async handleStatus(): Promise<Response> {
    const nowMs = Date.now()
    const state = await this.loadState(nowMs)
    return jsonResponse(toStatusSnapshot(state, nowMs))
  }

  private async loadState(nowMs: number): Promise<PacerState> {
    const stored: unknown = await this.ctx.storage.get(PACER_STATE_KEY)
    if (!isPacerState(stored)) return createEmptyState(nowMs)

    return {
      nextAvailableAtMs: stored.nextAvailableAtMs,
      dailyDate: stored.dailyDate,
      dailySentCount: stored.dailySentCount,
      cooldownUntilMs: stored.cooldownUntilMs,
    }
  }
}
