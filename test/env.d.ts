/// <reference types="@cloudflare/vitest-pool-workers" />

import type { D1Migration } from 'cloudflare:test'

declare module 'cloudflare:test' {
  /**
   * Bindings available inside `vitest-pool-workers`. `TEST_MIGRATIONS` is
   * injected by `vitest.config.ts` through `readD1Migrations()`.
   */
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[]
  }
}
