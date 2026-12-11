import { Schema } from 'effect';

import { LexiconChangesSchema } from '../configuration/lexicon.ts';
import { ConfigurationTargetSchema } from '../configuration/policy.ts';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const SaveSearchLexiconDraftPayloadSchema = Schema.Struct({
  changes: LexiconChangesSchema,
  expectedDraftVersion: ConfigurationCounterSchema,
  target: ConfigurationTargetSchema,
});

export type SaveSearchLexiconDraftPayload = typeof SaveSearchLexiconDraftPayloadSchema.Type;

export { SaveSearchConfigurationDraftResultSchema as SaveSearchLexiconDraftResultSchema } from './save-search-configuration-draft.ts';
