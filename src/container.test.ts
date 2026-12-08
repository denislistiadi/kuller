/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Composition-root tests: `buildServices` must wire the full five-service graph
 * from the real test `env` bindings, and the queue transport must be selected
 * by `QUEUE_DRIVER` without leaking either binding into the domain services.
 */

import {
  env,
  listDurableObjectIds,
  runInDurableObject,
} from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CloudflareQueuePublisher,
  DoQueuePublisher,
  buildServices,
  resolveQueuePublisher,
} from './container'
import { OTP_QUEUE_NAME } from './durable-objects/dispatch-queue.contract'
import { ChannelsService } from './modules/channels'
import { DispatchService, type DispatchQueueJob } from './modules/dispatch'
import { IdentityService } from './modules/identity'
import { LedgerService } from './modules/ledger'
import { WebhooksService } from './modules/webhooks'
import { createLogger } from './shared/log'

const JOB: DispatchQueueJob = {
  tenantId: 'tenant-queue-driver',
  messageId: 'message-otp',
  purpose: 'otp',
  routeIndex: 0,
  requestId: 'request-queue-driver',
}

const NOTIF_JOB: DispatchQueueJob = {
  ...JOB,
  messageId: 'message-notif',
  purpose: 'notification',
}

/** In-memory `Queue` producer that records the bodies it receives. */
class RecordingQueue implements Queue {
  readonly sent: unknown[] = []

  metrics(): Promise<QueueMetrics> {
    return Promise.resolve({ backlogCount: 0, backlogBytes: 0 })
  }

  send(message: unknown): Promise<QueueSendResponse> {
    this.sent.push(message)
    return Promise.resolve({
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    })
  }

  sendBatch(
    messages: Iterable<MessageSendRequest<unknown>>,
  ): Promise<QueueSendBatchResponse> {
    for (const message of messages) this.sent.push(message.body)
    return Promise.resolve({
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    })
  }
}

/** Read the publisher `buildServices` wired into the dispatch service. */
function wiredPublisher(services: ReturnType<typeof buildServices>): unknown {
  return Reflect.get(services.dispatch, 'queuePublisher')
}

afterEach(async () => {
  // Alarms are not covered by isolated storage: never leave one scheduled.
  for (const id of await listDurableObjectIds(env.DISPATCH_QUEUE)) {
    await runInDurableObject(env.DISPATCH_QUEUE.get(id), (_instance, state) =>
      state.storage.deleteAlarm(),
    )
  }
  vi.useRealTimers()
})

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

describe('QUEUE_DRIVER transport selection', () => {
  it('wires the default do-alarm profile to DISPATCH_QUEUE', async () => {
    // Keep the enqueue alarm in the real future so it cannot fire mid-test;
    // afterEach deletes it before isolated storage rolls back.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000)

    expect(env.QUEUE_DRIVER).toBe('do-alarm')
    const services = buildServices(env, createLogger({ test: true }))
    const publisher = wiredPublisher(services)

    expect(publisher).toBeInstanceOf(DoQueuePublisher)
    if (!(publisher instanceof DoQueuePublisher)) {
      throw new Error('expected DoQueuePublisher')
    }

    await publisher.enqueueOtp(JOB)

    const stub = env.DISPATCH_QUEUE.getByName(OTP_QUEUE_NAME)
    const response = await stub.fetch('https://dispatch-queue.internal/status')

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ pendingCount: 1 })
  })

  it('wires cf-queues to the matching OTP and notification queue', async () => {
    const otpQueue = new RecordingQueue()
    const notifQueue = new RecordingQueue()
    const queuesEnv: Env = {
      ...env,
      QUEUE_DRIVER: 'cf-queues',
      OTP_QUEUE: otpQueue,
      NOTIF_QUEUE: notifQueue,
    }

    const services = buildServices(queuesEnv, createLogger({ test: true }))
    const publisher = wiredPublisher(services)

    expect(publisher).toBeInstanceOf(CloudflareQueuePublisher)
    if (!(publisher instanceof CloudflareQueuePublisher)) {
      throw new Error('expected CloudflareQueuePublisher')
    }

    await publisher.enqueueOtp(JOB)
    await publisher.enqueueNotif(NOTIF_JOB)

    expect(otpQueue.sent).toEqual([JOB])
    expect(notifQueue.sent).toEqual([NOTIF_JOB])
  })

  it('fails closed when the cf-queues bindings are missing', () => {
    const missingQueues: Env = {
      ...env,
      QUEUE_DRIVER: 'cf-queues',
      OTP_QUEUE: undefined,
      NOTIF_QUEUE: undefined,
    }
    const message =
      'QUEUE_DRIVER=cf-queues requires OTP_QUEUE and NOTIF_QUEUE bindings'

    expect(() => resolveQueuePublisher(missingQueues)).toThrow(message)
    expect(() =>
      buildServices(missingQueues, createLogger({ test: true })),
    ).toThrow(message)
  })

  it('fails closed on an unsupported QUEUE_DRIVER value', () => {
    // `Env` only admits the generated union, so inject the drift a deployed
    // var could produce without regenerating `worker-configuration.d.ts`.
    const unsupported: Env = { ...env }
    Reflect.set(unsupported, 'QUEUE_DRIVER', 'sns')

    expect(() => resolveQueuePublisher(unsupported)).toThrow(
      'Unsupported QUEUE_DRIVER configuration',
    )
  })
})
