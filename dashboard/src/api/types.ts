/**
 * Friendly aliases over the generated OpenAPI types (`schema.d.ts`).
 *
 * `schema.d.ts` is produced by `npm run gen:api` from `../openapi.json` and must
 * never be edited by hand. Everything here is a pure type alias so a backend
 * contract change surfaces as a `vue-tsc` error, not a runtime surprise.
 */
import type { components, paths } from './schema'

type Schemas = components['schemas']

// ---------------------------------------------------------------------------
// Generic helpers to read request/response shapes straight from `paths`
// ---------------------------------------------------------------------------

export type ApiPath = keyof paths
type Method = 'get' | 'post' | 'put' | 'delete' | 'patch'

type Operation<P extends ApiPath, M extends Method> = paths[P] extends {
  [K in M]: infer Op
}
  ? Op
  : never

/** JSON request body of an operation. */
export type RequestBody<P extends ApiPath, M extends Method> =
  Operation<P, M> extends {
    requestBody: { content: { 'application/json': infer Body } }
  }
    ? Body
    : never

/** JSON body of a specific success status of an operation. */
export type ResponseBody<
  P extends ApiPath,
  M extends Method,
  Status extends number,
> = Operation<P, M> extends {
  responses: { [K in Status]: { content: { 'application/json': infer Body } } }
}
  ? Body
  : never

/** Query parameters of an operation. */
export type QueryParams<P extends ApiPath, M extends Method> =
  Operation<P, M> extends { parameters: { query?: infer Query } }
    ? NonNullable<Query>
    : never

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export type Sender = Schemas['Channels.Sender']
export type ProviderType = Schemas['Channels.ProviderType']
export type SenderStatus = Schemas['Channels.SenderStatus']
export type CreateSenderRequest = RequestBody<'/v1/channels/senders', 'post'>
export type ListSendersResponse = ResponseBody<'/v1/channels/senders', 'get', 200>
export type ListSendersQuery = QueryParams<'/v1/channels/senders', 'get'>
export type ChannelPurpose = Schemas['Channels.ChannelPurpose']
export type ChannelRoute = Schemas['Channels.ChannelRoute']
export type ReplaceRoutesRequest = RequestBody<'/v1/channels/routes', 'put'>
export type ReplaceRoutesResponse = ResponseBody<'/v1/channels/routes', 'put', 200>

/** Credentials object of one provider variant of `CreateSenderRequest`. */
export type SenderCredentials<T extends ProviderType> = Extract<
  CreateSenderRequest,
  { providerType: T }
>['credentials']

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type WalletBalance = ResponseBody<'/v1/ledger/balance', 'get', 200>
export type LedgerEntry = Schemas['Ledger.LedgerEntry']
export type LedgerEntryType = Schemas['Ledger.EntryType']
export type ListEntriesResponse = ResponseBody<'/v1/ledger/entries', 'get', 200>
export type ListEntriesQuery = QueryParams<'/v1/ledger/entries', 'get'>
export type TopUpRequest = RequestBody<'/v1/ledger/topup', 'post'>
export type TopUpResponse = ResponseBody<'/v1/ledger/topup', 'post', 201>

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export type SendOtpRequest = RequestBody<'/v1/otp/send', 'post'>
export type SendMessageRequest = RequestBody<'/v1/messages/send', 'post'>
export type MessageAcceptedResponse = ResponseBody<'/v1/otp/send', 'post', 202>
export type MessageStatus = Schemas['Dispatch.MessageStatus']
export type MessagePurpose = Schemas['Dispatch.MessagePurpose']
export type MessageStatusResponse = ResponseBody<'/v1/messages/{id}', 'get', 200>
export type DeliveryAttempt = Schemas['Dispatch.DeliveryAttempt']
export type DeliveryAttemptStatus = Schemas['Dispatch.DeliveryAttemptStatus']

// ---------------------------------------------------------------------------
// System / errors
// ---------------------------------------------------------------------------

export type HealthResponse = ResponseBody<'/health', 'get', 200>

/** RFC 9457 problem body. Every module declares the same shape. */
export type Problem = Schemas['Channels.Problem']
export type ProblemFieldError = Schemas['Channels.ProblemFieldError']

/** Permission scopes an API key can hold. */
export type Permission = Schemas['Identity.Permission']
