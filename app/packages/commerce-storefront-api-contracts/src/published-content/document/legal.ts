import { Schema } from 'effect';

import { boundedText } from '../domain/text.ts';

/** What a service or legal text is for, in the Tenant's words. Content certifies nothing about it. */
export const LegalContextSchema = Schema.Struct({
  context: Schema.optionalKey(boundedText(1000)),
  purpose: Schema.optionalKey(boundedText(1000)),
});
