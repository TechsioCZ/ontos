import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CustomerProductIdSchema,
  CustomerVariantIdSchema,
} from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId, CustomerVariantId } from '@app/catalog-customer-product-contracts/customer-product';
import { CUSTOMER_PRODUCT_VARIANT_MAXIMUM } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { catalogReadiness } from '../../shared/domain/product.ts';
import { products } from '../database/schema.ts';
import { getLocalizedNames, getProductRow, getVariants, toVariant } from './catalog-persistence.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type {
  CatalogSelectionEvidenceRequest,
  CatalogSelectionEvidenceServiceResult,
} from './catalog-selection-evidence-service.ts';
import { CatalogPersistenceUnavailable, CustomerProductAssessmentBudgetSpent } from './errors.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';
import { variantAxisPersistenceForScope } from './variant-axis-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
/** UNVERIFIED: no Variant proved the Product ready and at least one source was unreadable or changing. */
const ReadinessSchema = Schema.Literals(['NOT_READY', 'READY', 'UNVERIFIED']);
type Readiness = typeof ReadinessSchema.Type;

/** The most Catalog Selection assessments one request may make across all its Products. */
export const CUSTOMER_PRODUCT_ASSESSMENT_BUDGET = 200;

/** The Catalog facts behind the customer-safe Product reads. Every method fails when it cannot decide its answer. */
export interface CustomerProductReads {
  /** ACTIVE Product ids after the keyset position, ascending, at most `take`. */
  readonly activeProductIds: (
    after: CustomerProductId | undefined,
    take: number,
  ) => Effect.Effect<readonly CustomerProductId[], CatalogPersistenceUnavailable>;
  /** False for an absent, not ACTIVE or not Catalog-ready Product. */
  readonly isCatalogReady: (
    productId: CustomerProductId,
  ) => Effect.Effect<
    boolean,
    CatalogPersistenceUnavailable | CustomerProductAssessmentBudgetSpent,
    SecureRandom.SecureRandom
  >;
  /** ACTIVE Variants whose Current values still reproduce their recorded combination. */
  readonly recordedVariantIds: (
    productId: CustomerProductId,
  ) => Effect.Effect<readonly CustomerVariantId[], CatalogPersistenceUnavailable>;
  /** The Catalog name and description in exactly the requested locale, or an explicit missing translation. */
  readonly summary: (
    productId: CustomerProductId,
    locale: string,
  ) => Effect.Effect<CustomerProductSummary, CatalogPersistenceUnavailable>;
}

const unavailable = <Cause>(cause: Cause): CatalogPersistenceUnavailable => {
  const error = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog persistence is temporarily unavailable',
  });
  Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  return error;
};

const evidenceUnavailable = () => unavailable('Catalog selection evidence is unavailable');

const catalogModuleId = 'commerce.catalog';

const isUnavailableAssessment = Schema.is(Schema.Struct({ kind: Schema.Literal('UNAVAILABLE') }));

const readinessAfter = (
  state: Readiness,
  candidate: Parameters<typeof catalogReadiness>[0],
  localizedNames: readonly string[],
  { evidence, sourceChanged }: CatalogSelectionEvidenceServiceResult,
): Readiness => {
  if (catalogReadiness(candidate, localizedNames, [evidence]).catalogReady) {
    return 'READY';
  }
  return sourceChanged === true || isUnavailableAssessment(evidence) ? 'UNVERIFIED' : state;
};

/**
 * One request's readiness decisions: the canonical `catalogReadiness` rule over owner-issued Current evidence, with
 * every assessment spending one shared budget. A stably incomplete Product is not ready, so it is only hidden. An
 * unreadable or changing source fails, so an outage never reads as an absent Product. A spent budget fails apart from
 * an outage: it leaves the Product undecided, and the caller chooses how to go on.
 */
export const customerProductReadiness = (
  assess: (
    request: CatalogSelectionEvidenceRequest,
  ) => Effect.Effect<CatalogSelectionEvidenceServiceResult, never, SecureRandom.SecureRandom>,
) => {
  let remaining = CUSTOMER_PRODUCT_ASSESSMENT_BUDGET;
  return Effect.fn('CustomerProductReads.readiness')(function* readiness(
    candidate: Parameters<typeof catalogReadiness>[0],
    localizedNames: readonly string[],
  ) {
    // One VALID selection makes the Product ready, so the remaining Variants are not assessed.
    const outcome = yield* Effect.reduce(
      candidate.variants,
      (): Readiness => 'NOT_READY',
      (state, { productRef, variantRef }) => {
        if (state === 'READY') {
          return Effect.succeed(state);
        }
        if (remaining === 0) {
          return Effect.fail(
            state === 'UNVERIFIED' ? evidenceUnavailable() : new CustomerProductAssessmentBudgetSpent(),
          );
        }
        remaining -= 1;
        return assess({ purpose: 'PURCHASE_ACCEPTANCE', selection: { productRef, variantRef } }).pipe(
          Effect.map((assessed) => readinessAfter(state, candidate, localizedNames, assessed)),
        );
      },
    );
    return outcome === 'UNVERIFIED' ? yield* evidenceUnavailable() : outcome === 'READY';
  });
};

/** Runs `read` only for a Product whose ACTIVE Variants fit the detail contract, bounding the work of the read. */
export const withinVariantMaximum = <A, E, R>(activeVariantCount: number, read: Effect.Effect<A, E, R>) =>
  activeVariantCount > CUSTOMER_PRODUCT_VARIANT_MAXIMUM
    ? Effect.fail(unavailable('The Product has more ACTIVE Variants than one detail lists'))
    : read;

/** Private owner service. Core has already installed and verified tenant scope on this transaction. */
export const customerProductReadsForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): CustomerProductReads => {
  const { tenantId } = scope;
  const readiness = customerProductReadiness(catalogSelectionEvidenceForScope(transaction, scope).assess);
  const localized = localizedFactsReadsForScope(transaction, scope);
  const axes = variantAxisPersistenceForScope(transaction, scope);
  const productRefOf = (productId: CustomerProductId): ProductRef => ({
    moduleId: catalogModuleId,
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });

  const activeProductIds: CustomerProductReads['activeProductIds'] = Effect.fn('CustomerProductReads.activeProductIds')(
    function* activeProductIds(after, take) {
      const rows = yield* transaction
        .select({ productId: products.productId })
        .from(products)
        .where(
          and(
            eq(products.tenantId, tenantId),
            eq(products.lifecycleState, 'ACTIVE'),
            after === undefined ? undefined : gt(products.productId, after),
          ),
        )
        .orderBy(asc(products.productId))
        .limit(take)
        .pipe(Effect.mapError(unavailable));
      return rows.map(({ productId }) => CustomerProductIdSchema.make(productId));
    },
  );

  const activeVariants = (productId: CustomerProductId) =>
    getVariants(transaction, tenantId, productId).pipe(
      Effect.map((rows) => rows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [toVariant(row)] : []))),
    );

  const isCatalogReady: CustomerProductReads['isCatalogReady'] = Effect.fn('CustomerProductReads.isCatalogReady')(
    function* isCatalogReady(productId) {
      const [product] = yield* getProductRow(transaction, tenantId, productId);
      if (product?.lifecycleState !== 'ACTIVE') {
        return false;
      }
      // One transaction connection: the reads stay sequential.
      const [localizedNames, variants] = yield* Effect.all(
        [getLocalizedNames(transaction, tenantId, productId), activeVariants(productId)],
        { concurrency: 1 },
      );
      return yield* readiness({ lifecycle: 'ACTIVE', variants }, localizedNames);
    },
  );

  const recordedVariantIds: CustomerProductReads['recordedVariantIds'] = Effect.fn(
    'CustomerProductReads.recordedVariantIds',
  )(function* recordedVariantIds(productId) {
    const productRef = productRefOf(productId);
    const [current, { length }] = yield* Effect.all(
      [axes.readCurrent(productRef).pipe(Effect.mapError(unavailable)), activeVariants(productId)],
      { concurrency: 1 },
    );
    const recorded = yield* withinVariantMaximum(
      length,
      axes.readRecordedVariants(productRef, current).pipe(Effect.mapError(unavailable)),
    );
    return recorded.map(({ variantId }) => CustomerVariantIdSchema.make(variantId));
  });

  const summary: CustomerProductReads['summary'] = Effect.fn('CustomerProductReads.summary')(
    function* summary(productId, locale) {
      const fact = yield* localized.currentProduct(productRefOf(productId), locale).pipe(Effect.mapError(unavailable));
      if (fact.kind !== 'PRESENT' || fact.name === undefined) {
        return { locale, productId, translationStatus: 'MISSING_TRANSLATION' as const };
      }
      const translated = { locale, name: fact.name, productId, translationStatus: 'PRESENT' as const };
      return fact.description === undefined ? translated : { ...translated, description: fact.description };
    },
  );

  return { activeProductIds, isCatalogReady, recordedVariantIds, summary };
};
