/**
 * Pre-compiled Hono RPC client (T17).
 *
 * `Client` is computed once from `AppType` when `tsc -b` emits declarations,
 * so internal TypeScript consumers import the emitted `client.d.ts` instead of
 * re-inferring the whole route tree in their own compilation. Only the type of
 * the app is imported: no server code ends up in a client bundle.
 */

import { hc } from 'hono/client'

import type { AppType } from './app'

export type Client = ReturnType<typeof hc<AppType>>

export const hcWithType = (...args: Parameters<typeof hc>): Client =>
  hc<AppType>(...args)
