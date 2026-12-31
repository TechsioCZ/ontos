/* oxlint-disable effect-native/no-native-timers -- The test measures how long real PostgreSQL transactions hold and await a row; expires: 2027-03-31. */
// How long an import of ERP products keeps the company row, one product a call and in groups: the real Action, import
// queue and module state gate on PostgreSQL, with nothing paused. Another writer asks for the row all the while.
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Array as Arr, Clock, Effect, Fiber, Layer } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpServerRequest } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { BULK_IMPORT_WAIT_MS } from '../../../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { ActiveApplicationCompositionService } from '../../../../packages/core-runtime/src/modules/active-application-composition-service.ts';
import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { SOURCE_UPSERT_GROUP_LIMIT } from '../../shared/actions/import-source-catalog.ts';
import { products, stockMovements } from '../../src/database/schema.ts';
import { whereScope } from '../../src/services/merchandise-store.ts';
import { measuredImports } from '../support/measured-import.fixture.ts';

/** Two full groups. */
const PRODUCTS = 2 * SOURCE_UPSERT_GROUP_LIMIT.products;

const erpProduct = (code: string, variants: number) => ({
  _tag: 'UpsertSourceProduct' as const,
  catalogProductId: `catalog-${code}`,
  erpCode: code,
  lifecycle: 'ACTIVE' as const,
  name: `Šroub ${code}`,
  sourceRecordId: `product:erpId:${code}`,
  variants: Arr.makeBy(variants, (index) => ({
    catalogVariantId: `variant-${code}-${String(index)}`,
    name: `M${String(index)}`,
    priceNetMinor: 10_000 + index,
    sku: `${code}-V${String(index)}`,
    stockOnHand: 7,
  })),
});

const longest = (waits: readonly number[]) => Math.max(0, ...waits);

/** What the Action's other commands ask for; an import of products uses none of it. */
const unusedServices = Layer.mergeAll(
  Layer.mock(AccessDecisionGate, {}),
  Layer.succeed(
    ActiveApplicationCompositionService,
    makeTestOperationOwner({ moduleId: 'demo.merchandise' }).applicationComposition,
  ),
  Layer.mock(GatewayPrincipalVerifierConfiguration, {}),
  Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request('http://import.test'))),
);

it.layer(Layer.mergeAll(NodeCrypto.layer, Reactivity.layer, unusedServices), { excludeTestServices: true })((suite) => {
  for (const variants of [1, SOURCE_UPSERT_GROUP_LIMIT.variants / SOURCE_UPSERT_GROUP_LIMIT.products]) {
    for (const movesPlan of [false, true]) {
      suite.effect(
        `holds the company row for products of ${String(variants)} variants, ${movesPlan ? 'its plan moved by another write' : 'on its plan'}`,
        () =>
          Effect.scoped(
            Effect.gen(function* measuredHolds() {
              const { admin, run, store, warm } = yield* measuredImports();
              expect(yield* warm([erpProduct('FIRST', 1), erpProduct('RATES', 1)], erpProduct('PROBE', 1))).toBe(true);

              /** Runs the imports while another writer takes the company row again and again. */
              const measure = Effect.fnUntraced(function* measure(
                commands: readonly Parameters<typeof run>[0][],
                concurrency: number,
              ) {
                const writerWaits: number[] = [];
                const takeRow = Effect.fnUntraced(function* takeRow(transaction: Pick<typeof admin, 'select'>) {
                  const askedAt = yield* Clock.currentTimeMillis;
                  yield* transaction
                    .select({ tenantId: tenants.tenantId })
                    .from(tenants)
                    .where(eq(tenants.tenantId, store.tenantId))
                    .for('no key update');
                  writerWaits.push((yield* Clock.currentTimeMillis) - askedAt);
                });
                const writer = yield* admin
                  .transaction(takeRow)
                  .pipe(Effect.andThen(Effect.sleep('5 millis')), Effect.forever, Effect.forkScoped);
                const startedAt = yield* Clock.currentTimeMillis;
                const calls = yield* Effect.forEach(commands, (command) => run(command, { movesPlan }), {
                  concurrency,
                });
                const wallMs = (yield* Clock.currentTimeMillis) - startedAt;
                yield* Fiber.interrupt(writer);
                return {
                  calls,
                  summary: {
                    calls: calls.length,
                    failures: calls.flatMap(({ answer }) => ('failure' in answer ? [answer.failure] : [])),
                    holdMs: calls.map(({ holdMs }) => holdMs),
                    longestHoldMs: longest(calls.map(({ holdMs }) => holdMs)),
                    longestQueueWaitMs: longest(calls.map(({ queueWaitMs }) => queueWaitMs)),
                    longestRowWaitMs: longest(calls.map(({ rowWaitMs }) => rowWaitMs)),
                    longestWriterWaitMs: longest(writerWaits),
                    planMs: calls.map(({ planMs }) => planMs),
                    wallMs,
                    writerTurns: writerWaits.length,
                  },
                };
              });

              const productsOf = (name: string) =>
                Arr.makeBy(PRODUCTS, (index) => erpProduct(`${name}-${String(index)}`, variants));
              // As the shop copy sent them before: four at once, one product each.
              const singles = yield* measure(productsOf('ONE'), 4);
              // Two groups at once, so the second one waits for the first.
              const groups = yield* measure(
                Arr.chunksOf(productsOf('GROUP'), SOURCE_UPSERT_GROUP_LIMIT.products).map((group) => ({
                  _tag: 'UpsertSourceProducts' as const,
                  products: group,
                })),
                2,
              );
              yield* Effect.logInfo('SOURCE_UPSERT_HOLD', {
                groups: groups.summary,
                movesPlan,
                products: PRODUCTS,
                singles: singles.summary,
                variants,
              });

              for (const { calls, summary } of [singles, groups]) {
                expect(summary.failures).toEqual([]);
                expect(calls.flatMap(({ answer }) => ('outcomes' in answer ? answer.outcomes : []))).toEqual(
                  Arr.replicate('CREATED', PRODUCTS),
                );
                // The whole work ran under the row exactly when another write moved the plan.
                expect(calls.map(({ directs }) => directs)).toEqual(calls.map(() => (movesPlan ? 1 : 0)));
                expect(summary.writerTurns).toBeGreaterThan(0);
                // An import or a writer that waits longer than this is given up as unavailable.
                expect(Math.max(summary.longestHoldMs, summary.longestWriterWaitMs)).toBeLessThan(BULK_IMPORT_WAIT_MS);
              }
              const [stored] = yield* admin
                .select({ count: sql<number>`count(*)::int` })
                .from(products)
                .where(whereScope(products, store));
              const [moved] = yield* admin
                .select({ count: sql<number>`count(*)::int` })
                .from(stockMovements)
                .where(whereScope(stockMovements, store));
              expect(stored?.count).toBe(3 + 2 * PRODUCTS);
              expect(moved?.count).toBe(3 + 2 * PRODUCTS * variants);
            }),
          ),
        180_000,
      );
    }
  }

  suite.effect('saves a group once for callers that send it at the same time or lost its answer', () =>
    Effect.scoped(
      Effect.gen(function* sameKey() {
        const { admin, run, store, warm } = yield* measuredImports();
        expect(yield* warm([erpProduct('FIRST', 1), erpProduct('RATES', 1)], erpProduct('PROBE', 1))).toBe(true);
        // The product in the middle names one SKU twice, which Merchandise cannot save.
        const twice = erpProduct('TWICE', 2);
        const group = {
          _tag: 'UpsertSourceProducts' as const,
          products: [
            erpProduct('A', 1),
            { ...twice, variants: twice.variants.map((variant) => ({ ...variant, sku: 'TWICE' })) },
            erpProduct('B', 1),
          ] as const,
        };
        const stored = admin
          .select({ id: products.id, updatedAt: products.updatedAt })
          .from(products)
          .where(whereScope(products, store))
          .orderBy(products.id);
        const idempotencyKey = 'one-group';
        const saved = { outcomes: ['CREATED', 'FAILED', 'CREATED'] };
        const both = yield* Effect.all([run(group, { idempotencyKey }), run(group, { idempotencyKey })], {
          concurrency: 2,
        });
        expect(both.map(({ answer }) => answer)).toEqual([saved, saved]);
        const after = yield* stored;
        expect(after).toHaveLength(5);
        expect((yield* run(group, { idempotencyKey })).answer).toEqual(saved);
        expect(yield* stored).toEqual(after);
        expect((yield* run({ ...group, products: [erpProduct('C', 1)] }, { idempotencyKey })).answer).toEqual({
          failure: 'ActionRequestHashConflict',
        });
      }),
    ),
  );
});
