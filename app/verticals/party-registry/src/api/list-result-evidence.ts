import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

const encodeIds = Schema.encodeResult(Schema.fromJsonString(Schema.Array(Schema.String)));

const orderedIdEvidence = (resultFingerprintSchema: string, ids: readonly string[]) => ({
  resultCount: ids.length,
  resultFingerprintHash: encodeIds(ids).pipe(Result.getOrThrow, utf8ToBytes, sha256, Hex.encode),
  resultFingerprintSchema,
});

export const customerListEvidence = (items: readonly { readonly counterpartyId: string }[]) =>
  orderedIdEvidence(
    'party.registry.customer-list.ordered-counterparty-ids.v1',
    items.map((item) => item.counterpartyId),
  );

export const contactPointListEvidence = (
  items: readonly { readonly contactPointRef: { readonly resourceId: string } }[],
) =>
  orderedIdEvidence(
    'party.registry.party-contact-points.ordered-contact-point-ids.v1',
    items.map((item) => item.contactPointRef.resourceId),
  );
