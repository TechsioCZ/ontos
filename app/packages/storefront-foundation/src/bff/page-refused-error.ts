import '../d24/server-only.ts';
import { Schema } from 'effect';

import { OwnerRefusalSchema } from '../resolution/owner-answer.ts';

/** A mandatory read of a page was refused by its owner: the page is not answered. */
export class PageRefusedError extends Schema.TaggedError<PageRefusedError>()('PageRefusedError', {
  refusal: OwnerRefusalSchema,
}) {}
