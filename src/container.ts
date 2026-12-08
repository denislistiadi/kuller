/**
 * Composition root (T17 groundwork).
 *
 * The only module allowed to call `new XRepo` / `new XService`. It receives the
 * Worker `Env` and a request-scoped `Logger`, builds one Drizzle D1 client for
 * that graph and wires the five module services. No Hono import and no mutable
 * module-scope state: every call returns a fresh, isolated graph.
 *
 * Dispatch transport is selected by `QUEUE_DRIVER`:
 * - `do-alarm` (default): jobs go to the `DISPATCH_QUEUE` SQLite Durable Object
 *   and are drained by its alarm.
 * - `cf-queues` (`wrangler deploy --env queues`): jobs go to the managed
 *   `OTP_QUEUE` / `NOTIF_QUEUE` Cloudflare Queues producers.
 */

import { drizzle } from 'drizzle-orm/d1'

import type { DispatchQueueDO } from './durable-objects/dispatch-queue.do'
import {
  NOTIF_QUEUE_NAME,
  OTP_QUEUE_NAME,
  type DispatchQueueName,
  type EnqueueRequest,
} from './durable-objects/dispatch-queue.contract'
import type { Services } from './env'
import {
  ChannelsService,
  D1ChannelsRepo,
} from './modules/channels'
import {
  D1DispatchRepo,
  DispatchService,
  type DispatchQueueJob,
  type NotifQueueJob,
  type OtpQueueJob,
  type QueuePublisher,
} from './modules/dispatch'
import { D1IdentityRepo, IdentityService } from './modules/identity'
import { D1LedgerRepo, LedgerService } from './modules/ledger'
import { D1WebhooksRepo, WebhooksService } from './modules/webhooks'
import type { Logger } from './shared/log'

const DISPATCH_QUEUE_ENQUEUE_URL = 'https://dispatch-queue.internal/enqueue'
const DISPATCH_QUEUE_TIMEOUT_MS = 2_000

/** Queue transports supported by the Worker configuration. */
export const QUEUE_DRIVERS = ['do-alarm', 'cf-queues'] as const
export type QueueDriver = (typeof QUEUE_DRIVERS)[number]

/**
 * Producer port over the `DISPATCH_QUEUE` Durable Object (one SQLite queue
 * instance per queue name, drained by its alarm). Services only see
 * `QueuePublisher`; the raw binding stays in this file.
 *
 * Any non-2xx answer or transport error throws, so `DispatchService` rolls the
 * message back (refund + failed status) exactly as it did for Queues.
 */
export class DoQueuePublisher implements QueuePublisher {
  private readonly dispatchQueue: DurableObjectNamespace<DispatchQueueDO>

  constructor(dispatchQueue: DurableObjectNamespace<DispatchQueueDO>) {
    this.dispatchQueue = dispatchQueue
  }

  async enqueueOtp(job: OtpQueueJob): Promise<void> {
    await this.enqueue(OTP_QUEUE_NAME, job)
  }

  async enqueueNotif(job: NotifQueueJob): Promise<void> {
    await this.enqueue(NOTIF_QUEUE_NAME, job)
  }

  private async enqueue(
    queueName: DispatchQueueName,
    job: DispatchQueueJob,
  ): Promise<void> {
    const payload: EnqueueRequest = { queueName, job }
    const stub = this.dispatchQueue.getByName(queueName)
    const response = await stub.fetch(DISPATCH_QUEUE_ENQUEUE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DISPATCH_QUEUE_TIMEOUT_MS),
    })

    // The `{ id, scheduledAtMs }` receipt is not needed; release the body on
    // both paths so the subrequest never lingers.
    await response.body?.cancel().catch(() => undefined)

    if (!response.ok) {
      throw new Error('Failed to enqueue dispatch job')
    }
  }
}

/**
 * Producer port over the managed Cloudflare Queues bindings (`QUEUE_DRIVER`
 * `cf-queues`, deployed with `--env queues`). Services only see
 * `QueuePublisher`; the raw bindings stay in this file.
 */
export class CloudflareQueuePublisher implements QueuePublisher {
  private readonly otpQueue: Queue
  private readonly notifQueue: Queue

  constructor(otpQueue: Queue, notifQueue: Queue) {
    this.otpQueue = otpQueue
    this.notifQueue = notifQueue
  }

  async enqueueOtp(job: OtpQueueJob): Promise<void> {
    await this.otpQueue.send(job)
  }

  async enqueueNotif(job: NotifQueueJob): Promise<void> {
    await this.notifQueue.send(job)
  }
}

/** True when a runtime value names one of the supported transports. */
function isQueueDriver(value: string): value is QueueDriver {
  return QUEUE_DRIVERS.some((driver) => driver === value)
}

/**
 * Fail-closed transport selector driven by `QUEUE_DRIVER`.
 *
 * `driver` is widened to `string` on purpose: a deployed var can drift from
 * the generated `Env` union when `wrangler.jsonc` changes without regenerating
 * types, and the worker must reject that configuration instead of guessing.
 */
export function resolveQueuePublisher(env: Env): QueuePublisher {
  const driver: string = env.QUEUE_DRIVER

  if (!isQueueDriver(driver)) {
    throw new Error('Unsupported QUEUE_DRIVER configuration')
  }

  if (driver === 'do-alarm') {
    if (!('DISPATCH_QUEUE' in env)) {
      throw new Error('QUEUE_DRIVER=do-alarm requires DISPATCH_QUEUE binding')
    }
    return new DoQueuePublisher(env.DISPATCH_QUEUE)
  }

  const otpQueue = env.OTP_QUEUE
  const notifQueue = env.NOTIF_QUEUE
  if (otpQueue === undefined || notifQueue === undefined) {
    throw new Error(
      'QUEUE_DRIVER=cf-queues requires OTP_QUEUE and NOTIF_QUEUE bindings',
    )
  }

  return new CloudflareQueuePublisher(otpQueue, notifQueue)
}

/** Build the per-request service graph from the Worker bindings. */
export function buildServices(env: Env, log: Logger): Services {
  const db = drizzle(env.DB)

  const identity = new IdentityService(
    new D1IdentityRepo(db),
    log,
    env.OTP_ENC_KEY,
  )
  const channels = new ChannelsService(
    new D1ChannelsRepo(db),
    env.OTP_ENC_KEY,
    log,
  )
  const ledger = new LedgerService(new D1LedgerRepo(db), log)
  const dispatch = new DispatchService(
    new D1DispatchRepo(db),
    channels,
    ledger,
    resolveQueuePublisher(env),
    env.OTP_ENC_KEY,
    log,
  )
  const webhooks = new WebhooksService(
    new D1WebhooksRepo(db),
    dispatch,
    identity,
    log,
  )

  return { identity, channels, ledger, dispatch, webhooks }
}
