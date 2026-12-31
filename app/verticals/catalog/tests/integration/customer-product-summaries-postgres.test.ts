/*
 * The summaries one Product list call answers over several Products at once: how far its assessment budget reaches, and
 * how its row locks meet a staff writer.
 */
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { Array as EffectArray, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { readCustomerProductPage } from '../../src/api/customer-product-page.read.ts';
import { customerProductReadsForScope } from '../../src/persistence/customer-product-reads.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/** Catalog-ready Products made by the real owner producers, and an administrator of the same isolated database. */
const catalogWith = Effect.fn('CustomerProductSummaries.catalogWith')(function* catalogWith(count: number) {
  const composition = yield* makeApplicationCompositionSnapshotFixture(['catalog'], ultramodernApiMarker.buildMarker);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: composition,
    mode: 'schema-only',
    purpose: 'stabilization-1252-retired-sibling',
  });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['catalog'],
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: composition.composition.revision,
      moduleKeys: ['commerce.catalog'],
      ownerRegistration: catalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const accessContext = yield* Layer.build(fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer)));
  const effectiveAt = DateTime.toDateUtc(composition.observedAt);
  const produced = yield* fixture
    .prepareOwner((transaction, scope) =>
      Effect.forEach(
        EffectArray.range(1, count),
        () => produceCatalogSelection(transaction, scope, fixture.manager.principalId, effectiveAt, undefined, false),
        { concurrency: 1 },
      ),
    )
    .pipe(Effect.provideContext(accessContext));
  const admin = Context.get(
    yield* Layer.build(
      PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
        Layer.provide(Reactivity.layer),
      ),
    ),
    PgClient.PgClient,
  );
  const targets = produced.map(({ selected }) => ({
    productId: CustomerProductIdSchema.make(selected.productRef.resourceId),
    variantId: selected.variantRef.resourceId,
  }));
  /** One summaries call over these Products, in a transaction of its own as each request has. */
  const summaries = (productIds: readonly [CustomerProductId, ...CustomerProductId[]]) =>
    fixture
      .prepareOwner((transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
        readCustomerProductPage(
          { request: { locale: 'en', productIds, view: 'SUMMARIES' } },
          customerProductReadsForScope(transaction, scope),
        ),
      )
      .pipe(Effect.provideContext(accessContext));
  return { admin, summaries, targets };
});

const listed = (productId: CustomerProductId) => ({
  locale: 'en',
  name: 'Observed sample',
  productId,
  translationStatus: 'PRESENT',
});

/** Returns once this many sessions of the isolated database wait for a lock, and fails after thirty seconds. */
const lockWaiters = (admin: PgClient.PgClient, count: number) =>
  admin.unsafe(`do $$ begin
    for attempt in 1..1500 loop
      perform pg_stat_clear_snapshot();
      if (select count(distinct l.pid) from pg_locks l join pg_stat_activity a on a.pid = l.pid
          where not l.granted and a.datname = current_database()) >= ${count} then
        return;
      end if;
      perform pg_sleep(0.02);
    end loop;
    raise exception 'fewer than ${count} sessions wait for a lock';
  end $$`);

const summariesReachScenario = Effect.gen(function* summariesReach() {
  const { admin, summaries, targets } = yield* catalogWith(6);
  const ready = targets.at(-1);
  assert(ready !== undefined);
  // Five Products with 41 Variants each and no Unit proof: stably not ready, and 205 assessments together.
  yield* admin.withTransaction(
    Effect.gen(function* manyUnreadyVariants() {
      yield* admin.unsafe(`set local session_replication_role = replica`);
      yield* Effect.forEach(
        targets.slice(0, -1),
        ({ productId, variantId }) =>
          Effect.gen(function* unready() {
            yield* admin.unsafe(`delete from catalog.variant_unit_divisibility where variant_id in
                  (select variant_id from catalog.product_variants where product_id = '${productId}')`);
            yield* admin.unsafe(`insert into catalog.product_variants
                  select (copy).* from (
                    select jsonb_populate_record(v, jsonb_build_object('variant_id', gen_random_uuid(),
                      'combination_key', encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'))) as copy
                    from catalog.product_variants v cross join generate_series(1, 39)
                    where v.variant_id = '${variantId}') copies`);
          }),
        { concurrency: 1 },
      );
    }),
  );
  const [head, ...tail] = targets.map(({ productId }) => productId);
  assert(head !== undefined);
  expect(yield* summaries([head, ...tail])).toEqual({
    examinedThrough: ready.productId,
    items: [listed(ready.productId)],
    view: 'SUMMARIES',
  });
});

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'examines the Products of one call as far as calls of five of them would',
    () => summariesReachScenario,
    240_000,
  );

  suite.effect(
    'lets a staff writer of a listed Variant and its Product through in either lock order',
    () =>
      Effect.gen(function* summariesBesideWriters() {
        const { admin, summaries, targets } = yield* catalogWith(2);
        const [first, second] = targets;
        assert(first !== undefined && second !== undefined);
        const lockVariant = `select 1 from catalog.product_variants where variant_id = '${second.variantId}' for update`;
        const lockProduct = `select 1 from catalog.products where product_id = '${second.productId}' for update`;
        const asked = [first.productId, second.productId] as const;
        const both = { examinedThrough: second.productId, items: asked.map(listed), view: 'SUMMARIES' };

        /**
         * Holds a call between the locks on its Products and the assessment of any of them, lets a writer take its first
         * lock and ask for its second, and then lets the call go on.
         */
        const meet = Effect.fn('CustomerProductSummaries.meet')(function* meet(statements: readonly string[]) {
          const closed = yield* Deferred.make<boolean>();
          const open = yield* Deferred.make<boolean>();
          // The call reads the Configurations after it locked its Products and before it assesses any.
          const gate = yield* admin
            .withTransaction(
              admin
                .unsafe(`lock table catalog.product_configuration_definitions in access exclusive mode`)
                .pipe(Effect.andThen(Deferred.succeed(closed, true)), Effect.andThen(Deferred.await(open))),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(closed);
          const read = yield* summaries(asked).pipe(Effect.exit, Effect.forkChild);
          yield* lockWaiters(admin, 1);
          const write = yield* admin
            .withTransaction(Effect.forEach(statements, (statement) => admin.unsafe(statement), { concurrency: 1 }))
            .pipe(Effect.exit, Effect.forkChild);
          yield* lockWaiters(admin, 2);
          yield* Deferred.succeed(open, true);
          yield* Fiber.join(gate);
          return { read: yield* Fiber.join(read), write: yield* Fiber.join(write) };
        });

        // Most writers take the Product first: they wait for the call and the call answers.
        const productFirst = yield* meet([lockProduct, lockVariant]);
        expect(Exit.isSuccess(productFirst.write)).toBe(true);
        expect(productFirst.read).toStrictEqual(Exit.succeed(both));

        // The GTIN, SKU and Unit target writers and Variant reactivation take the Variant first. The call does not wait
        // for the Variant they hold: it gives way, answering no page at all rather than one without the Product.
        const variantFirst = yield* meet([lockVariant, lockProduct]);
        expect(Exit.isSuccess(variantFirst.write)).toBe(true);
        expect(Exit.isFailure(variantFirst.read)).toBe(true);
        expect(yield* summaries(asked)).toEqual(both);
      }),
    240_000,
  );
});
