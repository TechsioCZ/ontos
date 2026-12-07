import {
  GuestCoverageDigestSchema,
  GuestCoverageSealSchema,
  GuestCoverageSetIdSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  CatalogSearchIncarnationSchema,
  CatalogSearchIntervalSchema,
  CatalogSearchPageCoverageSchema,
  CatalogSearchProductIdSchema,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CoreSearchApplyChangeSchema, CoreSearchProjectionInvalid } from '@app/core-runtime';
import { CoreSearchDigestSchema, CoreSearchRevisionSchema } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import { DiscoveryProjectionVersionSchema } from './versions.ts';

export const discoveryCoverageParseOptions = { onExcessProperty: 'error' } as const;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const pageCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const DiscoveryRevisionSchema = CoreSearchRevisionSchema.check(
  Schema.makeFilter((value) => value.length < 19 || (value.length === 19 && value <= '9223372036854775807')),
);
const { changeKey } = CoreSearchApplyChangeSchema.fields;
const distinct = (keys: readonly string[]) => new Set(keys).size === keys.length;
const identity = {
  generationKey: CatalogSearchIncarnationSchema,
  laneId: CatalogSearchIncarnationSchema,
  profileFingerprint: CoreSearchDigestSchema,
  rebuildVersion: DiscoveryProjectionVersionSchema,
};
const manifest = { digest: CoreSearchDigestSchema, documentCount: count };

const catalogReceipt = Schema.Struct({
  basis: CatalogSearchBasisSchema,
  interval: CatalogSearchIntervalSchema,
  pageCount,
  position: Schema.TaggedStruct('SUFFIX_EXHAUSTED', {}),
}).check(Schema.makeFilter(({ interval, pageCount: pages }) => (pages === 1) === !('afterProductId' in interval)));

export const DiscoveryLaneCoverageSchema = Schema.TaggedStruct('commerce_search_discovery_lane_v1', {
  ...identity,
  ...manifest,
  catalogReceipt,
  coveredInvalidationRevision: DiscoveryRevisionSchema,
  seal: GuestCoverageSealSchema,
});
export type DiscoveryLaneCoverage = typeof DiscoveryLaneCoverageSchema.Type;
export type DiscoveryLaneCoverageEncoded = typeof DiscoveryLaneCoverageSchema.Encoded;
export const encodeDiscoveryLaneCoverage = Schema.encodeEffect(
  DiscoveryLaneCoverageSchema,
  discoveryCoverageParseOptions,
);

export const DiscoveryRetirementCoverageSchema = Schema.TaggedStruct('commerce_search_discovery_retirement_v1', {
  expectedActiveRevision: DiscoveryRevisionSchema,
  expectedInvalidationRevision: DiscoveryRevisionSchema,
  generationKey: identity.generationKey,
  laneId: identity.laneId,
  rebuildVersion: identity.rebuildVersion,
  sliceId: CatalogSearchIncarnationSchema,
});
export const encodeDiscoveryRetirementCoverage = Schema.encodeEffect(
  DiscoveryRetirementCoverageSchema,
  discoveryCoverageParseOptions,
);

export const DiscoveryChangeCoverageSchema = Schema.TaggedStruct('commerce_search_discovery_change_v1', {
  ...identity,
  changeKey,
  fromBasis: CatalogSearchBasisSchema,
  mutationKeys: Schema.NonEmptyArray(CatalogSearchProductIdSchema).check(
    Schema.isMaxLength(1000),
    Schema.makeFilter(distinct),
  ),
  previous: Schema.Struct({ digest: GuestCoverageDigestSchema, setId: GuestCoverageSetIdSchema }),
  seal: GuestCoverageSealSchema,
  toBasis: CatalogSearchBasisSchema,
});
export type DiscoveryChangeCoverage = typeof DiscoveryChangeCoverageSchema.Type;
export const encodeDiscoveryChangeCoverage = Schema.encodeEffect(
  DiscoveryChangeCoverageSchema,
  discoveryCoverageParseOptions,
);

export const DiscoveryCoveredLaneCoverageSchema = Schema.TaggedStruct('commerce_search_discovery_covered_lane_v1', {
  ...identity,
  ...manifest,
  catalogReceipt,
  coveredChangeKeys: Schema.Array(changeKey).check(Schema.isMaxLength(1000), Schema.makeFilter(distinct)),
  coveredInvalidationRevision: DiscoveryRevisionSchema,
  expectedActiveRevision: DiscoveryRevisionSchema,
  expectedInvalidationRevision: DiscoveryRevisionSchema,
  seal: GuestCoverageSealSchema,
  toBasis: CatalogSearchBasisSchema,
});
export type DiscoveryCoveredLaneCoverage = typeof DiscoveryCoveredLaneCoverageSchema.Type;
export const encodeDiscoveryCoveredLaneCoverage = Schema.encodeEffect(
  DiscoveryCoveredLaneCoverageSchema,
  discoveryCoverageParseOptions,
);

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
