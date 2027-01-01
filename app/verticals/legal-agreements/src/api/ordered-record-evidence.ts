import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';

// Keep collection boundaries: the same ID in two different lists must not be interchangeable.
export const orderedRecordEvidence = (
  resultFingerprintSchema: string,
  ...collections: readonly (readonly string[])[]
) => ({
  resultCount: collections.reduce((count, ids) => count + ids.length, 0),
  resultFingerprintHash: computeCanonicalValueHash(collections),
  resultFingerprintSchema,
});

export const orderedContractRefIds = (rows: readonly { readonly contractRef: { readonly resourceId: string } }[]) =>
  rows.map((row) => row.contractRef.resourceId);
