import { createHash } from 'node:crypto';

import { SourceStockPositionResolutionResponseSchema } from '@app/inventory/api/source-stock-position-resolution';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';
import {
  SymmyInventorySourceSchema,
  SymmyStockPositionFactsSchema,
  SymmyStockRowsSchema,
} from '../../shared/domain/symmy-stock-batch.ts';
import type { SymmyStockPositionFacts } from '../../shared/domain/symmy-stock-batch.ts';
import {
  buildSymmyProductPlan,
  createProductOperation,
  createVariantOperation,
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
  quantity: { amount: '12.5', unitRef },
  revision: 'r1',
  sourceReference: 'erp-r1',
});
const rowsOf = (...rows: readonly ReturnType<typeof row>[]) => Schema.decodeUnknownSync(SymmyStockRowsSchema)(rows);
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
    unitRef,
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
const productVariant = (identifier: { readonly type: 'sku' | 'ean'; readonly value: string }) => ({
  identifier,
  localized: [],
  prices: [],
});
const build = (
  rows: ReturnType<typeof rowsOf>,
  facts: SymmyStockPositionFacts | null,
  selected: SymmyFixtureExecutionPlan = template,
) =>
  buildSymmyStockPlan({
    digest,
    facts: facts ?? undefined,
    idempotencyKey: 'stock-key-1',
    receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
    rows,
    template: selected,
  });

describe('Symmy stock from the public Inventory resolution contract', () => {
  it.effect('pins metres and sheets to owner units and repeats the same assertion identities', () =>
    Effect.gen(function* mixedUnits() {
      const units = [
        { code: 'm', divisible: true, unitRef: { ...unitRef, resourceId: '33333333-3333-4333-8333-333333333335' } },
        { code: 'tab', divisible: false, unitRef: { ...unitRef, resourceId: '33333333-3333-4333-8333-333333333336' } },
      ];
      const selected = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        ...template,
        inventorySource: { ...source, additionalUnits: units },
      });
      const rows = yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)(
        units.map(({ code }) => ({ ...row(code), quantity: { amount: code === 'm' ? '12.5' : '3', unitCode: code } })),
      );
      const facts = yield* Schema.decodeUnknownEffect(SymmyStockPositionFactsSchema)(
        factsOf('m', 'tab').map((fact, index) => ({
          ...fact,
          resolution: { ...fact.resolution, unitRef: units[index]?.unitRef },
        })),
      );
      const plan = Option.getOrThrow(yield* build(rows, facts, selected));
      expect(plan.items).toMatchObject(
        units.map(({ code, unitRef: ref }) => ({
          effects: [
            { intent: { payload: { items: [{ quantity: { amount: code === 'm' ? '12.5' : '3', unitRef: ref } }] } } },
          ],
        })),
      );
      const pending = yield* Schema.decodeUnknownEffect(SymmyStockPositionFactsSchema)(
        factsOf('m', 'tab').map((fact, index) => ({
          ...fact,
          resolution: { ...fact.resolution, pendingUnitRef: units[index]?.unitRef },
        })),
      );
      const correction = Option.getOrThrow(yield* build(rows, pending, selected));
      expect(correction.items).toMatchObject(
        units.map(({ code, unitRef: ref }) => ({
          effects: [
            {
              intent: {
                payload: {
                  correctSourceUnit: true,
                  items: [{ quantity: { amount: code === 'm' ? '12.5' : '3', unitRef: ref } }],
                },
              },
            },
          ],
        })),
      );
      const fractionalSheet = yield* Schema.decodeUnknownEffect(SymmyStockRowsSchema)([
        { ...row('tab'), quantity: { amount: '2.5', unitCode: 'tab' } },
      ]);
      expect(Option.isNone(yield* build(fractionalSheet, pending, selected))).toBe(true);
      expect(Option.getOrThrow(yield* build(rows, facts, selected))).toEqual(plan);
    }),
  );

  it.effect('keeps Catalog work for mixed SKU and EAN-only variants without inventing stock keys', () =>
    Effect.gen(function* test() {
      const metre = { ...unitRef, resourceId: '33333333-3333-4333-8333-333333333335' };
      const sheet = { ...unitRef, resourceId: '33333333-3333-4333-8333-333333333336' };
      const productTemplate = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        inventoryBackendId: source.issuer.backendId,
        inventorySource: {
          ...source,
          additionalUnits: [
            { code: 'm', divisible: true, unitRef: metre },
            { code: 'tab', divisible: false, unitRef: sheet },
          ],
        },
        items: [
          {
            effects: [createProductOperation, provisionStockItemOperation].map((operation, index) => ({
              effectKey: `enrolled-${index}`,
              operation,
            })),
            itemKey: 'products',
            source: { ...enrolledSource, entityKind: 'PRODUCT' },
          },
          {
            effects: [{ effectKey: 'variant', operation: createVariantOperation }],
            itemKey: 'variants',
            source: { ...enrolledSource, entityKind: 'VARIANT' },
          },
        ],
      });
      const plan = Option.getOrThrow(
        yield* buildSymmyProductPlan({
          digest,
          idempotencyKey: 'mixed-products',
          legalEntityId: Option.getOrUndefined(Option.none<string>()),
          priceGroups: [],
          receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
          route: { mappingVersion: 'v1', routeId: '66666666-6666-4666-8666-666666666666' },
          rows: yield* Schema.decodeUnknownEffect(SymmyProductRowsSchema)([
            {
              identifier: { type: 'erpId', value: 'SKU-product' },
              name: 'SKU',
              unsupported: [],
              variants: [{ ...productVariant({ type: 'sku', value: 'real-SKU' }), unitCode: 'bm' }],
            },
            {
              identifier: { type: 'ean', value: '1234567890123' },
              name: 'EAN only',
              unsupported: [],
              variants: [productVariant({ type: 'ean', value: '1234567890123' })],
            },
            {
              identifier: { type: 'ean', value: '5901234123457' },
              name: 'Mixed variants',
              unsupported: [],
              variants: [
                productVariant({ type: 'ean', value: '4006381333931' }),
                { ...productVariant({ type: 'sku', value: 'second-SKU' }), unitCode: 'tab' },
                productVariant({ type: 'ean', value: '9876543210123' }),
                productVariant({ type: 'ean', value: '96385074' }),
              ],
            },
          ]),
          template: productTemplate,
          tenantId,
        }),
      );
      const effects = plan.items.flatMap((item) => item.effects);
      expect(
        effects.filter(({ operation }) => operation.entrypointKey === createProductOperation.entrypointKey),
      ).toHaveLength(3);
      expect(
        effects.filter(({ operation }) => operation.entrypointKey === createVariantOperation.entrypointKey),
      ).toHaveLength(3);
      const provisions = effects.flatMap(({ intent }) =>
        Match.value(intent).pipe(
          Match.when(
            { _tag: 'CatalogProductDependentEffect', request: { _tag: 'ProvisionSourceStockItem' } },
            ({ request }) => [[request.itemKey, request.unitRef]],
          ),
          Match.orElse(() => []),
        ),
      );
      expect(provisions).toEqual([
        ['real-SKU', metre],
        ['second-SKU', sheet],
      ]);
      expect(
        plan.items
          .filter(({ itemKey }) => itemKey === 'product-1' || itemKey === 'product-2')
          .map(({ unsupportedBranches }) => unsupportedBranches),
      ).toEqual([
        [{ branchKey: 'StockProvisioningHint', kind: 'StockProvisioningHint' }],
        [{ branchKey: 'StockProvisioningHint', kind: 'StockProvisioningHint' }],
      ]);
      expect(plan.items.find(({ itemKey }) => itemKey === 'product-0')?.unsupportedBranches).toBeUndefined();
    }),
  );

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

  it.effect('keeps an early stock batch unadmitted until product provisioning is visible to the public read', () =>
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

  it.effect('rejects foreign source, backend, policy, location, tenant and unit facts rather than guessing', () =>
    Effect.gen(function* test() {
      const rows = rowsOf(row('unseen-A'));
      const [fact] = factsOf('unseen-A');
      assert.isDefined(fact);
      const current = yield* Schema.decodeUnknownEffect(SourceStockPositionResolutionResponseSchema.members[0])(
        fact.resolution,
      );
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
      ];
      for (const denied of deniedFacts) {
        expect(
          Option.isNone(yield* build(rows, yield* Schema.decodeUnknownEffect(SymmyStockPositionFactsSchema)([denied]))),
        ).toBe(true);
      }
      for (const denied of [
        row('unseen-A', 'foreign-location'),
        {
          ...row('unseen-A'),
          quantity: { amount: '1', unitRef: { ...unitRef, resourceId: '33333333-3333-4333-8333-333333333334' } },
        },
        {
          ...row('unseen-A'),
          quantity: { amount: '1', unitRef: { ...unitRef, tenantId: '22222222-2222-4222-8222-222222222222' } },
        },
      ]) {
        expect(Option.isNone(yield* build(rowsOf(denied), [fact]))).toBe(true);
      }
      const { inventoryBackendId: _removed, ...withoutBackend } = template;
      expect(Option.isNone(yield* build(rows, [fact], withoutBackend))).toBe(true);
    }),
  );

  it.effect('matches a unit of 128 rows with its facts in one pass over the facts', () =>
    Effect.gen(function* factsOnce() {
      const keys = Array.from({ length: 128 }, (_, index) => `item-${index}`);
      let read = 0;
      const facts = factsOf(...keys).map((fact, index) => ({
        get request() {
          read += 1;
          return fact.request;
        },
        resolution: Schema.decodeUnknownSync(SourceStockPositionResolutionResponseSchema)({
          ...fact.resolution,
          positionRef: inventoryRef('stock-position', `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`),
        }),
      }));
      const plan = Option.getOrThrow(yield* build(rowsOf(...keys.map((key) => row(key))), facts.toReversed()));
      // Once to keep the facts of this source, once to name the row they answer.
      expect(read).toBe(2 * keys.length);
      expect(plan.items.map(({ effects }) => effects[0]?.originalTarget?.resourceId)).toEqual(
        keys.map((_, index) => `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`),
      );
    }),
  );

  it.effect('keeps the bytes of the plan of a small batch: a plan is hashed and replayed', () =>
    Effect.gen(function* sameBytes() {
      const rows = rowsOf(row('unseen-A'), row('unseen-B'), { ...row('unseen-A'), revision: 'r2' });
      const plan = Option.getOrThrow(yield* build(rows, factsOf('unseen-B', 'unseen-A')));
      expect(yield* digest(JSON.stringify(plan))).toBe(
        '34c2738e4f15c0bbcad27c6099f14cb016bd439687b54bbce2eb838e1fd99c16',
      );
    }),
  );

  it.effect('rejects duplicate resolution answers and requires every row to resolve before admission', () =>
    Effect.gen(function* test() {
      const facts = factsOf('unseen-A');
      expect(Option.isNone(yield* build(rowsOf(row('unseen-A')), [...facts, ...facts]))).toBe(true);
      expect(Option.isNone(yield* build(rowsOf(row('unseen-A'), row('unseen-B')), facts))).toBe(true);
    }),
  );

  it.effect(
    'products schedule one replayable provisioning effect per unseen SKU using only the one source policy',
    () =>
      Effect.gen(function* test() {
        const productTemplate = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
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
            digest,
            idempotencyKey: 'products-key',
            legalEntityId: Option.getOrUndefined(Option.none<string>()),
            priceGroups: [],
            receivedAt: DateTime.makeUnsafe('2026-01-01T12:00:00.000Z'),
            route: { mappingVersion: 'v1', routeId: '66666666-6666-4666-8666-666666666666' },
            rows: yield* Schema.decodeUnknownEffect(SymmyProductRowsSchema)(
              ['unseen-A', 'unseen-B'].map((sku) => ({
                identifier: { type: 'sku', value: sku },
                name: sku,
                unsupported: [],
                variants: [productVariant({ type: 'sku', value: sku })],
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
                  Match.tag('ProvisionSourceStockItem', (stock) => JSON.stringify(stock)),
                  Match.orElse(() => {}),
                ),
              ),
              Match.orElse(() => {}),
            ),
          ),
        ).toEqual(
          ['unseen-A', 'unseen-B'].map((itemKey) =>
            JSON.stringify({ _tag: 'ProvisionSourceStockItem', itemKey, source }),
          ),
        );
        expect(provisions.every(({ dependsOn }) => dependsOn?.length === 1)).toBe(true);
        expect(provisions.every(({ originalTarget }) => originalTarget === undefined)).toBe(true);
      }),
  );
});
