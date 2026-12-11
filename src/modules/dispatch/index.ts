/**
 * Public surface of the dispatch module.
 *
 * Only routes, the service, the D1 repository implementation, the queue port
 * and public types are exported. Drizzle tables (`messages`,
 * `deliveryAttempts`, `idempotencyKeys`) stay private to the module.
 */

export { dispatchRoutes } from './dispatch.routes'
export {
  DispatchService,
  decryptDispatchMessage,
  dispatchPayloadAad,
  dispatchRecipientAad,
  maskRecipient,
  recipientDeliveryChannel,
  renderDispatchText,
} from './dispatch.service'
export { D1DispatchRepo } from './dispatch.repo'

export type {
  DecryptedDispatchMessage,
  DecryptDispatchMessageInput,
  DispatchAcceptedResult,
  DispatchMessageDetail,
  DispatchQueueJob,
  NotifQueueJob,
  OtpQueueJob,
  QueuePublisher,
} from './dispatch.service'

export type {
  CreateMessageApplied,
  CreateMessageReplay,
  CreateMessageWithIdempotencyInput,
  CreateMessageWithIdempotencyResult,
  DeliveryAttemptRecord,
  DeliveryCallbackStatus,
  DispatchMessagePayload,
  DispatchProviderType,
  DispatchPurpose,
  DispatchRepo,
  IdempotencyKeyCreateInput,
  IdempotencyKeyRecord,
  MessageCreateInput,
  MessageRecord,
  MessageStatus,
  RecordDeliveryAttemptInput,
  TerminalMessageStatus,
} from './dispatch.repo'

export type {
  DeliveryAttemptDto,
  MessageAcceptedDto,
  MessageIdParams,
  MessagePurposeDto,
  MessageStatusDto,
  SendMessageInput,
  SendOtpInput,
} from './dispatch.schemas'
