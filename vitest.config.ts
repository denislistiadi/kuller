import {
  defineWorkersConfig,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers/config'

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations('./migrations')

  return {
    test: {
      poolOptions: {
        workers: {
          // `main` comes from `wrangler.jsonc` (`src/index.ts`), the real
          // composition root that exports `fetch`, the optional `queue`
          // handler and the `SenderPacerDO` / `DispatchQueueDO` classes.
          wrangler: {
            configPath: './wrangler.jsonc',
          },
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
