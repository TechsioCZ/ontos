import { Schema } from 'effect';

import { MerchandisingRulesSchema } from '../configuration/merchandising.ts';
import { ConfigurationTargetSchema } from '../configuration/policy.ts';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const SaveSearchMerchandisingDraftPayloadSchema = Schema.Struct({
  expectedDraftVersion: ConfigurationCounterSchema,
  rules: MerchandisingRulesSchema,
  target: ConfigurationTargetSchema,
});

export type SaveSearchMerchandisingDraftPayload = typeof SaveSearchMerchandisingDraftPayloadSchema.Type;

export { SaveSearchConfigurationDraftResultSchema as SaveSearchMerchandisingDraftResultSchema } from './save-search-configuration-draft.ts';
