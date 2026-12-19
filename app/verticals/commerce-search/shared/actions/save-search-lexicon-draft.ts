import { Schema } from 'effect';

import { LexiconChangesSchema } from '../configuration/lexicon.ts';
import { StorefrontConfigurationTargetSchema, TenantConfigurationTargetSchema } from '../configuration/policy.ts';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const SaveTenantSearchLexiconDraftPayloadSchema = Schema.Struct({
  changes: LexiconChangesSchema,
  expectedDraftVersion: ConfigurationCounterSchema,
  target: TenantConfigurationTargetSchema,
});

export type SaveTenantSearchLexiconDraftPayload = typeof SaveTenantSearchLexiconDraftPayloadSchema.Type;

export const SaveStorefrontSearchLexiconDraftPayloadSchema = Schema.Struct({
  changes: LexiconChangesSchema,
  expectedDraftVersion: ConfigurationCounterSchema,
  target: StorefrontConfigurationTargetSchema,
});

export type SaveStorefrontSearchLexiconDraftPayload = typeof SaveStorefrontSearchLexiconDraftPayloadSchema.Type;

export { SaveSearchConfigurationDraftResultSchema as SaveSearchLexiconDraftResultSchema } from './save-search-configuration-draft.ts';
