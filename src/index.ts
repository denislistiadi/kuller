/**
 * Temporary Worker entrypoint for T14.
 *
 * `@cloudflare/vitest-pool-workers` always loads `wrangler.jsonc`'s `main`
 * worker. T17 replaces this minimal module with the full `fetch` + `queue`
 * composition root; for now it only needs to expose `SenderPacerDO` so the
 * real `SENDER_PACER` binding is available to tests.
 */

export { SenderPacerDO } from './durable-objects/sender-pacer.do'

export default {} satisfies ExportedHandler<Env>
