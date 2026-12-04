/**
 * Ledger HTTP routes (PRD §4.2).
 *
 * Paths are relative to the mount point (`/v1/ledger`), so this router must not
 * repeat the prefix. Handlers are deliberately thin: validate (`c.req.valid`)
 * -> one service call -> explicit DTO mapper -> literal status.
 */

import { createRoute } from '@hono/zod-openapi'

import { can } from '../../middleware/can'
import { createRouter } from '../../shared/router'
import {
  listEntriesQuerySchema,
  listEntriesResponseSchema,
  problemSchema,
  toListEntriesResponseDto,
  toTopUpResponseDto,
  toWalletBalanceDto,
  topUpHeadersSchema,
  topUpRequestSchema,
  topUpResponseSchema,
  walletBalanceSchema,
} from './ledger.schemas'

function problemResponse(description: string) {
  return {
    description,
    content: {
      'application/problem+json': {
        schema: problemSchema,
      },
    },
  }
}

const getBalanceRoute = createRoute({
  method: 'get',
  path: '/balance',
  tags: ['Ledger'],
  summary: 'Get the tenant wallet balance',
  description:
    'Returns the available and reserved credit balances for the authenticated tenant. A tenant that has never been topped up reports a zero balance.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('ledger:read')] as const,
  responses: {
    200: {
      description: 'Current wallet balance',
      content: {
        'application/json': {
          schema: walletBalanceSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the ledger:read permission'),
    429: problemResponse('Rate limit exceeded'),
  },
})

const topUpRoute = createRoute({
  method: 'post',
  path: '/topup',
  tags: ['Ledger'],
  summary: 'Top up the tenant wallet',
  description:
    'Atomically adds credits to the tenant wallet, appends a TOPUP ledger entry and writes an audit log row. A wallet is created on the first top-up.',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('ledger:topup')] as const,
  request: {
    headers: topUpHeadersSchema,
    body: {
      required: true,
      content: {
        'application/json': {
          schema: topUpRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Credits added and the ledger/audit rows written',
      content: {
        'application/json': {
          schema: topUpResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the ledger:topup permission'),
    409: problemResponse('The top-up conflicted with an existing record'),
    422: problemResponse(
      'The Idempotency-Key header or request body failed validation',
    ),
    429: problemResponse('Rate limit exceeded'),
  },
})

const listEntriesRoute = createRoute({
  method: 'get',
  path: '/entries',
  tags: ['Ledger'],
  summary: 'List credit mutations',
  description:
    'Lists append-only credit mutations for the authenticated tenant with deterministic cursor pagination (`created_at DESC, id DESC`).',
  security: [{ ApiKeyAuth: [] }],
  middleware: [can('ledger:read')] as const,
  request: {
    query: listEntriesQuerySchema,
  },
  responses: {
    200: {
      description: 'A cursor page of ledger entries',
      content: {
        'application/json': {
          schema: listEntriesResponseSchema,
        },
      },
    },
    401: problemResponse('Missing, invalid or revoked API key'),
    403: problemResponse('The caller lacks the ledger:read permission'),
    422: problemResponse(
      'The query parameters or pagination cursor failed validation',
    ),
    429: problemResponse('Rate limit exceeded'),
  },
})

export const ledgerRoutes = createRouter()
  .openapi(getBalanceRoute, async (c) => {
    const balance = await c.var.svc.ledger.getBalance(c.var.principal)

    return c.json(toWalletBalanceDto(balance), 200)
  })
  .openapi(topUpRoute, async (c) => {
    const receipt = await c.var.svc.ledger.topUp(
      c.var.principal,
      {
        ...c.req.valid('json'),
        idempotencyKey: c.req.valid('header')['idempotency-key'],
      },
      c.var.requestId,
    )

    if (!receipt.applied) {
      c.header('Idempotency-Replayed', 'true')
    }

    return c.json(toTopUpResponseDto(receipt), 201)
  })
  .openapi(listEntriesRoute, async (c) => {
    const page = await c.var.svc.ledger.listEntries(
      c.var.principal,
      c.req.valid('query'),
    )

    return c.json(toListEntriesResponseDto(page), 200)
  })
