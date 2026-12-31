import { Context, Effect, Schema } from 'effect';
import type { Stream } from 'effect';

import { actionErrorSchema } from '../actions/error-schema.ts';

import type { MediaStorageKey } from './storage-key.ts';

const safeReason = { reason: Schema.String } as const;

// Provider failures carry a stable code and a safe reason only: never a URL, credential, header or provider body.

const ObjectStorageTimeoutValue = actionErrorSchema('ObjectStorageTimeout', {
  code: Schema.Literal('object_storage_timeout'),
  ...safeReason,
});
export type ObjectStorageTimeout = InstanceType<typeof ObjectStorageTimeoutValue>;
export { ObjectStorageTimeoutValue as ObjectStorageTimeout };

const ObjectStorageNetworkErrorValue = actionErrorSchema('ObjectStorageNetworkError', {
  code: Schema.Literal('object_storage_network_error'),
  ...safeReason,
});
export type ObjectStorageNetworkError = InstanceType<typeof ObjectStorageNetworkErrorValue>;
export { ObjectStorageNetworkErrorValue as ObjectStorageNetworkError };

/** The provider answered with a 5xx class failure. */
const ObjectStorageServerErrorValue = actionErrorSchema('ObjectStorageServerError', {
  code: Schema.Literal('object_storage_server_error'),
  ...safeReason,
});
export type ObjectStorageServerError = InstanceType<typeof ObjectStorageServerErrorValue>;
export { ObjectStorageServerErrorValue as ObjectStorageServerError };

/** The provider has no object under the key. Never an absent Media Asset: that is the Core row's decision. */
const ObjectStorageObjectMissingValue = actionErrorSchema('ObjectStorageObjectMissing', {
  code: Schema.Literal('object_storage_object_missing'),
  ...safeReason,
});
export type ObjectStorageObjectMissing = InstanceType<typeof ObjectStorageObjectMissingValue>;
export { ObjectStorageObjectMissingValue as ObjectStorageObjectMissing };

/** The caller asked the provider to verify a SHA-256 and the provider cannot. */
const ObjectStorageChecksumUnsupportedValue = actionErrorSchema('ObjectStorageChecksumUnsupported', {
  code: Schema.Literal('object_storage_checksum_unsupported'),
  ...safeReason,
});
export type ObjectStorageChecksumUnsupported = InstanceType<typeof ObjectStorageChecksumUnsupportedValue>;
export { ObjectStorageChecksumUnsupportedValue as ObjectStorageChecksumUnsupported };

/** The provider verified the requested SHA-256 and the stored bytes differ: proof of a mismatch, not an outage. */
const ObjectStorageChecksumMismatchValue = actionErrorSchema('ObjectStorageChecksumMismatch', {
  code: Schema.Literal('object_storage_checksum_mismatch'),
  ...safeReason,
});
export type ObjectStorageChecksumMismatch = InstanceType<typeof ObjectStorageChecksumMismatchValue>;
export { ObjectStorageChecksumMismatchValue as ObjectStorageChecksumMismatch };

/**
 * A create-only write found an object under the key. It is neither a success nor a failed store: the existing
 * bytes are untouched and only a read-back can say whether they are the ones that were meant.
 */
const ObjectStorageObjectExistsValue = actionErrorSchema('ObjectStorageObjectExists', {
  code: Schema.Literal('object_storage_object_exists'),
  ...safeReason,
});
export type ObjectStorageObjectExists = InstanceType<typeof ObjectStorageObjectExistsValue>;
export { ObjectStorageObjectExistsValue as ObjectStorageObjectExists };

export type ObjectStorageFailure =
  | ObjectStorageChecksumMismatch
  | ObjectStorageChecksumUnsupported
  | ObjectStorageNetworkError
  | ObjectStorageObjectExists
  | ObjectStorageObjectMissing
  | ObjectStorageServerError
  | ObjectStorageTimeout;

export const ObjectStorageFailureSchema = Schema.Union([
  ObjectStorageChecksumMismatchValue,
  ObjectStorageChecksumUnsupportedValue,
  ObjectStorageNetworkErrorValue,
  ObjectStorageObjectExistsValue,
  ObjectStorageObjectMissingValue,
  ObjectStorageServerErrorValue,
  ObjectStorageTimeoutValue,
]);

/** What the provider reports about a stored object. `versionRef` is a technical pin, never a revision. */
export interface ObjectStat {
  /** Provider-advertised at-rest encryption. Absence says nothing about whether the object is encrypted. */
  readonly advertisesAtRestEncryption?: true;
  readonly byteSize: number;
  /** Only a stat qualified by the adapter for this store and upload mode can vouch for the pin without a read. */
  readonly identifiesContent?: true;
  readonly versionRef?: string;
}

export interface PutObjectRequest<BodyError> {
  /** The streamed bytes. A failing body fails `put`, and nothing may be left readable under the key. */
  readonly body: Stream.Stream<Uint8Array, BodyError>;
  /**
   * The exact length the body is declared to have, when the caller knows it. A provider that transfers in parts
   * uses it to size them; it is never a limit and never replaces the caller's own count of the bytes.
   */
  readonly byteSize?: number;
  readonly contentType: string;
  /** Ask the provider to verify this lowercase hex SHA-256; a provider that cannot fails with `ObjectStorageChecksumUnsupported`. */
  readonly expectedSha256?: string;
  readonly key: MediaStorageKey;
}

export interface ObjectBody {
  /** Fail on a premature close or before forwarding a chunk that exceeds the advertised length. */
  readonly body: Stream.Stream<Uint8Array, ObjectStorageFailure>;
  readonly stat: ObjectStat;
}

/**
 * What the provider proved about one erase.
 *
 * - `erased`: a read back found nothing under exactly this key: no object, no version, no delete marker and no
 *   unfinished upload. It is the only success.
 * - `partial`: the read back still finds something and nothing refused: the provider accepted a removal and kept
 *   content, or a write arrived meanwhile.
 * - `blocked`: the provider refused (Object Lock, retention, legal hold or access) and content may remain.
 * - `indeterminate`: a removal was sent and whether the content is gone could not be established, which includes a
 *   removal that was never answered and may still be carried out.
 *
 * The effect fails only when the provider answered every removal it was sent with a technical failure or none could
 * be sent: nothing was removed.
 */
export type EraseResult =
  | { readonly kind: 'erased' }
  | { readonly kind: 'partial' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'indeterminate' };

/**
 * The provider seam of Core Media. It deliberately has no overwrite-in-place of a confirmed object: which key may be
 * written again is the Media Asset row's decision, not the provider's. The one way to remove bytes is `erase` of one
 * key, which is for the content disposal of that asset (ADR-0042) and nothing else. No provider SDK is imported here;
 * the real adapter implements this port in its own lane.
 */
export interface ObjectStorageService {
  /** Every put is create-only, including multipart completion. Absence is not a guarantee against replacement. */
  readonly conditionalCreate?: true;
  /**
   * Removes everything stored under exactly this key and reads back to prove it. Never a bucket, a prefix or another
   * key. Safe to repeat: a key with nothing under it is `erased`. A write still in flight may commit after the read
   * back, so the caller that lets a write outlive the erase has to erase again.
   */
  readonly erase: (key: MediaStorageKey) => Effect.Effect<EraseResult, ObjectStorageFailure>;
  /** Opens the stored object as a stream with its stat, or fails with the typed provider failure. */
  readonly get: (key: MediaStorageKey) => Effect.Effect<ObjectBody, ObjectStorageFailure>;
  /**
   * Whether the provider holds anything under exactly this key: an object, an earlier version, a delete marker or an
   * unfinished upload. It changes nothing. A `stat` sees only the current object, so only this says nothing is left.
   * A provider that will not say fails.
   */
  readonly holds: (key: MediaStorageKey) => Effect.Effect<boolean, ObjectStorageFailure>;
  /**
   * The largest object this provider's protocol can take, absent when it states none. It is what the provider can
   * write, never a product size limit: the reserve Action refuses a declared size above it.
   */
  readonly maximumObjectBytes?: number;
  /**
   * The stable identity of the provider behind this port. A reserved row records it as `storageProvider`, and
   * every later step compares it, so bytes are only ever read through the provider that holds them.
   */
  readonly providerId: string;
  /**
   * A failed put is not proof that nothing was stored: the outcome can be uncertain. A provider that can write
   * create-only refuses to replace an object under the key with `ObjectStorageObjectExists`; one that cannot may
   * replace it, which is why only the Media Asset row decides which key may be written again.
   */
  readonly put: <BodyError>(
    request: PutObjectRequest<BodyError>,
  ) => Effect.Effect<ObjectStat, BodyError | ObjectStorageFailure>;
  readonly stat: (key: MediaStorageKey) => Effect.Effect<ObjectStat, ObjectStorageFailure>;
}

export class ObjectStorage extends Context.Service<ObjectStorage, ObjectStorageService>()(
  '@app/core-runtime/media/object-storage/ObjectStorage',
) {}

export { ImageObjectStorage } from './image-object-storage.ts';

const notConfigured = () =>
  Effect.fail(
    new ObjectStorageNetworkErrorValue({
      code: 'object_storage_network_error',
      reason: 'No object store is configured',
    }),
  );

/**
 * The port of a host that has no object store configured: it never reaches a provider, and its identity matches no
 * asset, so every read of bytes ends as an unavailable request (a retryable 503), never as corruption or absence.
 * The reserve Action refuses on it, so no asset is ever recorded against it.
 */
export const unconfiguredObjectStorage: ObjectStorageService = {
  erase: notConfigured,
  get: notConfigured,
  holds: notConfigured,
  providerId: 'core-media-unconfigured',
  put: notConfigured,
  stat: notConfigured,
};
