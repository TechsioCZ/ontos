import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CustomerProductIdSchema,
  CustomerVariantIdSchema,
} from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId, CustomerVariantId } from '@app/catalog-customer-product-contracts/customer-product';
import { CUSTOMER_PRODUCT_VARIANT_MAXIMUM } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { catalogReadiness } from '../../shared/domain/product.ts';
import { productLocalizedFacts, products, productVariants } from '../database/schema.ts';
import { getVariants, toVariant } from './catalog-persistence.ts';
import type { CatalogRows } from './catalog-rows.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type {
  CatalogSelectionEvidenceRequest,
  CatalogSelectionEvidenceServiceResult,
} from './catalog-selection-evidence-service.ts';
import { loadCatalogSummaryRows, loadCatalogValueRows } from './catalog-selection-rows-load.ts';
import { CatalogPersistenceUnavailable, CustomerProductAssessmentBudgetSpent } from './errors.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';
import { variantAxisPersistenceForScope } from './variant-axis-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
/** UNVERIFIED: no Variant proved the Product ready and at least one source was unreadable or changing. */
const ReadinessSchema = Schema.Literals(['NOT_READY', 'READY', 'UNVERIFIED']);
type Readiness = typeof ReadinessSchema.Type;

/** The most Catalog Selection assessments one request may make across all its Products. */
export const CUSTOMER_PRODUCT_ASSESSMENT_BUDGET = 200;

/** The Variants of one Product assessed together once its first one did not prove it ready. */
const VARIANTS_ASSESSED_TOGETHER = 5;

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
  /**
   * Reads together what the questions about these Products in this locale need: their candidates, the assessment of
   * each one's first Variant and their localized facts. The answers are the same without it, one Product at a time.
   */
  readonly prepare: (
    productIds: readonly CustomerProductId[],
    locale: string,
  ) => Effect.Effect<void, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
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

/** What decides an ACTIVE Product's readiness besides the assessment of its Variants. */
interface Candidate {
  readonly localizedNames: readonly string[];
  readonly variants: Parameters<typeof catalogReadiness>[0]['variants'];
}

/** Each Product's candidate, or `null` for an absent or not ACTIVE one, read in three queries however many are asked. */
const readCandidates = Effect.fn('CustomerProductReads.candidates')(function* readCandidates(
  transaction: ScopedTransaction,
  tenantId: string,
  productIds: readonly CustomerProductId[],
) {
  const ids = [...productIds];
  // One transaction connection: the reads stay sequential.
  const [productRows, names, variants] = yield* Effect.all(
    [
      transaction
        .select({ lifecycleState: products.lifecycleState, productId: products.productId })
        .from(products)
        .where(and(eq(products.tenantId, tenantId), inArray(products.productId, ids))),
      transaction
        .select({
          name: productLocalizedFacts.name,
          productId: productLocalizedFacts.productId,
          state: productLocalizedFacts.state,
        })
        .from(productLocalizedFacts)
        .where(and(eq(productLocalizedFacts.tenantId, tenantId), inArray(productLocalizedFacts.productId, ids))),
      transaction
        .select()
        .from(productVariants)
        .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.productId, ids)))
        .orderBy(asc(productVariants.createdAt)),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const active = new Set(productRows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [row.productId] : [])));
  return new Map<CustomerProductId, Candidate | null>(
    productIds.map((productId) => [
      productId,
      active.has(productId)
        ? {
            localizedNames: names.flatMap((row) =>
              row.productId === productId && row.state === 'SET' && row.name !== null ? [row.name] : [],
            ),
            variants: variants.flatMap((row) =>
              row.productId === productId && row.lifecycleState === 'ACTIVE' ? [toVariant(row)] : [],
            ),
          }
        : null,
    ]),
  );
});

const selectionRequest = ({
  productRef,
  variantRef,
}: Candidate['variants'][number]): CatalogSelectionEvidenceRequest => ({
  purpose: 'PURCHASE_ACCEPTANCE',
  selection: { productRef, variantRef },
});

/** Private owner service. Core has already installed and verified tenant scope on this transaction. */
export const customerProductReadsForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): CustomerProductReads => {
  const { tenantId } = scope;
  const evidence = catalogSelectionEvidenceForScope(transaction, scope);
  // Held for this one answer only, and each assessment is given out once.
  const candidates = new Map<CustomerProductId, Candidate | null>();
  const assessedAhead = new Map<string, CatalogSelectionEvidenceServiceResult>();
  let summaryRows: { readonly locale: string; readonly rows: CatalogRows } | undefined;
  const productRefOf = (productId: CustomerProductId): ProductRef => ({
    moduleId: catalogModuleId,
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });

  const assessAhead = Effect.fn('CustomerProductReads.assessAhead')(function* assessAhead(
    requests: readonly CatalogSelectionEvidenceRequest[],
  ) {
    const results = yield* evidence.assessMany(requests);
    for (const [index, result] of results.entries()) {
      const request = requests[index];
      if (request !== undefined) {
        assessedAhead.set(request.selection.variantRef.resourceId, result);
      }
    }
  });

  /** The Variants asked from this one on, which are assessed in the same load. */
  const together = (request: CatalogSelectionEvidenceRequest): readonly CatalogSelectionEvidenceRequest[] => {
    const productId = CustomerProductIdSchema.make(request.selection.productRef.resourceId);
    const variants = candidates.get(productId)?.variants ?? [];
    const index = variants.findIndex(
      ({ variantRef }) => variantRef.resourceId === request.selection.variantRef.resourceId,
    );
    return index > 0 ? variants.slice(index, index + VARIANTS_ASSESSED_TOGETHER).map(selectionRequest) : [request];
  };

  const assess = Effect.fn('CustomerProductReads.assess')(function* assess(request: CatalogSelectionEvidenceRequest) {
    const variantId = request.selection.variantRef.resourceId;
    if (!assessedAhead.has(variantId)) {
      yield* assessAhead(together(request));
    }
    const result = assessedAhead.get(variantId);
    assessedAhead.delete(variantId);
    return result ?? (yield* evidence.assess(request));
  });
  const readiness = customerProductReadiness(assess);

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

  const candidateOf = Effect.fn('CustomerProductReads.candidate')(function* candidateOf(productId: CustomerProductId) {
    const held = candidates.get(productId);
    if (held !== undefined) {
      return held;
    }
    const read = (yield* readCandidates(transaction, tenantId, [productId])).get(productId) ?? null;
    candidates.set(productId, read);
    return read;
  });

  const prepare: CustomerProductReads['prepare'] = Effect.fn('CustomerProductReads.prepare')(
    function* prepare(productIds, locale) {
      const read = yield* readCandidates(transaction, tenantId, productIds);
      for (const [productId, candidate] of read) {
        candidates.set(productId, candidate);
      }
      const firsts = [...read.values()].flatMap((candidate) => candidate?.variants.slice(0, 1) ?? []);
      yield* assessAhead(firsts.slice(0, CUSTOMER_PRODUCT_ASSESSMENT_BUDGET).map(selectionRequest));
      // Read after the assessments, which hold the Products against a change until the answer is given.
      summaryRows = { locale, rows: yield* loadCatalogSummaryRows(transaction, scope, productIds, locale) };
    },
  );

  const isCatalogReady: CustomerProductReads['isCatalogReady'] = Effect.fn('CustomerProductReads.isCatalogReady')(
    function* isCatalogReady(productId) {
      const candidate = yield* candidateOf(productId);
      return candidate === null
        ? false
        : yield* readiness({ lifecycle: 'ACTIVE', variants: candidate.variants }, candidate.localizedNames);
    },
  );

  const recordedVariantIds: CustomerProductReads['recordedVariantIds'] = Effect.fn(
    'CustomerProductReads.recordedVariantIds',
  )(function* recordedVariantIds(productId) {
    const productRef = productRefOf(productId);
    const axes = variantAxisPersistenceForScope(transaction, scope);
    const [current, variants] = yield* Effect.all(
      [axes.readCurrent(productRef).pipe(Effect.mapError(unavailable)), getVariants(transaction, tenantId, productId)],
      { concurrency: 1 },
    );
    const { length } = variants.filter((row) => row.lifecycleState === 'ACTIVE');
    const recorded = yield* withinVariantMaximum(
      length,
      loadCatalogValueRows(transaction, scope, productId).pipe(
        Effect.flatMap((rows) =>
          variantAxisPersistenceForScope(transaction, scope, rows).readRecordedVariants(productRef, current),
        ),
        Effect.mapError(unavailable),
      ),
    );
    return recorded.map(({ variantId }) => CustomerVariantIdSchema.make(variantId));
  });

  const summary: CustomerProductReads['summary'] = Effect.fn('CustomerProductReads.summary')(
    function* summary(productId, locale) {
      const rows = summaryRows?.locale === locale ? summaryRows.rows : undefined;
      const fact = yield* localizedFactsReadsForScope(transaction, scope, rows)
        .currentProduct(productRefOf(productId), locale)
        .pipe(Effect.mapError(unavailable));
      if (fact.kind !== 'PRESENT' || fact.name === undefined) {
        return { locale, productId, translationStatus: 'MISSING_TRANSLATION' as const };
      }
      const translated = { locale, name: fact.name, productId, translationStatus: 'PRESENT' as const };
      return fact.description === undefined ? translated : { ...translated, description: fact.description };
    },
  );

  return { activeProductIds, isCatalogReady, prepare, recordedVariantIds, summary };
};
