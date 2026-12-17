import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  CustomerAttributeValueIdSchema,
  CustomerProductIdSchema,
  CustomerUnitIdSchema,
  CustomerVariantAxisIdSchema,
  CustomerVariantIdSchema,
} from '@app/catalog-customer-product-contracts/customer-product';
import type {
  CustomerAttributeValueId,
  CustomerProductId,
  CustomerUnitId,
  CustomerVariantAxisId,
  CustomerVariantId,
} from '@app/catalog-customer-product-contracts/customer-product';
import {
  CUSTOMER_PRODUCT_VARIANT_MAXIMUM,
  CustomerVariantAxisValueItemSchema,
  CustomerVariantAxisValueKeySchema,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import type {
  CustomerVariantAxisValueItem,
  CustomerVariantAxisValueKey,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { and, asc, eq, exists, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Exit, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { DISCOVERY_SCOPE } from '../../shared/domain/discovery-field-use.ts';
import { catalogReadiness } from '../../shared/domain/product.ts';
import {
  discoveryFieldGrantRevisions,
  discoveryFieldGrants,
  discoveryLocalizedLabelRevisions,
  discoveryLocalizedLabels,
  productLocalizedFacts,
  productUnits,
  products,
  productVariants,
  variantUnitDivisibility,
} from '../database/schema.ts';
import type { attributeValueItems } from '../database/schema.ts';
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
import { recordedVariantCombinationKey, variantAxisPersistenceForScope } from './variant-axis-persistence.ts';
import type { CurrentVariantAxisValue } from './variant-axis-persistence.ts';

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

/** An axis value item as Catalog stored it, before any label is attached. */
export type CustomerRecordedAxisItem =
  | { readonly kind: 'CONTROLLED'; readonly valueId: CustomerAttributeValueId }
  | Exclude<CustomerVariantAxisValueItem, { readonly kind: 'CONTROLLED' }>;

/** One Variant's value on one Current Variant Axis; `key` is the value's canonical identity on that axis. */
export interface CustomerRecordedAxisValue {
  readonly axisId: CustomerVariantAxisId;
  readonly items: readonly CustomerRecordedAxisItem[];
  readonly key: CustomerVariantAxisValueKey;
}

/** An ACTIVE Variant whose recorded combination is Current, with its value on every Current axis in axis order. */
export interface CustomerRecordedVariant {
  readonly axisValues: readonly CustomerRecordedAxisValue[];
  readonly variantId: CustomerVariantId;
}

/** Labels approved and granted for display in exactly one locale, by the resource they label. */
export interface CustomerAxisLabels {
  readonly axes: ReadonlyMap<string, string>;
  readonly values: ReadonlyMap<string, string>;
}

/** The Catalog facts behind the customer-safe Product reads. Every method fails when it cannot decide its answer. */
export interface CustomerProductReads {
  /** ACTIVE Product ids after the keyset position, ascending, at most `take`. */
  readonly activeProductIds: (
    after: CustomerProductId | undefined,
    take: number,
  ) => Effect.Effect<readonly CustomerProductId[], CatalogPersistenceUnavailable>;
  /**
   * The labels of these axes and Controlled Attribute Values in exactly this locale that Catalog approved and grants for
   * Guest display; one without both has none.
   */
  readonly axisLabels: (
    locale: string,
    axisIds: readonly CustomerVariantAxisId[],
    valueIds: readonly CustomerAttributeValueId[],
  ) => Effect.Effect<CustomerAxisLabels, CatalogPersistenceUnavailable>;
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
  /** ACTIVE Variants whose Current values still reproduce their recorded combination, with those values. */
  readonly recordedVariants: (
    productId: CustomerProductId,
  ) => Effect.Effect<readonly CustomerRecordedVariant[], CatalogPersistenceUnavailable>;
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

const isAxisItem = Schema.is(CustomerVariantAxisValueItemSchema);

/** The fields of a stored item that its kind gives the customer, before they are checked. */
const axisItemFields = (item: typeof attributeValueItems.$inferSelect) => {
  if (item.valueKind === 'CONTROLLED') {
    return { kind: item.valueKind, valueId: item.controlledAttributeValueId };
  }
  if (item.valueKind === 'MEASUREMENT') {
    return { amount: item.numericValue, kind: item.valueKind, unit: item.unit };
  }
  if (item.valueKind === 'SPECIAL') {
    return { kind: item.valueKind, state: item.specialState };
  }
  return { kind: item.valueKind };
};

/** A stored item in its customer form; a row no owner write produces has none, and the read is unavailable. */
const axisItemOf = (item: typeof attributeValueItems.$inferSelect): Option.Option<CustomerRecordedAxisItem> => {
  const candidate = axisItemFields(item);
  if (!isAxisItem(candidate)) {
    return Option.none();
  }
  return Option.some(
    candidate.kind === 'CONTROLLED'
      ? { kind: candidate.kind, valueId: CustomerAttributeValueIdSchema.make(candidate.valueId) }
      : candidate,
  );
};

/** One Variant's value on one axis in its customer form, keyed by its canonical identity on that axis. */
const axisValueOf = (value: CurrentVariantAxisValue, tenantId: string): Option.Option<CustomerRecordedAxisValue> =>
  Option.all(value.items.toSorted((left, right) => left.ordinal - right.ordinal).map(axisItemOf)).pipe(
    Option.filter((items) => items.length > 0),
    Option.map((items) => ({
      axisId: CustomerVariantAxisIdSchema.make(value.attributeDefinitionId),
      items,
      key: CustomerVariantAxisValueKeySchema.make(recordedVariantCombinationKey([value], tenantId)),
    })),
  );

const attributeDefinitionType = 'commerce.catalog.attribute-definition';
const controlledValueType = 'commerce.catalog.controlled-attribute-value';

/**
 * A current GRANTED decision, inside its validity now, to display the label of the labelled resource in its own
 * language to Guests: the same authority Search publishes the label by.
 */
const displayGranted = (transaction: ScopedTransaction, field: 'ATTRIBUTE_LABEL' | 'CONTROLLED_VALUE_LABEL') =>
  exists(
    transaction
      .select({ grantId: discoveryFieldGrants.grantId })
      .from(discoveryFieldGrants)
      .innerJoin(
        discoveryFieldGrantRevisions,
        and(
          eq(discoveryFieldGrantRevisions.tenantId, discoveryFieldGrants.tenantId),
          eq(discoveryFieldGrantRevisions.grantId, discoveryFieldGrants.grantId),
          eq(discoveryFieldGrantRevisions.revision, discoveryFieldGrants.currentRevision),
        ),
      )
      .where(
        and(
          eq(discoveryFieldGrants.tenantId, discoveryLocalizedLabels.tenantId),
          eq(discoveryFieldGrants.scope, DISCOVERY_SCOPE),
          eq(discoveryFieldGrants.field, field),
          eq(discoveryFieldGrants.resourceType, discoveryLocalizedLabels.resourceType),
          eq(discoveryFieldGrants.resourceId, discoveryLocalizedLabels.resourceId),
          isNull(discoveryFieldGrants.attributeDefinitionId),
          isNull(discoveryFieldGrants.memberVariantId),
          eq(discoveryFieldGrants.use, 'DISPLAY'),
          eq(discoveryFieldGrants.language, discoveryLocalizedLabels.locale),
          eq(discoveryFieldGrantRevisions.state, 'GRANTED'),
          lte(discoveryFieldGrantRevisions.effectiveFrom, sql`now()`),
          or(
            isNull(discoveryFieldGrantRevisions.effectiveTo),
            gt(discoveryFieldGrantRevisions.effectiveTo, sql`now()`),
          ),
        ),
      ),
  );

/** The labels of these resources of one type, when Catalog grants them for display. */
const labelledResources = (type: string, ids: readonly string[], granted: SQL | undefined): SQL[] =>
  ids.length === 0
    ? []
    : [
        and(
          eq(discoveryLocalizedLabels.resourceType, type),
          inArray(discoveryLocalizedLabels.resourceId, [...ids]),
          granted,
        ) ?? sql`false`,
      ];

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

  const recordedVariants: CustomerProductReads['recordedVariants'] = Effect.fn('CustomerProductReads.recordedVariants')(
    function* recordedVariants(productId) {
      const productRef = productRefOf(productId);
      const axes = variantAxisPersistenceForScope(transaction, scope);
      const [current, variants] = yield* Effect.all(
        [
          axes.readCurrent(productRef).pipe(Effect.mapError(unavailable)),
          getVariants(transaction, tenantId, productId),
        ],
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
      const ordinals = new Map(
        current.axes.map(({ attributeDefinitionId, ordinal }) => [attributeDefinitionId, ordinal]),
      );
      const ordinalOf = ({ attributeDefinitionId }: CurrentVariantAxisValue) =>
        ordinals.get(attributeDefinitionId) ?? Number.POSITIVE_INFINITY;
      const customerVariant = ({ values, variantId }: (typeof recorded)[number]) =>
        Option.all(
          values
            .toSorted((left, right) => ordinalOf(left) - ordinalOf(right))
            .map((value) => axisValueOf(value, tenantId)),
        ).pipe(
          Option.filter((axisValues) => axisValues.length === current.axes.length),
          Option.map((axisValues): CustomerRecordedVariant => ({
            axisValues,
            variantId: CustomerVariantIdSchema.make(variantId),
          })),
        );
      return yield* Option.all(recorded.map(customerVariant)).pipe(
        Option.match({
          onNone: () => Effect.fail(unavailable('A recorded Variant value has no customer form')),
          onSome: (listed) => Effect.succeed(listed),
        }),
      );
    },
  );

  const axisLabels: CustomerProductReads['axisLabels'] = Effect.fn('CustomerProductReads.axisLabels')(
    function* axisLabels(locale, axisIds, valueIds) {
      const resources = [
        ...labelledResources(attributeDefinitionType, axisIds, displayGranted(transaction, 'ATTRIBUTE_LABEL')),
        ...labelledResources(controlledValueType, valueIds, displayGranted(transaction, 'CONTROLLED_VALUE_LABEL')),
      ];
      if (resources.length === 0) {
        return { axes: new Map(), values: new Map() };
      }
      const rows = yield* transaction
        .select({
          label: discoveryLocalizedLabelRevisions.label,
          resourceId: discoveryLocalizedLabels.resourceId,
          resourceType: discoveryLocalizedLabels.resourceType,
        })
        .from(discoveryLocalizedLabels)
        .innerJoin(
          discoveryLocalizedLabelRevisions,
          and(
            eq(discoveryLocalizedLabelRevisions.tenantId, discoveryLocalizedLabels.tenantId),
            eq(discoveryLocalizedLabelRevisions.labelId, discoveryLocalizedLabels.labelId),
            eq(discoveryLocalizedLabelRevisions.revision, discoveryLocalizedLabels.currentRevision),
          ),
        )
        .where(
          and(
            eq(discoveryLocalizedLabels.tenantId, tenantId),
            eq(discoveryLocalizedLabels.locale, locale),
            eq(discoveryLocalizedLabelRevisions.state, 'APPROVED'),
            or(...resources),
          ),
        )
        .pipe(Effect.mapError(unavailable));
      const of = (type: string) =>
        new Map(rows.flatMap((row) => (row.resourceType === type ? [[row.resourceId, row.label] as const] : [])));
      return { axes: of(attributeDefinitionType), values: of(controlledValueType) };
    },
  );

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
    axisLabels,
    isCatalogReady,
    prepare,
    recordedVariants,
    summary,
    variantFacts,
    variantUnits,
  };
};
