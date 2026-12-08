/**
 * Runtime-free contract for the dispatch queue transport.
 *
 * Queue names and the `DispatchQueueDO` wire types (`POST /enqueue` request
 * and response, `GET /status` snapshot) are shared by the composition root
 * (`src/container.ts`), the consumer (`src/queue.ts`) and `DispatchQueueDO`.
 * Keeping them here means tooling that only needs the contract, notably the
 * Node-based OpenAPI generator, never pulls `cloudflare:workers` into its
 * module graph. This file must stay pure TypeScript: no runtime imports.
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

/** `202` receipt returned by `DispatchQueueDO` `POST /enqueue`. */
export interface EnqueueResponse {
  readonly id: string
  readonly scheduledAtMs: number
}

/** `200` snapshot returned by `DispatchQueueDO` `GET /status`. */
export interface DispatchQueueStatus {
  readonly pendingCount: number
  readonly nextRunAfterMs: number | null
}
