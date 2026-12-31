import { AssignSkusBulkResultSchema } from '@app/catalog/actions/assign-skus-bulk';
import { CompleteSourceProductsBulkResultSchema } from '@app/catalog/actions/complete-source-products-bulk';
import { CreateProductsBulkResultSchema } from '@app/catalog/actions/create-products-bulk';
import { PrepareSourceProductsBulkResultSchema } from '@app/catalog/actions/prepare-source-products-bulk';
import { SetProductLocalizedFactsBulkResultSchema } from '@app/catalog/actions/set-product-localized-facts-bulk';
import { SetVariantLocalizedFactsBulkResultSchema } from '@app/catalog/actions/set-variant-localized-facts-bulk';
import { ProvisionSourceStockItemsBulkResultSchema } from '@app/inventory/actions/provision-source-stock-items-bulk';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { Match, Option, Schema } from 'effect';

import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  assignedSkuAnswer,
  completedProductAnswer,
  createdProductAnswer,
  localizedFactsAnswer,
  provisionedStockItemAnswer,
  readinessStepAnswer,
} from '../services/symmy-catalog-inventory-bulk-answers.ts';
import type {
  SymmyCatalogInventoryBulkAnswer,
  SymmyReadinessStep,
} from '../services/symmy-catalog-inventory-bulk-answers.ts';

type SettledAs = Extract<SymmyCatalogInventoryBulkAnswer, { readonly status: 'settled' }>['settledAs'];
/** What a committed answer proves of its effect: what the completed command did, or why the owner refused it. */
export interface SymmyProvenAnswer {
  readonly completed: boolean;
  readonly status: SettledAs | 'duplicate';
}

/** Reads one item as the owner's Action declares it; anything else is no answer. */
const itemOf =
  <Item, Encoded>(result: Schema.Codec<{ readonly items: readonly Item[] }, Encoded>) =>
  (answer: Schema.Json): Option.Option<Item> =>
    Schema.decodeUnknownOption(Schema.toCodecJson(result))({ items: [answer] }).pipe(
      Option.flatMap(({ items: [item] }) => Option.fromUndefinedOr(item)),
    );
const createdItem = itemOf(CreateProductsBulkResultSchema);
const skuItem = itemOf(AssignSkusBulkResultSchema);
const productTextItem = itemOf(SetProductLocalizedFactsBulkResultSchema);
const variantTextItem = itemOf(SetVariantLocalizedFactsBulkResultSchema);
const readinessItem = itemOf(PrepareSourceProductsBulkResultSchema);
const completionItem = itemOf(CompleteSourceProductsBulkResultSchema);
const stockItem = itemOf(ProvisionSourceStockItemsBulkResultSchema);

const settled = (answer: SymmyCatalogInventoryBulkAnswer): Option.Option<SymmyProvenAnswer> =>
  answer.status === 'settled' ? Option.some({ completed: answer.completed, status: answer.settledAs }) : Option.none();

/**
 * Catalog writes each item of a call under an id only that call and item have, and names the id that created the
 * Product. The same id is a new Product; another one is a Product an earlier command created. The worker would leave a
 * draft without the revision its readiness starts from unresolved, so a reply without it proves neither. Nor does one
 * whose Product does not hold the created Variant exactly once, which the worker does not take either.
 */
const createdProduct = (answer: Schema.Json, callInvocationId: string): Option.Option<SymmyProvenAnswer> =>
  createdItem(answer).pipe(
    Option.flatMap((item) => {
      if (item.outcome !== 'COMPLETED') {
        return settled(createdProductAnswer(item));
      }
      const { businessOriginalCreateInvocationId: original, initialVariantRevision, product, variantId } = item.result;
      const variants = product.variants.filter((variant) => variant.variantId === variantId);
      if (original === undefined || initialVariantRevision === undefined || variants.length !== 1) {
        return Option.none();
      }
      return Option.some({
        completed: true,
        status:
          original === bulkOwnerActionItemInvocationId(callInvocationId, item.itemKey)
            ? 'accepted_change'
            : 'duplicate',
      });
    }),
  );

const preparedProduct = (answer: Schema.Json, step: SymmyReadinessStep) =>
  readinessItem(answer).pipe(
    Option.flatMap((item) => readinessStepAnswer(item, step)),
    Option.flatMap(settled),
  );

type ProductRef = typeof ProductRefSchema.Type;
const sameProduct = (left: ProductRef, right: ProductRef) =>
  left.tenantId === right.tenantId &&
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType &&
  left.resourceId === right.resourceId;
/** The resolved completion an effect was pinned with: the Product its command and its target name, and whose job it is. */
const SentCompletionSchema = Schema.Struct({
  command: Schema.Literal('CatalogReadinessComplete'),
  product: ProductRefSchema,
  target: ProductRefSchema,
  tenantId: ProductRefSchema.fields.tenantId,
});
/**
 * The answer of a Product completed at once, as the worker takes it: only for a pinned command whose Product is its own
 * target in the Tenant of the job, and when completed only of that Product.
 */
const completedProduct = (answer: Schema.Json, sentCommand: Option.Option<Schema.Json>) =>
  Option.all({
    item: completionItem(answer),
    sent: sentCommand.pipe(Option.flatMap(Schema.decodeUnknownOption(SentCompletionSchema))),
  }).pipe(
    Option.filter(
      ({ item, sent: { product, target, tenantId } }) =>
        target.tenantId === tenantId &&
        sameProduct(product, target) &&
        (item.outcome !== 'COMPLETED' || sameProduct(item.result.productRef, target)),
    ),
    Option.flatMap(({ item }) => settled(completedProductAnswer(item))),
  );

/**
 * What the committed answer to one item of a bulk Catalog or Inventory call proves, read as the job worker reads it.
 * None is an answer that does not state it. The worker takes a code without `changed` as assigned; a settlement has
 * nothing to check that against, so it takes only what the answer says.
 */
export const symmyProvenAnswer = (
  { intentTag }: SymmyBulkOwnerOperation,
  answer: Schema.Json,
  callInvocationId: string,
  sentCommand: Option.Option<Schema.Json>,
): Option.Option<SymmyProvenAnswer> =>
  Match.value(intentTag).pipe(
    Match.when('CatalogCreateProduct', () => createdProduct(answer, callInvocationId)),
    Match.when('CatalogAssignVariantSku', () =>
      skuItem(answer).pipe(
        Option.filter((item) => item.outcome !== 'COMPLETED' || item.result.changed !== undefined),
        Option.flatMap((item) => settled(assignedSkuAnswer(item))),
      ),
    ),
    Match.when('CatalogSetProductLocalizedFacts', () =>
      productTextItem(answer).pipe(Option.flatMap((item) => settled(localizedFactsAnswer(item)))),
    ),
    Match.when('CatalogSetVariantLocalizedFacts', () =>
      variantTextItem(answer).pipe(Option.flatMap((item) => settled(localizedFactsAnswer(item)))),
    ),
    Match.when('CatalogReadinessAxes', () => preparedProduct(answer, 'AXES')),
    Match.when('CatalogReadinessConfirm', () => preparedProduct(answer, 'CONFIRM')),
    Match.when('CatalogUpdateProduct', () => preparedProduct(answer, 'ACTIVATE')),
    Match.when('CatalogReadinessUnit', () => preparedProduct(answer, 'UNIT')),
    Match.when('CatalogReadinessUntyped', () => preparedProduct(answer, 'UNTYPED')),
    Match.when('CatalogReadinessComplete', () => completedProduct(answer, sentCommand)),
    Match.when('InventoryProvision', () =>
      stockItem(answer).pipe(Option.flatMap((item) => settled(provisionedStockItemAnswer(item)))),
    ),
    Match.orElse(() => Option.none()),
  );
