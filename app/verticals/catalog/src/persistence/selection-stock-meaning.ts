import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  CatalogSelectionRevisionSchema,
  CatalogSelectionSchema,
} from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogResourceRefSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { Array as Arr, Effect, Match, Result, Schema } from 'effect';
import { isDeepStrictEqual } from 'node:util';
import { normalizePurchaseQuantity } from '../../shared/domain/purchase-quantity.ts';
import type { SecureRandom } from 'effect/crypto';

import type {
  SelectionStockMeaningAnswer,
  SelectionStockMeaningItem,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { loadVariantQuantityRows } from './catalog-selection-rows-load.ts';
import { catalogQuantityPreparationForScope } from './catalog-quantity-preparation.ts';
import type { CatalogQuantityPreparation } from './catalog-quantity-preparation.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type { CatalogSelectionEvidenceServiceResult } from './catalog-selection-evidence-service.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

type PrepareQuantity = (input: {
  readonly amount: string;
  readonly selection: CatalogSelection;
}) => Effect.Effect<CatalogQuantityPreparation, CatalogPersistenceUnavailable>;

export interface SelectionStockMeaningSource {
  /** One result per request, in the order asked: each from one read of all rows, and again from a second one. */
  readonly assessMany: (
    requests: readonly { readonly purpose: 'AVAILABILITY_ELIGIBILITY'; readonly selection: CatalogSelection }[],
  ) => Effect.Effect<readonly CatalogSelectionEvidenceServiceResult[], never, SecureRandom.SecureRandom>;
  /** Observes the quantity rows of these Selections anew, and prepares each quantity from that observation. */
  readonly observeQuantities: (
    selections: readonly CatalogSelection[],
  ) => Effect.Effect<PrepareQuantity, CatalogPersistenceUnavailable>;
}

/**
 * The meaning identity of one plain Product Variant: the value Inventory binds its Stock Item to. A Package Option,
 * Set or configured Selection has no published meaning yet, so none is ever derived for it from its parts.
 */
const plainVariantMeaning = ({ variantRef }: CatalogSelection) => ({
  id: `catalog-variant:${variantRef.resourceId}`,
  kind: 'PRODUCT_VARIANT' as const,
});

const isPlainVariant = ({ configuration, packageOption, setComposition }: CatalogSelection) =>
  configuration === undefined && packageOption === undefined && setComposition === undefined;

const none = (outcome: Exclude<SelectionStockMeaningAnswer['outcome'], 'STATED'>): SelectionStockMeaningAnswer => ({
  outcome,
});

type ValidEvidence = Extract<CatalogSelectionEvidenceServiceResult['evidence'], { readonly status: 'VALID' }>;
type Prepared = Extract<CatalogQuantityPreparation, { readonly status: 'PREPARED' }>;

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameRef = Schema.toEquivalence(CatalogResourceRefSchema);
const sameRevision = Schema.toEquivalence(CatalogSelectionRevisionSchema);

const matchesBasis = ({ basis, membership, selection }: ValidEvidence, sources: Prepared['sources']) => {
  const products = basis.filter(({ role }) => role === 'PRODUCT');
  const variants = basis.filter(({ role }) => role === 'VARIANT');
  return (
    sources.packageDefinition === undefined &&
    sameRef(selection.productRef, membership.productRef) &&
    sameRef(selection.productRef, sources.product.resourceRef) &&
    sameRef(selection.variantRef, sources.variant.resourceRef) &&
    sameRevision(membership.variant, sources.variant) &&
    products.length === 1 &&
    products.every(({ source, subject }) => subject === undefined && sameRevision(source, sources.product)) &&
    variants.length === 1 &&
    variants.every(({ source, subject }) => subject === undefined && sameRevision(source, sources.variant))
  );
};

const matchesQuantity = ({ amount, selection, unitRef }: SelectionStockMeaningItem, preparation: Prepared) => {
  const { divisible, quantity, sources } = preparation;
  const { resourceId: unitId, tenantId } = unitRef;
  const expected = normalizePurchaseQuantity(
    { amount, divisible, targetId: selection.variantRef.resourceId, tenantId, unitId },
    { revision: sources.unitRuleRevision, rounding: quantity.rounding, step: quantity.step, tenantId, unitId },
    'PREPARE',
  );
  return expected.status === 'VALID' && !expected.changed && isDeepStrictEqual(expected, quantity);
};

/** An item whose Selection Catalog holds Current and has a published meaning for; only its quantity is still open. */
interface CurrentItem {
  readonly evidence: ValidEvidence;
  readonly item: SelectionStockMeaningItem;
}

/** The meaning of a Selection that Catalog holds Current, for exactly the asked Unit and Quantity. */
const stateCurrentSelection = Effect.fn('SelectionStockMeaning.state')(function* state(
  { evidence, item }: CurrentItem,
  prepareQuantity: PrepareQuantity,
): Effect.fn.Return<SelectionStockMeaningAnswer, CatalogPersistenceUnavailable> {
  const { amount, selection, unitRef } = item;
  const preparation = yield* prepareQuantity({ amount, selection });
  if (preparation.status !== 'PREPARED') {
    return none(preparation.status === 'INVALID' ? 'QUANTITY_NOT_SUPPORTED' : 'UNVERIFIABLE');
  }
  const { quantity, sources } = preparation;
  if (!sameSelection(selection, preparation.selection) || !matchesBasis(evidence, sources)) {
    return none('UNVERIFIABLE');
  }
  if (!sameRef(preparation.unitRef, unitRef) || unitRef.tenantId !== selection.productRef.tenantId) {
    return none('UNIT_NOT_SUPPORTED');
  }
  // A quantity the Unit rule would round is another quantity than the one asked about.
  if (quantity.changed) {
    return none('QUANTITY_NOT_SUPPORTED');
  }
  if (!matchesQuantity(item, preparation)) {
    return none('UNVERIFIABLE');
  }
  const stated = {
    assessedAt: evidence.assessedAt,
    exactSelectionMeaning: plainVariantMeaning(selection),
    outcome: 'STATED' as const,
    sourceRevisionRefs: [
      `commerce.catalog.product-unit:${unitRef.resourceId}@rule:${sources.unitRuleRevision}`,
      `commerce.catalog.variant:${selection.variantRef.resourceId}@unit-target:${sources.targetDivisibilityRevision}`,
      ...evidence.basis.map(
        ({ source: { resourceRef, revision } }) => `${resourceRef.resourceType}:${resourceRef.resourceId}@${revision}`,
      ),
    ] as const,
  };
  return evidence.validUntil === undefined ? stated : { ...stated, validUntil: evidence.validUntil };
});

/** The rows behind the assessment could not be read. */
const isUnread = ({ evidence }: CatalogSelectionEvidenceServiceResult) =>
  Match.value(evidence).pipe(
    Match.when({ kind: 'UNAVAILABLE' }, () => true),
    Match.orElse(() => false),
  );

/** The answer the assessment alone gives, or the item whose quantity has to be observed first. */
const assessedItem = (
  item: SelectionStockMeaningItem,
  { evidence, sourceChanged }: CatalogSelectionEvidenceServiceResult,
): Result.Result<CurrentItem, SelectionStockMeaningAnswer> => {
  if (sourceChanged === true) {
    return Result.fail(none('UNAVAILABLE'));
  }
  return Match.value(evidence).pipe(
    Match.when({ status: 'VALID' }, (current) => {
      if (!isPlainVariant(item.selection)) {
        return Result.fail(none('MEANING_NOT_PUBLISHED'));
      }
      return current.purpose === 'AVAILABILITY_ELIGIBILITY' && sameSelection(item.selection, current.selection)
        ? Result.succeed({ evidence: current, item })
        : Result.fail(none('UNVERIFIABLE'));
    }),
    Match.when({ status: 'INVALID' }, () => Result.fail(none('SELECTION_NOT_CURRENT'))),
    Match.when({ status: 'INDETERMINATE' }, () => Result.fail(none('UNVERIFIABLE'))),
    // An outcome that is no product-rule decision, such as an unreadable source, states nothing about the Selection.
    Match.orElse(() => Result.fail(none('UNAVAILABLE'))),
  );
};

/**
 * One answer per item, in the order asked. The rows behind all items are read together, for the assessment, again for
 * its revalidation, and once more for the quantities; what the rules make of them is each item's own. An item whose own
 * facts cannot be read is UNAVAILABLE and takes nothing from the others.
 *
 * Rows that cannot be read for any item are no answer at all: the caller turns that into a retryable Read failure.
 */
export const readSelectionStockMeaningsWith = Effect.fn('SelectionStockMeaning.readAll')(function* readAll(
  items: readonly SelectionStockMeaningItem[],
  source: SelectionStockMeaningSource,
): Effect.fn.Return<readonly SelectionStockMeaningAnswer[], CatalogPersistenceUnavailable, SecureRandom.SecureRandom> {
  const assessments = yield* source.assessMany(
    items.map(({ selection }) => ({ purpose: 'AVAILABILITY_ELIGIBILITY', selection })),
  );
  if (assessments.length !== items.length || assessments.every(isUnread)) {
    return yield* new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'Catalog Current basis is temporarily unavailable',
    });
  }
  const assessed = assessments.flatMap((assessment, index) => {
    const item = items[index];
    return item === undefined ? [] : [assessedItem(item, assessment)];
  });
  const current = Arr.getSuccesses(assessed);
  if (current.length === 0) {
    return Arr.getFailures(assessed);
  }
  const prepareQuantity = yield* source.observeQuantities(current.map(({ item }) => item.selection));
  return yield* Effect.forEach(
    assessed,
    Result.match({
      onFailure: Effect.succeed,
      onSuccess: (one) =>
        stateCurrentSelection(one, prepareQuantity).pipe(
          Effect.catchTag('CatalogPersistenceUnavailable', (cause) =>
            Effect.logWarning('Catalog cannot prepare the quantity of one Selection', cause).pipe(
              Effect.as(none('UNAVAILABLE')),
            ),
          ),
        ),
    }),
    { concurrency: 1 },
  );
});

export const selectionStockMeaningSourceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SelectionStockMeaningSource => ({
  assessMany: catalogSelectionEvidenceForScope(transaction, scope).assessMany,
  observeQuantities: (selections) =>
    // Only plain Variants are asked about here. Their quantities are observed in one fresh statement, independent of
    // both selection assessments above.
    loadVariantQuantityRows(transaction, scope.tenantId, selections).pipe(
      Effect.map((rows) => {
        const { prepare } = catalogQuantityPreparationForScope(transaction, scope, rows);
        return (input) => prepare({ ...input, phase: 'PREPARE' });
      }),
    ),
});
