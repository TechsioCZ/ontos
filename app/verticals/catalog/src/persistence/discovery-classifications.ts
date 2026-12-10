import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { CatalogSearchProductRef } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  DiscoveryClassificationFactsSchema,
  DiscoveryClassificationsResponseSchema,
  discoveryClassificationsMatchRequest,
  formatDiscoveryClassificationBasis,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type {
  DiscoveryClassificationObservation,
  DiscoveryClassificationObservationSchema,
  DiscoveryClassificationsRequest,
  DiscoveryClassificationsResponse,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  assembleDiscoveryClassifications,
  catalogSearchClassificationStatements,
  readCatalogSearchClassificationClosure,
  readDiscoveryClassificationBasis,
} from './catalog-search-classifications.ts';
import { captureCatalogSearchReadInstant } from './catalog-search-currentness.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import { readDiscoveryImpacted, verifyDiscoveryCover } from './discovery-cover.ts';

const strict = { onExcessProperty: 'error' } as const;
const sequential = { concurrency: 1 } as const;
const current: DiscoveryClassificationsResponse = { _tag: 'CURRENT' };
const stale: DiscoveryClassificationsResponse = { _tag: 'STALE' };
const unavailable: DiscoveryClassificationsResponse = { _tag: 'UNAVAILABLE' };
const answerUnavailable = () => Effect.succeed(unavailable);

/** A classification statement failed; the answer is UNAVAILABLE, never an empty classification. */
class DiscoveryClassificationsStorageUnavailable extends Schema.TaggedError<DiscoveryClassificationsStorageUnavailable>()(
  'DiscoveryClassificationsStorageUnavailable',
  { cause: Schema.Defect() },
) {}

/** Every failure of the owner statements and their assembly, a missing fence included. */
const unavailableOnReadFailure = {
  DiscoveryClassificationsStorageUnavailable: answerUnavailable,
  DiscoveryClassificationUnavailable: answerUnavailable,
} as const;

/** OBSERVE also captures the read instant and decodes its answer strictly. */
const unavailableOnObserveFailure = {
  ...unavailableOnReadFailure,
  CatalogSearchBasisUnavailable: answerUnavailable,
  SchemaError: answerUnavailable,
} as const;

type Facts = typeof DiscoveryClassificationFactsSchema.Type;
type CategoryRef = Facts['directCategories'][number];
type EncodedObservation = typeof DiscoveryClassificationObservationSchema.Encoded;
type EncodedResponse = typeof DiscoveryClassificationsResponseSchema.Encoded;

const sameFacts = Schema.toEquivalence(DiscoveryClassificationFactsSchema);

const byResourceId = (left: CategoryRef, right: CategoryRef): number => left.resourceId.localeCompare(right.resourceId);

/** The canonical order of `observationFor`: directs, ancestors and each ancestor's routes by identity. */
const canonicalFacts = (facts: Facts): Facts => ({
  ancestors: facts.ancestors
    .map(({ ancestorRef, viaDirectCategories }) => ({
      ancestorRef,
      viaDirectCategories: viaDirectCategories.toSorted(byResourceId),
    }))
    .toSorted((left, right) => byResourceId(left.ancestorRef, right.ancestorRef)),
  directCategories: facts.directCategories.toSorted(byResourceId),
  revision: facts.revision,
});

/** One classification statement as JSON rows, on the caller's executor. */
const statementRows = (executor: CatalogSearchBasisExecutor, statement: SQL) =>
  executor
    .select({ row: sql<unknown>`to_jsonb(x)` })
    .from(sql`(${statement}) as x`)
    .pipe(
      Effect.map((rows) => rows.map(({ row }) => row)),
      Effect.mapError((cause) => new DiscoveryClassificationsStorageUnavailable({ cause })),
    );

/**
 * The fence (share-locked) and then the complete closure of the requested Products in bounded statements,
 * sequentially on the same executor, assembled without a publication authority: Assortment receives owner facts only.
 */
const readOwnerClassifications = Effect.fn('Catalog.readOwnerDiscoveryClassifications')(
  function* readOwnerClassifications(executor: CatalogSearchBasisExecutor, productIds: readonly string[]) {
    const page = { productIds, tenantId: executor.scope.tenantId };
    // The fence lock comes first; the closure statements run after it on the same executor.
    const [fence, closure] = yield* Effect.all(
      [
        statementRows(executor, catalogSearchClassificationStatements(page).fence),
        readCatalogSearchClassificationClosure(page, (statement) => statementRows(executor, statement)),
      ],
      sequential,
    );
    return yield* assembleDiscoveryClassifications(page, fence, closure);
  },
);

interface ObserveRequest {
  readonly effectiveAt: DateTime.Utc;
  readonly productRefs: readonly CatalogSearchProductRef[];
}

const observationFor = (
  productRef: CatalogSearchProductRef,
  facts: Facts,
  observedAt: DateTime.Utc,
  effectiveAt: DateTime.Utc,
): EncodedObservation => {
  const { moduleId, resourceId, resourceType, tenantId } = productRef;
  const observed = DateTime.formatIso(observedAt);
  return {
    completeness: {
      observedAt: observed,
      ownerRevision: formatDiscoveryClassificationBasis(facts.revision),
      scope: {
        declaredScopeRef: `tenant-category-classification:${tenantId}`,
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: `product-classification:${tenantId}:${resourceId}:effective-at:${DateTime.formatIso(effectiveAt)}`,
      },
    },
    effectiveAt: DateTime.formatIso(effectiveAt),
    facts: canonicalFacts(facts),
    observedAt: observed,
    productRef: { moduleId, resourceId, resourceType, tenantId },
  };
};

const decodeResponse = (response: EncodedResponse) =>
  Schema.decodeEffect(DiscoveryClassificationsResponseSchema)(response, strict);

/**
 * OBSERVE: one answer per requested Product in request order, its observation when ACTIVE and
 * `INACTIVE` when it exists and is not; a Product of another Tenant or unknown to this one makes the
 * whole answer `UNAVAILABLE`. `observedAt` is the read instant captured once in the database. Never
 * fails: every storage, assembly or decode failure, including a missing fence, is `UNAVAILABLE`.
 */
export const observeDiscoveryClassifications = (
  executor: CatalogSearchBasisExecutor,
  { effectiveAt, productRefs }: ObserveRequest,
): Effect.Effect<DiscoveryClassificationsResponse> => {
  const { tenantId } = executor.scope;
  if (productRefs.some((ref) => ref.tenantId !== tenantId)) {
    return Effect.succeed(unavailable);
  }
  return Effect.gen(function* observe() {
    const [observedAt, { inactive, owner }] = yield* Effect.all(
      [
        captureCatalogSearchReadInstant(executor),
        readOwnerClassifications(
          executor,
          productRefs.map(({ resourceId }) => resourceId),
        ),
      ],
      sequential,
    );
    const answers = productRefs.map((ref) => {
      const facts = owner.get(ref.resourceId);
      return facts === undefined ? inactive.get(ref.resourceId) : observationFor(ref, facts, observedAt, effectiveAt);
    });
    return answers.every((answer) => answer !== undefined)
      ? yield* decodeResponse({ _tag: 'OBSERVED', observations: answers })
      : unavailable;
  }).pipe(Effect.catchTags(unavailableOnObserveFailure));
};

const stillCurrent = (observation: DiscoveryClassificationObservation, owner: ReadonlyMap<string, Facts>): boolean => {
  const facts = owner.get(observation.productRef.resourceId);
  return (
    facts !== undefined &&
    observation.completeness.ownerRevision === formatDiscoveryClassificationBasis(facts.revision) &&
    sameFacts(canonicalFacts(observation.facts), canonicalFacts(facts))
  );
};

/**
 * VERIFY: `CURRENT` iff every observed Product is still ACTIVE with equal facts and the same owner
 * revision; a Product now inactive or absent, or any changed fact or revision, is `STALE`.
 * Observations of another Tenant are `STALE` without a statement; any failure is `UNAVAILABLE`.
 */
export const verifyDiscoveryClassifications = (
  executor: CatalogSearchBasisExecutor,
  { observations }: { readonly observations: readonly DiscoveryClassificationObservation[] },
): Effect.Effect<DiscoveryClassificationsResponse> => {
  const { tenantId } = executor.scope;
  if (observations.some(({ productRef }) => productRef.tenantId !== tenantId)) {
    return Effect.succeed(stale);
  }
  return readOwnerClassifications(
    executor,
    observations.map(({ productRef }) => productRef.resourceId),
  ).pipe(
    Effect.map(({ owner }) =>
      observations.every((observation) => stillCurrent(observation, owner)) ? current : stale,
    ),
    Effect.catchTags(unavailableOnReadFailure),
  );
};

const answerFor = (
  executor: CatalogSearchBasisExecutor,
  request: DiscoveryClassificationsRequest,
): Effect.Effect<DiscoveryClassificationsResponse> =>
  Match.value(request).pipe(
    Match.tag('OBSERVE', (observe) => observeDiscoveryClassifications(executor, observe)),
    Match.tag('VERIFY', (verify) => verifyDiscoveryClassifications(executor, verify)),
    Match.tag('COVER', (cover) => verifyDiscoveryCover(executor, cover)),
    Match.tag('OBSERVE_FENCE', () =>
      readDiscoveryClassificationBasis(executor).pipe(
        Effect.map(
          Option.match({
            onNone: () => unavailable,
            onSome: (classificationBasis): DiscoveryClassificationsResponse => ({
              _tag: 'FENCE_OBSERVED',
              classificationBasis,
            }),
          }),
        ),
      ),
    ),
    Match.tag('IMPACTED', (impacted) => readDiscoveryImpacted(executor, impacted)),
    Match.exhaustive,
  );

/**
 * The build-only classification binding of one scoped transaction. Each request is answered only by
 * its own answers; any other answer is replaced by `UNAVAILABLE`. Building it runs no statement.
 */
export const discoveryClassificationsForScope = (transaction: ScopedTransactionExecutor) =>
  Effect.succeed({
    answer: (request: DiscoveryClassificationsRequest): Effect.Effect<DiscoveryClassificationsResponse> =>
      answerFor(transaction, request).pipe(
        Effect.map((answer) => (discoveryClassificationsMatchRequest(request, answer) ? answer : unavailable)),
      ),
  });

export type DiscoveryClassificationsBinding = Effect.Success<ReturnType<typeof discoveryClassificationsForScope>>;
