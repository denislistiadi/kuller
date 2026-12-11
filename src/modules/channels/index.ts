/**
 * Public surface of the channels module.
 *
 * Only routes, the service, the D1 repository implementation, the provider
 * adapter factory and public types are exported. Drizzle tables
 * (`senders`, `channelRoutes`) and low-level query details stay private to the
 * module.
 */

export { channelsRoutes } from './channels.routes'
export { ChannelsService } from './channels.service'
export { D1ChannelsRepo } from './channels.repo'
export { createProviderAdapter } from './adapters/registry'
export { providerDeliveryChannel } from './adapters/types'

export type { ActiveRouteWithCredentials } from './channels.service'

export type {
  ActiveChannelRoute,
  ChannelPurpose,
  ChannelRouteRecord,
  ChannelsRepo,
  CreateSenderRecordInput,
  ListSendersInput,
  ListSendersPage,
  ProviderType,
  ReplaceRouteItemInput,
  SenderRecord,
  SenderStatus,
} from './channels.repo'

export type {
  ChannelRouteDto,
  CreateSenderInput,
  ListSendersQuery,
  ListSendersResponseDto,
  ReplaceRoutesInput,
  ReplaceRoutesResponseDto,
  SenderDto,
} from './channels.schemas'

export type {
  DeliveryChannel,
  MessageProvider,
  ProviderAdapter,
  ProviderAdapterOptions,
  ProviderFailureReason,
  ProviderMessageRequest,
  ProviderSendFailure,
  ProviderSendResult,
  ProviderSendSuccess,
} from './adapters/types'
