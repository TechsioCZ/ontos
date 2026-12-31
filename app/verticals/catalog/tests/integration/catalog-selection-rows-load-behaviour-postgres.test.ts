/*
 * Behaviour of the set-based Catalog selection assessment that the equivalence test does not pin, each against the
 * rows it really reads: what several selections of one call lock, the one instant they are all decided at, and that
 * a caller which does not ask to fail fast waits for a Variant a staff write holds. (The fourth behaviour, one failing
 * load answering every request of the call as unavailable, is a unit test of the evidence service.)
 */
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Redacted } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';

import { catalogSelectionCurrentBasisForScope } from '../../src/persistence/catalog-selection-current-basis.ts';
import {
  catalogSelectionEvidenceForScope,
  catalogSelectionEvidenceFromCurrentReader,
} from '../../src/persistence/catalog-selection-evidence-service.ts';
import type { CatalogSelectionEvidenceServiceResult } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

type Produced = Effect.Success<ReturnType<typeof produceCatalogSelection>>;

/** An isolated Catalog database holding the given number of Catalog-ready Products, and an administrative client. */
const withReadyProducts = Effect.fn('CatalogLoadBehaviour.withReadyProducts')(function* withReadyProducts(
  count: number,
) {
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
  const produced: readonly Produced[] = yield* fixture
    .prepareOwner((transaction, scope) =>
      Effect.forEach(
        Array.from({ length: count }),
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
  const owner = <Value, Failure>(
    operation: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
    ) => Effect.Effect<Value, Failure, SecureRandom.SecureRandom>,
  ) => fixture.prepareOwner(operation).pipe(Effect.provideContext(accessContext));
  return { admin, owner, produced };
});

const requestsOf = (selections: readonly CatalogSelection[]) =>
  selections.map((selection) => ({ purpose: 'PURCHASE_ACCEPTANCE' as const, selection }));

const statusOf = ({ evidence }: CatalogSelectionEvidenceServiceResult) =>
  'status' in evidence ? evidence.status : evidence.kind;

/** The stored rows of one Product that another transaction cannot take for writing. */
const lockedRows = Effect.fn('CatalogLoadBehaviour.lockedRows')(function* lockedRows(
  admin: PgClient.PgClient,
  { productId, tenantId }: { readonly productId: string; readonly tenantId: string },
) {
  const product = `tenant_id = '${tenantId}' and product_id = '${productId}'`;
  const type = `product_type_id in (select product_type_id from catalog.product_type_assignments where ${product})`;
  const probes = {
    categoryHierarchy: `catalog.product_category_hierarchy_revisions where tenant_id = '${tenantId}'`,
    product: `catalog.products where ${product}`,
    productType: `catalog.product_types where ${type}`,
    productTypeRevision: `catalog.product_type_revisions where ${type}`,
    typeAssignment: `catalog.product_type_assignments where ${product}`,
    variants: `catalog.product_variants where ${product}`,
  };
  const locked: string[] = [];
  for (const [name, rows] of Object.entries(probes)) {
    // A transaction of its own, so a row the probe does take is released at once.
    const taken = yield* admin.withTransaction(admin.unsafe(`select 1 from ${rows} for update nowait`)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!taken) {
      locked.push(name);
    }
  }
  return locked;
});

const lockedRowsOfAll = (admin: PgClient.PgClient, selections: readonly CatalogSelection[]) =>
  Effect.all(
    selections.map(({ productRef }) =>
      lockedRows(admin, { productId: productRef.resourceId, tenantId: productRef.tenantId }),
    ),
  );

const locksOfSeveralSelectionsScenario = Effect.gen(function* locksOfSeveralSelections() {
  const { admin, owner, produced } = yield* withReadyProducts(3);
  const selections = produced.map(({ selected }) => selected);
  const allValid = selections.map(() => 'VALID');
  const locksOf = (loadedInSets: boolean) =>
    owner((transaction, scope) =>
      Effect.gen(function* assessAll() {
        const evidence = loadedInSets
          ? catalogSelectionEvidenceForScope(transaction, scope)
          : catalogSelectionEvidenceFromCurrentReader(catalogSelectionCurrentBasisForScope(transaction, scope));
        const answers = yield* evidence.assessMany(requestsOf(selections));
        expect(answers.map(statusOf)).toStrictEqual(allValid);
        return yield* lockedRowsOfAll(admin, selections);
      }),
    );
  // Several selections load their rows and take their locks together, in identity order; the rows locked for
  // every Product are the same as when the one-row-at-a-time assessment reaches them one selection after another.
  const oneAfterAnother = yield* locksOf(false);
  expect(oneAfterAnother.every((locked) => locked.includes('product'))).toBe(true);
  expect(yield* locksOf(true)).toStrictEqual(oneAfterAnother);
});

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'locks for several selections of one call what each of them locks when assessed alone',
    () => locksOfSeveralSelectionsScenario,
    240_000,
  );

  suite.effect(
    'decides every selection of one call at the one instant its rows were loaded',
    () =>
      Effect.gen(function* oneInstantPerLoad() {
        const { admin, owner, produced } = yield* withReadyProducts(3);
        const notYetEffective = produced[2] ?? (yield* Effect.die('The fixture needs three Products'));
        // The third Product's Type only takes effect later: it is decided at the same instant, and not VALID.
        const { productRef } = notYetEffective.selected;
        // Triggers are off, so the stored revision changes as no owner command would change it.
        yield* admin.withTransaction(
          Effect.gen(function* postponeTypeRevision() {
            yield* admin.unsafe(`set local session_replication_role = replica`);
            yield* admin.unsafe(
              `update catalog.product_type_revisions set effective_at = now() + interval '1 year'
             where product_type_id in (select product_type_id from catalog.product_type_assignments
                                        where tenant_id = '${productRef.tenantId}' and product_id = '${productRef.resourceId}')`,
            );
          }),
        );
        const before = yield* DateTime.now;
        const answers = yield* owner((transaction, scope) =>
          catalogSelectionEvidenceForScope(transaction, scope).assessMany(
            requestsOf(produced.map(({ selected }) => selected)),
          ),
        );
        const after = yield* DateTime.now;
        expect(answers.map(statusOf)).toStrictEqual(['VALID', 'VALID', 'INDETERMINATE']);
        const instants = answers.map(({ evidence }) => ('assessedAt' in evidence ? evidence.assessedAt : undefined));
        expect(new Set(instants).size).toBe(1);
        const decidedAt = Date.parse(instants[0] ?? 'invalid');
        expect(decidedAt).toBeGreaterThanOrEqual(DateTime.toDateUtc(before).getTime());
        expect(decidedAt).toBeLessThanOrEqual(DateTime.toDateUtc(after).getTime());
      }),
    240_000,
  );

  suite.effect(
    'waits for a Variant that a staff write holds unless the caller asks to fail fast',
    () =>
      Effect.gen(function* waitsForHeldVariant() {
        const { admin, owner, produced } = yield* withReadyProducts(1);
        const selected = produced[0]?.selected ?? (yield* Effect.die('The fixture needs one Product'));
        const held = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const staffWrite = yield* Effect.forkScoped(
          admin.withTransaction(
            Effect.gen(function* holdVariant() {
              yield* admin.unsafe(
                `select 1 from catalog.product_variants where variant_id = '${selected.variantRef.resourceId}' for update`,
              );
              yield* Deferred.succeed(held, true);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(held);
        const assessment = yield* Effect.forkScoped(
          owner((transaction, scope) =>
            catalogSelectionEvidenceForScope(transaction, scope).assessMany(requestsOf([selected])),
          ),
        );
        yield* Effect.sleep('2 seconds');
        // Neither answered nor failed: it waits, as every Catalog caller other than the customer reads does.
        expect(assessment.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(staffWrite);
        expect((yield* Fiber.join(assessment)).map(statusOf)).toStrictEqual(['VALID']);
      }),
    240_000,
  );
});
