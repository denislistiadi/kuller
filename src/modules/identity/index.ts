/**
 * Public surface of the identity module.
 *
 * Only routes, the service, the D1 repository implementation and public types
 * are exported. Tables and low-level query details stay private to the module.
 */

export { identityRoutes } from './identity.routes'
export { IdentityService, tenantWebhookSecretAad } from './identity.service'
export { D1IdentityRepo } from './identity.repo'

export type {
  ActiveApiKeyWithTenant,
  ApiKeyRecord,
  CreateApiKeyRecordInput,
  IdentityRepo,
  Tenant,
  TenantStatus,
} from './identity.repo'

export type {
  ApiKeyDto,
  ApiKeyIdParams,
  CreateApiKeyInput,
  CreatedApiKey,
  CreatedApiKeyDto,
} from './identity.schemas'
