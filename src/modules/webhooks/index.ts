/**
 * Public surface of the webhooks module.
 *
 * Only routes, the service, the D1 repository implementation and public types
 * are exported. The Drizzle table (`webhookEvents`) and the provider/status
 * constant arrays stay private to the module.
 */

export { webhooksRoutes } from './webhooks.routes'
export { WebhooksService } from './webhooks.service'
export { D1WebhooksRepo } from './webhooks.repo'

export type {
  InboundAckResult,
  InboundDeliveryStatus,
  ProcessInboundInput,
} from './webhooks.service'

export type {
  RecordInboundEventApplied,
  RecordInboundEventDuplicate,
  RecordInboundEventInput,
  RecordInboundEventResult,
  WebhookDirection,
  WebhookEventRecord,
  WebhookEventStatus,
  WebhookProviderType,
  WebhooksRepo,
} from './webhooks.repo'

export type {
  DeliveryCallbackStatusDto,
  InboundAckResponse,
  InboundProviderParams,
  InboundWebhookPayload,
} from './webhooks.schemas'
