import { Schema } from 'effect';

/** Media storage could not be read or written; the caller's transaction must not commit a partial change. */
export class MediaStoreUnavailable extends Schema.TaggedError<MediaStoreUnavailable>()('MediaStoreUnavailable', {
  code: Schema.Literal('media_store_unavailable'),
  reason: Schema.String,
}) {}

export const mediaStoreUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new MediaStoreUnavailable({ code: 'media_store_unavailable', reason: 'Media storage is temporarily unavailable' }),
    'cause',
    { configurable: false, enumerable: false, value: cause, writable: false },
  );
