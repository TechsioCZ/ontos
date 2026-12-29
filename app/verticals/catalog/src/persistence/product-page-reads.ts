import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, count, eq, exists, gt, ilike, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { DISCOVERY_SCOPE, DISCOVERY_VARIANT_TYPE } from '../../shared/domain/discovery-field-use.ts';
import type { ProductPageRequest } from '../../shared/apis/product-page.ts';
import {
  commercialSkuReservations,
  discoveryFieldGrantRevisions as decisions,
  discoveryFieldGrants as grants,
  discoveryLocalizedLabelRevisions as labels,
  discoveryLocalizedLabels as localizedLabels,
  productCategories,
  productCategoryAssignments,
  productLocalizedFacts,
  products,
  productVariants,
} from '../database/schema.ts';
import { catalogMediaReadsForScope } from './catalog-media-reads.ts';
import type { CatalogMediaReads } from './catalog-media-reads.ts';
import { catalogPersistenceForScope } from './catalog-persistence.ts';
import type { CatalogPersistence } from './catalog-persistence.ts';
import { containsPattern } from './catalog-source-correlation.ts';
import { categoryClassificationPersistenceForScope } from './category-classification-persistence.ts';
import type { CategoryClassificationPersistence } from './category-classification-persistence.ts';
import { customerProductReadsForScope } from './customer-product-reads.ts';
import type { CustomerProductReads } from './customer-product-reads.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';
import type { LocalizedFactsReads } from './localized-facts-reads.ts';
import { variantAxisPersistenceForScope } from './variant-axis-persistence.ts';
import type { VariantAxisPersistence } from './variant-axis-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<void>>[0];

const unavailable = (cause?: unknown) => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'The Catalog product page is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** An ACTIVE Category with the Products directly assigned to it and its subcategories, each in any lifecycle. */
export interface ProductPageCategoryRow {
  readonly categoryId: string;
  readonly children: number;
  readonly name: string;
  readonly products: number;
  readonly revision: number;
}

/** The page itself: which Products match, how many, and the Current SKU of their Variants. */
export interface ProductPageReads {
  /** Every ACTIVE Category of the Tenant, by name and then id. */
  readonly categories: () => Effect.Effect<readonly ProductPageCategoryRow[], CatalogPersistenceUnavailable>;
  readonly count: (input: ProductPageRequest) => Effect.Effect<number, CatalogPersistenceUnavailable>;
  /** The Current SKU display code of each Variant that has one, by Variant id. */
  readonly currentSkus: (
    variantIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, string>, CatalogPersistenceUnavailable>;
  /** The current revision of each Variant and of its Current SKU, by Variant id, for staff edits. */
  readonly editRevisions: (
    variantIds: readonly string[],
  ) => Effect.Effect<
    { readonly skus: ReadonlyMap<string, number>; readonly variants: ReadonlyMap<string, number> },
    CatalogPersistenceUnavailable
  >;
  readonly hierarchy: (
    locale: string,
  ) => Effect.Effect<
    readonly { readonly categoryId: string; readonly name: string; readonly parentId: string | null }[],
    CatalogPersistenceUnavailable
  >;
  readonly productIds: (input: ProductPageRequest) => Effect.Effect<readonly string[], CatalogPersistenceUnavailable>;
  readonly variantDisplay: (
    ids: readonly string[],
    locale: string,
  ) => Effect.Effect<readonly { readonly field: string; readonly variantId: string }[], CatalogPersistenceUnavailable>;
}

/** The owner services the page composes for each Product it returns. */
export interface ProductPageServices {
  readonly axes: VariantAxisPersistence;
  readonly catalog: Pick<CatalogPersistence, 'getCurrent'>;
  readonly categories: CategoryClassificationPersistence;
  readonly customer: Pick<CustomerProductReads, 'prepare' | 'isCatalogReady' | 'variantUnits'>;
  readonly localized: Pick<LocalizedFactsReads, 'currentProduct' | 'currentVariant'>;
  readonly media: CatalogMediaReads;
  readonly page: ProductPageReads;
}

const onlyTotal = (rows: readonly { readonly total: number }[]) =>
  rows.length === 1 && rows[0] !== undefined ? Effect.succeed(rows[0].total) : Effect.fail(unavailable());

/** The Product's own text row in the requested locale; the primary key makes it at most one. */
const nameInLocale = (locale: string) =>
  and(
    eq(productLocalizedFacts.tenantId, products.tenantId),
    eq(productLocalizedFacts.productId, products.productId),
    eq(productLocalizedFacts.locale, locale),
  );

const productPageForTransaction = (transaction: ScopedTransaction, tenantId: string): ProductPageReads => {
  // LOOKUP/MATCH is not DISPLAY. Read the current grant and its in-force decision together.
  const currentDecision = and(
    eq(decisions.tenantId, grants.tenantId),
    eq(decisions.grantId, grants.grantId),
    eq(decisions.revision, grants.currentRevision),
  );
  const display = and(
    eq(grants.tenantId, tenantId),
    eq(grants.scope, DISCOVERY_SCOPE),
    eq(grants.use, 'DISPLAY'),
    isNull(grants.attributeDefinitionId),
    eq(decisions.state, 'GRANTED'),
    lte(decisions.effectiveFrom, sql`now()`),
    or(isNull(decisions.effectiveTo), gt(decisions.effectiveTo, sql`now()`)),
  );
  const categoryType = 'commerce.catalog.product-category';
  const categoryGrant = (field: 'CATEGORY_IDENTITY' | 'CATEGORY_LABEL', locale: string) =>
    exists(
      transaction
        .select({ grantId: grants.grantId })
        .from(grants)
        .innerJoin(decisions, currentDecision)
        .where(
          and(
            display,
            eq(grants.resourceType, categoryType),
            eq(grants.resourceId, productCategories.categoryId),
            isNull(grants.memberVariantId),
            eq(grants.field, field),
            field === 'CATEGORY_IDENTITY' ? isNull(grants.language) : eq(grants.language, locale),
          ),
        ),
    );
  const directlyIn = (categoryId: string) =>
    exists(
      transaction
        .select({ categoryId: productCategoryAssignments.categoryId })
        .from(productCategoryAssignments)
        .where(
          and(
            eq(productCategoryAssignments.tenantId, products.tenantId),
            eq(productCategoryAssignments.productId, products.productId),
            eq(productCategoryAssignments.categoryId, categoryId),
          ),
        ),
    );
  // A removed text keeps no name, so a Product without a name in the locale never matches a search.
  const matching = (input: ProductPageRequest) =>
    and(
      eq(products.tenantId, tenantId),
      inArray(products.lifecycleState, [...input.lifecycles]),
      input.productIds === undefined ? undefined : inArray(products.productId, [...input.productIds]),
      input.variantId === undefined
        ? undefined
        : exists(
            transaction
              .select({ id: productVariants.variantId })
              .from(productVariants)
              .where(
                and(
                  eq(productVariants.tenantId, products.tenantId),
                  eq(productVariants.productId, products.productId),
                  eq(productVariants.variantId, input.variantId),
                ),
              ),
          ),
      input.search === undefined ? undefined : ilike(productLocalizedFacts.name, containsPattern(input.search)),
      input.categoryRef === undefined ? undefined : directlyIn(input.categoryRef.resourceId),
    );
  return {
    categories: () =>
      Effect.all(
        [
          transaction
            .select({
              categoryId: productCategories.categoryId,
              name: productCategories.name,
              revision: productCategories.currentRevision,
            })
            .from(productCategories)
            .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.lifecycleState, 'ACTIVE')))
            .orderBy(asc(productCategories.name), asc(productCategories.categoryId)),
          transaction
            .select({ categoryId: productCategoryAssignments.categoryId, total: count() })
            .from(productCategoryAssignments)
            .where(eq(productCategoryAssignments.tenantId, tenantId))
            .groupBy(productCategoryAssignments.categoryId),
          transaction
            .select({ categoryId: productCategories.parentCategoryId, total: count() })
            .from(productCategories)
            .where(and(eq(productCategories.tenantId, tenantId), isNotNull(productCategories.parentCategoryId)))
            .groupBy(productCategories.parentCategoryId),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.mapError(unavailable),
        Effect.map(([rows, assigned, children]) => {
          const assignedProducts = new Map(assigned.map(({ categoryId, total }) => [categoryId, total]));
          const subcategories = new Map(children.map(({ categoryId, total }) => [categoryId, total]));
          return rows.map(({ categoryId, name, revision }) => ({
            categoryId,
            children: subcategories.get(categoryId) ?? 0,
            name,
            products: assignedProducts.get(categoryId) ?? 0,
            revision,
          }));
        }),
      ),
    count: (input) =>
      transaction
        .select({ total: count() })
        .from(products)
        .leftJoin(productLocalizedFacts, nameInLocale(input.locale))
        .where(matching(input))
        .pipe(Effect.mapError(unavailable), Effect.flatMap(onlyTotal)),
    currentSkus: (variantIds) =>
      variantIds.length === 0
        ? Effect.succeed(new Map())
        : transaction
            .select({
              displayCode: commercialSkuReservations.displayCode,
              variantId: commercialSkuReservations.variantId,
            })
            .from(commercialSkuReservations)
            .where(
              and(
                eq(commercialSkuReservations.tenantId, tenantId),
                inArray(commercialSkuReservations.variantId, [...variantIds]),
                isNull(commercialSkuReservations.packageDefinitionId),
                eq(commercialSkuReservations.state, 'CURRENT'),
              ),
            )
            .pipe(
              Effect.mapError(unavailable),
              // The partial unique index keeps one Current Variant SKU; a second one is unverifiable.
              Effect.flatMap((rows) =>
                new Set(rows.map(({ variantId }) => variantId)).size === rows.length
                  ? Effect.succeed(new Map(rows.map(({ displayCode, variantId }) => [variantId, displayCode])))
                  : Effect.fail(unavailable()),
              ),
            ),
    editRevisions: (variantIds) =>
      variantIds.length === 0
        ? Effect.succeed({ skus: new Map<string, number>(), variants: new Map<string, number>() })
        : Effect.all(
            [
              transaction
                .select({ revision: productVariants.currentRevision, variantId: productVariants.variantId })
                .from(productVariants)
                .where(
                  and(eq(productVariants.tenantId, tenantId), inArray(productVariants.variantId, [...variantIds])),
                ),
              transaction
                .select({
                  revision: commercialSkuReservations.currentRevision,
                  variantId: commercialSkuReservations.variantId,
                })
                .from(commercialSkuReservations)
                .where(
                  and(
                    eq(commercialSkuReservations.tenantId, tenantId),
                    inArray(commercialSkuReservations.variantId, [...variantIds]),
                    isNull(commercialSkuReservations.packageDefinitionId),
                    eq(commercialSkuReservations.state, 'CURRENT'),
                  ),
                ),
            ],
            { concurrency: 1 },
          ).pipe(
            Effect.mapError(unavailable),
            Effect.map(([variants, skus]) => ({
              skus: new Map(skus.map(({ revision, variantId }) => [variantId, revision])),
              variants: new Map(variants.map(({ revision, variantId }) => [variantId, revision])),
            })),
          ),
    hierarchy: (locale) =>
      transaction
        .select({
          categoryId: productCategories.categoryId,
          name: labels.label,
          parentId: productCategories.parentCategoryId,
        })
        .from(productCategories)
        .innerJoin(
          localizedLabels,
          and(
            eq(localizedLabels.tenantId, productCategories.tenantId),
            eq(localizedLabels.resourceId, productCategories.categoryId),
            eq(localizedLabels.resourceType, categoryType),
            eq(localizedLabels.locale, locale),
          ),
        )
        .innerJoin(
          labels,
          and(
            eq(labels.tenantId, localizedLabels.tenantId),
            eq(labels.labelId, localizedLabels.labelId),
            eq(labels.revision, localizedLabels.currentRevision),
          ),
        )
        .where(
          and(
            eq(productCategories.tenantId, tenantId),
            eq(productCategories.lifecycleState, 'ACTIVE'),
            eq(productCategories.hidden, false),
            eq(labels.state, 'APPROVED'),
            categoryGrant('CATEGORY_IDENTITY', locale),
            categoryGrant('CATEGORY_LABEL', locale),
          ),
        )
        .pipe(Effect.mapError(unavailable)),
    productIds: (input) =>
      transaction
        .select({ productId: products.productId })
        .from(products)
        .leftJoin(productLocalizedFacts, nameInLocale(input.locale))
        .where(matching(input))
        // PostgreSQL sorts NULL last in ascending order, so Products without a name in the locale follow.
        .orderBy(asc(productLocalizedFacts.name), asc(products.productId))
        .limit(input.limit)
        .offset(input.offset)
        .pipe(
          Effect.mapError(unavailable),
          Effect.map((rows) => rows.map(({ productId }) => productId)),
        ),
    variantDisplay: (ids, locale) =>
      transaction
        .select({ field: grants.field, variantId: grants.resourceId })
        .from(grants)
        .innerJoin(decisions, currentDecision)
        .where(
          and(
            display,
            eq(grants.resourceType, DISCOVERY_VARIANT_TYPE),
            eq(grants.memberVariantId, grants.resourceId),
            inArray(grants.resourceId, [...ids]),
            or(
              and(eq(grants.field, 'SKU'), isNull(grants.language)),
              and(eq(grants.field, 'VARIANT_DESCRIPTION'), eq(grants.language, locale)),
            ),
          ),
        )
        .pipe(Effect.mapError(unavailable)),
  };
};

/** Private owner services inside Core's verified Tenant-scoped read transaction. */
export const productPageServicesForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<ProductPageServices> =>
  Effect.all(
    [catalogPersistenceForScope(transaction, scope), categoryClassificationPersistenceForScope(transaction, scope)],
    { concurrency: 1 },
  ).pipe(
    Effect.map(([catalog, categories]) => {
      const localized = localizedFactsReadsForScope(transaction, scope);
      return {
        axes: variantAxisPersistenceForScope(transaction, scope),
        catalog,
        categories,
        customer: customerProductReadsForScope(transaction, scope),
        localized: { currentProduct: localized.currentProduct, currentVariant: localized.currentVariant },
        media: catalogMediaReadsForScope(transaction, scope),
        page: productPageForTransaction(transaction, scope.tenantId),
      };
    }),
  );
