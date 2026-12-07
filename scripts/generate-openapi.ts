/// <reference types="node" />

/**
 * OpenAPI artifact generator (PRD T18).
 *
 * Writes the committed `openapi.json` from the exact document the Worker
 * serves at `GET /openapi.json`: `routes.getOpenAPI31Document(openApiConfig)`.
 * Output is deterministic (2-space indent + trailing newline), so re-running
 * the script on unchanged code yields no diff. `test/e2e-otp-flow.test.ts`
 * fails when the committed file drifts from the code.
 *
 * Node CLI only (run through `tsx`): it lives outside `src/`, so the Workers
 * runtime rules that forbid `node:*` imports do not apply here.
 *
 * Usage: `npm run openapi:generate`
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { openApiConfig, routes } from '../src/app'

const OUTPUT_PATH = resolve(import.meta.dirname, '..', 'openapi.json')

const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const

const document = routes.getOpenAPI31Document(openApiConfig)
const serialized = `${JSON.stringify(document, null, 2)}\n`

writeFileSync(OUTPUT_PATH, serialized, 'utf8')

const operationCount = Object.values(document.paths ?? {}).reduce(
  (total, pathItem) =>
    total + HTTP_METHODS.filter((method) => pathItem[method] !== undefined).length,
  0,
)

console.info(
  `openapi.json written to ${OUTPUT_PATH} (${operationCount} operations, ${new TextEncoder().encode(serialized).byteLength} bytes)`,
)
