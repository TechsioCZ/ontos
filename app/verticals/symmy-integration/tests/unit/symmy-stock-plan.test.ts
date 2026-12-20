import { createHash } from 'node:crypto';

import { SourceStockPositionResolutionResponseSchema } from '@app/inventory/api/source-stock-position-resolution';
import { InventorySourceAssertionProposalSchema } from '@app/inventory/source-assertion';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import {
  classifyInventorySourceImport,
  InventorySourceImportActionInvocationIdSchema,
} from '@app/inventory/source-import-outcome';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  projectSymmyUnsupportedBranches,
  SymmyFixtureExecutionPlanSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import {
  SymmyInventorySourceSchema,
  SymmyStockPositionFactsSchema,
  SymmyStockRowsSchema,
} from '../../shared/domain/symmy-stock-batch.ts';
import { SymmyInventoryImportIntentSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type { SymmyStockPositionFacts } from '../../shared/domain/symmy-stock-batch.ts';
import {
  buildSymmyProductPlan,
  createProductOperation,
  provisionStockItemOperation,
} from '../../src/persistence/symmy-product-plan.ts';
import { buildSymmyStockPlan, stockOperation } from '../../src/persistence/symmy-stock-plan.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
};
const inventoryRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.inventory',
  resourceId,
  resourceType: `commerce.inventory.${resourceType}`,
  tenantId,
});
const source = Schema.decodeUnknownSync(SymmyInventorySourceSchema)({
  customerConfigurationId: 'customer-configuration',
  externalScope: 'stock-scope',
  issuer: { backendId: 'stock-backend', backendKind: 'external_business_system' },
  locations: [
    {
      locationKey: 'warehouse-1',
      stockLocationRef: inventoryRef('stock-location', '44444444-4444-4444-8444-444444444440'),
    },
  ],
  namespace: 'stock-namespace',
  policyRef: inventoryRef('source-provisioning-policy', '44444444-4444-4444-8444-444444444449'),
  unitRef,
});
const enrolledSource = { issuerId: 'route-issuer', sourceNamespace: 'route-namespace', sourceRecordId: 'enrollment' };
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  inventoryBackendId: source.issuer.backendId,
  inventorySource: source,
  items: [
    {
      effects: [{ effectKey: 'stock', operation: stockOperation }],
      itemKey: 'stock',
      source: { ...enrolledSource, entityKind: 'STOCK' },
    },
  ],
});
const row = (itemKey: string, locationKey = 'warehouse-1') => ({
  businessObservedAt: '2026-01-01T10:00:00.000Z',
  itemKey,
  locationKey,
  quantity: '12.5',
  revision: '1',
  sourceReference: 'erp-r1',
});
const rowsOf = (...rows: readonly (typeof SymmyStockRowsSchema.Encoded)[number][]) =>
  Schema.decodeUnknownSync(SymmyStockRowsSchema)(rows);
const resolution = (itemKey: string) =>
  Schema.decodeUnknownSync(SourceStockPositionResolutionResponseSchema)({
    _tag: 'RESOLVED',
    policyRef: source.policyRef,
    positionRef: inventoryRef(
      'stock-position',
      itemKey === 'unseen-A' ? '44444444-4444-4444-8444-444444444441' : '44444444-4444-4444-8444-444444444442',
    ),
    stockItemRef: inventoryRef(
      'stock-item',
      itemKey === 'unseen-A' ? '55555555-5555-4555-8555-555555555551' : '55555555-5555-4555-8555-555555555552',
    ),
    stockLocationRef: source.locations[0]?.stockLocationRef,
  });
const factsOf = (...keys: readonly string[]): SymmyStockPositionFacts =>
  Schema.decodeUnknownSync(SymmyStockPositionFactsSchema)(
    keys.map((itemKey) => ({
      request: {
        customerConfigurationId: source.customerConfigurationId,
        externalScope: source.externalScope,
        issuer: source.issuer,
        itemKey,
        locationKey: 'warehouse-1',
        namespace: source.namespace,
      },
      resolution: resolution(itemKey),
    })),
  );
const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const build = (
  rows: ReturnType<typeof rowsOf>,
  facts: SymmyStockPositionFacts | null,
  selected: SymmyFixtureExecutionPlan = template,
  idempotencyKey = 'stock-key-1',
  receivedAt = '2026-01-01T12:00:00.000Z',
) =>
  buildSymmyStockPlan({
    digest,
    facts: facts ?? undefined,
    idempotencyKey,
    receivedAt: DateTime.makeUnsafe(receivedAt),
    rows,
    template: selected,
  });

/** Catalog holds no product of the enrolled source. */
const noHeldProducts = {
  issuerId: enrolledSource.issuerId,
  products: [],
  recordNamespace: enrolledSource.sourceNamespace,
  routeScope: '66666666-6666-4666-8666-666666666666',
};

const payloadOf = (plan: SymmyFixtureExecutionPlan) => {
  const [effect] = plan.items[0].effects;
  assert.isDefined(effect);
  return Schema.decodeUnknownSync(SymmyInventoryImportIntentSchema)(effect.intent).payload;
};

describe('Symmy stock from the public Inventory resolution contract', () => {
  it.effect('accepts two unseen SKUs without a configuration change and pins the owner positions', () =>
    Effect.gen(function* test() {
      const rows = rowsOf(row('unseen-A'), row('unseen-B'));
      const facts = factsOf('unseen-A', 'unseen-B');
      const plan = Option.getOrThrow(yield* build(rows, facts));
      expect(plan.items).toHaveLength(2);
      expect(
        plan.items.map(({ effects }) => {
          const [effect] = effects;
          assert.isDefined(effect);
          return effect.originalTarget?.resourceId;
        }),
      ).toEqual(['44444444-4444-4444-8444-444444444441', '44444444-4444-4444-8444-444444444442']);
      expect(JSON.stringify(template)).not.toContain('unseen-');
      const [firstEffect] = plan.items[0].effects;
      assert.isDefined(firstEffect);
      expect(firstEffect.intent).toMatchObject({
        payload: {
          items: [
            {
              customerConfigurationId: source.customerConfigurationId,
              issuer: source.issuer,
              itemExternalKey: {
                externalScope: source.externalScope,
                externalValue: 'unseen-A',
                identifierKind: 'ITEM',
              },
              locationExternalKey: { externalValue: 'warehouse-1', identifierKind: 'LOCATION' },
            },
          ],
        },
      });
    }),
  );

  it.effect('asks Inventory to write nothing when a row without an observation time repeats its quantity', () =>
    Effect.gen(function* test() {
      const rows = rowsOf({ itemKey: 'unseen-A', locationKey: 'warehouse-1', quantity: '12.5' });
      const facts = factsOf('unseen-A');
      const first = payloadOf(Option.getOrThrow(yield* build(rows, facts)));
      const second = payloadOf(
        Option.getOrThrow(yield* build(rows, facts, template, 'stock-key-2', '2026-01-01T13:00:00.000Z')),
      );
      const [accepted] = first.items;
      const [again] = second.items;
      assert.isDefined(accepted);
      assert.isDefined(again);
      // The ordering evidence of the second send is new, so only the quantity can tell that nothing changed.
      expect(
        classifyInventorySourceImport({
          acceptedHistory: [
            {
              actionInvocationId: Schema.decodeSync(InventorySourceImportActionInvocationIdSchema)(
                '77777777-7777-4777-8777-777777777777',
              ),
              itemIndex: 0,
              outcome: { assertionId: accepted.assertionId, postEffectOnHand: accepted.quantity, status: 'ACCEPTED' },
              proposal: accepted,
            },
          ],
          proposal: again,
        }),
      ).toEqual({ status: 'CANDIDATE' });
      expect(first.skipUnchangedQuantity).toBe(true);
      expect(second.skipUnchangedQuantity).toBe(true);
      const timed = payloadOf(Option.getOrThrow(yield* build(rowsOf(row('unseen-A')), facts)));
      expect(timed.skipUnchangedQuantity).toBe(false);
    }),
  );

  it.effect('keeps a stock batch without any owner answer unadmitted', () =>
    Effect.gen(function* test() {
      const rows = rowsOf(row('unseen-A'));
      expect(Option.isNone(yield* build(rows, null))).toBe(true);
      expect(Option.isSome(yield* build(rows, factsOf('unseen-A')))).toBe(true);
    }),
  );

  it.effect('reproduces the exact native assertion on replay, including its owner authorization target', () =>
    Effect.gen(function* test() {
      const rows = rowsOf(row('unseen-A'));
      const facts = factsOf('unseen-A');
      expect(yield* build(rows, facts)).toEqual(yield* build(rows, facts));
    }),
  );

  it.effect('rejects foreign source, backend, policy, location and tenant facts rather than guessing', () =>
    Effect.gen(function* test() {
      const rows = rowsOf(row('unseen-A'));
      const [fact] = factsOf('unseen-A');
      assert.isDefined(fact);
      const current = Schema.decodeUnknownSync(SourceStockPositionResolutionResponseSchema.members[0])(fact.resolution);
      const deniedFacts = [
        { ...fact, request: { ...fact.request, namespace: 'foreign-source' } },
        { ...fact, request: { ...fact.request, issuer: { ...fact.request.issuer, backendId: 'foreign-backend' } } },
        {
          ...fact,
          resolution: {
            ...current,
            policyRef: { ...source.policyRef, resourceId: '44444444-4444-4444-8444-444444444448' },
          },
        },
        {
          ...fact,
          resolution: {
            ...current,
            stockLocationRef: inventoryRef('stock-location', '44444444-4444-4444-8444-444444444448'),
          },
        },
        {
          ...fact,
          resolution: {
            ...current,
            positionRef: { ...current.positionRef, tenantId: '22222222-2222-4222-8222-222222222222' },
          },
        },
        { ...fact, resolution: { _tag: 'UNRESOLVED', reason: 'ITEM_CORRELATION_AMBIGUOUS' } },
      ];
      for (const denied of deniedFacts) {
        expect(
          Option.isNone(yield* build(rows, Schema.decodeUnknownSync(SymmyStockPositionFactsSchema)([denied]))),
        ).toBe(true);
      }
      const { inventoryBackendId: _removed, ...withoutBackend } = template;
      expect(Option.isNone(yield* build(rows, [fact], withoutBackend))).toBe(true);
    }),
  );

  it.effect('rejects missing or duplicate resolution answers before admission', () =>
    Effect.gen(function* test() {
      const facts = factsOf('unseen-A');
      expect(Option.isNone(yield* build(rowsOf(row('unseen-A')), [...facts, ...facts]))).toBe(true);
      expect(Option.isNone(yield* build(rowsOf(row('unseen-A'), row('unseen-B')), facts))).toBe(true);
    }),
  );

  it.effect('refuses only the rows the owners cannot apply and keeps one item per row in request order', () =>
    Effect.gen(function* test() {
      const [ready] = factsOf('unseen-A');
      assert.isDefined(ready);
      const unresolved = (
        [
          'ITEM_NOT_PROVISIONED',
          'POSITION_NOT_FOUND',
          'STOCK_ITEM_RETIRED',
          'POSITION_NOT_CURRENT',
          'POSITION_CONFIGURATION_MISMATCH',
        ] as const
      ).map((reason) => ({
        request: { ...ready.request, itemKey: reason },
        resolution: { _tag: 'UNRESOLVED', reason },
      }));
      const facts = Schema.decodeUnknownSync(SymmyStockPositionFactsSchema)([...unresolved, ready]);
      const rows = rowsOf(
        row('ITEM_NOT_PROVISIONED'),
        row('POSITION_NOT_FOUND'),
        row('unseen-A'),
        row('STOCK_ITEM_RETIRED'),
        row('unseen-A', 'foreign-location'),
        row('POSITION_NOT_CURRENT'),
        row('POSITION_CONFIGURATION_MISMATCH'),
      );
      const plan = Option.getOrThrow(yield* build(rows, facts));
      expect(plan.items.map(({ itemKey }) => itemKey)).toEqual([0, 1, 2, 3, 4, 5, 6].map((index) => `stock-${index}`));
      expect(plan.items.map(({ effects }) => effects.length)).toEqual([0, 0, 1, 0, 0, 0, 0]);
      // Not yet there is sent again after the product import; every other refusal never applies as sent.
      expect(plan.items.map(({ unsupportedBranches }) => unsupportedBranches?.map(({ kind }) => kind))).toEqual([
        ['StockProvisioningHint'],
        ['StockProvisioningHint'],
        undefined,
        ['StockTargetHint'],
        ['StockTargetHint'],
        ['StockTargetHint'],
        ['StockTargetHint'],
      ]);
      const outcomes = plan.items
        .flatMap(({ unsupportedBranches }) => unsupportedBranches ?? [])
        .flatMap((branch) =>
          projectSymmyUnsupportedBranches(
            Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
              items: [
                {
                  effects: [],
                  itemId: '88888888-8888-4888-8888-888888888888',
                  itemKey: 'stock-0',
                  unsupportedBranches: [{ ...branch, branchId: '99999999-9999-4999-8999-999999999999' }],
                },
              ],
            }).items[0],
          ),
        );
      const retryable = {
        branchId: '99999999-9999-4999-8999-999999999999',
        branchKind: 'StockProvisioningHint',
        owner: 'commerce.inventory',
        reason: 'missing_context',
        status: 'unsupported',
      };
      const permanent = { ...retryable, branchKind: 'StockTargetHint', reason: 'unsupported_meaning' };
      expect(outcomes).toEqual([retryable, retryable, permanent, permanent, permanent, permanent]);
      for (const outcome of outcomes) {
        expect(Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)(outcome)).toEqual(outcome);
      }
      const none = Option.getOrThrow(yield* build(rowsOf(row('unseen-A', 'foreign-location')), []));
      expect(none.items.map(({ effects }) => effects)).toEqual([[]]);
    }),
  );

  it.effect('derives the unit and the missing ordering evidence from the first admission', () =>
    Effect.gen(function* test() {
      const bare = { itemKey: 'unseen-A', locationKey: 'warehouse-1' };
      const assertionOf = Effect.fnUntraced(function* assertionOf(quantity: string, key: string, receivedAt: string) {
        const plan = Option.getOrThrow(
          yield* build(rowsOf({ ...bare, quantity }), factsOf('unseen-A'), template, key, receivedAt),
        );
        const [effect] = plan.items[0].effects;
        assert.isDefined(effect);
        return Schema.decodeUnknownSync(
          Schema.Struct({
            payload: Schema.Struct({ items: Schema.Tuple([InventorySourceAssertionProposalSchema]) }),
          }),
        )(effect.intent).payload.items[0];
      });
      const first = yield* assertionOf('12.5', 'run-1', '2026-01-01T12:00:00.000Z');
      expect(first).toMatchObject({
        businessObservedAt: '2026-01-01T12:00:00.000Z',
        orderingEvidence: { revision: String(Date.parse('2026-01-01T12:00:00.000Z')) },
        quantity: { amount: '12.5', unitRef },
      });
      const classify = (proposal: typeof first, accepted: typeof first) =>
        classifyInventorySourceImport({
          acceptedHistory: [
            {
              actionInvocationId: Schema.decodeUnknownSync(InventorySourceImportActionInvocationIdSchema)(
                '77777777-7777-4777-8777-777777777777',
              ),
              itemIndex: 0,
              outcome: { assertionId: accepted.assertionId, postEffectOnHand: accepted.quantity, status: 'ACCEPTED' },
              proposal: accepted,
            },
          ],
          proposal,
        });
      // A later run of the same figure, and of a changed one, is a newer assertion of its own.
      for (const quantity of ['12.5', '7']) {
        const later = yield* assertionOf(quantity, 'run-2', '2026-01-01T13:00:00.000Z');
        expect(later.sourceReference).not.toBe(first.sourceReference);
        expect(classify(later, first)).toEqual({ status: 'CANDIDATE' });
      }
    }),
  );

  it.effect('reports a re-sent figure with its own observed time as the duplicate of the accepted one', () =>
    Effect.gen(function* test() {
      const proposalOf = Effect.fnUntraced(function* proposalOf(key: string, receivedAt: string) {
        const rows = rowsOf({
          businessObservedAt: '2026-01-01T10:00:00.000Z',
          itemKey: 'unseen-A',
          locationKey: 'warehouse-1',
          quantity: '12.5',
        });
        const plan = Option.getOrThrow(yield* build(rows, factsOf('unseen-A'), template, key, receivedAt));
        const [effect] = plan.items[0].effects;
        assert.isDefined(effect);
        return Schema.decodeUnknownSync(
          Schema.Struct({
            payload: Schema.Struct({ items: Schema.Tuple([InventorySourceAssertionProposalSchema]) }),
          }),
        )(effect.intent).payload.items[0];
      });
      const accepted = yield* proposalOf('run-1', '2026-01-01T12:00:00.000Z');
      const resent = yield* proposalOf('run-2', '2026-01-01T13:00:00.000Z');
      expect(
        classifyInventorySourceImport({
          acceptedHistory: [
            {
              actionInvocationId: Schema.decodeUnknownSync(InventorySourceImportActionInvocationIdSchema)(
                '77777777-7777-4777-8777-777777777777',
              ),
              itemIndex: 0,
              outcome: { assertionId: accepted.assertionId, postEffectOnHand: accepted.quantity, status: 'ACCEPTED' },
              proposal: accepted,
            },
          ],
          proposal: resent,
        }),
      ).toMatchObject({ duplicateOfAssertionId: accepted.assertionId, status: 'DUPLICATE' });
    }),
  );

  it.effect(
    'products schedule one replayable provisioning effect per unseen SKU using only the one source policy',
    () =>
      Effect.gen(function* test() {
        const productTemplate = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
          inventoryBackendId: source.issuer.backendId,
          inventorySource: source,
          items: [
            {
              effects: [createProductOperation, provisionStockItemOperation].map((operation, index) => ({
                effectKey: `enrolled-${index}`,
                operation,
              })),
              itemKey: 'products',
              source: { ...enrolledSource, entityKind: 'PRODUCT' },
            },
          ],
        });
        const plan = Option.getOrThrow(
          yield* buildSymmyProductPlan({
            catalog: noHeldProducts,
            currentPrices: [],
            digest,
            idempotencyKey: 'products-key',
            legalEntityId: Option.getOrUndefined(Option.none<string>()),
            priceGroups: [],
            receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
            route: { mappingVersion: 'v1', routeId: '66666666-6666-4666-8666-666666666666' },
            rows: Schema.decodeUnknownSync(SymmyProductRowsSchema)(
              ['unseen-A', 'unseen-B'].map((sku) => ({
                identifier: { type: 'sku', value: sku },
                name: sku,
                unsupported: [],
                variants: [{ identifier: { type: 'sku', value: sku }, localized: [], prices: [] }],
              })),
            ),
            template: productTemplate,
            tenantId,
          }),
        );
        const provisions = plan.items.flatMap(({ effects }) =>
          effects.filter(({ operation }) => operation.entrypointKey === provisionStockItemOperation.entrypointKey),
        );
        expect(provisions).toHaveLength(2);
        expect(
          provisions.map(({ intent }) =>
            Match.value(intent).pipe(
              Match.tag('CatalogProductDependentEffect', ({ request }) =>
                Match.value(request).pipe(
                  Match.tag('ProvisionSourceStockItem', ({ itemKey }) => itemKey),
                  Match.orElse(() => {}),
                ),
              ),
              Match.orElse(() => {}),
            ),
          ),
        ).toEqual(['unseen-A', 'unseen-B']);
        expect(provisions.every(({ dependsOn }) => dependsOn?.length === 1)).toBe(true);
        expect(provisions.every(({ originalTarget }) => originalTarget === undefined)).toBe(true);
      }),
  );
});
