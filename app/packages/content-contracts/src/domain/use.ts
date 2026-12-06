import { Schema } from 'effect';

import { ProductSubjectSchema } from './subject.ts';
import { slug } from './text.ts';

/** A Tenant-chosen name of a place where Content is used, such as `about-us`. */
export const UseKeySchema = slug(120);

export const ContentUseSchema = Schema.Struct({
  subject: Schema.optionalKey(ProductSubjectSchema),
  useKey: UseKeySchema,
});
export type ContentUse = typeof ContentUseSchema.Type;
