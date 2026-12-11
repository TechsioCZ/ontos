import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';

import { sharedActivationOperations } from './activate-tenant-search-configuration.ts';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const ActivateStorefrontSearchConfigurationPayloadSchema = Schema.Struct({
  expectedGeneration: ConfigurationCounterSchema,
  operation: Schema.Union(sharedActivationOperations),
  storefrontAppId: StorefrontApplicationIdSchema,
});

export type ActivateStorefrontSearchConfigurationPayload =
  typeof ActivateStorefrontSearchConfigurationPayloadSchema.Type;

export { ActivateTenantSearchConfigurationResultSchema as ActivateStorefrontSearchConfigurationResultSchema } from './activate-tenant-search-configuration.ts';
