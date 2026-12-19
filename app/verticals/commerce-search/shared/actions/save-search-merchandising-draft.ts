import { Schema } from 'effect';

import { MerchandisingRulesSchema } from '../configuration/merchandising.ts';
import { StorefrontConfigurationTargetSchema, TenantConfigurationTargetSchema } from '../configuration/policy.ts';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const SaveTenantSearchMerchandisingDraftPayloadSchema = Schema.Struct({
  expectedDraftVersion: ConfigurationCounterSchema,
  rules: MerchandisingRulesSchema,
  target: TenantConfigurationTargetSchema,
});

export type SaveTenantSearchMerchandisingDraftPayload = typeof SaveTenantSearchMerchandisingDraftPayloadSchema.Type;

export const SaveStorefrontSearchMerchandisingDraftPayloadSchema = Schema.Struct({
  expectedDraftVersion: ConfigurationCounterSchema,
  rules: MerchandisingRulesSchema,
  target: StorefrontConfigurationTargetSchema,
});

export type SaveStorefrontSearchMerchandisingDraftPayload =
  typeof SaveStorefrontSearchMerchandisingDraftPayloadSchema.Type;

export { SaveSearchConfigurationDraftResultSchema as SaveSearchMerchandisingDraftResultSchema } from './save-search-configuration-draft.ts';
