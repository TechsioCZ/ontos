import { Schema } from 'effect';

export class StorefrontClientUnavailable extends Schema.TaggedError<StorefrontClientUnavailable>()(
  'StorefrontClientUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}
