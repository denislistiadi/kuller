/**
 * Production Worker entrypoint (T17).
 *
 * `fetch` serves the Hono application from `src/app.ts`, `queue` consumes
 * `OTP_QUEUE` / `NOTIF_QUEUE` (`src/queue.ts`), and both Durable Object
 * classes (`SenderPacerDO`, `DispatchQueueDO`) are exported by name so their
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
