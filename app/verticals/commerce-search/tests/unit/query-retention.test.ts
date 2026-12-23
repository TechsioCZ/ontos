import { describe, expect, it } from 'effect-rstest';
import { Array as EffectArray, Option, Order, Schema } from 'effect';
import { commerceSearchManifest } from '../../vertical.manifest.ts';

// D26 / H6 (#1709), H-QUERY-RETENTION A: no customer query, query history or hash of one is persisted.

/** The Core evidence mode of a Read; the public registration type does not expose it. */
const decodeReadEvidence = Schema.decodeUnknownOption(
  Schema.Struct({
    evidencePolicy: Schema.Struct({ captureMode: Schema.Literals(['hash_only', 'metadata_only', 'none']) }),
  }),
);

describe('Commerce Search query retention', () => {
  it('records no query hash for any read, and no evidence row for the reads that carry a query', () => {
    const reads = (commerceSearchManifest.publicSurface.operationContracts ?? []).flatMap(({ apiKey, registration }) =>
      Option.match(decodeReadEvidence(registration.descriptor), {
        onNone: () => [],
        onSome: ({ evidencePolicy }) => [[apiKey, evidencePolicy.captureMode] as const],
      }),
    );
    expect(
      EffectArray.sort(
        reads.map(([apiKey]) => apiKey),
        Order.String,
      ),
    ).toEqual(EffectArray.sort(Object.keys(commerceSearchManifest.publicSurface.api), Order.String));
    // `hash_only` is the Core mode that writes `query_hash`; the other modes write neither the input nor a hash of it.
    expect(reads.filter(([, captureMode]) => captureMode === 'hash_only')).toEqual([]);
    const captureModes = new Map(reads);
    // The four reads a shopper's question reaches, and staff's preview authorization, whose intent carries one.
    const queryReads = [
      'guest-preview',
      'staff-preview-authorize',
      'storefront-product-search',
      'storefront-search',
      'storefront-search-suggestions',
    ];
    expect(queryReads.map((apiKey) => [apiKey, captureModes.get(apiKey)])).toEqual(
      queryReads.map((apiKey) => [apiKey, 'none']),
    );
  });
});
