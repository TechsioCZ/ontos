import { Schema } from 'effect';

/** The URL, its host or its content may never be fetched: asking again gives the same answer. */
export class SymmyImageRefused extends Schema.TaggedError<SymmyImageRefused>()('SymmyImageRefused', {
  reason: Schema.Literals(['not_allowed', 'not_public', 'not_an_image', 'too_large']),
}) {}
