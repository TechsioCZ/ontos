import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type {
  CatalogTaxCategoryRequest,
  CatalogTaxCategoryResponse,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import { CATALOG_TAX_CATEGORY_MEANING } from '@app/catalog-selection-contracts/catalog-tax-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { and, asc, desc, eq, gt, isNull, max, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  attributeValueRevisions,
  attributeValueSets,
  packageDefinitions,
  packageOptionTaxCategoryRevisions,
  productSupplementaryFactRevisions,
  productSupplementaryFacts,
  productVariants,
} from '../database/schema.ts';
import { readEffectiveContentRevision } from './package-persistence.ts';
import { readPackageOptionTaxCategory } from './package-option-tax-category-persistence.ts';
import { readVariantTextByMeaning } from './variant-text-attribute.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const catalogRef = (tenantId: string, resourceId: string, resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

/** The answer for a statement in force; the request's ids are echoed so the reader can hold it to what it asked. */
const statedAnswer = Effect.fn('CatalogTaxCategory.stated')(function* answer(
  request: CatalogTaxCategoryRequest,
  {
    category,
    factRef,
    recordedAt,
    revision,
  }: {
    readonly category: string;
    readonly factRef: string;
    readonly recordedAt: Date | null;
    readonly revision: number;
  },
) {
  const stated = {
    ...request,
    category,
    factRef,
    factRevisionRef: `${factRef}@${revision}`,
    observedAt: DateTime.formatIso(yield* DateTime.now),
    outcome: 'STATED',
  } satisfies CatalogTaxCategoryResponse;
  return recordedAt === null ? stated : { ...stated, statedSince: recordedAt.toISOString() };
});

/** When a pack's category was last stated, of any content revision: a changed statement restarts it. */
const lastPackStatementAt = Effect.fn('CatalogTaxCategory.lastPackStatement')(function* lastPack(
  transaction: ScopedTransaction,
  { tenantId }: OperationalScope,
  packageDefinitionId: string,
) {
  const [latest] = yield* transaction
    .select({ recordedAt: max(packageOptionTaxCategoryRevisions.recordedAt) })
    .from(packageOptionTaxCategoryRevisions)
    .where(
      and(
        eq(packageOptionTaxCategoryRevisions.tenantId, tenantId),
        eq(packageOptionTaxCategoryRevisions.packageDefinitionId, packageDefinitionId),
      ),
    );
  return latest?.recordedAt ?? null;
});

/**
 * When the Variant's category was last stated or removed, on the Product or the Variant: an override added or taken away
 * changes the category as much as a new value does.
 */
const lastVariantStatementAt = Effect.fn('CatalogTaxCategory.lastVariantStatement')(function* lastVariant(
  transaction: ScopedTransaction,
  { tenantId }: OperationalScope,
  { productId, variantId }: CatalogTaxCategoryRequest,
  attributeDefinitionId: string,
) {
  const [latest] = yield* transaction
    .select({ recordedAt: max(attributeValueRevisions.recordedAt) })
    .from(attributeValueSets)
    .innerJoin(
      attributeValueRevisions,
      and(
        eq(attributeValueRevisions.tenantId, attributeValueSets.tenantId),
        eq(attributeValueRevisions.attributeValueSetId, attributeValueSets.attributeValueSetId),
      ),
    )
    .where(
      and(
        eq(attributeValueSets.tenantId, tenantId),
        eq(attributeValueSets.attributeDefinitionId, attributeDefinitionId),
        eq(attributeValueSets.productId, productId),
        or(isNull(attributeValueSets.variantId), eq(attributeValueSets.variantId, variantId)),
      ),
    );
  return latest?.recordedAt ?? null;
});

/** The statement for one pack of the Variant. A Package Definition of another Variant has none here. */
const readPackTaxCategory = Effect.fn('CatalogTaxCategory.readPack')(function* readPack(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  request: CatalogTaxCategoryRequest,
  packageDefinitionId: NonNullable<CatalogTaxCategoryRequest['packageDefinitionId']>,
) {
  const { productId, variantId } = request;
  const [definition] = yield* transaction
    .select({ packageDefinitionId: packageDefinitions.packageDefinitionId })
    .from(packageDefinitions)
    .where(
      and(
        eq(packageDefinitions.tenantId, scope.tenantId),
        eq(packageDefinitions.productId, productId),
        eq(packageDefinitions.variantId, variantId),
        eq(packageDefinitions.packageDefinitionId, packageDefinitionId),
      ),
    )
    .limit(1);
  // Only a statement about the content offered now; a category stated for other content of the pack is none.
  const offered =
    definition === undefined
      ? undefined
      : yield* readEffectiveContentRevision(transaction, scope.tenantId, packageDefinitionId);
  const stated =
    offered === undefined
      ? undefined
      : yield* readPackageOptionTaxCategory(transaction, scope, packageDefinitionId, offered);
  if (stated === undefined) {
    return { outcome: 'NOT_STATED' } satisfies CatalogTaxCategoryResponse;
  }
  return yield* statedAnswer(request, {
    category: stated.category,
    factRef: `commerce.catalog.package-option-tax-category:${packageDefinitionId}`,
    recordedAt: yield* lastPackStatementAt(transaction, scope, packageDefinitionId),
    revision: stated.revision,
  });
});

/**
 * The tax category the Product's source states in its supplementary facts. Its revision is the one that first stated
 * the category now in force, so a change of another supplementary fact does not restate it.
 */
const readSourceTaxCategory = Effect.fn('CatalogTaxCategory.readSource')(function* readSource(
  transaction: ScopedTransaction,
  { tenantId }: OperationalScope,
  { productId, variantId }: CatalogTaxCategoryRequest,
) {
  // The Product's statement speaks for its own Variants only.
  const [variant] = yield* transaction
    .select({ variantId: productVariants.variantId })
    .from(productVariants)
    .where(
      and(
        eq(productVariants.tenantId, tenantId),
        eq(productVariants.productId, productId),
        eq(productVariants.variantId, variantId),
      ),
    )
    .limit(1);
  if (variant === undefined) {
    return Option.none();
  }
  const [fact] = yield* transaction
    .select({ category: productSupplementaryFacts.taxCategory })
    .from(productSupplementaryFacts)
    .where(and(eq(productSupplementaryFacts.tenantId, tenantId), eq(productSupplementaryFacts.productId, productId)))
    .limit(1);
  const category = fact?.category;
  if (category === undefined || category === null) {
    return Option.none();
  }
  const ofProduct = and(
    eq(productSupplementaryFactRevisions.tenantId, tenantId),
    eq(productSupplementaryFactRevisions.productId, productId),
  );
  const [other] = yield* transaction
    .select({ revision: productSupplementaryFactRevisions.revision })
    .from(productSupplementaryFactRevisions)
    .where(and(ofProduct, sql`${productSupplementaryFactRevisions.taxCategory} is distinct from ${category}`))
    .orderBy(desc(productSupplementaryFactRevisions.revision))
    .limit(1);
  const [since] = yield* transaction
    .select({
      recordedAt: productSupplementaryFactRevisions.recordedAt,
      revision: productSupplementaryFactRevisions.revision,
    })
    .from(productSupplementaryFactRevisions)
    .where(and(ofProduct, gt(productSupplementaryFactRevisions.revision, other?.revision ?? 0)))
    .orderBy(asc(productSupplementaryFactRevisions.revision))
    .limit(1);
  return since === undefined ? Option.none() : Option.some({ category, ...since });
});

/**
 * The tax category the Catalog states for one sale: what the Product's source states, else the value of the Variant's `TAX_CATEGORY` Attribute, or for a pack
 * the statement of its own Package Definition.
 */
export const readCatalogTaxCategory = Effect.fn('CatalogTaxCategory.read')(function* read(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  request: CatalogTaxCategoryRequest,
) {
  const { packageDefinitionId, productId, variantId } = request;
  if (packageDefinitionId !== undefined) {
    return yield* readPackTaxCategory(transaction, scope, request, packageDefinitionId);
  }
  const { tenantId } = scope;
  const sourced = yield* readSourceTaxCategory(transaction, scope, request);
  if (Option.isSome(sourced)) {
    return yield* statedAnswer(
      { productId, variantId },
      {
        category: sourced.value.category,
        factRef: `commerce.catalog.product-tax-category:${productId}`,
        recordedAt: sourced.value.recordedAt,
        revision: sourced.value.revision,
      },
    );
  }
  const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)(
    catalogRef(tenantId, productId, 'commerce.catalog.product'),
  );
  const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)(
    catalogRef(tenantId, variantId, 'commerce.catalog.variant'),
  );
  const stated = yield* readVariantTextByMeaning(
    transaction,
    scope,
    { productRef, variantRef },
    CATALOG_TAX_CATEGORY_MEANING,
  );
  if (stated.status !== 'STATED') {
    return { outcome: stated.status } satisfies CatalogTaxCategoryResponse;
  }
  const subjectId = stated.source.level === 'VARIANT' ? variantId : productId;
  return yield* statedAnswer(
    { productId, variantId },
    {
      category: stated.text,
      factRef: `commerce.catalog.attribute-value:${stated.attributeDefinitionId}:${subjectId}`,
      recordedAt: yield* lastVariantStatementAt(transaction, scope, request, stated.attributeDefinitionId),
      revision: stated.source.revision,
    },
  );
});
