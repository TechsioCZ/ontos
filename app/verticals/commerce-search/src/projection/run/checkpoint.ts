import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchPageCoverageSchema,
  CatalogSearchProductIdSchema,
  CatalogSearchProductRefSchema,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchSourceRow } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchProjectionInvalid,
  CoreSearchResourceRefSchema,
  coreSearchGenerationDigest,
} from '@app/core-runtime';
import type { CoreSearchGenerationProgress } from '@app/core-runtime';
import {
  CoreSearchDigestSchema,
  coreSearchStableDigest,
  coreSearchStableJson,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import type { ProjectionSourceBasis } from '../change/revisions.ts';
import {
  DiscoveryRevisionSchema,
  advanceDiscoveryCatalogTraversal,
  discoveryCoverageParseOptions,
} from './activation-proof.ts';
import type { DiscoveryCatalogTraversal } from './activation-proof.ts';

const fenceSchema = Schema.Struct({
  activeRevision: DiscoveryRevisionSchema,
  invalidationRevision: DiscoveryRevisionSchema,
  sealRevision: DiscoveryRevisionSchema,
});
/** The Catalog fact of every row of one acknowledged base page, in the owner's revision terms. */
const observationsOf = <S extends Schema.Top>(ref: S) =>
  Schema.Array(Schema.Struct({ meaningFingerprint: CoreSearchDigestSchema, ref, revision: Schema.String })).check(
    Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT),
  );
const observationsSchema = observationsOf(CoreSearchResourceRefSchema);
export const DiscoveryPageReceiptSchema = Schema.Struct({
  cursorAfter: Schema.Struct({
    coverage: CatalogSearchPageCoverageSchema,
    fence: fenceSchema,
    /** Absent only on pages written before the staged Product identities were retained. */
    indexedResourceIds: Schema.optionalKey(
      Schema.Array(CatalogSearchProductIdSchema).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT)),
    ),
    observations: observationsOf(CatalogSearchProductRefSchema),
  }),
  documentCount: Schema.Int.check(Schema.isBetween({ maximum: CATALOG_SEARCH_REF_LIMIT, minimum: 0 })),
  fingerprint: CoreSearchDigestSchema,
  pageIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(
  Schema.makeFilter(({ cursorAfter, documentCount }) => {
    const { coverage, indexedResourceIds, observations } = cursorAfter;
    const { basis, interval } = coverage;
    let previous = 'afterProductId' in interval ? interval.afterProductId : undefined;
    // Match a subsequence, never a set: a duplicate or reordered id cannot match a second time.
    let matched = 0;
    for (const { ref } of observations) {
      if (ref.tenantId !== basis.tenantId || (previous !== undefined && ref.resourceId <= previous)) {
        return false;
      }
      previous = ref.resourceId;
      if (ref.resourceId === indexedResourceIds?.[matched]) {
        matched += 1;
      }
    }
    return (
      observations.at(-1)?.ref.resourceId === interval.throughProductId &&
      documentCount <= observations.length &&
      (indexedResourceIds === undefined || (matched === documentCount && indexedResourceIds.length === documentCount))
    );
  }),
);
export type DiscoveryRunFence = typeof fenceSchema.Type;
export type DiscoveryPageReceipt = typeof DiscoveryPageReceiptSchema.Encoded;

export const invalidDiscoveryRun = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionInvalid({ cause, code: 'core_search_projection_invalid', reason });

/** Same revision terms as the covered-change reader: one Catalog incarnation and its source epoch. */
export const discoveryPageObservations = (basis: CatalogSearchBasis, rows: readonly CatalogSearchSourceRow[]) =>
  rows.map((row) => ({
    meaningFingerprint: coreSearchStableDigest(row),
    ref: row.productRef,
    revision: `${basis.incarnation}:${basis.sourceEpoch}`,
  }));

export interface DiscoveryCheckpoint {
  readonly digest: string;
  readonly documentCount: number;
  readonly nextPage: number;
  /** Base facts of every Product on the acknowledged owner pages, keyed by resource ID. */
  readonly observations: ReadonlyMap<string, ProjectionSourceBasis>;
  readonly traversal?: DiscoveryCatalogTraversal;
}

export const emptyDiscoveryCheckpoint: DiscoveryCheckpoint = {
  digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  documentCount: 0,
  nextPage: 0,
  observations: new Map(),
};

export const advanceDiscoveryCheckpoint = Effect.fn('CommerceSearch.advanceDiscoveryCheckpoint')(function* advance(
  checkpoint: DiscoveryCheckpoint,
  receipt: DiscoveryPageReceipt,
) {
  if (receipt.pageIndex !== (checkpoint.traversal?.pageCount ?? 0)) {
    return yield* invalidDiscoveryRun('Discovery owner page is out of order');
  }
  const traversal = yield* advanceDiscoveryCatalogTraversal(checkpoint.traversal, receipt.cursorAfter.coverage);
  const facts = yield* Schema.decodeUnknownEffect(
    observationsSchema,
    discoveryCoverageParseOptions,
  )(receipt.cursorAfter.observations).pipe(
    Effect.mapError((cause) => invalidDiscoveryRun('Invalid discovery page observations', cause)),
  );
  const observations = new Map([
    ...checkpoint.observations,
    ...facts.map((fact) => [fact.ref.resourceId, fact] as const),
  ]);
  if (observations.size !== checkpoint.observations.size + facts.length) {
    return yield* invalidDiscoveryRun('Discovery owner pages repeat a Product observation');
  }
  return {
    digest:
      receipt.documentCount === 0
        ? checkpoint.digest
        : coreSearchGenerationDigest(checkpoint.digest, receipt.fingerprint),
    documentCount: checkpoint.documentCount + receipt.documentCount,
    nextPage: checkpoint.nextPage + Number(receipt.documentCount > 0),
    observations,
    traversal,
  } satisfies DiscoveryCheckpoint;
});

export const matchesDiscoveryStage = (
  progress: CoreSearchGenerationProgress,
  checkpoint: DiscoveryCheckpoint,
  generationKey: string,
) =>
  progress.status === 'staging' &&
  progress.generationKey === generationKey &&
  progress.nextPage === checkpoint.nextPage &&
  progress.documentCount === checkpoint.documentCount &&
  progress.digest === checkpoint.digest;

/** A write can be pending only at the tail: no later owner cursor is read before Core acknowledges it. */
export const readDiscoveryCheckpoint = Effect.fn('CommerceSearch.readDiscoveryCheckpoint')(function* read(
  rows: readonly unknown[],
) {
  const receipts = yield* Schema.decodeUnknownEffect(
    Schema.Array(DiscoveryPageReceiptSchema),
    discoveryCoverageParseOptions,
  )(rows).pipe(Effect.mapError((cause) => invalidDiscoveryRun('Invalid discovery page receipt', cause)));
  const fence = receipts[0]?.cursorAfter.fence;
  const folded = yield* Effect.reduce(
    receipts,
    () => ({ beforeTail: emptyDiscoveryCheckpoint, checkpoint: emptyDiscoveryCheckpoint }),
    Effect.fn('CommerceSearch.foldDiscoveryRunReceipt')(function* fold({ checkpoint }, receipt) {
      if (coreSearchStableJson(receipt.cursorAfter.fence) !== coreSearchStableJson(fence)) {
        return yield* invalidDiscoveryRun('Discovery receipt changed the run fence');
      }
      return { beforeTail: checkpoint, checkpoint: yield* advanceDiscoveryCheckpoint(checkpoint, receipt) };
    }),
  );
  return { ...folded, fence, tail: receipts.at(-1) };
});
