import { CompleteSourceProductsBulkResultSchema } from '@app/catalog/actions/complete-source-products-bulk';
import { CreateProductPayloadSchema } from '@app/catalog/api/create-product-action';
import { Effect, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  SymmyCatalogPricingInventoryIntentSchema,
  SymmyCatalogPricingInventoryReceiptSchema,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import {
  SymmyFixtureExecutionPlanSchema,
  SymmyInternalExecutionPlanSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import {
  symmyPlanHoldsCompletion,
  symmyProductCompletionCommand,
  symmyProductCompletionOperation,
} from '../../shared/domain/symmy-source-product-completion.ts';
import { completedProductAnswer } from '../../src/services/symmy-catalog-inventory-bulk-answers.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const refOf = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const productRef = refOf('product', '10000000-0000-4000-8000-000000000005');
const variantRef = refOf('variant', '10000000-0000-4000-8000-000000000006');
const unitRef = refOf('product-unit', '10000000-0000-4000-8000-000000000007');
const facts = { divisible: false, evidenceRefs: ['symmy-product:1'], locale: 'cs-CZ', name: 'Vrut', unitRef };
const creation = {
  classification: { kind: 'INDEPENDENT_PRODUCT' },
  description: 'Nový popis',
  name: 'Nový název',
  reason: 'Symmy product import',
  sourceCorrelation: {
    initialVariantRecordId: 'variant:1',
    issuerId: 'erp',
    mappingRevision: 'v1',
    recordId: 'product:1',
    recordNamespace: 'cards',
    routeScope: 'route',
    sourceOccurrenceId: 'occurrence-1',
  },
};
const draft = {
  _tag: 'ProductCreated',
  actionInvocationId: '10000000-0000-4000-8000-000000000008',
  initialVariantRef: variantRef,
  productRef,
  productRevision: 1,
  variantRevision: 1,
};
const dependentIntent = (step: string) => ({
  _tag: 'CatalogProductDependentEffect',
  parent: { effectKey: 'product-create', itemKey: 'product' },
  request: { _tag: 'CatalogReadiness', kind: 'AXIS_FREE_UNTYPED', step, ...facts },
});
const requestOf = Effect.gen(function* requestOf() {
  const { CatalogProductDependentEffect } = SymmyCatalogPricingInventoryIntentSchema.pipe(
    Schema.toTaggedUnion('_tag'),
  ).cases;
  const { request } = yield* Schema.decodeUnknownEffect(CatalogProductDependentEffect)(dependentIntent('COMPLETE'));
  return Predicate.isTagged(request, 'CatalogReadiness')
    ? request
    : yield* Effect.die('A completion is a readiness request');
});
const receiptOf = Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0]);
const commandFor = Effect.fnUntraced(function* commandFor(receipt: Schema.Json, resumed: boolean) {
  return symmyProductCompletionCommand(yield* requestOf, {
    admitted: yield* Schema.decodeUnknownEffect(CreateProductPayloadSchema)(creation),
    receipt: yield* receiptOf(receipt),
    resumed,
  });
});

const planOf = (effect: Parameters<typeof symmyPlanHoldsCompletion>[0]['items'][number]['effects'][number]) => ({
  items: [{ effects: [{ operation: { entrypointKey: 'commerce.catalog.create-product' } }] }, { effects: [effect] }],
});
const dependent = (step: string) => ({
  _tag: 'CatalogProductDependentEffect',
  request: { _tag: 'CatalogReadiness', step, ...facts },
});
const refusal = (kind: string, code: string) => ({
  itemKey: kind,
  outcome: 'REFUSED',
  refusal: { _tag: 'SourceProductReadinessRefused', code, kind, reason: 'Refused' },
});

it.effect('sends the admitted facts, the references of the receipt and the creation of this job', () =>
  Effect.gen(function* sendsAdmitted() {
    expect(Option.getOrUndefined(yield* commandFor(draft, false))).toEqual({
      ...facts,
      expectedProductRevision: 1,
      expectedVariantRevision: 1,
      productRef,
      reason: 'Symmy product import',
      sourceProduct: creation,
      variantRef,
    });
  }),
);

it.effect('states the first text of a resumed draft and never the one of the new delivery', () =>
  Effect.gen(function* statesFirst() {
    const { description: _description, name: _name, ...identity } = creation;
    for (const first of [{ name: 'Původní název' }, { description: 'Původní popis', name: 'Původní název' }, {}]) {
      const command = Option.getOrUndefined(yield* commandFor({ ...draft, creation: first }, true));
      expect(command?.sourceProduct).toEqual({ ...identity, ...first });
    }
  }),
);

it.effect('makes no command of a receipt that does not prove a draft', () =>
  Effect.gen(function* provesDraft() {
    const { productRevision: _product, ...withoutProduct } = draft;
    const { variantRevision: _variant, ...withoutVariant } = draft;
    for (const receipt of [withoutProduct, withoutVariant, { ...draft, lifecycle: 'ACTIVE' }]) {
      expect(Option.isNone(yield* commandFor(receipt, false))).toBe(true);
    }
    // The text of the earlier creation was not kept, so nothing states what Catalog recorded.
    expect(Option.isNone(yield* commandFor(draft, true))).toBe(true);
  }),
);

it('finds a completion in a plan by its command or its operation, and no other step', () => {
  for (const effect of [
    { operation: symmyProductCompletionOperation },
    { ref: { operation: symmyProductCompletionOperation } },
    { intent: dependent('COMPLETE') },
    { intent: { _tag: 'CatalogReadinessComplete', payload: facts } },
    // A command under the name of another operation is still one.
    { intent: dependent('COMPLETE'), operation: { entrypointKey: 'commerce.catalog.update-product' } },
  ]) {
    expect(symmyPlanHoldsCompletion(planOf(effect))).toBe(true);
  }
  for (const step of ['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT', 'UNTYPED']) {
    expect(symmyPlanHoldsCompletion(planOf({ intent: dependent(step) }))).toBe(false);
  }
  expect(symmyPlanHoldsCompletion(planOf({}))).toBe(false);
});

it.effect('keeps the whole answer of a completed Product, and no receipt of a refused or lost one', () =>
  Effect.gen(function* readsAnswers() {
    const result = { changed: true, lifecycle: 'ACTIVE', productRef, productRevision: 2 };
    const { items } = yield* Schema.decodeUnknownEffect(CompleteSourceProductsBulkResultSchema)({
      items: [
        { itemKey: 'new', outcome: 'COMPLETED', result },
        { itemKey: 'same', outcome: 'COMPLETED', result: { ...result, changed: false } },
        refusal('CONFLICT', 'product_lifecycle_conflict'),
        refusal('INELIGIBLE', 'product_not_catalog_ready'),
        refusal('NOT_FOUND', 'product_not_found'),
        { itemKey: 'lost', outcome: 'UNAVAILABLE' },
      ],
    });
    const answers = items.map(completedProductAnswer);
    expect(answers.map((answer) => (answer.status === 'settled' ? answer.settledAs : answer.status))).toEqual([
      'accepted_change',
      'accepted_no_change',
      'conflict',
      'invalid',
      'unresolved',
      'unavailable',
    ]);
    const receipts = answers.flatMap((answer) => (answer.status === 'settled' ? Option.toArray(answer.receipt) : []));
    expect(receipts).toEqual([
      { _tag: 'ReadinessCompleted', ...result },
      { _tag: 'ReadinessCompleted', ...result, changed: false },
    ]);
  }),
);

it('admits no plan that states a completion, by a caller or a route template, and still reads a stored one', () => {
  const planStating = (step: string, intent: Schema.Json = dependentIntent(step)) => ({
    items: [
      {
        effects: [
          {
            effectKey: 'product-create',
            intent: { _tag: 'CatalogCreateProduct', payload: creation },
            operation: {
              entrypointKey: 'commerce.catalog.create-product',
              moduleId: 'commerce.catalog',
              schemaVersion: '2',
            },
          },
          {
            dependsOn: ['product-create'],
            effectKey: 'readiness-complete',
            intent,
            operation:
              step === 'COMPLETE'
                ? symmyProductCompletionOperation
                : { ...symmyProductCompletionOperation, entrypointKey: 'commerce.catalog.govern-variant-axes' },
          },
        ],
        itemKey: 'product',
        source: { entityKind: 'PRODUCT', issuerId: 'erp', sourceNamespace: 'cards', sourceRecordId: 'product:1' },
        sourceOccurrenceId: 'occurrence-1',
      },
    ],
  });
  const admitted = [Schema.is(SymmyInternalExecutionPlanSchema), Schema.is(SymmyFixtureExecutionPlanSchema)];
  const ready = { _tag: 'CatalogReadinessComplete', payload: { ...facts } };
  for (const admits of admitted) {
    expect(admits(planStating('AXES'))).toBe(true);
    expect(admits(planStating('COMPLETE'))).toBe(false);
    // Neither a command under another operation's name, nor one that is resolved already.
    expect(admits(planStating('AXES', dependentIntent('COMPLETE')))).toBe(false);
    expect(admits(planStating('AXES', ready))).toBe(false);
  }
  const itemId = '10000000-0000-4000-8000-000000000071';
  const stored = {
    items: [
      {
        effects: [
          {
            effectKey: 'readiness-complete',
            intent: dependentIntent('COMPLETE'),
            itemId,
            ref: {
              effectId: '10000000-0000-4000-8000-000000000072',
              mappingVersion: 'v1',
              occurrence: {
                occurrenceId: 'occurrence-1',
                record: {
                  entityKind: 'PRODUCT',
                  issuerId: 'erp',
                  route: { integrationRouteId: 'route', tenantId },
                  sourceNamespace: 'cards',
                  sourceRecordId: 'product:1',
                },
              },
              operation: symmyProductCompletionOperation,
              routeRevision: 'route-1',
            },
          },
        ],
        itemId,
        itemKey: 'product',
      },
    ],
  };
  expect(Schema.is(SymmyPinnedJobPlanSchema)(stored)).toBe(true);
});
