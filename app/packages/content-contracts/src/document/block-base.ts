import { Schema } from 'effect';

import { ProductSubjectSchema } from '../domain/subject.ts';
import { boundedText, slug } from '../domain/text.ts';

/** Identifies a block, a table row or a column within one revision. */
export const BlockIdSchema = slug(120);

/** The products a part of a text is about. A part naming them is one inseparable unit. */
export const SubjectsSchema = Schema.Array(ProductSubjectSchema).check(Schema.isMinLength(1), Schema.isMaxLength(50));

export const blockBaseFields = {
  blockId: BlockIdSchema,
  claimOrigin: Schema.optionalKey(boundedText(1000)),
  subjects: Schema.optionalKey(SubjectsSchema),
} as const;
