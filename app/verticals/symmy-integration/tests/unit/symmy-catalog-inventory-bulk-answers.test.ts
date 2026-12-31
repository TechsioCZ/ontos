import { AssignSkusBulkResultSchema } from '@app/catalog/actions/assign-skus-bulk';
import { CreateProductsBulkResultSchema } from '@app/catalog/actions/create-products-bulk';
import { PrepareSourceProductsBulkResultSchema } from '@app/catalog/actions/prepare-source-products-bulk';
import { SetProductLocalizedFactsBulkResultSchema } from '@app/catalog/actions/set-product-localized-facts-bulk';
import { ProvisionSourceStockItemsBulkResultSchema } from '@app/inventory/actions/provision-source-stock-items-bulk';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  assignedSkuAnswer,
  createdProductAnswer,
  localizedFactsAnswer,
  provisionedStockItemAnswer,
  readinessStepAnswer,
} from '../../src/services/symmy-catalog-inventory-bulk-answers.ts';
import type { SymmyCatalogInventoryBulkAnswer } from '../../src/services/symmy-catalog-inventory-bulk-answers.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '10000000-0000-4000-8000-000000000005',
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const refusal = (_tag: string, code: string, rest?: Readonly<Record<string, Schema.Json>>) => ({
  itemKey: code,
  outcome: 'REFUSED',
  refusal: { _tag, code, reason: 'Refused', ...rest },
});
const lost = { itemKey: 'lost', outcome: 'UNAVAILABLE' };
const settled = (answers: readonly SymmyCatalogInventoryBulkAnswer[]) =>
  answers.map((answer) => (answer.status === 'settled' ? answer.settledAs : answer.status));

it.effect('settles a refused card, code or text as its single command does, and leaves an outage open', () =>
  Effect.gen(function* refusals() {
    const cards = yield* Schema.decodeUnknownEffect(CreateProductsBulkResultSchema)({
      items: [
        refusal('ProductPersistenceConflict', 'product_persistence_conflict', {
          conflict: 'PRODUCT_ID',
          reason: 'Taken',
        }),
        refusal('ProductCorrectionRequired', 'product_correction_required', { productRef, reason: 'Correct it' }),
        lost,
      ],
    });
    expect(settled(cards.items.map(createdProductAnswer))).toEqual(['conflict', 'invalid', 'unavailable']);
    const codes = yield* Schema.decodeUnknownEffect(AssignSkusBulkResultSchema)({
      items: [
        refusal('SkuActionConflict', 'sku_action_conflict'),
        refusal('SkuActionStale', 'sku_action_stale', { actualRevision: 2 }),
        refusal('SkuActionInvalid', 'sku_action_invalid'),
        refusal('SkuActionNotFound', 'sku_action_not_found'),
        { itemKey: 'staff', outcome: 'COMPLETED', result: { revision: 1 } },
        { itemKey: 'same', outcome: 'COMPLETED', result: { changed: false, revision: 1 } },
        lost,
      ],
    });
    expect(settled(codes.items.map(assignedSkuAnswer))).toEqual([
      'conflict',
      'conflict',
      'invalid',
      'invalid',
      'accepted_change',
      'accepted_no_change',
      'unavailable',
    ]);
    const texts = yield* Schema.decodeUnknownEffect(SetProductLocalizedFactsBulkResultSchema)({
      items: [
        refusal('LocalizedFactsConflict', 'localized_facts_conflict'),
        refusal('LocalizedFactsNotFound', 'localized_facts_not_found'),
        { itemKey: 'text', outcome: 'COMPLETED', result: { changed: true, revision: 1 } },
        lost,
      ],
    });
    expect(settled(texts.items.map(localizedFactsAnswer))).toEqual([
      'conflict',
      'unresolved',
      'accepted_change',
      'unavailable',
    ]);
    const stock = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemsBulkResultSchema)({
      items: [
        refusal('SourceStockItemProvisioningRejected', 'source_stock_item_provisioning_rejected', {
          reason: 'POLICY_NOT_FOUND',
        }),
        lost,
      ],
    });
    expect(settled(stock.items.map(provisionedStockItemAnswer))).toEqual(['invalid', 'unavailable']);
  }),
);

it.effect('keeps the revision a later readiness step names, which every confirmation states', () =>
  Effect.gen(function* readiness() {
    const variant = {
      lifecycle: 'ACTIVE',
      productRef,
      variantId: '10000000-0000-4000-8000-000000000006',
      variantRef: {
        ...productRef,
        resourceId: '10000000-0000-4000-8000-000000000006',
        resourceType: 'commerce.catalog.variant',
      },
    };
    const confirmed = { changed: true, combinationAxisRevision: 1, combinationKey: 'a'.repeat(64), variant };
    const { items } = yield* Schema.decodeUnknownEffect(PrepareSourceProductsBulkResultSchema)({
      items: [
        {
          itemKey: 'axes',
          outcome: 'COMPLETED',
          result: { result: { axisRevision: 1, changed: true, productRef }, step: 'AXES' },
        },
        {
          itemKey: 'confirm',
          outcome: 'COMPLETED',
          result: { result: { ...confirmed, variantRevision: 2 }, step: 'CONFIRM' },
        },
        { itemKey: 'name', outcome: 'COMPLETED', result: { result: { changed: false, revision: 1 }, step: 'NAME' } },
        refusal('SourceProductReadinessRefused', 'product_revision_conflict', { kind: 'CONFLICT', reason: 'Moved' }),
        refusal('SourceProductReadinessRefused', 'product_not_catalog_ready', { kind: 'INELIGIBLE', reason: 'Early' }),
        refusal('SourceProductReadinessRefused', 'product_not_found', { kind: 'NOT_FOUND', reason: 'Absent' }),
        lost,
      ],
    });
    const unproven = {
      items: [{ itemKey: 'unproven', outcome: 'COMPLETED', result: { result: confirmed, step: 'CONFIRM' } }],
    };
    expect(
      yield* Schema.decodeUnknownEffect(PrepareSourceProductsBulkResultSchema)(unproven).pipe(Effect.isSuccess),
    ).toBe(false);
    const steps = ['AXES', 'CONFIRM', 'NAME', 'AXES', 'AXES', 'AXES', 'AXES'] as const;
    const answers = items.flatMap((item, index) =>
      Option.toArray(readinessStepAnswer(item, steps[index] ?? 'ACTIVATE')),
    );
    const [axes] = items;
    expect(axes === undefined ? null : Option.isNone(readinessStepAnswer(axes, 'CONFIRM'))).toBe(true);
    expect(settled(answers)).toEqual([
      'accepted_change',
      'accepted_change',
      'accepted_no_change',
      'conflict',
      'invalid',
      'unresolved',
      'unavailable',
    ]);
    expect(
      answers.flatMap((answer) =>
        answer.status === 'settled' && answer.completed ? [Option.getOrNull(answer.receipt)] : [],
      ),
    ).toEqual([{ _tag: 'ReadinessAxes', axisRevision: 1 }, { _tag: 'ReadinessVariant', variantRevision: 2 }, null]);
  }),
);
