/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Composition-root smoke test: `buildServices` must wire the full five-service
 * graph from the real test `env` bindings, with no Hono and no module state.
 */

import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

import { buildServices } from './container'
import { ChannelsService } from './modules/channels'
import { DispatchService } from './modules/dispatch'
import { IdentityService } from './modules/identity'
import { LedgerService } from './modules/ledger'
import { WebhooksService } from './modules/webhooks'
import { createLogger } from './shared/log'

describe('buildServices (composition root)', () => {
  it('wires all five services from the test env bindings', () => {
    const services = buildServices(env, createLogger({ test: true }))

    expect(services.identity).toBeInstanceOf(IdentityService)
    expect(services.channels).toBeInstanceOf(ChannelsService)
    expect(services.ledger).toBeInstanceOf(LedgerService)
    expect(services.dispatch).toBeInstanceOf(DispatchService)
    expect(services.webhooks).toBeInstanceOf(WebhooksService)
    expect(Object.keys(services).sort()).toEqual([
      'channels',
      'dispatch',
      'identity',
      'ledger',
      'webhooks',
    ])
  })
})
