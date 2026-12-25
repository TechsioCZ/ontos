import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  CatalogSelectionRevisionSchema,
  CatalogSelectionSchema,
} from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogResourceRefSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { Effect, Match, Schema } from 'effect';
import { isDeepStrictEqual } from 'node:util';
import { normalizePurchaseQuantity } from '../../shared/domain/purchase-quantity.ts';
import type { SecureRandom } from 'effect/crypto';

import type {
  SelectionStockMeaningRequest,
  SelectionStockMeaningResponse,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { loadVariantQuantityRows } from './catalog-selection-rows-load.ts';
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

const matchesQuantity = ({ amount, selection, unitRef }: SelectionStockMeaningRequest, preparation: Prepared) => {
  const { divisible, quantity, sources } = preparation;
  const { resourceId: unitId, tenantId } = unitRef;
  const expected = normalizePurchaseQuantity(
    { amount, divisible, targetId: selection.variantRef.resourceId, tenantId, unitId },
    { revision: sources.unitRuleRevision, rounding: quantity.rounding, step: quantity.step, tenantId, unitId },
    'PREPARE',
  );
  return expected.status === 'VALID' && !expected.changed && isDeepStrictEqual(expected, quantity);
};

/** The meaning of a Selection that Catalog holds Current, for exactly the asked Unit and Quantity. */
const stateCurrentSelection = Effect.fn('SelectionStockMeaning.state')(function* state(
  request: SelectionStockMeaningRequest,
  evidence: ValidEvidence,
  source: SelectionStockMeaningSource,
): Effect.fn.Return<SelectionStockMeaningResponse, CatalogPersistenceUnavailable> {
  const { amount, selection, unitRef } = request;
  if (!isPlainVariant(selection)) {
    return none('MEANING_NOT_PUBLISHED');
  }
  if (evidence.purpose !== 'AVAILABILITY_ELIGIBILITY' || !sameSelection(selection, evidence.selection)) {
    return none('UNVERIFIABLE');
  }
  const preparation = yield* source.prepareQuantity({ amount, selection });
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
  if (!matchesQuantity(request, preparation)) {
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
    // stateCurrentSelection has already required a plain Variant. Observe its quantity
    // in one fresh statement, independent of both selection assessments above.
    loadVariantQuantityRows(transaction, scope.tenantId, [input.selection]).pipe(
      Effect.flatMap((rows) =>
        catalogQuantityPreparationForScope(transaction, scope, rows).prepare({ ...input, phase: 'PREPARE' }),
      ),
    ),
});
