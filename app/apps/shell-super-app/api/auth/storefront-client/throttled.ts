import { Schema } from 'effect';

export class StorefrontClientTokenThrottled extends Schema.TaggedError<StorefrontClientTokenThrottled>()(
  'StorefrontClientTokenThrottled',
  { retryAfterSeconds: Schema.Int },
) {}
