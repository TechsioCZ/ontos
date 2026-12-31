import type { AssignSkusBulkResult } from '@app/catalog/actions/assign-skus-bulk';
import type { CompleteSourceProductsBulkResult } from '@app/catalog/actions/complete-source-products-bulk';
import type { CreateProductsBulkResult } from '@app/catalog/actions/create-products-bulk';
import type { PrepareSourceProductsBulkResult } from '@app/catalog/actions/prepare-source-products-bulk';
import type { SetProductLocalizedFactsBulkResult } from '@app/catalog/actions/set-product-localized-facts-bulk';
import type { SetVariantLocalizedFactsBulkResult } from '@app/catalog/actions/set-variant-localized-facts-bulk';
import type { ProvisionSourceStockItemsBulkResult } from '@app/inventory/actions/provision-source-stock-items-bulk';
import { Match, Option } from 'effect';

import type { SymmyCatalogPricingInventoryReceipt } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type { SymmyOwnerStatus } from './symmy-bulk-owner-calls.ts';

type CreateAnswer = CreateProductsBulkResult['items'][number];
export type SymmyBulkCreatedProduct = Extract<CreateAnswer, { readonly outcome: 'COMPLETED' }>['result'];
type ReadinessAnswer = PrepareSourceProductsBulkResult['items'][number];
type ReadinessResult = Extract<ReadinessAnswer, { readonly outcome: 'COMPLETED' }>['result'];
export type SymmyReadinessStep = ReadinessResult['step'];

/** What one item of a bulk Catalog or Inventory call ended as, read as its single command would be read. */
export type SymmyCatalogInventoryBulkAnswer =
  | {
      readonly completed: boolean;
      readonly itemKey: string;
      readonly receipt: Option.Option<SymmyCatalogPricingInventoryReceipt>;
      readonly refusalCode?: string;
      readonly settledAs: SymmyOwnerStatus;
      readonly status: 'settled';
    }
  /** A creation settles by whose it is: the invocation of the call and the plan of the job decide that. */
  | { readonly created: SymmyBulkCreatedProduct; readonly itemKey: string; readonly status: 'created' }
  /** The owner rolled the item back for a reason that may pass. */
  | { readonly itemKey: string; readonly status: 'unavailable' };

const unavailable = (itemKey: string): SymmyCatalogInventoryBulkAnswer => ({ itemKey, status: 'unavailable' });
const refused = (
  itemKey: string,
  settledAs: SymmyOwnerStatus,
  refusalCode: string,
): SymmyCatalogInventoryBulkAnswer => ({
  completed: false,
  itemKey,
  receipt: Option.none(),
  refusalCode,
  settledAs,
  status: 'settled',
});
const changed = (
  itemKey: string,
  didChange: boolean,
  receipt: Option.Option<SymmyCatalogPricingInventoryReceipt> = Option.none(),
): SymmyCatalogInventoryBulkAnswer => ({
  completed: true,
  itemKey,
  receipt,
  settledAs: didChange ? 'accepted_change' : 'accepted_no_change',
  status: 'settled',
});

/** Catalog answers a conflict of a single creation with 409 and a needed correction with 422. */
export const createdProductAnswer = (item: CreateAnswer): SymmyCatalogInventoryBulkAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    const settledAs = Match.value(item.refusal).pipe(
      Match.tag('ProductCorrectionRequired', () => 'invalid' as const),
      Match.tag('CatalogPersistenceConflict', 'ProductPersistenceConflict', () => 'conflict' as const),
      Match.exhaustive,
    );
    return refused(item.itemKey, settledAs, item.refusal.code);
  }
  return { created: item.result, itemKey: item.itemKey, status: 'created' };
};

/** A code for a Variant that cannot take one, or is not there, is invalid; a taken or moved one is a conflict. */
export const assignedSkuAnswer = (item: AssignSkusBulkResult['items'][number]): SymmyCatalogInventoryBulkAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    const settledAs = Match.value(item.refusal).pipe(
      Match.tag('SkuActionConflict', 'SkuActionStale', () => 'conflict' as const),
      Match.tag('SkuActionInvalid', 'SkuActionNotFound', () => 'invalid' as const),
      Match.exhaustive,
    );
    return refused(item.itemKey, settledAs, item.refusal.code);
  }
  return changed(item.itemKey, item.result.changed !== false);
};

export const localizedFactsAnswer = (
  item: (SetProductLocalizedFactsBulkResult | SetVariantLocalizedFactsBulkResult)['items'][number],
): SymmyCatalogInventoryBulkAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    const settledAs = Match.value(item.refusal).pipe(
      Match.tag('LocalizedFactsConflict', () => 'conflict' as const),
      Match.tag('LocalizedFactsNotFound', () => 'unresolved' as const),
      Match.exhaustive,
    );
    return refused(item.itemKey, settledAs, item.refusal.code);
  }
  return changed(item.itemKey, item.result.changed);
};

export const provisionedStockItemAnswer = (
  item: ProvisionSourceStockItemsBulkResult['items'][number],
): SymmyCatalogInventoryBulkAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    return refused(item.itemKey, 'invalid', item.refusal.code);
  }
  const { binding, itemCorrelation, positions, stockItem } = item.result;
  return changed(
    item.itemKey,
    [stockItem, binding, itemCorrelation, ...positions].some(({ disposition }) => disposition === 'ESTABLISHED'),
  );
};

/** The revision a later step names comes from the answer of the earlier one, so it is kept as the step's receipt. */
const preparedAnswer = (itemKey: string, prepared: ReadinessResult): SymmyCatalogInventoryBulkAnswer =>
  Match.value(prepared).pipe(
    Match.discriminatorsExhaustive('step')({
      ACTIVATE: ({ result }) =>
        changed(
          itemKey,
          result.changed,
          Option.some({ _tag: 'ReadinessProduct', productRevision: result.product.revision }),
        ),
      AXES: ({ result }) =>
        changed(itemKey, result.changed, Option.some({ _tag: 'ReadinessAxes', axisRevision: result.axisRevision })),
      CONFIRM: ({ result }) =>
        changed(
          itemKey,
          result.changed,
          Option.some({ _tag: 'ReadinessVariant', variantRevision: result.variantRevision }),
        ),
      NAME: ({ result }) => changed(itemKey, result.changed),
      UNIT: ({ result }) => changed(itemKey, result.changed),
      UNTYPED: ({ result }) => changed(itemKey, result.changed),
    }),
  );
const refusedReadiness = ({
  itemKey,
  refusal: { code, kind },
}: Extract<ReadinessAnswer, { readonly outcome: 'REFUSED' }>) =>
  refused(
    itemKey,
    Match.value(kind).pipe(
      Match.when('CONFLICT', () => 'conflict' as const),
      Match.when('INELIGIBLE', () => 'invalid' as const),
      Match.when('NOT_FOUND', () => 'unresolved' as const),
      Match.exhaustive,
    ),
    code,
  );
/** A Product completed at once keeps the owner's whole answer; its refusal is that of the step that would have refused. */
export const completedProductAnswer = (
  item: CompleteSourceProductsBulkResult['items'][number],
): SymmyCatalogInventoryBulkAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  return item.outcome === 'REFUSED'
    ? refusedReadiness(item)
    : changed(item.itemKey, item.result.changed, Option.some({ _tag: 'ReadinessCompleted', ...item.result }));
};
/**
 * One Action carries every readiness step, and its answer names the step. Only the step that was sent is answered by it:
 * the answer of another one is none, whether or not it leaves a receipt.
 */
export const readinessStepAnswer = (
  item: ReadinessAnswer,
  step: SymmyReadinessStep,
): Option.Option<SymmyCatalogInventoryBulkAnswer> => {
  if (item.outcome === 'UNAVAILABLE') {
    return Option.some(unavailable(item.itemKey));
  }
  if (item.outcome === 'REFUSED') {
    return Option.some(refusedReadiness(item));
  }
  return item.result.step === step ? Option.some(preparedAnswer(item.itemKey, item.result)) : Option.none();
};
