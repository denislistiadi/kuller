/**
 * Deterministic in-memory WhatsApp provider used by tests and local flows.
 *
 * There is no network I/O and no module-scope state: every outcome is derived
 * from the request itself.
 *
 * Simulation precedence:
 * 1. `credentials.simulate` (optional, strictly validated) when present.
 * 2. Recipient suffix (PRD T08 uses `0000` for failure):
 *    - `0000` -> `SIMULATED_FAILURE` (retryable, so failover is exercised)
 *    - `0001` -> `RATE_LIMITED` (`429`, retryable)
 *    - `0002` -> `TIMEOUT` (retryable)
 * 3. Otherwise -> success with a `mock_` provider message id.
 */

import {
  elapsedMs,
  isNonEmptyString,
  isPlainRecord,
  providerFailure,
  providerSuccess,
  type ProviderAdapter,
  type ProviderAdapterOptions,
  type ProviderMessageRequest,
  type ProviderSendResult,
} from './types'

export type MockWaSimulationMode =
  | 'success'
  | 'failure'
  | 'rate_limit'
  | 'timeout'

interface MockWaCredentials {
  readonly simulate?: MockWaSimulationMode
}

function isSimulationMode(value: unknown): value is MockWaSimulationMode {
  return (
    value === 'success' ||
    value === 'failure' ||
    value === 'rate_limit' ||
    value === 'timeout'
  )
}

function readCredentials(raw: unknown): MockWaCredentials | null {
  if (raw === undefined || raw === null) return {}
  if (!isPlainRecord(raw)) return null

  const simulate = raw['simulate']
  if (simulate === undefined) return {}
  if (!isSimulationMode(simulate)) return null

  return { simulate }
}

function resolveSimulationMode(
  credentials: MockWaCredentials,
  to: string,
): MockWaSimulationMode {
  if (credentials.simulate !== undefined) return credentials.simulate

  const digits = to.replace(/\D/g, '')
  if (digits.endsWith('0000')) return 'failure'
  if (digits.endsWith('0001')) return 'rate_limit'
  if (digits.endsWith('0002')) return 'timeout'
  return 'success'
}

export class MockWaAdapter implements ProviderAdapter {
  // The registry passes uniform options; the mock intentionally performs no I/O.
  constructor(_options: ProviderAdapterOptions = {}) {}

  async send(
    request: ProviderMessageRequest,
    signal?: AbortSignal,
  ): Promise<ProviderSendResult> {
    const startedAtMs = Date.now()

    if (!isNonEmptyString(request.to)) {
      return providerFailure('MISSING_RECIPIENT', false, elapsedMs(startedAtMs))
    }
    if (!isNonEmptyString(request.text)) {
      return providerFailure('MISSING_MESSAGE', false, elapsedMs(startedAtMs))
    }

    const credentials = readCredentials(request.credentials)
    if (credentials === null) {
      return providerFailure('INVALID_CREDENTIALS', false, elapsedMs(startedAtMs))
    }

    if (signal?.aborted === true) {
      return providerFailure('TIMEOUT', true, elapsedMs(startedAtMs))
    }

    const mode = resolveSimulationMode(credentials, request.to)

    if (mode === 'failure') {
      return providerFailure('SIMULATED_FAILURE', true, elapsedMs(startedAtMs))
    }
    if (mode === 'rate_limit') {
      return providerFailure('RATE_LIMITED', true, elapsedMs(startedAtMs), 429)
    }
    if (mode === 'timeout') {
      return providerFailure('TIMEOUT', true, elapsedMs(startedAtMs))
    }

    return providerSuccess(
      `mock_${crypto.randomUUID()}`,
      elapsedMs(startedAtMs),
    )
  }
}
