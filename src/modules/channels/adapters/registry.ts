/**
 * Provider adapter registry (PRD T08).
 *
 * `createProviderAdapter()` maps every `ProviderType` explicitly and closes the
 * switch with a `never` check, so adding a provider to the union without an
 * adapter becomes a compile error. `waba` has no implementation in this
 * milestone: it resolves to a structured `PROVIDER_NOT_IMPLEMENTED` failure
 * (non-retryable, so the queue fails over) instead of a cast or a crash.
 */

import { EmailWebhookAdapter } from './email-webhook.adapter'
import { FonnteAdapter } from './fonnte.adapter'
import { MockWaAdapter } from './mock-wa.adapter'
import { ResendAdapter } from './resend.adapter'
import { WahaAdapter } from './waha.adapter'
import {
  providerFailure,
  type ProviderAdapter,
  type ProviderAdapterOptions,
  type ProviderFailureReason,
  type ProviderMessageRequest,
  type ProviderSendResult,
  type ProviderType,
} from './types'

class UnsupportedProviderAdapter implements ProviderAdapter {
  private readonly reason: ProviderFailureReason

  constructor(reason: ProviderFailureReason) {
    this.reason = reason
  }

  async send(
    _request: ProviderMessageRequest,
    _signal?: AbortSignal,
  ): Promise<ProviderSendResult> {
    return providerFailure(this.reason, false, 0)
  }
}

/**
 * Resolve the adapter for a provider type.
 *
 * Never performs I/O itself; the returned adapter receives the injected
 * `fetchImpl` through `options` for network-free tests.
 */
export function createProviderAdapter(
  providerType: ProviderType,
  options: ProviderAdapterOptions = {},
): ProviderAdapter {
  switch (providerType) {
    case 'mock_wa':
      return new MockWaAdapter(options)
    case 'fonnte':
      return new FonnteAdapter(options)
    case 'email_webhook':
      return new EmailWebhookAdapter(options)
    case 'waha':
      return new WahaAdapter(options)
    case 'resend':
      return new ResendAdapter(options)
    case 'waba':
      return new UnsupportedProviderAdapter('PROVIDER_NOT_IMPLEMENTED')
    default: {
      // Compile-time exhaustiveness check: adding a ProviderType without a
      // case fails here. The runtime fallback stays structured, not a crash.
      const unreachable: never = providerType
      void unreachable
      return new UnsupportedProviderAdapter('UNKNOWN_PROVIDER')
    }
  }
}
