import { Schema } from 'effect';

import { boundedText } from '../domain/text.ts';

export const seoEntryFields = {
  field: Schema.Literals(['title', 'description', 'summary', 'shareTitle', 'shareDescription']),
  text: boundedText(1000),
} as const;

export const publisherFields = {
  about: Schema.optionalKey(boundedText(1000)),
  contact: Schema.optionalKey(boundedText(1000)),
  name: Schema.optionalKey(boundedText(1000)),
} as const;

/** Optional editorial input for search and sharing. Content renders no meta tag, URL or structured data from it. */
export const seoFields = <Entry extends Schema.Constraint, Publisher extends Schema.Constraint>(
  entry: Entry,
  publisher: Publisher,
) =>
  ({
    entries: Schema.Array(entry).check(Schema.isMaxLength(20)),
    publisher: Schema.optionalKey(publisher),
  }) as const;
