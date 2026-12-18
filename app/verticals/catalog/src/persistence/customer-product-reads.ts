import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CustomerContentRevisionIdSchema,
  CustomerPackageDefinitionIdSchema,
  CustomerProductIdSchema,
  CustomerUnitIdSchema,
  CustomerVariantIdSchema,
} from '@app/catalog-customer-product-contracts/customer-product';
import type {
  CustomerProductId,
  CustomerUnitId,
  CustomerVariantId,
} from '@app/catalog-customer-product-contracts/customer-product';
import {
  CUSTOMER_PRODUCT_PACKAGE_OPTION_MAXIMUM,
  CUSTOMER_PRODUCT_VARIANT_MAXIMUM,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerPackageOption } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { DateTime, Effect, Exit, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { catalogReadiness } from '../../shared/domain/product.ts';
import {
  packageContentRevisions,
  packageDefinitions,
  packageUnitDivisibility,
  productLocalizedFacts,
  productUnits,
  products,
  productVariants,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { readPackageOptionName } from './package-option-name-persistence.ts';
import { getVariants, toVariant } from './catalog-persistence.ts';
import type { CatalogRows } from './catalog-rows.ts';
import { revisionRecordId } from './catalog-publication-source.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type {
  CatalogSelectionEvidenceRequest,
  CatalogSelectionEvidenceServiceResult,
} from './catalog-selection-evidence-service.ts';
import { loadCatalogSummaryRows, loadCatalogValueRows } from './catalog-selection-rows-load.ts';
import { CatalogPersistenceUnavailable, CustomerProductAssessmentBudgetSpent } from './errors.ts';
import { localizedFactsReadsForScope } from './localized-facts-reads.ts';
import { resolveEffectiveRevision } from './package-persistence.ts';
import { variantAxisPersistenceForScope } from './variant-axis-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
/** UNVERIFIED: no Variant proved the Product ready and at least one source was unreadable or changing. */
const ReadinessSchema = Schema.Literals(['NOT_READY', 'READY', 'UNVERIFIED']);
type Readiness = typeof ReadinessSchema.Type;

/**
 * The most Catalog Selection assessments that may count towards one Product's readiness, and the budget that each
 * `PRODUCTS_PER_BUDGET` Products asked about together share.
 */
export const CUSTOMER_PRODUCT_ASSESSMENT_BUDGET = 200;
const PRODUCTS_PER_BUDGET = 5;
/** A request shares at most this many budgets, however many Products it asks about. */
const BUDGETS_PER_REQUEST_MAXIMUM = 5;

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
  /** The Variant name in exactly the locale asked, for each of these Variants that has one there. */
  readonly variantFacts: (
    productId: CustomerProductId,
    variantIds: readonly CustomerVariantId[],
    locale: string,
  ) => Effect.Effect<ReadonlyMap<CustomerVariantId, { readonly name?: string }>, CatalogPersistenceUnavailable>;
  /** The Package Options without a Set that each of these Variants is sold in, by the content in force now. */
  readonly variantPackageOptions: (
    variantIds: readonly CustomerVariantId[],
    locale: string,
  ) => Effect.Effect<ReadonlyMap<CustomerVariantId, readonly CustomerPackageOption[]>, CatalogPersistenceUnavailable>;
  /** The ACTIVE Unit, with its own label, each of these Variants states its own quantity in; none is absent. */
  readonly variantUnits: (
    variantIds: readonly CustomerVariantId[],
  ) => Effect.Effect<
    ReadonlyMap<CustomerVariantId, { readonly label: string; readonly unitId: CustomerUnitId }>,
    CatalogPersistenceUnavailable
  >;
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

const requestBudget = (productsAsked: number): number =>
  CUSTOMER_PRODUCT_ASSESSMENT_BUDGET *
  Math.min(Math.max(Math.ceil(productsAsked / PRODUCTS_PER_BUDGET), 1), BUDGETS_PER_REQUEST_MAXIMUM);

/**
 * One request's readiness decisions: the canonical `catalogReadiness` rule over owner-issued Current evidence. Every
 * assessment a decision uses counts against its Product's bound and against the budget the request's Products share.
 * `assess` is told how many more the Product may use, this one included. A stably incomplete Product is not ready, so it
 * is only hidden. An unreadable or changing source fails, so an outage never reads as an absent Product. A spent budget
 * fails apart from an outage: it leaves the Product undecided, and the caller chooses how to go on.
 */
export const customerProductReadiness = (
  assess: (
    request: CatalogSelectionEvidenceRequest,
    allowance: number,
  ) => Effect.Effect<CatalogSelectionEvidenceServiceResult, never, SecureRandom.SecureRandom>,
  productsAsked = 1,
) => {
  let remaining = requestBudget(productsAsked);
  return Effect.fn('CustomerProductReads.readiness')(function* readiness(
    candidate: Parameters<typeof catalogReadiness>[0],
    localizedNames: readonly string[],
  ) {
    let ofProduct = CUSTOMER_PRODUCT_ASSESSMENT_BUDGET;
    // One VALID selection makes the Product ready, so the remaining Variants are not assessed.
    const outcome = yield* Effect.reduce(
      candidate.variants,
      (): Readiness => 'NOT_READY',
      (state, { productRef, variantRef }) => {
        if (state === 'READY') {
          return Effect.succeed(state);
        }
        const allowance = Math.min(remaining, ofProduct);
        if (allowance === 0) {
          return Effect.fail(
            state === 'UNVERIFIED'
              ? evidenceUnavailable()
              : new CustomerProductAssessmentBudgetSpent({ productBoundSpent: ofProduct === 0 }),
          );
        }
        remaining -= 1;
        ofProduct -= 1;
        return assess({ purpose: 'PURCHASE_ACCEPTANCE', selection: { productRef, variantRef } }, allowance).pipe(
          Effect.map((assessed) => readinessAfter(state, candidate, localizedNames, assessed)),
        );
      },
    );
    return outcome === 'UNVERIFIED' ? yield* evidenceUnavailable() : outcome === 'READY';
  });
};

/**
 * Assessments loaded before their turn, each given out once. At most `VARIANTS_ASSESSED_TOGETHER` are loaded for one
 * question and never more than its allowance, so while no load fails a request performs at most four assessments for a
 * Product it asks about beyond those that count. A load that fails is dropped and each of its Variants is assessed on
 * its own turn, so one that is never asked about cannot fail the request and one that is asked about fails it as it
 * would alone.
 */
export const assessmentsAhead = (
  evidence: Pick<ReturnType<typeof catalogSelectionEvidenceForScope>, 'assess' | 'assessMany'>,
  /** The request and those that would be asked after it, which the same load can assess. */
  following: (request: CatalogSelectionEvidenceRequest) => readonly CatalogSelectionEvidenceRequest[],
) => {
  const held = new Map<string, CatalogSelectionEvidenceServiceResult>();
  const load = Effect.fn('CustomerProductReads.assessAhead')(function* load(
    requests: readonly CatalogSelectionEvidenceRequest[],
  ) {
    const loaded = yield* Effect.exit(evidence.assessMany(requests));
    if (Exit.isFailure(loaded)) {
      yield* Effect.logWarning('Catalog selection assessments loaded ahead of their turn failed', loaded.cause);
    } else {
      for (const [index, result] of loaded.value.entries()) {
        const request = requests[index];
        if (request !== undefined) {
          held.set(request.selection.variantRef.resourceId, result);
        }
      }
    }
  });
  const assess = Effect.fn('CustomerProductReads.assess')(function* assess(
    request: CatalogSelectionEvidenceRequest,
    allowance: number,
  ) {
    const variantId = request.selection.variantRef.resourceId;
    if (!held.has(variantId)) {
      const together = following(request).slice(0, Math.min(allowance, VARIANTS_ASSESSED_TOGETHER));
      if (together.length > 1) {
        yield* load(together);
      }
    }
    const result = held.get(variantId);
    held.delete(variantId);
    return result ?? (yield* evidence.assess(request));
  });
  return { assess, load };
};

/** Runs `read` only for a Product whose ACTIVE Variants fit the detail contract, bounding the work of the read. */
export const withinVariantMaximum = <A, E, R>(activeVariantCount: number, read: Effect.Effect<A, E, R>) =>
  activeVariantCount > CUSTOMER_PRODUCT_VARIANT_MAXIMUM
    ? Effect.fail(unavailable('The Product has more ACTIVE Variants than one detail lists'))
    : read;

/** Refuses a Variant with more whole packs than the detail contract lists, before anything else is read of them. */
export const withinPackageOptionMaximum = (packs: readonly { readonly variantId: string }[]) =>
  [...Map.groupBy(packs, ({ variantId }) => variantId).values()].some(
    (ofVariant) => ofVariant.length > CUSTOMER_PRODUCT_PACKAGE_OPTION_MAXIMUM,
  )
    ? Effect.fail(unavailable('A Variant has more active Package Options than one detail lists'))
    : Effect.void;

/** What decides an ACTIVE Product's readiness besides the assessment of its Variants. */
interface Candidate {
  readonly localizedNames: readonly string[];
  readonly variants: Parameters<typeof catalogReadiness>[0]['variants'];
}

/**
 * PostgreSQL compares a uuid by value and answers it in lower case, so rows are matched, and candidates held, by that
 * spelling of the id asked for. Answers keep the id as it was asked.
 */
const storedSpelling = (productId: CustomerProductId): string => productId.toLowerCase();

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
  return new Map<string, Candidate | null>(
    productIds.map((asked) => {
      const productId = storedSpelling(asked);
      const candidate = active.has(productId)
        ? {
            localizedNames: names.flatMap((row) =>
              row.productId === productId && row.state === 'SET' && row.name !== null ? [row.name] : [],
            ),
            variants: variants.flatMap((row) =>
              row.productId === productId && row.lifecycleState === 'ACTIVE' ? [toVariant(row)] : [],
            ),
          }
        : null;
      return [productId, candidate] as const;
    }),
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
  // A call holds share locks on its Products long before it locks the Variants of each. GTIN, SKU and Unit target
  // writers and Variant reactivation hold a Variant while they ask for its Product, so waiting for it here would
  // deadlock with them, and PostgreSQL would then abort their write. These anonymous reads give way instead.
  const evidence = catalogSelectionEvidenceForScope(transaction, scope, undefined, { noWait: true });
  // Held for this one answer only.
  const candidates = new Map<string, Candidate | null>();
  let summaryRows: { readonly locale: string; readonly rows: CatalogRows } | undefined;
  const productRefOf = (productId: CustomerProductId): ProductRef => ({
    moduleId: catalogModuleId,
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
  // A Product's first Variant is asked about alone; a later one with those that would be asked after it.
  const assessments = assessmentsAhead(evidence, (request) => {
    const variants = candidates.get(request.selection.productRef.resourceId)?.variants ?? [];
    const index = variants.findIndex(
      ({ variantRef }) => variantRef.resourceId === request.selection.variantRef.resourceId,
    );
    return index > 0 ? variants.slice(index).map(selectionRequest) : [request];
  });
  let readiness = customerProductReadiness(assessments.assess);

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
    const spelled = storedSpelling(productId);
    const held = candidates.get(spelled);
    if (held !== undefined) {
      return held;
    }
    const read = (yield* readCandidates(transaction, tenantId, [productId])).get(spelled) ?? null;
    candidates.set(spelled, read);
    return read;
  });

  const prepare: CustomerProductReads['prepare'] = Effect.fn('CustomerProductReads.prepare')(
    function* prepare(productIds, locale) {
      const read = yield* readCandidates(transaction, tenantId, productIds);
      for (const [productId, candidate] of read) {
        candidates.set(productId, candidate);
      }
      readiness = customerProductReadiness(assessments.assess, productIds.length);
      const firsts = [...read.values()].flatMap((candidate) => candidate?.variants.slice(0, 1) ?? []);
      yield* assessments.load(firsts.map(selectionRequest));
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

  const variantUnits: CustomerProductReads['variantUnits'] = Effect.fn('CustomerProductReads.variantUnits')(
    function* variantUnits(variantIds) {
      const rows = yield* transaction
        .select({
          label: productUnits.label,
          unitId: variantUnitDivisibility.unitId,
          variantId: variantUnitDivisibility.variantId,
        })
        .from(variantUnitDivisibility)
        .innerJoin(
          productUnits,
          and(
            eq(productUnits.tenantId, variantUnitDivisibility.tenantId),
            eq(productUnits.unitId, variantUnitDivisibility.unitId),
          ),
        )
        .where(
          and(
            eq(variantUnitDivisibility.tenantId, tenantId),
            inArray(variantUnitDivisibility.variantId, [...variantIds]),
            eq(productUnits.lifecycleState, 'ACTIVE'),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      return new Map(
        rows.map(({ label, unitId, variantId }) => [
          CustomerVariantIdSchema.make(variantId),
          { label, unitId: CustomerUnitIdSchema.make(unitId) },
        ]),
      );
    },
  );

  const variantPackageOptions: CustomerProductReads['variantPackageOptions'] = Effect.fn(
    'CustomerProductReads.variantPackageOptions',
  )(function* variantPackageOptions(variantIds, locale) {
    const rows = yield* transaction
      .select({
        contentRevisionId: revisionRecordId(
          'package',
          sql`${packageContentRevisions.packageDefinitionId}`,
          sql`${packageContentRevisions.revision}`,
        ),
        effectiveAt: packageContentRevisions.effectiveAt,
        label: productUnits.label,
        packageDefinitionId: packageDefinitions.packageDefinitionId,
        revision: packageContentRevisions.revision,
        setCompositionResourceId: packageContentRevisions.setCompositionResourceId,
        unitId: productUnits.unitId,
        variantId: packageDefinitions.variantId,
      })
      .from(packageDefinitions)
      .innerJoin(
        packageContentRevisions,
        and(
          eq(packageContentRevisions.tenantId, packageDefinitions.tenantId),
          eq(packageContentRevisions.packageDefinitionId, packageDefinitions.packageDefinitionId),
        ),
      )
      .leftJoin(
        packageUnitDivisibility,
        and(
          eq(packageUnitDivisibility.tenantId, packageDefinitions.tenantId),
          eq(packageUnitDivisibility.packageDefinitionId, packageDefinitions.packageDefinitionId),
        ),
      )
      .leftJoin(
        productUnits,
        and(
          eq(productUnits.tenantId, packageUnitDivisibility.tenantId),
          eq(productUnits.unitId, packageUnitDivisibility.unitId),
          eq(productUnits.lifecycleState, 'ACTIVE'),
        ),
      )
      .where(
        and(
          eq(packageDefinitions.tenantId, tenantId),
          inArray(packageDefinitions.variantId, [...variantIds]),
          eq(packageDefinitions.lifecycleState, 'ACTIVE'),
          eq(packageDefinitions.optionState, 'ACTIVE'),
        ),
      )
      .orderBy(asc(packageDefinitions.packageDefinitionId), asc(packageContentRevisions.revision))
      .pipe(Effect.mapError(unavailable));
    const at = yield* DateTime.nowAsDate;
    const listed = [...Map.groupBy(rows, (row) => row.packageDefinitionId).values()].flatMap((revisions) => {
      const effective = resolveEffectiveRevision(revisions, at);
      const content =
        'revision' in effective ? revisions.find(({ revision }) => revision === effective.revision) : undefined;
      if (content === undefined || content.setCompositionResourceId !== null) {
        return [];
      }
      const option = {
        contentRevision: content.revision,
        contentRevisionId: CustomerContentRevisionIdSchema.make(content.contentRevisionId),
        packageDefinitionId: CustomerPackageDefinitionIdSchema.make(content.packageDefinitionId),
      };
      return [
        {
          option:
            content.unitId === null || content.label === null
              ? option
              : { ...option, unitId: CustomerUnitIdSchema.make(content.unitId), unitLabel: content.label },
          variantId: CustomerVariantIdSchema.make(content.variantId),
        },
      ];
    });
    yield* withinPackageOptionMaximum(listed);
    // One transaction connection: the names are read one at a time.
    const named = yield* Effect.forEach(
      listed,
      ({ option, variantId }) =>
        readPackageOptionName(transaction, scope, option.packageDefinitionId, option.contentRevision, locale).pipe(
          Effect.mapError(unavailable),
          Effect.map((stated) => ({
            option: stated === undefined ? option : { ...option, name: stated.name },
            variantId,
          })),
        ),
      { concurrency: 1 },
    );
    return new Map(
      [...Map.groupBy(named, ({ variantId }) => variantId)].map(([variantId, options]) => [
        variantId,
        options.map(({ option }) => option),
      ]),
    );
  });

  const variantFacts: CustomerProductReads['variantFacts'] = Effect.fn('CustomerProductReads.variantFacts')(
    function* variantFacts(productId, variantIds, locale) {
      const productRef = productRefOf(productId);
      const reads = localizedFactsReadsForScope(transaction, scope);
      const named = yield* Effect.forEach(
        variantIds,
        Effect.fn('CustomerProductReads.variantFact')(function* variantFact(variantId) {
          const fact = yield* reads
            .currentVariant(
              productRef,
              { ...productRef, resourceId: variantId, resourceType: 'commerce.catalog.variant' },
              locale,
            )
            .pipe(Effect.mapError(unavailable));
          return fact.kind === 'PRESENT' && fact.name !== undefined
            ? ([[variantId, { name: fact.name }]] as const)
            : [];
        }),
        { concurrency: 1 },
      );
      return new Map(named.flat());
    },
  );

  return {
    activeProductIds,
    isCatalogReady,
    prepare,
    recordedVariantIds,
    summary,
    variantFacts,
    variantPackageOptions,
    variantUnits,
  };
};
