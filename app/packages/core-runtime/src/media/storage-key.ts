import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Schema } from 'effect';
import { Hex } from 'effect/encoding';

const STORAGE_KEY_PREFIX = 'core-media/v1/';
const STORAGE_KEY_DOMAIN = 'core.media.asset.object';
const DISPOSAL_MARKER_PREFIX = `${STORAGE_KEY_PREFIX}disposed/`;
const DISPOSAL_MARKER_DOMAIN = 'core.media.asset.disposal-marker';

/**
 * A technical object key: collision-resistant, independent of the file name and of any user text, and never a
 * revision or a URL. It is derived only from the reserved asset row's identity.
 */
export const MediaStorageKeySchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${STORAGE_KEY_PREFIX}[0-9a-f]{64}$`, 'u')),
).pipe(Schema.brand('MediaStorageKey'));
export type MediaStorageKey = typeof MediaStorageKeySchema.Type;

/** Both ids are fixed-length uuids, so the NUL-joined preimage is injective under its domain. */
const identityDigest = (domain: string, key: { readonly mediaAssetId: string; readonly tenantId: string }) =>
  Hex.encode(sha256(utf8ToBytes(`${domain}\0${key.tenantId.toLowerCase()}\0${key.mediaAssetId.toLowerCase()}`)));

/**
 * The key is a pure function of `(tenantId, mediaAssetId)` under a fixed domain-separation prefix. Both ids are
 * fixed-length uuids (callers pass the scope tenant and a schema-checked asset id), so the NUL-joined pair is injective; two assets never share a key, whatever their bytes or
 * display names. The same asset always gets the same key, which is what lets a retry converge on one object.
 */
export const deriveMediaStorageKey = (key: {
  readonly mediaAssetId: string;
  readonly tenantId: string;
}): MediaStorageKey => MediaStorageKeySchema.make(`${STORAGE_KEY_PREFIX}${identityDigest(STORAGE_KEY_DOMAIN, key)}`);

/**
 * The key of the disposal marker of an asset (ADR-0042): an object of its own, written before the content is erased
 * and never erased itself, so that a restored database or object store can be reconciled. It is usable wherever a
 * storage key is, but it is never a stored row's `storageKey`: `MediaStorageKeySchema` does not accept it. Neither
 * the key nor the marker holds personal data.
 */
export const MediaDisposalMarkerKeySchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${DISPOSAL_MARKER_PREFIX}[0-9a-f]{64}$`, 'u')),
).pipe(Schema.brand('MediaStorageKey'), Schema.brand('MediaDisposalMarkerKey'));
export type MediaDisposalMarkerKey = typeof MediaDisposalMarkerKeySchema.Type;

export const deriveMediaDisposalMarkerKey = (key: {
  readonly mediaAssetId: string;
  readonly tenantId: string;
}): MediaDisposalMarkerKey =>
  MediaDisposalMarkerKeySchema.make(`${DISPOSAL_MARKER_PREFIX}${identityDigest(DISPOSAL_MARKER_DOMAIN, key)}`);

/** Each rendition belongs to exactly one asset and is covered by that asset's disposal marker. */
export const deriveMediaRenditionKey = (input: {
  readonly mediaAssetId: string;
  readonly rendition: 'full' | 'thumbnail';
  readonly tenantId: string;
}): MediaStorageKey =>
  input.rendition === 'full'
    ? deriveMediaStorageKey(input)
    : MediaStorageKeySchema.make(`${STORAGE_KEY_PREFIX}${identityDigest('core.media.asset.thumbnail', input)}`);
