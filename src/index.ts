/**
 * Production Worker entrypoint (T17).
 *
 * `fetch` serves the Hono application from `src/app.ts`, `queue` consumes
 * `OTP_QUEUE` / `NOTIF_QUEUE` (`src/queue.ts`), and `SenderPacerDO` is exported
 * by name so the `SENDER_PACER` Durable Object binding resolves.
 */

import { app } from './app'
import { queue } from './queue'

export { SenderPacerDO } from './durable-objects/sender-pacer.do'

export default {
  fetch: app.fetch,
  queue,
} satisfies ExportedHandler<Env>
