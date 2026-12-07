/// <reference types="@cloudflare/vitest-pool-workers" />

/**
 * Deny-by-default OpenAPI contract (skill `hono-cf-workers` §4, PRD T17).
 *
 * Walks every path and HTTP method of the generated OpenAPI 3.1 document and
 * fails when a `/v1/*` operation does not require `ApiKeyAuth`, when the
 * scheme is not declared, or when a public endpoint (`/health`, the inbound
 * provider webhook) accidentally starts requiring an API key.
 */

import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

import { API_KEY_SECURITY_SCHEME, app, openApiConfig } from '../src/app'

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

/** PRD §4.2 endpoint table plus the public liveness probe. */
const EXPECTED_OPERATIONS = [
  'DELETE /v1/identity/api-keys/{id}',
  'GET /health',
  'GET /v1/channels/senders',
  'GET /v1/ledger/balance',
  'GET /v1/ledger/entries',
  'GET /v1/messages/{id}',
  'POST /v1/channels/senders',
  'POST /v1/identity/api-keys',
  'POST /v1/ledger/topup',
  'POST /v1/messages/send',
  'POST /v1/otp/send',
  'POST /webhooks/inbound/{provider}',
  'PUT /v1/channels/routes',
] as const

const PUBLIC_OPERATIONS = [
  'GET /health',
  'POST /webhooks/inbound/{provider}',
] as const

type SecurityRequirement = Readonly<Record<string, readonly string[]>>

interface OperationEntry {
  readonly id: string
  readonly path: string
  readonly security: readonly SecurityRequirement[] | undefined
}

const document = app.getOpenAPI31Document(openApiConfig)

function listOperations(): OperationEntry[] {
  const operations: OperationEntry[] = []

  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]
      if (operation === undefined) continue

      operations.push({
        id: `${method.toUpperCase()} ${path}`,
        path,
        security: operation.security,
      })
    }
  }

  return operations
}

function requiresApiKey(operation: OperationEntry): boolean {
  return (operation.security ?? []).some(
    (requirement) => API_KEY_SECURITY_SCHEME in requirement,
  )
}

function findOperation(id: string): OperationEntry {
  const operation = listOperations().find((entry) => entry.id === id)
  if (operation === undefined) throw new Error(`Operation ${id} is not documented`)
  return operation
}

describe('OpenAPI security contract', () => {
  it('is an OpenAPI 3.1 document', () => {
    expect(document.openapi).toBe('3.1.0')
  })

  it('declares the ApiKeyAuth apiKey security scheme', () => {
    expect(
      document.components?.securitySchemes?.[API_KEY_SECURITY_SCHEME],
    ).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'X-Api-Key',
    })
  })

  it('documents exactly the PRD section 4.2 surface (no missing or stray mounts)', () => {
    const ids = listOperations()
      .map((operation) => operation.id)
      .sort()

    expect(ids).toEqual([...EXPECTED_OPERATIONS].sort())
  })

  it('requires ApiKeyAuth on every /v1/* operation', () => {
    const v1Operations = listOperations().filter((operation) =>
      operation.path.startsWith('/v1/'),
    )
    // Guards against a vacuous pass if the walk stops finding operations.
    expect(v1Operations).toHaveLength(11)

    const unprotected = v1Operations
      .filter((operation) => !requiresApiKey(operation))
      .map((operation) => operation.id)

    expect(unprotected).toEqual([])
  })

  it('only references declared security schemes', () => {
    const declared = Object.keys(document.components?.securitySchemes ?? {})

    for (const operation of listOperations()) {
      for (const requirement of operation.security ?? []) {
        for (const scheme of Object.keys(requirement)) {
          expect(declared).toContain(scheme)
        }
      }
    }
  })

  it.each(PUBLIC_OPERATIONS)('%s does not require ApiKeyAuth', (id) => {
    const operation = findOperation(id)

    expect(requiresApiKey(operation)).toBe(false)
    expect(operation.security ?? []).toEqual([])
  })

  it('serves the same contract publicly at GET /openapi.json', async () => {
    const response = await app.request('/openapi.json', {}, env)

    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({
      openapi: '3.1.0',
      components: {
        securitySchemes: {
          [API_KEY_SECURITY_SCHEME]: {
            type: 'apiKey',
            in: 'header',
            name: 'X-Api-Key',
          },
        },
      },
      paths: {
        '/v1/otp/send': {
          post: { security: [{ [API_KEY_SECURITY_SCHEME]: [] }] },
        },
      },
    })
  })
})
