/**
 * Runtime-free contract for the dispatch queue transport.
 *
 * Queue names and the `POST /enqueue` payload shape are shared by the
 * composition root (`src/container.ts`) and `DispatchQueueDO`. Keeping them
 * here means tooling that only needs the contract, notably the Node-based
 * OpenAPI generator, never pulls `cloudflare:workers` into its module graph.
 */

import type { DispatchQueueJob } from '../modules/dispatch'

/** Queue instance names; each maps to one `DispatchQueueDO` instance. */
export const OTP_QUEUE_NAME = 'kuller-otp-queue'
export const NOTIF_QUEUE_NAME = 'kuller-notif-queue'

export type DispatchQueueName = 'kuller-otp-queue' | 'kuller-notif-queue'

/** Body accepted by `DispatchQueueDO` `POST /enqueue`. */
export interface EnqueueRequest {
  readonly queueName: DispatchQueueName
  readonly job: DispatchQueueJob
  readonly delaySeconds?: number
}
