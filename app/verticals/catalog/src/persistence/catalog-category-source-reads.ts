import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import {
  CATALOG_CATEGORY_SOURCE_PAGE_LIMIT,
  CatalogCategorySourceResponseSchema,
} from '../../shared/apis/catalog-category-source.ts';
import type {
  CatalogCategorySourceRequest,
  CatalogCategorySourceResponse,
} from '../../shared/apis/catalog-category-source.ts';
import {
  catalogCategorySourceCorrelations,
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
  products,
} from '../database/schema.ts';
import { CategoryPersistenceUnavailable } from './category-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type ListRequest = Extract<CatalogCategorySourceRequest, { readonly operation: 'LIST' }>;
type AssignmentsRequest = Extract<CatalogCategorySourceRequest, { readonly operation: 'ASSIGNMENTS' }>;

const unavailable = (cause?: unknown) => {
  const failure = new CategoryPersistenceUnavailable({
    code: 'category_persistence_unavailable',
    reason: 'Catalog source categories are temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const ref = (tenantId: string, resourceId: string, resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const categoryRef = (tenantId: string, resourceId: string) =>
  ref(tenantId, resourceId, 'commerce.catalog.product-category');

/** The source views of the Category tree and of Product assignments, on Core's Tenant-scoped read transaction. */
export const catalogCategorySourceReadsForScope = (transaction: ScopedTransaction, { tenantId }: OperationalScope) => {
  /** The Tenant's category counters; a Tenant that never wrote a Category has none and is at zero. */
  const counters = transaction
    .select({
      assignments: productCategoryHierarchyRevisions.assignmentRevision,
      hierarchy: productCategoryHierarchyRevisions.hierarchyRevision,
    })
    .from(productCategoryHierarchyRevisions)
    .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId))
    .limit(1)
    .pipe(Effect.map((rows) => rows[0] ?? { assignments: 0, hierarchy: 0 }));

  const list = Effect.fn('CatalogCategorySource.list')(function* list(input: ListRequest) {
    const limit = input.limit ?? CATALOG_CATEGORY_SOURCE_PAGE_LIMIT;
    const rows = yield* transaction
      .select({
        categoryId: productCategories.categoryId,
        hidden: productCategories.hidden,
        lifecycle: productCategories.lifecycleState,
        name: productCategories.name,
        parentCategoryId: productCategories.parentCategoryId,
        position: productCategories.position,
        recordId: catalogCategorySourceCorrelations.recordId,
        revision: productCategories.currentRevision,
      })
      .from(catalogCategorySourceCorrelations)
      .innerJoin(
        productCategories,
        and(
          eq(productCategories.tenantId, catalogCategorySourceCorrelations.tenantId),
          eq(productCategories.categoryId, catalogCategorySourceCorrelations.categoryId),
        ),
      )
      .where(
        and(
          eq(catalogCategorySourceCorrelations.tenantId, tenantId),
          eq(catalogCategorySourceCorrelations.issuerId, input.issuerId),
          eq(catalogCategorySourceCorrelations.routeScope, input.routeScope),
          eq(catalogCategorySourceCorrelations.recordNamespace, input.recordNamespace),
          input.afterRecordId === undefined
            ? undefined
            : gt(catalogCategorySourceCorrelations.recordId, input.afterRecordId),
        ),
      )
      .orderBy(asc(catalogCategorySourceCorrelations.recordId))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    const { hierarchy } = yield* counters;
    const answer = {
      categories: page.map(({ categoryId, parentCategoryId, ...facts }) => {
        const category = { ...facts, categoryRef: categoryRef(tenantId, categoryId) };
        return parentCategoryId === null
          ? category
          : { ...category, parentRef: categoryRef(tenantId, parentCategoryId) };
      }),
      hierarchyRevision: hierarchy,
      operation: 'LIST' as const,
    };
    return last === undefined ? answer : { ...answer, nextAfterRecordId: last.recordId };
  });

  const assignments = Effect.fn('CatalogCategorySource.assignments')(function* assignments(input: AssignmentsRequest) {
    const requested = [
      ...new Set(input.productRefs.flatMap((product) => (product.tenantId === tenantId ? [product.resourceId] : []))),
    ];
    const [found, rows, { assignments: assignmentRevision }] = yield* Effect.all(
      [
        transaction
          .select({ productId: products.productId })
          .from(products)
          .where(and(eq(products.tenantId, tenantId), inArray(products.productId, requested)))
          .orderBy(asc(products.productId)),
        transaction
          .select({
            categoryId: productCategoryAssignments.categoryId,
            productId: productCategoryAssignments.productId,
          })
          .from(productCategoryAssignments)
          .where(
            and(
              eq(productCategoryAssignments.tenantId, tenantId),
              inArray(productCategoryAssignments.productId, requested),
            ),
          )
          .orderBy(asc(productCategoryAssignments.categoryId)),
        counters,
      ] as const,
      { concurrency: 1 },
    );
    return {
      assignmentRevision,
      operation: 'ASSIGNMENTS' as const,
      products: found.map(({ productId }) => ({
        categoryRefs: rows.flatMap((row) =>
          row.productId === productId ? [categoryRef(tenantId, row.categoryId)] : [],
        ),
        productRef: ref(tenantId, productId, 'commerce.catalog.product'),
      })),
    };
  });

  return {
    read: (
      input: CatalogCategorySourceRequest,
    ): Effect.Effect<CatalogCategorySourceResponse, CategoryPersistenceUnavailable> =>
      (input.operation === 'LIST' ? list(input) : assignments(input)).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CatalogCategorySourceResponseSchema)),
        Effect.mapError(unavailable),
      ),
  };
};
