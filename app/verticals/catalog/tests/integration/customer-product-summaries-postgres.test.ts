/* How far the assessment budget of one Product list summaries call reaches over several Products. */
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { Array as EffectArray, Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { readCustomerProductPage } from '../../src/api/customer-product-page.read.ts';
import { customerProductReadsForScope } from '../../src/persistence/customer-product-reads.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';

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

it.live(
  'examines the Products of one call as far as calls of five of them would',
  () =>
    Effect.gen(function* summariesReach() {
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
    }).pipe(Effect.scoped, Effect.provide(retiredSiblingTestServices)),
  240_000,
);
