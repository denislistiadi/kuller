/**
 * Composition root (T17 groundwork).
 *
 * The only module allowed to call `new XRepo` / `new XService`. It receives the
 * Worker `Env` and a request-scoped `Logger`, builds one Drizzle D1 client for
 * that graph and wires the five module services. No Hono import and no mutable
 * module-scope state: every call returns a fresh, isolated graph.
 */

import { drizzle } from 'drizzle-orm/d1'

import type { Services } from './env'
import {
  ChannelsService,
  D1ChannelsRepo,
} from './modules/channels'
import {
  D1DispatchRepo,
  DispatchService,
  type NotifQueueJob,
  type OtpQueueJob,
  type QueuePublisher,
} from './modules/dispatch'
import { D1IdentityRepo, IdentityService } from './modules/identity'
import { D1LedgerRepo, LedgerService } from './modules/ledger'
import { D1WebhooksRepo, WebhooksService } from './modules/webhooks'
import type { Logger } from './shared/log'

/**
 * Producer port over the real Cloudflare Queue bindings. Services only see
 * `QueuePublisher`; the raw bindings stay in this file.
 */
class CloudflareQueuePublisher implements QueuePublisher {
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
    new CloudflareQueuePublisher(env.OTP_QUEUE, env.NOTIF_QUEUE),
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
