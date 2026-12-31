import { CompleteSourceProductPayloadSchema } from '@app/catalog/actions/complete-source-products-bulk';
import type { CompleteSourceProductPayload } from '@app/catalog/actions/complete-source-products-bulk';
import type { CreateProductPayloadSchema } from '@app/catalog/api/create-product-action';
import { Option, Schema, Struct } from 'effect';

import type {
  SymmyCatalogPricingInventoryIntent,
  SymmyCatalogPricingInventoryReceipt,
} from './symmy-catalog-pricing-inventory-intents.ts';

/** The one owner operation that is only ever sent in a call of several items, even for a single Product. */
export const symmyProductCompletionOperation = {
  entrypointKey: 'commerce.catalog.complete-source-products-bulk',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
} as const;

type ProductDependentRequest = Extract<
  SymmyCatalogPricingInventoryIntent,
  { readonly _tag: 'CatalogProductDependentEffect' }
>['request'];
/** What a plan states of a completion: every owner fact but those the receipt of the Product's creation supplies. */
type CompletionRequest = Extract<ProductDependentRequest, { readonly _tag: 'CatalogReadiness' }>;
type ProductCreatedReceipt = Extract<SymmyCatalogPricingInventoryReceipt, { readonly _tag: 'ProductCreated' }>;
/** The settled creation of this job a completion waits for. */
export interface SymmyCompletedCreation {
  /** The payload the job admitted its creation with. */
  readonly admitted: typeof CreateProductPayloadSchema.Type;
  readonly receipt: ProductCreatedReceipt;
  /** Whether the creation found a draft an earlier one had made, whose text is then the one Catalog compares. */
  readonly resumed: boolean;
}

const decodeCommand = Schema.decodeUnknownOption(CompleteSourceProductPayloadSchema, { onExcessProperty: 'error' });
/**
 * The exact command of a completion. It names the creation as Catalog recorded it: the admitted one, or for a resumed
 * draft the text the receipt kept of the earlier one. None is a receipt that does not prove a draft; nothing is read
 * from the current Catalog in its place. The migration `symmy-complete-source-products` accepts exactly this command.
 */
export const symmyProductCompletionCommand = (
  request: CompletionRequest,
  { admitted, receipt, resumed }: SymmyCompletedCreation,
): Option.Option<CompleteSourceProductPayload> => {
  const { creation, initialVariantRef, lifecycle, productRef, productRevision, variantRevision } = receipt;
  if (
    lifecycle !== undefined ||
    productRevision === undefined ||
    variantRevision === undefined ||
    (resumed && creation === undefined)
  ) {
    return Option.none();
  }
  return decodeCommand({
    ...Struct.omit(request, ['_tag', 'kind', 'step']),
    expectedProductRevision: productRevision,
    expectedVariantRevision: variantRevision,
    productRef,
    reason: 'Symmy product import',
    sourceProduct: resumed ? { ...Struct.omit(admitted, ['description', 'name']), ...creation } : admitted,
    variantRef: initialVariantRef,
  });
};

const isCompletionIntent = Schema.is(
  Schema.Union([
    Schema.TaggedStruct('CatalogReadinessComplete', {}),
    Schema.TaggedStruct('CatalogProductDependentEffect', {
      request: Schema.TaggedStruct('CatalogReadiness', { step: Schema.Literal('COMPLETE') }),
    }),
  ]),
);
interface PlannedEffect {
  readonly intent?: unknown;
  /** Of an effect that is only planned; a pinned one names it in its reference. */
  readonly operation?: { readonly entrypointKey: string };
  readonly ref?: { readonly operation: { readonly entrypointKey: string } };
}
const { entrypointKey: completionKey } = symmyProductCompletionOperation;
/**
 * Whether a plan holds a completion, by its command or by its operation. A stored one is executed; the admission of a
 * new job refuses it, whoever wrote the plan, until a release plans completions itself.
 */
export const symmyPlanHoldsCompletion = (plan: {
  readonly items: readonly { readonly effects: readonly PlannedEffect[] }[];
}): boolean =>
  plan.items.some(({ effects }) =>
    effects.some(
      ({ intent, operation, ref }) =>
        operation?.entrypointKey === completionKey ||
        ref?.operation.entrypointKey === completionKey ||
        isCompletionIntent(intent),
    ),
  );
