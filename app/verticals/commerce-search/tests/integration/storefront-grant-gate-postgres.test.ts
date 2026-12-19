import { fileURLToPath } from 'node:url';

import { v1 } from '@authzed/authzed-node';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Layer, Result, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';
import { assert, expect, it } from 'effect-rstest';

import {
  TenantAccessBootstrap,
  TenantAccessBootstrapLive,
} from '../../../../packages/core-runtime/src/access/bootstrap/index.ts';
import { AccessChangesStoreLive } from '../../../../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../../../packages/core-runtime/src/access/compiler/spice-db-compiler.ts';
import {
  LegalEntityIdSchema,
  RecordKeySchema,
  TenantIdSchema,
} from '../../../../packages/core-runtime/src/access/ids.ts';
import { AccessCatalogSnapshotWriterLive } from '../../../../packages/core-runtime/src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../../../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../../../../packages/core-runtime/src/access/intent/projection-compiler.ts';
import {
  AccessProjectionWriter,
  AccessProjectionWriterLive,
} from '../../../../packages/core-runtime/src/access/intent/projection-writer.ts';
import { AccessWriteJournalStoreLive } from '../../../../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import { ActionPermissionDenied } from '../../../../packages/core-runtime/src/actions/errors.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  TenantIntentLoaderLive,
} from '../../../../packages/core-runtime/src/actions/runtime-wiring.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../../../packages/core-runtime/src/db/config.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../../packages/core-runtime/src/db/database-identities.ts';
import { defineDatabaseIdentityEnrollment } from '../../../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { accessDecisionLogs, coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { makeModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../../../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import { bindLiveActionAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../../../packages/core-runtime/src/permissions/schema.ts';
import { newSpiceDbGrpcClient } from '../../../../packages/core-runtime/src/permissions/spicedb-grpc-rpc.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  createTemplateDatabase,
  dropDatabase,
  replacedDatabase,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/database.ts';
import {
  insertAssignment,
  insertMembership,
  insertRoleWithCells,
  scopeOf,
  seedTenantRows,
  tenantScopeIdOf,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/scenario.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { saveStorefrontSearchConfigurationDraftAction } from '../../src/actions/save-storefront-search-configuration-draft.action.ts';
import { saveTenantSearchConfigurationDraftAction } from '../../src/actions/save-tenant-search-configuration-draft.action.ts';
import { configurationRevisions } from '../../src/database/schema.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

const storefrontKey = 'commerce.search.storefront-search-configuration-draft.save';
const tenantKey = 'commerce.search.tenant-search-configuration-draft.save';
const moduleKey = saveStorefrontSearchConfigurationDraftAction.descriptor.owningModuleKey;
// The gate decides before composition admission, so no authority row is published.
const COMPOSITION_REVISION = 'c'.repeat(64);
const randomUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
type SearchTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

/** The access catalog is global within a database, so this test publishes only to its disposable database. */
const searchDatabase = Effect.gen(function* searchDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const databaseName = `search_gate_${(yield* randomUuid).replaceAll('-', '')}`;
  const clusterAdmin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
  yield* Effect.acquireRelease(clusterAdmin.unsafe(`create database "${databaseName}"`), () =>
    dropDatabase(clusterAdmin, databaseName),
  );
  const adminConnection = replacedDatabase(connections.admin.connectionString, databaseName);
  const runtimeConnection = replacedDatabase(connections.runtime.connectionString, databaseName);
  const admin = yield* makeTestPgClient(adminConnection);
  yield* createTemplateDatabase(admin);
  const migration = yield* ChildProcess.make(
    fileURLToPath(new URL('../../node_modules/.bin/drizzle-kit', import.meta.url)),
    ['migrate', '--config', 'drizzle.config.ts'],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { DATABASE_ADMIN_URL: adminConnection, DATABASE_URL: runtimeConnection },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [migrationExit] = yield* Effect.all(
    [migration.exitCode, Stream.runDrain(migration.stdout), Stream.runDrain(migration.stderr)],
    { concurrency: 3 },
  );
  expect(migrationExit).toBe(0);
  const coreAdmin = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const runtime = yield* makeTestPgClient(runtimeConnection);
  const database = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  return { admin, coreAdmin, database };
});

/** The production Core access layers, with disposable PostgreSQL and the integration SpiceDB. */
const realSearchAuthorization = Effect.fn('StorefrontGrantGate.realAuthorization')(function* realSearchAuthorization(
  database: SearchTestDatabase,
) {
  const configuration = yield* loadSpiceDbConfig();
  yield* Effect.acquireUseRelease(
    Effect.sync(() => newSpiceDbGrpcClient(configuration)),
    (client) =>
      Effect.promise(() => client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA }))),
    (client) => Effect.sync(() => client.close()),
  );
  const compiler = makeAccessProjectionCompiler(makeAccessProjectionTransport(configuration));
  const platform = Layer.mergeAll(
    Layer.succeed(CoreDatabase, { executor: database }),
    Layer.succeed(AccessProjectionCompiler, compiler),
  );
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
  ).pipe(Layer.provideMerge(platform));
  const writers = Layer.mergeAll(AccessCatalogSnapshotWriterLive, AccessProjectionWriterLive).pipe(
    Layer.provideMerge(stores),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      TenantAccessBootstrapLive,
      AccessDecisionLive.pipe(Layer.provideMerge(AccessEnforcementPortsLive)),
    ).pipe(Layer.provideMerge(writers)),
  );
  return {
    accessDecision: yield* bindLiveActionAccessGate.pipe(Effect.provideContext(services)),
    bootstrap: Context.get(services, TenantAccessBootstrap),
    writer: Context.get(services, AccessProjectionWriter),
  };
});

const searchGateScenario = Effect.fn('StorefrontGrantGate.scenario')(function* searchGateScenario(
  holderIds: readonly string[],
) {
  const { admin, coreAdmin, database } = yield* searchDatabase;
  const [ownerId, tenant, legalEntityId] = yield* Effect.all([randomUuid, randomUuid, randomUuid], {
    concurrency: 1,
  });
  const tenantId = TenantIdSchema.make(tenant);
  yield* seedTenantRows(admin, {
    legalEntityIds: [legalEntityId],
    moduleKeys: [moduleKey],
    principals: [ownerId, ...holderIds].map((principalId) => ({ kind: 'human', principalId })),
    tenantId,
  });
  const owner = yield* scopeOf({ principalId: ownerId, tenantId });
  const { accessDecision, bootstrap, writer } = yield* realSearchAuthorization(database);
  const { catalogSnapshotId } = yield* bootstrap.bootstrapTenantAccess({
    legalEntityIds: [LegalEntityIdSchema.make(legalEntityId)],
    modules: [
      {
        descriptors: [
          saveStorefrontSearchConfigurationDraftAction.descriptor,
          saveTenantSearchConfigurationDraftAction.descriptor,
        ],
        moduleId: moduleKey,
      },
    ],
    scope: owner,
  });
  const tenantScopeId = yield* tenantScopeIdOf(admin, tenantId);

  const grant = Effect.fn('StorefrontGrantGate.grant')(function* grant(
    principalId: string,
    capabilityKeys: readonly string[],
    selector: NonNullable<Parameters<typeof insertRoleWithCells>[2]['selector']>,
  ) {
    const [roleId, roleRevisionId, incarnationId] = yield* Effect.all([randomUuid, randomUuid, randomUuid], {
      concurrency: 1,
    });
    yield* insertMembership(admin, tenantId, {
      kind: 'member',
      principalId,
      recordedBy: ownerId,
      scopeId: tenantScopeId,
    });
    yield* insertRoleWithCells(admin, tenantId, {
      capabilityKeys,
      catalogSnapshotId,
      createdBy: ownerId,
      roleId,
      roleRevisionId,
      scopeId: tenantScopeId,
      selector,
    });
    yield* insertAssignment(admin, tenantId, {
      assignedBy: ownerId,
      incarnationId,
      principalId,
      roleId,
      roleRevisionId,
      scopeId: tenantScopeId,
    });
  });
  const reconcile = writer.reconcileTenant({ scope: owner });

  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService({ executor: coreAdmin }));
  const actionRuntime = makeActionRuntime(
    { executor: database },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.die('Storefront save must use the real Core access gate') },
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision,
      moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
      moduleStateGate,
      ownerRegistration: commerceSearchRegistration,
      resolveCompositionRevision: () => Effect.succeed(COMPOSITION_REVISION),
    },
  );
  const saveStorefront = Effect.fn('StorefrontGrantGate.saveStorefront')(function* saveStorefront(
    principalId: string,
    storefrontAppId: string,
    expectedDraftVersion: number,
  ) {
    return yield* Effect.result(
      actionRuntime.runAction({
        payload: { expectedDraftVersion, options: [], target: { kind: 'STOREFRONT', storefrontAppId } },
        principal: yield* scopeOf({ principalId, tenantId }),
        registration: saveStorefrontSearchConfigurationDraftAction,
        transport: { correlationId: yield* randomUuid, idempotencyKey: yield* randomUuid },
      }),
    );
  });
  const saveTenant = Effect.fn('StorefrontGrantGate.saveTenant')(function* saveTenant(
    principalId: string,
    expectedDraftVersion: number,
  ) {
    return yield* Effect.result(
      actionRuntime.runAction({
        payload: { expectedDraftVersion, options: [], target: { kind: 'TENANT' } },
        principal: yield* scopeOf({ principalId, tenantId }),
        registration: saveTenantSearchConfigurationDraftAction,
        transport: { correlationId: yield* randomUuid, idempotencyKey: yield* randomUuid },
      }),
    );
  });
  const decisionsOf = (principalId: string) =>
    coreAdmin
      .select({
        capabilityKey: accessDecisionLogs.capabilityKey,
        outcome: accessDecisionLogs.outcome,
        target: accessDecisionLogs.scopeTarget,
      })
      .from(accessDecisionLogs)
      .where(and(eq(accessDecisionLogs.tenantId, tenantId), eq(accessDecisionLogs.actorPrincipalId, principalId)));
  const revisionCount = coreAdmin
    .select()
    .from(configurationRevisions)
    .where(eq(configurationRevisions.tenantId, tenantId))
    .pipe(Effect.map((rows) => rows.length));

  return { decisionsOf, grant, reconcile, revisionCount, saveStorefront, saveTenant };
});

/** Demo's Core access stores install tenant scope only through an enrolled login; the shared runtime login always is. */
const searchEnrollment = defineDatabaseIdentityEnrollment([]);

const searchNodeLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);

it.live(
  'a tenant-context Storefront grant passes the gate only for its Storefront and refuses a foreign and a missing one alike',
  () =>
    Effect.scoped(
      Effect.gen(function* storefrontGrantGate() {
        const restrictedId = yield* randomUuid;
        const scenario = yield* searchGateScenario([restrictedId]);
        yield* scenario.grant(restrictedId, [storefrontKey], {
          _tag: 'targets',
          recordKeys: [RecordKeySchema.make('shop-a')],
        });
        yield* scenario.reconcile;

        const before = (yield* scenario.decisionsOf(restrictedId)).length;
        const foreign = yield* scenario.saveStorefront(restrictedId, 'shop-b', 0);
        const afterForeign = (yield* scenario.decisionsOf(restrictedId)).length;
        const missing = yield* scenario.saveStorefront(restrictedId, 'shop-missing', 0);
        const afterMissing = (yield* scenario.decisionsOf(restrictedId)).length;

        assert(Result.isFailure(foreign) && Result.isFailure(missing));
        expect(Schema.is(ActionPermissionDenied)(foreign.failure)).toBe(true);
        expect(missing.failure).toEqual(foreign.failure);
        expect(afterForeign - before).toBeGreaterThan(0);
        expect(afterMissing - afterForeign).toBe(afterForeign - before);
        expect(yield* scenario.decisionsOf(restrictedId)).toEqual(
          expect.arrayContaining([
            { capabilityKey: storefrontKey, outcome: 'DENIED', target: 'shop-b' },
            { capabilityKey: storefrontKey, outcome: 'DENIED', target: 'shop-missing' },
          ]),
        );
        expect(yield* scenario.revisionCount).toBe(0);

        const tenantLayer = yield* scenario.saveTenant(restrictedId, 0);
        assert(Result.isFailure(tenantLayer));
        expect(Schema.is(ActionPermissionDenied)(tenantLayer.failure)).toBe(true);
        expect(yield* scenario.revisionCount).toBe(0);

        const granted = yield* scenario.saveStorefront(restrictedId, 'shop-a', 0);
        // The save is risk 'routine', and Core records no row for a routine allow (packages/core-runtime/src/access/enforcement/decision-log.ts:76-84), so the allow shows as a success and a stored revision while the log keeps only the three refusals.
        assert(Result.isSuccess(granted));
        expect(yield* scenario.revisionCount).toBe(1);
        const decisions = yield* scenario.decisionsOf(restrictedId);
        expect(decisions).toHaveLength(3);
        expect(decisions).toEqual(
          expect.arrayContaining([
            { capabilityKey: storefrontKey, outcome: 'DENIED', target: 'shop-b' },
            { capabilityKey: storefrontKey, outcome: 'DENIED', target: 'shop-missing' },
            { capabilityKey: tenantKey, outcome: 'DENIED', target: null },
          ]),
        );
      }),
    ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment), Effect.provide(searchNodeLayer)),
);

it.live('a scope-wide Search grant still reaches every Storefront and the Tenant layer', () =>
  Effect.scoped(
    Effect.gen(function* scopeWideSearchGrant() {
      const [broadId, restrictedId] = yield* Effect.all([randomUuid, randomUuid], { concurrency: 1 });
      const scenario = yield* searchGateScenario([broadId, restrictedId]);
      yield* scenario.grant(broadId, [storefrontKey, tenantKey], { _tag: 'all' });
      yield* scenario.grant(restrictedId, [storefrontKey], {
        _tag: 'targets',
        recordKeys: [RecordKeySchema.make('shop-a')],
      });
      yield* scenario.reconcile;

      const tenantLayer = yield* scenario.saveTenant(broadId, 0);
      expect(Result.isSuccess(tenantLayer)).toBe(true);
      const shopB = yield* scenario.saveStorefront(broadId, 'shop-b', 1);
      expect(Result.isSuccess(shopB)).toBe(true);
      const stored = yield* scenario.revisionCount;
      expect(stored).toBeGreaterThan(0);

      const before = (yield* scenario.decisionsOf(restrictedId)).length;
      const foreign = yield* scenario.saveStorefront(restrictedId, 'shop-b', 2);
      const afterForeign = (yield* scenario.decisionsOf(restrictedId)).length;
      const missing = yield* scenario.saveStorefront(restrictedId, 'shop-missing', 2);
      const afterMissing = (yield* scenario.decisionsOf(restrictedId)).length;
      assert(Result.isFailure(foreign) && Result.isFailure(missing));
      expect(Schema.is(ActionPermissionDenied)(foreign.failure)).toBe(true);
      expect(missing.failure).toEqual(foreign.failure);
      expect(afterForeign - before).toBeGreaterThan(0);
      expect(afterMissing - afterForeign).toBe(afterForeign - before);
      expect(yield* scenario.revisionCount).toBe(stored);

      const shopMissing = yield* scenario.saveStorefront(broadId, 'shop-missing', 2);
      expect(Result.isSuccess(shopMissing)).toBe(true);
      // The save is risk 'routine', and Core records no row for a routine allow (packages/core-runtime/src/access/enforcement/decision-log.ts:76-84), so the allow shows as a success and a stored revision while the log stays empty.
      expect(yield* scenario.revisionCount).toBe(stored + 1);
      expect(yield* scenario.decisionsOf(broadId)).toEqual([]);
    }),
  ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment), Effect.provide(searchNodeLayer)),
);
