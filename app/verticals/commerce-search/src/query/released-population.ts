import { GuestCoverageSealSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  CatalogSearchIncarnationSchema,
  CatalogSearchProductRefSchema,
  catalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CORE_SEARCH_EMPTY_GENERATION_DIGEST, coreSearchGenerationDigest } from '@app/core-runtime';
import type { CoreSearchGenerationState, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchDigestSchema, CoreSearchPositiveBigintSchema } from '@app/core-runtime/search/structured/contracts';
import { and, eq, isNull } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Effect, Equal, Option, Predicate, Schema } from 'effect';

import { discoverySlices, sliceLanes, sliceRunPages, sliceRuns } from '../database/schema.ts';
import { DiscoveryRevisionSchema, discoveryCoverageParseOptions } from '../projection/run/activation-proof.ts';
import { ReceiptCursorSchema } from '../projection/run/checkpoint.ts';
import type { ServingLane } from './slice-directory.ts';

interface ReleasedPopulationInput {
  readonly catalogBasis: CatalogSearchBasis;
  readonly generation: CoreSearchGenerationState;
  readonly lane: ServingLane;
}

/** A candidate inventory, not a grant. Core must prove the same active fence and exact ref set before matching. */
export interface ReleasedPopulation {
  readonly pin: Pick<
    CoreSearchGenerationState,
    'activeGenerationKey' | 'activeRevision' | 'invalidationRevision' | 'rebuildVersion'
  > & {
    readonly digest: string;
    readonly documentCount: number;
  };
  readonly productRefs: readonly CatalogSearchProductRef[];
}

export interface ReleasedPopulationReader {
  readonly read: (
    input: ReleasedPopulationInput,
  ) => Effect.Effect<Option.Option<ReleasedPopulation>, EffectDrizzleQueryError>;
}

type ReadTransaction = Pick<ScopedTransactionExecutor, 'scope' | 'select'>;
const decodeBasis = Schema.decodeUnknownOption(CatalogSearchBasisSchema, discoveryCoverageParseOptions);
const decodeSeal = Schema.decodeUnknownOption(GuestCoverageSealSchema, discoveryCoverageParseOptions);
const ReleasedPageSchema = Schema.Struct({
  cursorAfter: Schema.Struct({
    ...ReceiptCursorSchema.fields,
    observations: Schema.NonEmptyArray(
      Schema.Struct({ ...ReceiptCursorSchema.fields.observations.value.fields, ref: CatalogSearchProductRefSchema }),
    ).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT)),
  }),
  documentCount: Schema.Int,
  fingerprint: CoreSearchDigestSchema,
  pageIndex: Schema.Literal(0),
});
const decodePage = Schema.decodeUnknownOption(ReleasedPageSchema, discoveryCoverageParseOptions);

const current = ({ catalogBasis, generation, lane }: ReleasedPopulationInput, tenantId: string) =>
  lane.state === 'SERVING' &&
  lane.tenantId === tenantId &&
  catalogBasis.tenantId === tenantId &&
  Option.exists(decodeBasis(lane.catalogBasis), (basis) => sameCatalogSearchBasis(basis, catalogBasis)) &&
  generation.coverageVerified &&
  generation.stage?.status === 'active' &&
  generation.stage.generationKey === generation.activeGenerationKey &&
  generation.stage.activeRevision === generation.activeRevision &&
  generation.stage.nextPage === 1 &&
  generation.activeRevision === lane.coreActiveRevision &&
  generation.invalidationRevision === lane.coreInvalidationRevision &&
  generation.coveredInvalidationRevision === generation.invalidationRevision &&
  generation.latestProjectionVersion === generation.rebuildVersion &&
  Schema.is(CoreSearchPositiveBigintSchema)(generation.rebuildVersion) &&
  Schema.is(CatalogSearchIncarnationSchema)(generation.activeGenerationKey) &&
  Schema.is(DiscoveryRevisionSchema)(generation.activeRevision) &&
  Schema.is(DiscoveryRevisionSchema)(generation.invalidationRevision);

/** Keep even a second run without a page visible. Filtering on page zero, status or rebuild version could hide ambiguity. */
const candidates = (
  tx: ReadTransaction,
  sellerId: string,
  { catalogBasis, generation, lane }: ReleasedPopulationInput,
) =>
  tx
    .select({
      ownerCursor: sliceRuns.ownerCursor,
      page: {
        cursorAfter: sliceRunPages.cursorAfter,
        documentCount: sliceRunPages.documentCount,
        fingerprint: sliceRunPages.fingerprint,
        pageIndex: sliceRunPages.pageIndex,
      },
      rebuildVersion: sliceRuns.rebuildVersion,
      runId: sliceRuns.runId,
      slice: {
        channel: discoverySlices.channel,
        languageTag: discoverySlices.languageTag,
        marketId: discoverySlices.marketId,
        storefrontAppId: discoverySlices.storefrontAppId,
      },
      status: sliceRuns.status,
      successor: sliceLanes.successor,
    })
    .from(discoverySlices)
    .innerJoin(
      sliceLanes,
      and(
        eq(sliceLanes.tenantId, discoverySlices.tenantId),
        eq(sliceLanes.sliceId, discoverySlices.sliceId),
        eq(sliceLanes.laneId, discoverySlices.servingLaneId),
      ),
    )
    .innerJoin(sliceRuns, and(eq(sliceRuns.tenantId, sliceLanes.tenantId), eq(sliceRuns.laneId, sliceLanes.laneId)))
    .leftJoin(
      sliceRunPages,
      and(eq(sliceRunPages.tenantId, sliceRuns.tenantId), eq(sliceRunPages.runId, sliceRuns.runId)),
    )
    .where(
      and(
        eq(discoverySlices.tenantId, tx.scope.tenantId),
        eq(discoverySlices.sellingLegalEntityId, sellerId),
        eq(discoverySlices.sliceId, lane.sliceId),
        eq(discoverySlices.state, 'ACTIVE'),
        eq(sliceLanes.laneId, lane.laneId),
        eq(sliceLanes.state, 'SERVING'),
        eq(sliceLanes.profileFingerprint, lane.profileFingerprint),
        eq(sliceLanes.sealRevision, lane.sealRevision),
        eq(sliceLanes.coreActiveRevision, BigInt(generation.activeRevision)),
        eq(sliceLanes.coreInvalidationRevision, BigInt(generation.invalidationRevision)),
        eq(sliceLanes.catalogBasis, catalogBasis),
        lane.successor === null ? isNull(sliceLanes.successor) : eq(sliceLanes.successor, lane.successor),
        eq(sliceRuns.generationKey, generation.activeGenerationKey),
      ),
    )
    .limit(2);

type Candidate = Effect.Success<ReturnType<typeof candidates>>[number];

/** Catalog enumerates canonical Product IDs in strictly increasing order; the last one closes the interval. */
const coversInventory = ({ cursorAfter, documentCount }: typeof ReleasedPageSchema.Type, basis: CatalogSearchBasis) => {
  const { coverage, observations } = cursorAfter;
  const revision = `${basis.incarnation}:${basis.sourceEpoch}`;
  return (
    Predicate.isTagged(coverage.interval, 'ROOT') &&
    Predicate.isTagged(coverage.position, 'SUFFIX_EXHAUSTED') &&
    sameCatalogSearchBasis(coverage.basis, basis) &&
    coverage.interval.throughProductId === observations.at(-1)?.ref.resourceId &&
    observations.length === documentCount &&
    observations.every(({ ref, revision: observed }, index) => {
      const previous = observations[index - 1];
      return (
        ref.tenantId === basis.tenantId &&
        observed === revision &&
        (previous === undefined || ref.resourceId > previous.ref.resourceId)
      );
    })
  );
};

const inventory = (
  { catalogBasis, generation, lane }: ReleasedPopulationInput,
  sellerId: string,
  row: Candidate,
): Option.Option<ReleasedPopulation> => {
  const { activeGenerationKey, activeRevision, invalidationRevision, rebuildVersion, stage } = generation;
  const page = Option.getOrUndefined(decodePage(row.page));
  if (
    row.status !== 'ACTIVATED' ||
    String(row.rebuildVersion) !== rebuildVersion ||
    row.slice.languageTag !== catalogBasis.locale ||
    page === undefined ||
    !coversInventory(page, catalogBasis)
  ) {
    return Option.none();
  }
  const { coverage, fence, observations } = page.cursorAfter;
  const digest = coreSearchGenerationDigest(CORE_SEARCH_EMPTY_GENERATION_DIGEST, page.fingerprint);
  const { documentCount } = page;
  if (
    stage?.digest !== digest ||
    stage.documentCount !== documentCount ||
    BigInt(fence.activeRevision) + 1n !== BigInt(activeRevision) ||
    fence.invalidationRevision !== invalidationRevision ||
    BigInt(fence.sealRevision) + 1n !== lane.sealRevision
  ) {
    return Option.none();
  }

  const validFrom = DateTime.formatIso(lane.validFrom);
  const validUntil = DateTime.formatIso(lane.validUntil);
  const releaseDeadline = lane.releaseDeadline === null ? null : DateTime.formatIso(lane.releaseDeadline);
  const proof = {
    catalogBasis: catalogSearchBasisStamp(catalogBasis),
    classificationBasis: lane.classificationBasis,
    digest: lane.coverageDigest,
    policyEpoch: lane.policyEpoch,
    setId: lane.coverageSetId,
    sliceBasisKey: lane.sliceBasisKey,
    validFrom,
    validUntil,
  };
  if (Option.isNone(decodeSeal(proof))) {
    return Option.none();
  }
  // seal_lane leaves the prior staging record in place. Only the exact already-sealed publication is inert.
  const publication = {
    catalogBasis: coverage.basis,
    coreActiveRevision: activeRevision,
    coreInvalidationRevision: invalidationRevision,
    releaseDeadline,
  };
  if (
    row.successor !== null &&
    !Equal.equals(row.successor, {
      ...publication,
      analyzerIdentity: lane.analyzerIdentity,
      classificationBasis: proof.classificationBasis,
      coverageDigest: proof.digest,
      coverageSetId: proof.setId,
      generationKey: activeGenerationKey,
      policyEpoch: proof.policyEpoch,
      sealRevision: String(lane.sealRevision),
      sliceBasisKey: proof.sliceBasisKey,
      validFrom,
      validUntil,
    })
  ) {
    return Option.none();
  }

  // Compare the entire ordinary write-ahead record: any serving change, patch, promotion or extra section refuses it.
  const records = {
    base: {
      build: { buildId: row.runId, result: { outcome: 'SEALED', seal: proof, step: 'SEAL' } },
      catalogTraversal: { ...coverage, pageCount: 1 },
      scope: { sellingLegalEntityId: sellerId, tenantId: lane.tenantId },
      slice: row.slice,
      stage: {
        acknowledgedFingerprint: digest,
        expectedDocumentCount: documentCount,
        expectedFingerprint: digest,
        expectedPageCount: 1,
        progress: { ...stage, activeRevision: fence.activeRevision, status: 'staging' },
      },
    },
    publication: { ...publication, expectedSealRevision: fence.sealRevision, proof },
  };
  return Equal.equals(row.ownerCursor, records)
    ? Option.some({
        pin: { activeGenerationKey, activeRevision, digest, documentCount, invalidationRevision, rebuildVersion },
        productRefs: observations.map(({ ref }) => ref),
      })
    : Option.none();
};

export const makeReleasedPopulationReader = (tx: ReadTransaction): ReleasedPopulationReader => ({
  read: (input) => {
    const { legalEntityId, tenantId } = tx.scope;
    if (legalEntityId === undefined || !current(input, tenantId)) {
      return Effect.succeed(Option.none());
    }
    return candidates(tx, legalEntityId, input).pipe(
      Effect.map((rows) => {
        const [row] = rows;
        return rows.length === 1 && row !== undefined ? inventory(input, legalEntityId, row) : Option.none();
      }),
    );
  },
});
