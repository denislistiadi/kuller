/**
 * Production Worker entrypoint (T17).
 *
 * `fetch` serves the Hono application from `src/app.ts`. Dispatch transport is
 * selected by `QUEUE_DRIVER`: the default `do-alarm` profile drains each
 * `DispatchQueueDO` instance (`DISPATCH_QUEUE` binding) from `alarm()` with the
 * shared consumer in `src/queue.ts`; the `cf-queues` profile
 * (`wrangler deploy --env queues`) also delivers batches through the `queue`
 * handler below. Both Durable Object classes are exported by name so their
 * bindings resolve.
 */

import { app } from './app'
import { queue } from './queue'

export { DispatchQueueDO } from './durable-objects/dispatch-queue.do'
export { SenderPacerDO } from './durable-objects/sender-pacer.do'

export default {
  fetch: app.fetch,
  queue,
} satisfies ExportedHandler<Env>
