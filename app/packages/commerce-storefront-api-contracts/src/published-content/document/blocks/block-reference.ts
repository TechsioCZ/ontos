import { Schema } from 'effect';

import { ContentVariantRefSchema } from '../../resources/content-variant.ts';

/** A named block placed into the text. It keeps its own variant, revisions and permissions. */
export const blockReferenceFields = {
  blockVariantRef: ContentVariantRefSchema,
  type: Schema.Literal('blockReference'),
} as const;
