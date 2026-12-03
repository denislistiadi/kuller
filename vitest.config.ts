import { existsSync } from 'node:fs'

import {
  defineWorkersConfig,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers/config'

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations('./migrations')
  const productionEntry = './src/index.ts'

  return {
    test: {
      poolOptions: {
        workers: {
          wrangler: {
            configPath: './wrangler.jsonc',
          },
          // The pool always loads a "main" worker even when a test never uses
          // `SELF`. `wrangler.jsonc` points at `src/index.ts`, which only lands
          // in T17, so until then fall back to a side-effect-free module. Once
          // the composition root exists this override disappears by itself.
          ...(existsSync(productionEntry)
            ? {}
            : { main: './src/shared/authz.ts' }),
          miniflare: {
            // Test-only binding: `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)`
            // runs the real D1 schema inside `vitest-pool-workers`.
            bindings: {
              TEST_MIGRATIONS: migrations,
              // Deterministic 32-byte AES-256-GCM key so integration tests do
              // not depend on the gitignored `.dev.vars` (CI/fresh clones).
              OTP_ENC_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
            },
          },
        },
      },
    },
  }
})
