import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { Effect, Match } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type {
  SelectionStockMeaningRequest,
  SelectionStockMeaningResponse,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { catalogQuantityPreparationForScope } from './catalog-quantity-preparation.ts';
import type { CatalogQuantityPreparation } from './catalog-quantity-preparation.ts';
import { catalogSelectionEvidenceForScope } from './catalog-selection-evidence-service.ts';
import type { CatalogSelectionEvidenceServiceResult } from './catalog-selection-evidence-service.ts';
import type { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export interface SelectionStockMeaningSource {
  readonly assess: (input: {
    readonly purpose: 'AVAILABILITY_ELIGIBILITY';
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogSelectionEvidenceServiceResult, never, SecureRandom.SecureRandom>;
  readonly prepareQuantity: (input: {
    readonly amount: string;
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogQuantityPreparation, CatalogPersistenceUnavailable>;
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

const none = (outcome: Exclude<SelectionStockMeaningResponse['outcome'], 'STATED'>): SelectionStockMeaningResponse => ({
  outcome,
});

/** The meaning of a Selection that Catalog holds Current, for exactly the asked Unit and Quantity. */
const stateCurrentSelection = Effect.fn('SelectionStockMeaning.state')(function* state(
  { amount, selection, unitRef }: SelectionStockMeaningRequest,
  evidence: Extract<CatalogSelectionEvidenceServiceResult['evidence'], { readonly status: 'VALID' }>,
  source: SelectionStockMeaningSource,
): Effect.fn.Return<SelectionStockMeaningResponse, CatalogPersistenceUnavailable> {
  if (!isPlainVariant(selection)) {
    return none('MEANING_NOT_PUBLISHED');
  }
  const preparation = yield* source.prepareQuantity({ amount, selection });
  if (preparation.status !== 'PREPARED') {
    return none(preparation.status === 'INVALID' ? 'QUANTITY_NOT_SUPPORTED' : 'UNVERIFIABLE');
  }
  const { quantity, sources } = preparation;
  if (preparation.unitRef.resourceId !== unitRef.resourceId) {
    return none('UNIT_NOT_SUPPORTED');
  }
  // A quantity the Unit rule would round is another quantity than the one asked about.
  if (quantity.changed) {
    return none('QUANTITY_NOT_SUPPORTED');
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

const sourceUnavailable = { outcome: 'SOURCE_UNAVAILABLE' as const };

/** An unavailable Catalog source is no answer at all; the caller turns it into a retryable Read failure. */
export const readSelectionStockMeaningWith = Effect.fn('SelectionStockMeaning.read')(function* read(
  request: SelectionStockMeaningRequest,
  source: SelectionStockMeaningSource,
): Effect.fn.Return<
  SelectionStockMeaningResponse | typeof sourceUnavailable,
  CatalogPersistenceUnavailable,
  SecureRandom.SecureRandom
> {
  const { evidence, sourceChanged } = yield* source.assess({
    purpose: 'AVAILABILITY_ELIGIBILITY',
    selection: request.selection,
  });
  if (sourceChanged === true) {
    return sourceUnavailable;
  }
  return yield* Match.value(evidence).pipe(
    Match.when({ status: 'VALID' }, (current) => stateCurrentSelection(request, current, source)),
    Match.when({ status: 'INVALID' }, () => Effect.succeed(none('SELECTION_NOT_CURRENT'))),
    Match.when({ status: 'INDETERMINATE' }, () => Effect.succeed(none('UNVERIFIABLE'))),
    // An outcome that is no product-rule decision, such as an unreadable source, states nothing about the Selection.
    Match.orElse(() => Effect.succeed(sourceUnavailable)),
  );
});

export const selectionStockMeaningSourceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SelectionStockMeaningSource => ({
  assess: catalogSelectionEvidenceForScope(transaction, scope).assess,
  prepareQuantity: (input) =>
    catalogQuantityPreparationForScope(transaction, scope).prepare({ ...input, phase: 'PREPARE' }),
});
