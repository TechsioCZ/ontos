/*
 * The assessment that reads one row at a time reads its source twice and releases a decision only when both reads
 * named the same basis, in the same order. PostgreSQL may plan the two reads differently (statistics change under a
 * transaction whenever autovacuum analyses a table), so the order of the rows must come from the queries, never from
 * the plan: unchanged facts must not be reported as a source changed during evidence preparation.
 */
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { attributeValueSets, products } from '../../src/database/schema.ts';
import { catalogSelectionCurrentBasisForScope } from '../../src/persistence/catalog-selection-current-basis.ts';
import {
  catalogSelectionEvidenceForScope,
  catalogSelectionEvidenceFromCurrentReader,
} from '../../src/persistence/catalog-selection-evidence-service.ts';
import type { CatalogSelectionCurrentBasisReader } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * Leaves the planner one way to read a table for the rest of the transaction, in its stored order or through an
 * index, then answers the Product's Attribute value sets as the assessment's own query of them returns them so.
 */
const setsInPlan = Effect.fn('RevalidationRowOrder.setsInPlan')(function* setsInPlan(
  transaction: ScopedTransactionExecutor,
  tenantId: string,
  productId: string,
  inStoredOrder: boolean,
) {
  const [seq, index] = inStoredOrder ? ['on', 'off'] : ['off', 'on'];
  const applied = yield* transaction
    .select({
      settings: sql<string>`concat(set_config('enable_seqscan', ${seq}, true),
        set_config('enable_indexscan', ${index}, true), set_config('enable_bitmapscan', 'off', true))`,
    })
    .from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
    .pipe(Effect.orDie);
  expect(applied).toHaveLength(1);
  const sets = yield* transaction
    .select()
    .from(attributeValueSets)
    .where(and(eq(attributeValueSets.tenantId, tenantId), inArray(attributeValueSets.productId, [productId])))
    .pipe(Effect.orDie);
  return sets.map((set) => set.attributeValueSetId);
});

/**
 * The Current reader whose first read runs in the stored order and every later one through the index, recording the
 * order of the Product's Attribute value sets each read was planned to see.
 */
const replannedReader = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  { productId, tenantId }: { readonly productId: string; readonly tenantId: string },
  readOrders: (readonly string[])[],
): CatalogSelectionCurrentBasisReader => {
  const current = catalogSelectionCurrentBasisForScope(transaction, scope);
  return {
    read: Effect.fn('RevalidationRowOrder.read')(function* read(input) {
      readOrders.push(yield* setsInPlan(transaction, tenantId, productId, readOrders.length === 0));
      return yield* current.read(input);
    }),
  };
};

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'releases an unchanged basis when the revalidation read is planned differently from the first read',
    () =>
      Effect.gen(function* revalidationRowOrder() {
        const composition = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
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
        const { selected } = yield* fixture
          .prepareOwner((transaction, scope) =>
            produceCatalogSelection(
              transaction,
              scope,
              fixture.manager.principalId,
              DateTime.toDateUtc(composition.observedAt),
              undefined,
              false,
            ),
          )
          .pipe(Effect.provideContext(accessContext));
        const { resourceId: productId, tenantId } = selected.productRef;
        const indexOrder = yield* fixture
          .prepareOwner((transaction) => setsInPlan(transaction, tenantId, productId, false))
          .pipe(Effect.provideContext(accessContext));
        // Sets of several Attribute Definitions decide the basis, so their order can differ between two reads.
        expect(indexOrder.length).toBeGreaterThan(1);

        // Store the same sets again in the reverse of the index's order (by Attribute Definition), so reading the table
        // in its stored order and reading it through the index answer the same rows in different orders. No fact changes.
        const admin = Context.get(
          yield* Layer.build(
            PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
              Layer.provide(Reactivity.layer),
            ),
          ),
          PgClient.PgClient,
        );
        const own = `tenant_id = '${tenantId}' and product_id = '${productId}'`;
        yield* admin.withTransaction(
          Effect.gen(function* restoreInReverse() {
            yield* admin.unsafe(`set local session_replication_role = replica`);
            yield* admin.unsafe(
              `create temporary table stored_sets on commit drop as select * from catalog.attribute_value_sets where ${own}`,
            );
            yield* admin.unsafe(`delete from catalog.attribute_value_sets where ${own}`);
            for (const setId of indexOrder.toReversed()) {
              yield* admin.unsafe(
                `insert into catalog.attribute_value_sets select * from stored_sets where attribute_value_set_id = '${setId}'`,
              );
            }
          }),
        );

        const request = { purpose: 'PURCHASE_ACCEPTANCE' as const, selection: selected };
        const readOrders: (readonly string[])[] = [];
        const { inSets, oneRowAtATime } = yield* fixture
          .prepareOwner((transaction, scope) =>
            Effect.all({
              inSets: catalogSelectionEvidenceForScope(transaction, scope).assess(request),
              // The first read runs in the stored order, its revalidation through the index.
              oneRowAtATime: catalogSelectionEvidenceFromCurrentReader(
                replannedReader(transaction, scope, { productId, tenantId }, readOrders),
              ).assess(request),
            }),
          )
          .pipe(Effect.provideContext(accessContext));

        // The two reads did see the same rows in different orders.
        const [firstRead = [], revalidation = []] = readOrders;
        expect(readOrders).toHaveLength(2);
        expect(firstRead).toStrictEqual(indexOrder.toReversed());
        expect(revalidation).not.toStrictEqual(firstRead);
        expect(revalidation.toSorted()).toStrictEqual(firstRead.toSorted());
        expect(oneRowAtATime.sourceChanged).toBeUndefined();
        expect('status' in oneRowAtATime.evidence ? oneRowAtATime.evidence.status : oneRowAtATime.evidence.kind).toBe(
          'VALID',
        );
        // Both ways of reading name one basis in one order.
        expect('basis' in oneRowAtATime.evidence ? oneRowAtATime.evidence.basis : []).toStrictEqual(
          'basis' in inSets.evidence ? inSets.evidence.basis : [],
        );
      }),
    120_000,
  );
});
