import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  packageDefinitions,
  packageContentRevisions,
  packageUnitDivisibility,
  productUnitRuleRevisions,
  productUnits,
  productVariants,
  products,
  variantUnitDivisibility,
} from '../../src/database/schema.ts';
import { loadVariantQuantityRows } from '../../src/persistence/catalog-selection-rows-load.ts';
import { catalogQuantityPreparationForScope } from '../../src/persistence/catalog-quantity-preparation.ts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const unitId = '44444444-4444-4444-8444-444444444444';
const packageId = '55555555-5555-4555-8555-555555555555';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:catalog-quantity-test:run:1',
    authMethod: 'system',
    principalId: '66666666-6666-4666-8666-666666666666',
    tenantId,
  }),
  correlationId: 'catalog-quantity-test',
};
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog',
    resourceId: variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  },
});

const optionRef = {
  moduleId: 'commerce.catalog',
  resourceId: packageId,
  resourceType: 'commerce.catalog.package-definition',
  tenantId,
};
const packageSelection = (revision: number) =>
  Schema.decodeUnknownSync(CatalogSelectionSchema)({
    ...selection,
    packageOption: { contentRevision: { resourceRef: optionRef, revision }, optionRef },
  });

const rows = new Map<unknown, unknown>([
  [products, { currentRevision: 2, lifecycleState: 'ACTIVE', productId }],
  [productVariants, { currentRevision: 3, lifecycleState: 'ACTIVE', productId, variantId }],
  [
    packageDefinitions,
    {
      currentRevision: 4,
      lifecycleState: 'ACTIVE',
      optionState: 'ACTIVE',
      packageDefinitionId: packageId,
      productId,
      variantId,
    },
  ],
  [variantUnitDivisibility, { currentRevision: 5, divisible: true, unitId, variantId }],
  [packageUnitDivisibility, { currentRevision: 6, divisible: false, packageDefinitionId: packageId, unitId }],
  [productUnits, { currentRuleRevision: 7, lifecycleState: 'ACTIVE', unitId }],
  [productUnitRuleRevisions, { revision: 7, rounding: 'UP', step: '0.01', unitId }],
  [
    packageContentRevisions,
    [1, 2, 3, 4].map((revision) => ({ effectiveAt: new Date(`196${revision}-01-01T00:00:00Z`), revision })),
  ],
]);
type ReadTable =
  | typeof products
  | typeof productVariants
  | typeof packageDefinitions
  | typeof variantUnitDivisibility
  | typeof packageUnitDivisibility
  | typeof productUnits
  | typeof productUnitRuleRevisions
  | typeof packageContentRevisions;
const queryResult = (table: ReadTable, overrides: Map<unknown, unknown>) => {
  const row = overrides.has(table) ? overrides.get(table) : rows.get(table);
  if (row === null) {
    return Effect.succeed([]);
  }
  return Effect.succeed(Array.isArray(row) ? row : [row]);
};
const makeLimit = (table: ReadTable, overrides: Map<unknown, unknown>) => () => queryResult(table, overrides);
const makeWhere = (table: ReadTable, overrides: Map<unknown, unknown>) => () =>
  table === packageContentRevisions ? queryResult(table, overrides) : { limit: makeLimit(table, overrides) };
const makeFrom = (overrides: Map<unknown, unknown>) => (table: ReadTable) => ({
  where: makeWhere(table, overrides),
});
const transactionFor = (overrides = new Map<unknown, unknown>()) => ({
  select: () => ({ from: makeFrom(overrides) }),
});

describe('Catalog quantity preparation', () => {
  it.effect('normalizes exactly and retains current source revisions', () =>
    Effect.gen(function* normalizesExactly() {
      // @ts-expect-error The mock provides only the read chains exercised here.
      const result = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2.537',
        phase: 'PREPARE',
        selection,
      });
      expect(result.status).toBe('PREPARED');
      if (result.status === 'PREPARED') {
        expect(result.quantity).toMatchObject({
          changed: true,
          notice: 'ROUNDED',
          requested: '2.537',
          resulting: '2.54',
          unitRuleRevision: 7,
        });
        expect(result.sources).toMatchObject({
          product: { revision: 2 },
          targetDivisibilityRevision: 5,
          variant: { revision: 3 },
        });
      }
    }),
  );

  it.effect('reads a fresh joined Variant basis for each observation, never borrowing an older Unit rule', () =>
    Effect.gen(function* joinedQuantity() {
      let statements = 0;
      const observe = (revision: number, missing: boolean) => {
        const joined = {
          configuration: null,
          product: { currentRevision: 2, lifecycleState: 'ACTIVE', productId, tenantId },
          rule: missing ? null : { revision, rounding: 'UP', step: '0.01', tenantId, unitId },
          target: { currentRevision: 5, divisible: true, tenantId, unitId, variantId },
          unit: { currentRuleRevision: revision, lifecycleState: 'ACTIVE', tenantId, unitId },
          variant: { currentRevision: 3, lifecycleState: 'ACTIVE', productId, tenantId, variantId },
        };
        const query = {
          leftJoin: () => query,
          where: () =>
            Effect.sync(() => {
              statements += 1;
              return [joined];
            }),
        };
        const transaction = { select: () => ({ from: () => query }) };
        // @ts-expect-error The fixture supports just the joined quantity observation.
        return loadVariantQuantityRows(transaction, tenantId, [selection]).pipe(
          Effect.flatMap((loaded) =>
            // @ts-expect-error A second query in one observation must fail this fixture.
            catalogQuantityPreparationForScope(transaction, scope, loaded).prepare({
              amount: '2',
              phase: 'PREPARE',
              selection,
            }),
          ),
        );
      };
      expect(yield* observe(7, false)).toMatchObject({ sources: { unitRuleRevision: 7 }, status: 'PREPARED' });
      expect(yield* observe(8, false)).toMatchObject({ sources: { unitRuleRevision: 8 }, status: 'PREPARED' });
      expect(yield* observe(8, true)).toMatchObject({ status: 'INDETERMINATE' });
      expect(statements).toBe(3);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a fractional package count before rounding', () =>
    Effect.gen(function* rejectsFractionalPackage() {
      // @ts-expect-error The mock provides only the read chains exercised here.
      const result = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '0.5',
        phase: 'PREPARE',
        selection: packageSelection(4),
      });
      expect(result.status).toBe('INVALID');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('switches content exactly at the scheduled instant without moving the definition pin', () =>
    Effect.gen(function* scheduledContent() {
      const boundary = Date.parse('2026-10-01T00:00:00Z');
      const prepare = (revision: number, history: number[]) => {
        const content = history.map((number) => ({ effectiveAt: new Date(boundary + number - 5), revision: number }));
        const transaction = transactionFor(new Map([[packageContentRevisions, content]]));
        // @ts-expect-error The mock provides only the read chains exercised here.
        return catalogQuantityPreparationForScope(transaction, scope).prepare({
          amount: '2',
          phase: 'PREPARE',
          selection: packageSelection(revision),
        });
      };
      const scheduled = [1, 2, 3, 4, 5];
      yield* TestClock.setTime(boundary - 1);
      expect(yield* prepare(4, scheduled)).toMatchObject({
        sources: { packageDefinition: { revision: 4 } },
        status: 'PREPARED',
      });
      expect((yield* prepare(5, scheduled)).status).toBe('STALE');
      expect((yield* prepare(4, [1, 2, 4, 5])).status).toBe('INDETERMINATE');
      expect((yield* prepare(4, [...scheduled, 6])).status).toBe('INDETERMINATE');
      yield* TestClock.setTime(boundary - 2);
      expect((yield* prepare(3, scheduled)).status).toBe('INDETERMINATE');
      yield* TestClock.setTime(boundary);
      expect((yield* prepare(4, scheduled)).status).toBe('STALE');
      expect(yield* prepare(5, scheduled)).toMatchObject({
        sources: { packageDefinition: { revision: 5 } },
        status: 'PREPARED',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not prepare a scheduled future Package Content revision', () =>
    Effect.gen(function* rejectsFuturePackageContent() {
      const overrides = new Map<unknown, unknown>([
        [
          packageContentRevisions,
          [1, 2, 3, 4].map((revision) => ({
            effectiveAt: new Date(revision === 4 ? '2099-01-01T00:00:00Z' : `196${revision}-01-01T00:00:00Z`),
            revision,
          })),
        ],
      ]);
      // @ts-expect-error The mock provides only the read chains exercised here.
      const result = yield* catalogQuantityPreparationForScope(transactionFor(overrides), scope).prepare({
        amount: '2',
        phase: 'PREPARE',
        selection: packageSelection(4),
      });
      expect(result.status).toBe('STALE');
      // A definition already pointing at a future revision must not publish that revision for the current purchase.
      // @ts-expect-error The mock provides only the read chains exercised here.
      const service = catalogQuantityPreparationForScope(transactionFor(overrides), scope);
      const purchase = { amount: '2', selection: packageSelection(3) };
      const current = yield* service.prepare({ ...purchase, phase: 'PREPARE' });
      if (current.status !== 'PREPARED') {
        expect.unreachable('Expected current content while revision 4 is scheduled');
      }
      expect(current.sources.packageDefinition?.revision).toBe(3);
      for (const [packageDefinitionRevision, status] of [
        [3, 'PREPARED'],
        [4, 'STALE'],
      ] as const) {
        const replay = yield* service.prepare({
          ...purchase,
          expected: {
            packageDefinitionRevision,
            productRevision: 2,
            quantity: current.quantity,
            selection: purchase.selection,
            targetDivisibilityRevision: 6,
            unitRuleRevision: 7,
            variantRevision: 3,
          },
          phase: 'APPROVED',
        });
        expect(replay.status).toBe(status);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('returns stale when a candidate pins an older Unit rule', () =>
    Effect.gen(function* detectsStaleRule() {
      // @ts-expect-error The mock provides only the read chains exercised here.
      const prepared = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2.53',
        phase: 'PREPARE',
        selection,
      });
      expect(prepared.status).toBe('PREPARED');
      if (prepared.status !== 'PREPARED') {
        return;
      }
      // @ts-expect-error The mock provides only the read chains exercised here.
      const result = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2.53',
        expected: {
          productRevision: 2,
          quantity: prepared.quantity,
          selection: prepared.selection,
          targetDivisibilityRevision: 5,
          unitRuleRevision: 6,
          variantRevision: 3,
        },
        phase: 'APPROVED',
        selection,
      });
      expect(result.status).toBe('STALE');
    }),
  );

  it.effect('pins requested and resulting Quantity through approval and commitment', () =>
    Effect.gen(function* pinsCandidateAmount() {
      // @ts-expect-error The mock provides only the read chains exercised here.
      const prepared = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2.537',
        phase: 'PREPARE',
        selection,
      });
      expect(prepared.status).toBe('PREPARED');
      if (prepared.status !== 'PREPARED') {
        return;
      }
      const expected = {
        productRevision: prepared.sources.product.revision,
        quantity: prepared.quantity,
        selection: prepared.selection,
        targetDivisibilityRevision: prepared.sources.targetDivisibilityRevision,
        unitRuleRevision: prepared.sources.unitRuleRevision,
        variantRevision: prepared.sources.variant.revision,
      };
      for (const phase of ['APPROVED', 'COMMITTING'] as const) {
        // @ts-expect-error The mock provides only the read chains exercised here.
        const unchanged = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
          amount: '2.537',
          expected,
          phase,
          selection,
        });
        expect(unchanged.status).toBe('PREPARED');
        // @ts-expect-error The mock provides only the read chains exercised here.
        const sameResultWithChangedRequest = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare(
          {
            amount: '2.54',
            expected,
            phase,
            selection,
          },
        );
        expect(sameResultWithChangedRequest.status).toBe('STALE');
        // @ts-expect-error The mock provides only the read chains exercised here.
        const changed = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
          amount: '2.55',
          expected,
          phase,
          selection,
        });
        expect(changed.status).toBe('STALE');
      }
    }),
  );

  it.effect('rejects a changed selection even when the quantity sources still match', () =>
    Effect.gen(function* pinsCandidateSelection() {
      // @ts-expect-error The mock provides only the read chains exercised here.
      const prepared = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2',
        phase: 'PREPARE',
        selection,
      });
      expect(prepared.status).toBe('PREPARED');
      if (prepared.status !== 'PREPARED') {
        return;
      }
      const changedSelection = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
        ...selection,
        setComposition: {
          resourceRef: {
            moduleId: 'commerce.catalog',
            resourceId: '77777777-7777-4777-8777-777777777777',
            resourceType: 'commerce.catalog.set-composition',
            tenantId,
          },
          revision: 1,
        },
      });
      // @ts-expect-error The mock provides only the read chains exercised here.
      const result = yield* catalogQuantityPreparationForScope(transactionFor(), scope).prepare({
        amount: '2',
        expected: {
          productRevision: prepared.sources.product.revision,
          quantity: prepared.quantity,
          selection: prepared.selection,
          targetDivisibilityRevision: prepared.sources.targetDivisibilityRevision,
          unitRuleRevision: prepared.sources.unitRuleRevision,
          variantRevision: prepared.sources.variant.revision,
        },
        phase: 'APPROVED',
        selection: changedSelection,
      });
      expect(result.status).toBe('STALE');
    }),
  );
});
