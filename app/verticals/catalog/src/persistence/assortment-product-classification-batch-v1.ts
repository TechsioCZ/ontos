import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { AssortmentClassifiedProductV1Schema } from '../../shared/apis/assortment-product-classification-batch-v1.ts';
import type {
  AssortmentClassificationBatchObservationV1,
  AssortmentClassificationBatchV1OperationRequest,
  AssortmentClassifiedProductV1,
  AssortmentProductClassificationBatchV1Response,
} from '../../shared/apis/assortment-product-classification-batch-v1.ts';
import { deriveClassification } from '../../shared/domain/category-classification.ts';
import type { CategoryParent, ClassificationRevision } from '../../shared/domain/category-classification.ts';
import {
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
  products,
} from '../database/schema.ts';
import { CategoryPersistenceUnavailable } from './category-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type ProductId = AssortmentClassifiedProductV1['productRef']['resourceId'];

/** One revision-paired read of the requested Products and, when its fence exists, the category facts. */
export interface AssortmentClassificationBatchSnapshot {
  readonly assignments: readonly Readonly<{ categoryId: string; productId: string }>[];
  readonly categories: readonly Readonly<{
    categoryId: string;
    lifecycleState: string;
    parentCategoryId: string | null;
  }>[];
  readonly existingProductIds: ReadonlySet<string>;
  /** Absent while the Tenant has no category completeness fence. */
  readonly fence: Option.Option<ClassificationRevision>;
}

export interface AssortmentProductClassificationBatchV1Source {
  readonly read: (
    productIds: readonly ProductId[],
  ) => Effect.Effect<AssortmentClassificationBatchSnapshot, CategoryPersistenceUnavailable>;
}

const sameProducts = Schema.toEquivalence(Schema.Array(AssortmentClassifiedProductV1Schema));

const categoryPersistenceUnavailable = (reason: string, cause?: unknown): CategoryPersistenceUnavailable => {
  const error = new CategoryPersistenceUnavailable({ code: 'category_persistence_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

const categoryRef = (resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: 'commerce.catalog.product-category' as const,
  tenantId,
});

const hierarchyOf = (
  categories: AssortmentClassificationBatchSnapshot['categories'],
  tenantId: string,
): readonly CategoryParent[] =>
  categories.map(({ categoryId, lifecycleState, parentCategoryId }) => {
    const node = {
      categoryRef: { resourceId: categoryId, tenantId },
      lifecycle: lifecycleState === 'ACTIVE' ? ('ACTIVE' as const) : ('RETIRED' as const),
    };
    return parentCategoryId === null ? node : { ...node, parentRef: { resourceId: parentCategoryId, tenantId } };
  });

/** The chain of one category to its root. Only called for a hierarchy already proved consistent. */
const chainOf = (categoryId: string, parents: ReadonlyMap<string, string>): readonly string[] => {
  const parent = parents.get(categoryId);
  return parent === undefined ? [] : [parent, ...chainOf(parent, parents)];
};

interface ClassifiedBatch {
  readonly products: readonly AssortmentClassifiedProductV1[];
  /** Whether the fence and the category hierarchy support any classification claim at all. */
  readonly proven: boolean;
}

const classifyProducts = (
  productIds: readonly ProductId[],
  tenantId: string,
  snapshot: AssortmentClassificationBatchSnapshot,
): ClassifiedBatch => {
  const hierarchy = hierarchyOf(snapshot.categories, tenantId);
  const revision = Option.getOrUndefined(snapshot.fence);
  // With no assignment to judge, only a broken hierarchy (or a missing fence) leaves the derivation unavailable.
  const proven =
    deriveClassification({ resourceId: tenantId, tenantId }, [], hierarchy, revision).status === 'AVAILABLE';
  const parents = new Map(
    snapshot.categories.flatMap(({ categoryId, parentCategoryId }) =>
      parentCategoryId === null ? [] : [[categoryId, parentCategoryId] as const],
    ),
  );
  const assignments = snapshot.assignments.map(({ categoryId, productId }) => ({
    categoryRef: { resourceId: categoryId, tenantId },
    productRef: { resourceId: productId, tenantId },
  }));
  const classify = (productId: ProductId): AssortmentClassifiedProductV1 => {
    const productRef = {
      moduleId: 'commerce.catalog' as const,
      resourceId: productId,
      resourceType: 'commerce.catalog.product' as const,
      tenantId,
    };
    if (!snapshot.existingProductIds.has(productId)) {
      return { productRef, status: 'NOT_FOUND' };
    }
    const classification = proven
      ? deriveClassification({ resourceId: productId, tenantId }, assignments, hierarchy, revision)
      : { status: 'UNAVAILABLE' as const };
    if (classification.status === 'UNAVAILABLE') {
      return { productRef, status: 'UNAVAILABLE' };
    }
    const direct = classification.directCategories.map(({ resourceId }) => resourceId).toSorted();
    const referenced = [
      ...new Set([...direct, ...classification.ancestors.map(({ ancestorRef }) => ancestorRef.resourceId)]),
    ].toSorted();
    return {
      ancestries: referenced.map((categoryId) => ({
        ancestors: chainOf(categoryId, parents).map((ancestorId) => categoryRef(ancestorId, tenantId)),
        categoryRef: categoryRef(categoryId, tenantId),
      })),
      directCategories: direct.map((categoryId) => categoryRef(categoryId, tenantId)),
      productRef,
      status: 'CLASSIFIED',
    };
  };
  return { products: productIds.map(classify), proven };
};

const readFailed = (cause: unknown) => categoryPersistenceUnavailable('Classification batch read failed', cause);

const observe = Effect.fn('AssortmentProductClassificationBatchV1.observe')(function* observe(
  productIds: readonly ProductId[],
  effectiveAt: DateTime.Utc,
  tenantId: string,
  source: AssortmentProductClassificationBatchV1Source,
): Effect.fn.Return<AssortmentClassificationBatchObservationV1, CategoryPersistenceUnavailable> {
  const snapshot = yield* source.read(productIds);
  const { products: classified, proven } = classifyProducts(productIds, tenantId, snapshot);
  const observedAt = yield* trustedNow.pipe(Effect.mapError(readFailed));
  const classification = Option.match(proven ? snapshot.fence : Option.none<ClassificationRevision>(), {
    onNone: () => ({ state: 'UNPROVEN' as const }),
    onSome: (revision) => ({
      completeness: {
        observedAt: DateTime.formatIso(observedAt),
        ownerRevision: `assignments:${revision.assignments};hierarchy:${revision.hierarchy}`,
        scope: {
          declaredScopeRef: `tenant-category-classification:${tenantId}`,
          kind: 'SAFELY_BROADER_SCOPE' as const,
          predicateRef: `product-classification-batch:${tenantId}:effective-at:${DateTime.formatIso(effectiveAt)}`,
        },
      },
      revision,
      state: 'PROVEN' as const,
    }),
  });
  return { classification, effectiveAt, observedAt, products: classified };
});

const sameClassificationProof = (
  observed: AssortmentClassificationBatchObservationV1['classification'],
  current: AssortmentClassificationBatchObservationV1['classification'],
): boolean => {
  if (observed.state === 'UNPROVEN' || current.state === 'UNPROVEN') {
    return observed.state === current.state;
  }
  return (
    observed.completeness.ownerRevision === current.completeness.ownerRevision &&
    observed.completeness.scope.predicateRef === current.completeness.scope.predicateRef &&
    observed.revision.assignments === current.revision.assignments &&
    observed.revision.hierarchy === current.revision.hierarchy
  );
};

export const observeOrVerifyAssortmentProductClassificationBatchV1 = Effect.fn(
  'observeOrVerifyAssortmentProductClassificationBatchV1',
)(function* observeOrVerify(
  request: AssortmentClassificationBatchV1OperationRequest,
  tenantId: string,
  source: AssortmentProductClassificationBatchV1Source,
): Effect.fn.Return<AssortmentProductClassificationBatchV1Response, CategoryPersistenceUnavailable> {
  if (request.operation === 'OBSERVE') {
    return {
      observation: yield* observe(request.productIds, request.effectiveAt, tenantId, source),
      operation: 'OBSERVE',
    };
  }
  const { observation } = request;
  if (observation.products.some(({ productRef }) => productRef.tenantId !== tenantId)) {
    return { operation: 'VERIFY_CURRENT', status: 'UNAVAILABLE' };
  }
  const current = yield* observe(
    observation.products.map(({ productRef }) => productRef.resourceId),
    observation.effectiveAt,
    tenantId,
    source,
  ).pipe(
    Effect.asSome,
    Effect.catchTag('CategoryPersistenceUnavailable', () => Effect.succeedNone),
  );
  return Option.match(current, {
    onNone: () => ({ operation: 'VERIFY_CURRENT' as const, status: 'UNAVAILABLE' as const }),
    onSome: (fresh) => ({
      operation: 'VERIFY_CURRENT' as const,
      status:
        sameClassificationProof(observation.classification, fresh.classification) &&
        sameProducts(observation.products, fresh.products)
          ? ('CURRENT' as const)
          : ('STALE' as const),
    }),
  });
});

const sameFence = Option.makeEquivalence<ClassificationRevision>(
  (left, right) => left.assignments === right.assignments && left.hierarchy === right.hierarchy,
);

export const assortmentProductClassificationBatchV1SourceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): AssortmentProductClassificationBatchV1Source => {
  const { tenantId } = scope;
  const readFence = Effect.suspend(() =>
    transaction
      .select()
      .from(productCategoryHierarchyRevisions)
      .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId))
      .limit(1),
  ).pipe(
    Effect.map((rows) =>
      Option.map(Option.fromUndefinedOr(rows[0]), (row) => ({
        assignments: row.assignmentRevision,
        hierarchy: row.hierarchyRevision,
      })),
    ),
    Effect.mapError(readFailed),
  );
  /** `None` when a Category write committed between the two fence reads, so the facts may mix two states. */
  const readBetweenFenceReads = Effect.fn('AssortmentProductClassificationBatchV1Source.readBetweenFenceReads')(
    function* readBetweenFenceReads(productIds: readonly ProductId[]) {
      const fence = yield* readFence;
      const existing = yield* transaction
        .select({ productId: products.productId })
        .from(products)
        .where(and(eq(products.tenantId, tenantId), inArray(products.productId, [...productIds])))
        .pipe(Effect.mapError(readFailed));
      const existingProductIds = new Set<string>(existing.map(({ productId }) => productId));
      const [assignments, categories] = Option.isNone(fence)
        ? [[], []]
        : yield* Effect.all(
            [
              transaction
                .select({
                  categoryId: productCategoryAssignments.categoryId,
                  productId: productCategoryAssignments.productId,
                })
                .from(productCategoryAssignments)
                .where(
                  and(
                    eq(productCategoryAssignments.tenantId, tenantId),
                    inArray(productCategoryAssignments.productId, [...productIds]),
                  ),
                )
                .pipe(Effect.mapError(readFailed)),
              transaction
                .select({
                  categoryId: productCategories.categoryId,
                  lifecycleState: productCategories.lifecycleState,
                  parentCategoryId: productCategories.parentCategoryId,
                })
                .from(productCategories)
                .where(eq(productCategories.tenantId, tenantId))
                .pipe(Effect.mapError(readFailed)),
            ],
            { concurrency: 1 },
          );
      return sameFence(fence, yield* readFence)
        ? Option.some({ assignments, categories, existingProductIds, fence })
        : Option.none();
    },
  );
  return {
    // No fence lock: a steady stream of anonymous readers must never hold back a Category write. Every Category write
    // advances a fence revision in its own transaction, so an unchanged fence around the reads means one state.
    read: Effect.fn('AssortmentProductClassificationBatchV1Source.read')(function* read(productIds) {
      const snapshot = yield* readBetweenFenceReads(productIds).pipe(Effect.repeat({ times: 1, until: Option.isSome }));
      return yield* Effect.fromOption(snapshot).pipe(
        Effect.mapError((cause) =>
          categoryPersistenceUnavailable('The classification completeness fence changed', cause),
        ),
      );
    }),
  };
};
