import { GuestCoverageSealSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  CatalogSearchIncarnationSchema,
  CatalogSearchIntervalSchema,
  CatalogSearchPageCoverageSchema,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CoreSearchProjectionInvalid } from '@app/core-runtime';
import { CoreSearchDigestSchema, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import { DiscoveryProjectionVersionSchema } from './versions.ts';

export const discoveryCoverageParseOptions = { onExcessProperty: 'error' } as const;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const pageCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const revision = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));

export const discoveryCatalogBasisKey = (basis: typeof CatalogSearchBasisSchema.Type): string =>
  coreSearchStableJson(basis);

const catalogReceipt = Schema.Struct({
  basis: CatalogSearchBasisSchema,
  interval: CatalogSearchIntervalSchema,
  pageCount,
  position: Schema.TaggedStruct('SUFFIX_EXHAUSTED', {}),
}).check(Schema.makeFilter(({ interval, pageCount: pages }) => (pages === 1) === !('afterProductId' in interval)));

export const DiscoveryLaneCoverageSchema = Schema.TaggedStruct('commerce_search_discovery_lane_v1', {
  catalogReceipt,
  coveredInvalidationRevision: revision,
  digest: CoreSearchDigestSchema,
  documentCount: count,
  generationKey: CatalogSearchIncarnationSchema,
  laneId: CatalogSearchIncarnationSchema,
  profileFingerprint: CoreSearchDigestSchema,
  rebuildVersion: DiscoveryProjectionVersionSchema,
  seal: GuestCoverageSealSchema,
});
export type DiscoveryLaneCoverage = typeof DiscoveryLaneCoverageSchema.Type;
export type DiscoveryLaneCoverageEncoded = typeof DiscoveryLaneCoverageSchema.Encoded;
export const encodeDiscoveryLaneCoverage = Schema.encodeEffect(DiscoveryLaneCoverageSchema);

/** A persisted fold of the acknowledged Catalog pages; no Product list is retained. */
export type DiscoveryCatalogTraversal = typeof CatalogSearchPageCoverageSchema.Type & { readonly pageCount: number };

export const advanceDiscoveryCatalogTraversal = Effect.fn('CommerceSearch.advanceDiscoveryCatalogTraversal')(
  function* advance(
    previous: DiscoveryCatalogTraversal | undefined,
    coverage: typeof CatalogSearchPageCoverageSchema.Encoded,
  ) {
    const page = yield* Schema.decodeUnknownEffect(
      CatalogSearchPageCoverageSchema,
      discoveryCoverageParseOptions,
    )(coverage).pipe(
      Effect.mapError(
        (cause) =>
          new CoreSearchProjectionInvalid({
            cause,
            code: 'core_search_projection_invalid',
            reason: 'Invalid Catalog page coverage',
          }),
      ),
    );
    const follows =
      previous === undefined
        ? !('afterProductId' in page.interval)
        : 'cursor' in previous.position &&
          'afterProductId' in page.interval &&
          page.interval.afterProductId === previous.position.cursor.afterProductId &&
          sameCatalogSearchBasis(page.basis, previous.basis);
    if (!follows) {
      return yield* new CoreSearchProjectionInvalid({
        code: 'core_search_projection_invalid',
        reason: 'Catalog traversal is not contiguous on one basis',
      });
    }
    return { ...page, pageCount: (previous?.pageCount ?? 0) + 1 } satisfies DiscoveryCatalogTraversal;
  },
);
