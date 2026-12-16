import { GuestCoverageSealSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  CatalogSearchIncarnationSchema,
  catalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CORE_SEARCH_EMPTY_GENERATION_DIGEST, coreSearchGenerationDigest } from '@app/core-runtime';
import type { CoreSearchGenerationState, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchPositiveBigintSchema } from '@app/core-runtime/search/structured/contracts';
import { and, eq, isNull } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Effect, Equal, Option, Predicate, Schema } from 'effect';

import { discoverySlices, sliceLanes, sliceRunPages, sliceRuns } from '../database/schema.ts';
import { DiscoveryRevisionSchema, discoveryCoverageParseOptions } from '../projection/run/activation-proof.ts';
import { DiscoveryPageReceiptSchema } from '../projection/run/checkpoint.ts';
import type { ServingLane } from './slice-directory.ts';

interface ReleasedPopulationInput {
  readonly catalogBasis: CatalogSearchBasis;
  readonly generation: CoreSearchGenerationState;
  readonly lane: ServingLane;
}

/** A candidate inventory, not a grant. Core must prove the same active fence and exact indexed set before matching. */
export interface ReleasedPopulation {
  /** The ordered subset actually staged, not the Products included by Guest coverage. */
  readonly indexedResourceIds: readonly string[];
  readonly pin: Pick<
    CoreSearchGenerationState,
    'activeGenerationKey' | 'activeRevision' | 'invalidationRevision' | 'rebuildVersion'
  > & {
    readonly digest: string;
    readonly documentCount: number;
  };
  /** Every Product observed on the exhausted Catalog page, including those without a document. */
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
const decodePage = Schema.decodeUnknownOption(DiscoveryPageReceiptSchema, discoveryCoverageParseOptions);

const current = ({ catalogBasis, generation, lane }: ReleasedPopulationInput, tenantId: string) =>
  lane.state === 'SERVING' &&
  lane.tenantId === tenantId &&
  catalogBasis.tenantId === tenantId &&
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
  Schema.is(DiscoveryRevisionSchema)(generation.invalidationRevision) &&
  Option.exists(decodeBasis(lane.catalogBasis), (basis) => sameCatalogSearchBasis(basis, catalogBasis));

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

/** Only an equal-count legacy receipt proves an index without recording its identities: every Product was staged. */
const coversInventory = (
  { cursorAfter, documentCount, pageIndex }: typeof DiscoveryPageReceiptSchema.Type,
  basis: CatalogSearchBasis,
) => {
  const { coverage, indexedResourceIds, observations } = cursorAfter;
  const revision = `${basis.incarnation}:${basis.sourceEpoch}`;
  return (
    pageIndex === 0 &&
    documentCount > 0 &&
    (indexedResourceIds !== undefined || observations.length === documentCount) &&
    Predicate.isTagged(coverage.interval, 'ROOT') &&
    Predicate.isTagged(coverage.position, 'SUFFIX_EXHAUSTED') &&
    sameCatalogSearchBasis(coverage.basis, basis) &&
    observations.every(({ revision: observed }) => observed === revision)
  );
};

const inventory = (
  { catalogBasis, generation, lane }: ReleasedPopulationInput,
  sellerId: string,
  row: Candidate,
): Option.Option<ReleasedPopulation> => {
  const { activeGenerationKey, activeRevision, invalidationRevision, rebuildVersion, stage } = generation;
  if (
    row.status !== 'ACTIVATED' ||
    String(row.rebuildVersion) !== rebuildVersion ||
    row.slice.languageTag !== catalogBasis.locale
  ) {
    return Option.none();
  }
  const page = Option.getOrUndefined(decodePage(row.page));
  if (page === undefined || !coversInventory(page, catalogBasis)) {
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
        indexedResourceIds: page.cursorAfter.indexedResourceIds ?? observations.map(({ ref }) => ref.resourceId),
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
