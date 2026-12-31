/* oxlint-disable effect-native/no-native-timers -- The test measures how long real PostgreSQL transactions hold and await a row; expires: 2027-03-31. */
// How long an import of ERP products keeps the company row, one product a call and in groups: the real Action, import
// queue and module state gate on PostgreSQL, with nothing paused. Another writer asks for the row all the while.
// That the import is what the writer waits for is proved apart, on an import stopped while it has the row.
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Array as Arr, Clock, Deferred, Effect, Fiber, Layer } from 'effect';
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
/**
 * Proposed before any result, for the decision to send groups at all: no group keeps the row, and no other writer waits
 * for it, longer than this. The project has no bound of its own for one hold; the longest single write seen on STABLE
 * held the row 2.2 s (`BULK_IMPORT_WAIT_MS`). Reported, not asserted: a CI machine is not the deployment.
 */
const PROPOSED_LONGEST_MS = 1000;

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

const FIRST_PRODUCTS = [erpProduct('FIRST', 1), erpProduct('RATES', 1), erpProduct('PROBE', 1)];
const VARIANTS = [1, SOURCE_UPSERT_GROUP_LIMIT.variants / SOURCE_UPSERT_GROUP_LIMIT.products];

const productsOf = (name: string, count: number, variants: number) =>
  Arr.makeBy(count, (index) => erpProduct(`${name}-${String(index)}`, variants));
const groupsOf = (sent: readonly ReturnType<typeof erpProduct>[]) =>
  Arr.chunksOf(sent, SOURCE_UPSERT_GROUP_LIMIT.products).map((group) => ({
    _tag: 'UpsertSourceProducts' as const,
    products: group,
  }));

const longest = (waits: readonly number[]) => Math.max(0, ...waits);
const total = (parts: readonly number[]) => parts.reduce((sum, part) => sum + part, 0);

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
  for (const variants of VARIANTS) {
    for (const movesPlan of [false, true]) {
      suite.effect(
        `holds the company row for products of ${String(variants)} variants, ${movesPlan ? 'its plan moved by another write' : 'on its plan'}`,
        () =>
          Effect.scoped(
            Effect.gen(function* measuredHolds() {
              const { admin, measure, store, warm } = yield* measuredImports();
              yield* warm(FIRST_PRODUCTS);

              /** Runs the imports while another writer takes the company row again and again, without a pause. */
              const measureAll = Effect.fnUntraced(function* measureAll(
                commands: readonly Parameters<typeof measure>[0][],
                concurrency: number,
              ) {
                const writerTurns: { readonly askedAt: number; readonly gotAt: number }[] = [];
                let stopping = false;
                const takeRow = Effect.fnUntraced(function* takeRow(transaction: Pick<typeof admin, 'select'>) {
                  const askedAt = yield* Clock.currentTimeMillis;
                  yield* transaction
                    .select({ tenantId: tenants.tenantId })
                    .from(tenants)
                    .where(eq(tenants.tenantId, store.tenantId))
                    .for('no key update');
                  writerTurns.push({ askedAt, gotAt: yield* Clock.currentTimeMillis });
                });
                const writer = yield* admin
                  .transaction(takeRow)
                  .pipe(Effect.repeat({ until: () => stopping }), Effect.forkScoped);
                const startedAt = yield* Clock.currentTimeMillis;
                const calls = yield* Effect.forEach(commands, (command) => measure(command, { movesPlan }), {
                  concurrency,
                });
                const wallMs = (yield* Clock.currentTimeMillis) - startedAt;
                // It ends its last turn itself, so no wait is lost, and what failed in it fails this test.
                stopping = true;
                yield* Fiber.join(writer);
                const holds = calls.map(({ holdMs }) => holdMs);
                return {
                  calls,
                  summary: {
                    calls: calls.length,
                    holdMs: holds,
                    longestAdvisoryWaitMs: longest(calls.map(({ advisoryWaitMs }) => advisoryWaitMs)),
                    longestHoldMs: longest(holds),
                    longestPlaceWaitMs: longest(calls.map(({ placeWaitMs }) => placeWaitMs)),
                    longestRowWaitMs: longest(calls.map(({ rowWaitMs }) => rowWaitMs)),
                    longestWriterWaitMs: longest(writerTurns.map(({ askedAt, gotAt }) => gotAt - askedAt)),
                    planMs: calls.map(({ planMs }) => planMs),
                    totalHoldMs: total(holds),
                    wallMs,
                    writerTurns: writerTurns.length,
                  },
                  writerTurns,
                };
              });
              // As the shop copy sent them before: four at once, one product each.
              const singles = (name: string) => measureAll(productsOf(name, PRODUCTS, variants), 4);
              // Two groups at once, so the second one waits for the first.
              const groups = (name: string) => measureAll(groupsOf(productsOf(name, PRODUCTS, variants)), 2);

              // Each kind goes first once: what runs later finds a warmer database and a larger catalog.
              const singlesFirst = yield* singles('ONE-A');
              const groupsSecond = yield* groups('GROUP-A');
              const groupsFirst = yield* groups('GROUP-B');
              const singlesSecond = yield* singles('ONE-B');
              yield* Effect.logInfo('SOURCE_UPSERT_HOLD', {
                groupsFirst: groupsFirst.summary,
                groupsSecond: groupsSecond.summary,
                movesPlan,
                products: PRODUCTS,
                proposedLongestMs: PROPOSED_LONGEST_MS,
                singlesFirst: singlesFirst.summary,
                singlesSecond: singlesSecond.summary,
                variants,
                withinProposal: [groupsFirst, groupsSecond].every(
                  ({ summary }) => Math.max(summary.longestHoldMs, summary.longestWriterWaitMs) <= PROPOSED_LONGEST_MS,
                ),
              });

              for (const { calls, summary, writerTurns } of [singlesFirst, groupsSecond, groupsFirst, singlesSecond]) {
                expect(calls.flatMap(({ outcomes }) => outcomes)).toEqual(Arr.replicate('CREATED', PRODUCTS));
                // Each had a plan. The change was worked out again under the row exactly when another write moved it.
                expect(calls.map(({ work }) => work)).toEqual(
                  calls.map(() => ({ plansConfirmed: 1, workedOutBeforeRow: 1, workedOutUnderRow: movesPlan ? 1 : 0 })),
                );
                // One place a company: the next import asked for it before this one committed, and got it after.
                const inTurn = calls.map(({ at }) => at).toSorted((left, right) => left.placeTaken - right.placeTaken);
                for (const [index, next] of inTurn.slice(1).entries()) {
                  expect(next.placeAsked).toBeLessThan(inTurn[index]?.committed ?? 0);
                  expect(next.placeTaken).toBeGreaterThanOrEqual(inTurn[index]?.placeLeft ?? Infinity);
                }
                // The other writer asked for the row during every hold.
                for (const { at } of calls) {
                  expect(writerTurns.some(({ askedAt, gotAt }) => askedAt < at.committed && gotAt > at.locked)).toBe(
                    true,
                  );
                }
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
              expect(stored?.count).toBe(FIRST_PRODUCTS.length + 4 * PRODUCTS);
              expect(moved?.count).toBe(FIRST_PRODUCTS.length + 4 * PRODUCTS * variants);
            }),
          ),
        180_000,
      );
    }
  }

  suite.effect('keeps another writer of the company waiting until it commits, one product a call and in a group', () =>
    Effect.scoped(
      Effect.gen(function* blockedWriter() {
        const { admin, run, store, warm } = yield* measuredImports();
        yield* warm(FIRST_PRODUCTS);
        const storedCount = (db: Pick<typeof admin, 'select'>) =>
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(products)
            .where(whereScope(products, store))
            .pipe(Effect.map(([row]) => row?.count));
        const isBlockedBy = (writerPid: number, importPid: number) =>
          admin
            .execute<{ readonly blocked: boolean }>(
              sql`select ${importPid}::int = any(pg_blocking_pids(${writerPid}::int)) as blocked`,
              'objects',
            )
            .pipe(Effect.map(([row]) => row?.blocked === true));

        const proveBlocked = Effect.fnUntraced(function* proveBlocked(command: Parameters<typeof run>[0]) {
          const writerPid = yield* Deferred.make<number>();
          const askForRow = Effect.fnUntraced(function* askForRow(
            transaction: Pick<typeof admin, 'execute' | 'select'>,
          ) {
            const [session] = yield* transaction.execute<{ readonly pid: number }>(
              sql`select pg_backend_pid() as pid`,
              'objects',
            );
            yield* Deferred.succeed(writerPid, session?.pid ?? 0);
            yield* transaction
              .select({ tenantId: tenants.tenantId })
              .from(tenants)
              .where(eq(tenants.tenantId, store.tenantId))
              .for('no key update');
            // What the import saved is there once the writer has the row: it got it after the commit.
            return yield* storedCount(transaction);
          });
          const scope = yield* Effect.scope;
          let blocked = false;
          let seen: Fiber.Fiber<number | undefined> | undefined;
          const whileHeld = Effect.fnUntraced(function* whileHeld(importPid: number) {
            seen = yield* admin.transaction(askForRow).pipe(Effect.orDie, Effect.forkIn(scope));
            const pid = yield* Deferred.await(writerPid);
            for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
              blocked = yield* isBlockedBy(pid, importPid);
            }
          }, Effect.orDie);
          const { answer } = yield* run(command, { whileHeld });
          return { answer, blocked, seen: seen === undefined ? undefined : yield* Fiber.join(seen) };
        });

        expect(yield* proveBlocked(erpProduct('ONE', 1))).toEqual({
          answer: { outcomes: ['CREATED'] },
          blocked: true,
          seen: FIRST_PRODUCTS.length + 1,
        });
        const [group] = groupsOf(productsOf('GROUP', SOURCE_UPSERT_GROUP_LIMIT.products, 1));
        expect(group && (yield* proveBlocked(group))).toEqual({
          answer: { outcomes: Arr.replicate('CREATED', SOURCE_UPSERT_GROUP_LIMIT.products) },
          blocked: true,
          seen: FIRST_PRODUCTS.length + 1 + SOURCE_UPSERT_GROUP_LIMIT.products,
        });
      }),
    ),
  );

  suite.effect('saves a group once for callers that send it at the same time or lost its answer', () =>
    Effect.scoped(
      Effect.gen(function* sameKey() {
        const { admin, run, store, warm } = yield* measuredImports();
        yield* warm(FIRST_PRODUCTS);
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
        const stockTaken = [['variant-A-0'], undefined, ['variant-B-0']];
        expect(both.map((each) => each.stockTaken)).toEqual([stockTaken, stockTaken]);
        const after = yield* stored;
        expect(after).toHaveLength(5);
        expect(yield* run(group, { idempotencyKey })).toMatchObject({ answer: saved, stockTaken });
        expect(yield* stored).toEqual(after);
        expect((yield* run({ ...group, products: [erpProduct('C', 1)] }, { idempotencyKey })).answer).toEqual({
          failure: 'ActionRequestHashConflict',
        });
      }),
    ),
  );
});
