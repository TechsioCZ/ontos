import { PgClient } from '@effect/sql-pg';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { ActionRuntime, ReadRuntime, ReadPermissionDenied, findPostgresFailure } from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { CatalogProductInventoryRequestSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { grantSharedRuntimeRole, legacySharedEntries } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { correctProductAction } from '../../src/actions/correct-product.action.ts';
import { retireProductAction } from '../../src/actions/retire-product.action.ts';
import { catalogProductInventoryRead } from '../../src/api/catalog-product-inventory.read.ts';
import { catalogRelations } from '../../src/database/schema.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const uuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const purpose = 'implementation-1692-catalog-product-inventory';

const makeNative = Effect.fn('ProductInventoryNative.make')(function* makeNative() {
  const composition = yield* makeApplicationCompositionSnapshotFixture(['catalog'], ultramodernApiMarker.buildMarker);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({ mode: 'empty', purpose });
  yield* isolated.migrateCoreSchema();
  const reactivity = yield* Reactivity.make;
  const connect = (url: string) =>
    PgClient.make({ maxConnections: 1, url: Redacted.make(url) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
  const admin = yield* connect(isolated.connections.admin.connectionString);
  const database = yield* makeWithDefaults({ relations: catalogRelations }).pipe(
    Effect.provideService(PgClient.PgClient, admin),
  );
  // Apply the actual Catalog migration history and actual checked-in runtime grant manifest.
  yield* migrate(database, {
    migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
    migrationsSchema: 'drizzle',
    migrationsTable: '__drizzle_migrations_catalog',
  });
  for (const entry of legacySharedEntries) {
    yield* grantSharedRuntimeRole(admin, entry);
  }
  yield* isolated.publishInitialComposition(composition);
  const makeActorFixture = () =>
    Effect.acquireRelease(
      makeLiveOperationFixture({
        access: 'allowed',
        actionKeys: [
          createProductAction.descriptor.actionKey,
          correctProductAction.descriptor.actionKey,
          retireProductAction.descriptor.actionKey,
        ],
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
  const fixture = yield* makeActorFixture();
  const denied = createCatalogDeniedAccess();
  const accessContext = yield* Layer.build(fixture.layer.pipe(Layer.provide(denied.layer)));
  const read = (input: typeof CatalogProductInventoryRequestSchema.Encoded) =>
    ReadRuntime.pipe(
      Effect.flatMap((runtime) =>
        runtime.runRead({
          input,
          principal: fixture.manager,
          registration: catalogProductInventoryRead,
          transport: { correlationId: 'native-product-inventory-page' },
        }),
      ),
    ).pipe(Effect.provideContext(accessContext));
  const create = (imported: boolean) =>
    Effect.gen(function* createProduct() {
      const transport = { correlationId: yield* uuid, idempotencyKey: yield* uuid };
      return yield* ActionRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime
            .runAction({
              payload: imported
                ? {
                    name: 'Imported inventory identity',
                    sourceCorrelation: {
                      issuerId: 'inventory-native-source',
                      mappingRevision: 'inventory-v1',
                      recordId: 'native-import',
                      recordNamespace: 'catalog-product',
                      routeScope: 'inventory-native',
                      sourceOccurrenceId: 'native-inventory-occurrence',
                    },
                  }
                : { name: 'Manual identity without source correlation' },
              principal: fixture.manager,
              registration: createProductAction,
              transport,
            })
            .pipe(withUnrecordedStaffWrites),
        ),
      ).pipe(Effect.provideContext(accessContext));
    });
  return {
    accessContext,
    admin,
    adminUrl: isolated.connections.admin.connectionString,
    connect,
    create,
    denied,
    fixture,
    makeActorFixture,
    read,
  };
});

it.layer(services, { excludeTestServices: true })((suite) => {
  suite.effect(
    'enumerates real manual/imported owner identities with honest interval scope and fresh Core admission',
    () =>
      Effect.gen(function* inventoryAcceptance() {
        const native = yield* makeNative();
        const empty = yield* native.read({ kind: 'root', limit: 1 });
        expect(empty.kind).toBe('page');
        if (empty.kind !== 'page') {
          return yield* Effect.die('Expected empty inventory');
        }
        expect(empty.basis.epoch).toBe('0');
        expect(empty.items).toEqual([]);
        expect(empty.interval).toEqual({ kind: 'root' });
        const manual = yield* native.create(false);
        const imported = yield* native.create(true);
        const retired = yield* native.create(false);
        const retirementTransport = { correlationId: yield* uuid, idempotencyKey: yield* uuid };
        yield* ActionRuntime.pipe(
          Effect.flatMap((runtime) =>
            runtime
              .runAction({
                payload: {
                  expectedRevision: retired.product.revision,
                  productRef: retired.product.productRef,
                  reason: 'Native inventory retirement',
                },
                principal: native.fixture.manager,
                registration: retireProductAction,
                transport: retirementTransport,
              })
              .pipe(withUnrecordedStaffWrites),
          ),
        ).pipe(Effect.provideContext(native.accessContext));
        // Owner test setup of one ACTIVE row exercises inventory classification, not Product readiness.
        // Actual manual/imported Product creation and retirement above use the native owner Actions.
        yield* native.admin.unsafe(
          'update catalog.products set lifecycle_state=$1 where tenant_id=$2 and product_id=$3',
          ['ACTIVE', native.fixture.tenantId, imported.product.productRef.resourceId],
        );
        const all = yield* native.read({ kind: 'root', limit: 100 });
        if (all.kind !== 'page') {
          return yield* Effect.die('Expected populated root');
        }
        expect(all.items.map((row) => row.productRef.resourceId).toSorted()).toEqual(
          [manual, imported, retired].map((row) => row.product.productRef.resourceId).toSorted(),
        );
        expect(all.items.map((row) => row.lifecycle).toSorted()).toEqual(['ACTIVE', 'DRAFT', 'RETIRED']);
        expect(all.coverage).toBe('identity_lifecycle_interval');
        expect(all.basis.revisionSemantics).toBe('observed_in_page_snapshot');
        const first = yield* native.read({ kind: 'root', limit: 1 });
        if (first.kind !== 'page' || first.position.kind !== 'more') {
          return yield* Effect.die('Expected lookahead');
        }
        const second = yield* native.read({ cursor: first.position.cursor, kind: 'after', limit: 100 });
        if (second.kind !== 'page') {
          return yield* Effect.die('Expected unchanged suffix');
        }
        expect([...first.items, ...second.items].map((row) => row.productRef)).toEqual(
          all.items.map((row) => row.productRef),
        );
        expect(first.position.cursor.afterProductId).toBe(first.items[0]?.productRef.resourceId);

        const forgedSuffix = {
          cursor: { afterProductId: 'ffffffff-ffff-4fff-bfff-ffffffffffff', basis: all.basis },
          kind: 'after',
          limit: 100,
        } satisfies typeof CatalogProductInventoryRequestSchema.Encoded;
        const exhausted = yield* native.read(forgedSuffix);
        if (exhausted.kind !== 'page') {
          return yield* Effect.die('Expected arbitrary suffix observation');
        }
        expect(exhausted.items).toEqual([]);
        expect(exhausted.position.kind).toBe('suffix_exhausted');
        expect(exhausted.interval.kind).toBe('after');
        expect(exhausted).not.toHaveProperty('complete');
        const correctionTransport = { correlationId: yield* uuid, idempotencyKey: yield* uuid };
        const corrected = yield* ActionRuntime.pipe(
          Effect.flatMap((runtime) =>
            runtime
              .runAction({
                payload: {
                  classification: {
                    affectsOpenSelection: false,
                    evidenceRefs: ['native-inventory:cosmetic-correction'],
                    kind: 'COSMETIC_CORRECTION',
                    productRef: manual.product.productRef,
                    reason: 'Correct spelling without changing identity',
                  },
                  expectedRevision: manual.product.revision,
                  name: 'Corrected manual name',
                  productRef: manual.product.productRef,
                  reason: 'Correct spelling without changing identity',
                },
                principal: native.fixture.manager,
                registration: correctProductAction,
                transport: correctionTransport,
              })
              .pipe(withUnrecordedStaffWrites),
          ),
        ).pipe(Effect.provideContext(native.accessContext));
        yield* native.admin.unsafe('update catalog.products set lifecycle_state=lifecycle_state where product_id=$1', [
          manual.product.productRef.resourceId,
        ]);
        yield* native.admin.unsafe(
          'update catalog.product_variants set updated_at=clock_timestamp() where product_id=$1',
          [manual.product.productRef.resourceId],
        );
        expect((yield* native.read(forgedSuffix)).kind).toBe('page');
        const observedCorrection = yield* native.read({ kind: 'root', limit: 100 });
        expect(observedCorrection.basis.epoch).toBe(all.basis.epoch);
        if (observedCorrection.kind === 'page') {
          expect(
            observedCorrection.items.find((row) => row.productRef.resourceId === manual.product.productRef.resourceId)
              ?.currentRevision,
          ).toBe(corrected.product.revision);
        }
        const otherActor = yield* native.makeActorFixture();
        const otherTransport = { correlationId: yield* uuid, idempotencyKey: yield* uuid };
        const otherProduct = yield* ActionRuntime.pipe(
          Effect.flatMap((runtime) =>
            runtime
              .runAction({
                payload: { name: 'Other Tenant Product' },
                principal: otherActor.manager,
                registration: createProductAction,
                transport: otherTransport,
              })
              .pipe(withUnrecordedStaffWrites),
          ),
        ).pipe(Effect.provideContext(yield* Layer.build(otherActor.layer.pipe(Layer.provide(native.denied.layer)))));
        expect(otherProduct.product.productRef.tenantId).not.toBe(native.fixture.tenantId);
        const afterOtherTenant = yield* native.read({ kind: 'root', limit: 100 });
        expect(afterOtherTenant.basis.epoch).toBe(observedCorrection.basis.epoch);
        if (afterOtherTenant.kind === 'page') {
          expect(
            afterOtherTenant.items.some(
              (row) => row.productRef.resourceId === otherProduct.product.productRef.resourceId,
            ),
          ).toBe(false);
        }
        const secondRetirementTransport = { correlationId: yield* uuid, idempotencyKey: yield* uuid };
        yield* ActionRuntime.pipe(
          Effect.flatMap((runtime) =>
            runtime
              .runAction({
                payload: {
                  expectedRevision: corrected.product.revision,
                  productRef: manual.product.productRef,
                  reason: 'Retire already emitted identity',
                },
                principal: native.fixture.manager,
                registration: retireProductAction,
                transport: secondRetirementTransport,
              })
              .pipe(withUnrecordedStaffWrites),
          ),
        ).pipe(Effect.provideContext(native.accessContext));
        expect((yield* native.read(forgedSuffix)).kind).toBe('restart');
        const beforeCreation = yield* native.read({ kind: 'root', limit: 100 });
        yield* native.create(false);
        expect(
          (yield* native.read({
            ...forgedSuffix,
            cursor: { ...forgedSuffix.cursor, basis: beforeCreation.basis },
          })).kind,
        ).toBe('restart');
        // The earlier exhausted page keeps its actual old basis; a later commit never rewrites it.
        const newer = yield* native.read({ kind: 'root', limit: 100 });
        expect(newer.basis.epoch).not.toBe(exhausted.basis.epoch);
        const foreign = {
          ...forgedSuffix,
          cursor: { ...forgedSuffix.cursor, basis: { ...newer.basis, tenantId: yield* uuid } },
        };
        expect(Schema.is(ReadPermissionDenied)(yield* native.read(foreign).pipe(Effect.flip))).toBe(true);
        native.denied.deny(native.fixture.manager.principalId, 'commerce.catalog.catalog-product-inventory.read');
        expect(
          Schema.is(ReadPermissionDenied)(
            yield* native.read({ cursor: first.position.cursor, kind: 'after', limit: 1 }).pipe(Effect.flip),
          ),
        ).toBe(true);
        native.denied.allow(native.fixture.manager.principalId, 'commerce.catalog.catalog-product-inventory.read');
        const privileges = yield* native.admin.unsafe<{ allowed: boolean }>(
          `select has_table_privilege('ontos_runtime','catalog.product_inventory_epochs','SELECT')
        and not has_table_privilege('ontos_runtime','catalog.product_inventory_epochs','INSERT,UPDATE,DELETE,TRUNCATE')
        and not has_table_privilege('ontos_runtime','catalog.products','TRUNCATE') as allowed`,
        );
        expect(privileges[0]?.allowed).toBe(true);
        for (const statement of [
          'delete from catalog.products where product_id=$1',
          'update catalog.products set product_id=gen_random_uuid() where product_id=$1',
          'update catalog.products set tenant_id=gen_random_uuid() where product_id=$1',
        ]) {
          const failure = yield* native.admin
            .unsafe(statement, [manual.product.productRef.resourceId])
            .pipe(Effect.flip);
          expect(Option.getOrNull(findPostgresFailure(failure))?.code).toBe('55000');
        }
        return null;
      }),
  );

  suite.effect(
    'couples population/lifecycle epochs to settlement and observes independent-session blocking without sleeps',
    () =>
      Effect.gen(function* commitOrdering() {
        const native = yield* makeNative();
        const a = yield* native.create(false);
        const b = yield* native.create(false);
        const baseline = yield* native.read({ kind: 'root', limit: 100 });
        const connection = yield* native.connect(native.adminUrl);
        const left = yield* native.connect(native.adminUrl);
        const right = yield* native.connect(native.adminUrl);
        const [leftPid] = yield* left.unsafe<{ pid: number }>('select pg_backend_pid() as pid');
        const [rightPid] = yield* right.unsafe<{ pid: number }>('select pg_backend_pid() as pid');
        if (leftPid === undefined || rightPid === undefined) {
          return yield* Effect.die('Expected independent native PostgreSQL sessions');
        }
        const locked = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();
        const firstWriter = yield* left
          .withTransaction(
            Effect.gen(function* firstCommit() {
              yield* left.unsafe('update catalog.products set lifecycle_state=$1 where product_id=$2', [
                'ACTIVE',
                a.product.productRef.resourceId,
              ]);
              yield* left.unsafe('set constraints catalog.catalog_products_inventory_lifecycle immediate');
              yield* Deferred.succeed(locked, true);
              yield* Deferred.await(release);
              return yield* left.unsafe<{ epoch: string }>(
                'select epoch::text from catalog.product_inventory_epochs where tenant_id=$1',
                [native.fixture.tenantId],
              );
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(locked);
        const secondWriter = yield* right
          .withTransaction(
            Effect.gen(function* secondCommit() {
              yield* right.unsafe('update catalog.products set lifecycle_state=$1 where product_id=$2', [
                'ACTIVE',
                b.product.productRef.resourceId,
              ]);
              yield* right.unsafe('set constraints catalog.catalog_products_inventory_lifecycle immediate');
              return yield* right.unsafe<{ epoch: string }>(
                'select epoch::text from catalog.product_inventory_epochs where tenant_id=$1',
                [native.fixture.tenantId],
              );
            }),
          )
          .pipe(Effect.forkScoped);
        let observedBlocking = false;
        for (let attempt = 0; attempt < 1000 && !observedBlocking; attempt += 1) {
          const [observed] = yield* connection.unsafe<{ blocked: boolean }>(
            'select $1::integer=any(pg_blocking_pids($2::integer)) as blocked',
            [leftPid.pid, rightPid.pid],
          );
          observedBlocking = observed?.blocked === true;
        }
        expect(observedBlocking).toBe(true);
        const duringWrites = yield* native.read({ kind: 'root', limit: 100 });
        expect(duringWrites.basis.epoch).toBe(baseline.basis.epoch);
        if (duringWrites.kind === 'page') {
          expect(duringWrites.items.map((row) => row.lifecycle)).toEqual(['DRAFT', 'DRAFT']);
        }
        yield* Deferred.succeed(release, true);
        const [leftEpoch] = yield* Fiber.join(firstWriter);
        const [rightEpoch] = yield* Fiber.join(secondWriter);
        expect(leftEpoch?.epoch).toBe((BigInt(baseline.basis.epoch) + 1n).toString());
        expect(rightEpoch?.epoch).toBe((BigInt(baseline.basis.epoch) + 2n).toString());
        const settled = yield* native.read({ kind: 'root', limit: 100 });
        expect(BigInt(settled.basis.epoch)).toBe(BigInt(baseline.basis.epoch) + 2n);
        if (settled.kind === 'page') {
          expect(settled.items.map((row) => row.lifecycle)).toEqual(['ACTIVE', 'ACTIVE']);
        }
        expect(duringWrites.basis.epoch).toBe(baseline.basis.epoch);
        const stored = yield* native.admin.unsafe<{ epoch: string }>(
          'select epoch::text from catalog.product_inventory_epochs where tenant_id=$1',
          [native.fixture.tenantId],
        );
        expect(stored[0]?.epoch).toBe(settled.basis.epoch);
        const rolledBack = yield* Effect.exit(
          left.withTransaction(
            left
              .unsafe('update catalog.products set lifecycle_state=$1 where product_id=$2', [
                'DRAFT',
                a.product.productRef.resourceId,
              ])
              .pipe(
                Effect.andThen(left.unsafe('set constraints catalog.catalog_products_inventory_lifecycle immediate')),
                Effect.andThen(Effect.fail('rollback')),
              ),
          ),
        );
        expect(Exit.isFailure(rolledBack)).toBe(true);
        expect((yield* native.read({ kind: 'root', limit: 100 })).basis.epoch).toBe(settled.basis.epoch);
        return null;
      }),
  );
});
