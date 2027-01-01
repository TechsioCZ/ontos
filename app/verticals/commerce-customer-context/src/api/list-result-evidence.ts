import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

const encodeIds = Schema.encodeResult(Schema.fromJsonString(Schema.Array(Schema.String)));

export const orderedIdEvidence = (resultFingerprintSchema: string, ids: readonly string[]) => ({
  resultCount: ids.length,
  resultFingerprintHash: encodeIds(ids).pipe(Result.getOrThrow, utf8ToBytes, sha256, Hex.encode),
  resultFingerprintSchema,
});

export const sourceProfileIds = (item: {
  readonly profile: { readonly profileRef: { readonly resourceId: string } };
  readonly sourceAddresses?: readonly { readonly savedAddressRef: { readonly resourceId: string } }[];
}) => [
  item.profile.profileRef.resourceId,
  ...(item.sourceAddresses ?? []).map((address) => address.savedAddressRef.resourceId),
];
