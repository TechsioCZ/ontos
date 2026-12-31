import { fileURLToPath } from 'node:url';

import { v1 } from '@authzed/authzed-node';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, inArray } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Result, Schema, Stream } from 'effect';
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
  ModuleKeySchema,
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
import { accessDecisionLogs, auditEvents, coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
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
  legalEntityScopeIdOf,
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
import { publishStorefrontSearchAction } from '../../src/actions/publish-storefront-search.action.ts';
import { activateStorefrontSearchConfigurationAction } from '../../src/actions/activate-storefront-search-configuration.action.ts';
import { validateStorefrontSearchConfigurationAction } from '../../src/actions/validate-storefront-search-configuration.action.ts';
import { CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import { discoveryDefaultsV2 as currentDefaults } from '../../src/configuration/policy/defaults.ts';
import { configurationHeads, configurationRevisions } from '../../src/database/schema.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';
import { configurationLaneSeeding, emptySliceLayout } from '../support/configuration-lanes.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const storefrontKey = 'commerce.search.storefront-search-configuration-draft.save';
const validateKey = 'commerce.search.storefront-search-configuration.validate';
const activateKey = 'commerce.search.storefront-search-configuration.activate';
const tenantKey = 'commerce.search.tenant-search-configuration-draft.save';
const moduleKey = saveStorefrontSearchConfigurationDraftAction.descriptor.owningModuleKey;
const deniedEvidence = (actionKey: string) => ({ actionKey, reasonCodes: ['deny.insufficient_grant'] });
const storefrontActionKey = saveStorefrontSearchConfigurationDraftAction.descriptor.actionKey;
const tenantActionKey = saveTenantSearchConfigurationDraftAction.descriptor.actionKey;
// The gate decides before composition admission, so no authority row is published.
const COMPOSITION_REVISION = 'c'.repeat(64);
const randomUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
type SearchTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
/**
 * A new Tenant's first save pins the current business defaults, and the production registry describes an English
 * storefront without morphology: the lanes a READY validation needs are those of that defaults version.
 */
const servingLanes = configurationLaneSeeding({ defaults: currentDefaults, languageTag: 'en' });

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
  const otherSeller = yield* randomUuid;
  const [ownerId, tenant, legalEntityId] = yield* Effect.all([randomUuid, randomUuid, randomUuid], {
    concurrency: 1,
  });
  const tenantId = TenantIdSchema.make(tenant);
  yield* seedTenantRows(admin, {
    legalEntityIds: [legalEntityId, otherSeller],
    moduleKeys: [moduleKey],
    principals: [ownerId, ...holderIds].map((principalId) => ({ kind: 'human', principalId })),
    tenantId,
  });
  const owner = yield* scopeOf({ principalId: ownerId, tenantId });
  const { accessDecision, bootstrap, writer } = yield* realSearchAuthorization(database);
  const { catalogSnapshotId } = yield* bootstrap.bootstrapTenantAccess({
    legalEntityIds: [LegalEntityIdSchema.make(legalEntityId), LegalEntityIdSchema.make(otherSeller)],
    modules: [
      {
        descriptors: [
          saveStorefrontSearchConfigurationDraftAction.descriptor,
          saveTenantSearchConfigurationDraftAction.descriptor,
          validateStorefrontSearchConfigurationAction.descriptor,
          activateStorefrontSearchConfigurationAction.descriptor,
          publishStorefrontSearchAction.descriptor,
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
    seller?: string,
  ) {
    const scopeId = seller === undefined ? tenantScopeId : yield* legalEntityScopeIdOf(admin, tenantId, seller);
    const [roleId, roleRevisionId, incarnationId] = yield* Effect.all([randomUuid, randomUuid, randomUuid], {
      concurrency: 1,
    });
    // A seller grant requires membership in both scopes, but the role belongs only to the seller.
    const membership = { kind: 'member', principalId, recordedBy: ownerId } as const;
    yield* insertMembership(admin, tenantId, { ...membership, scopeId: tenantScopeId });
    if (seller !== undefined) {
      yield* insertMembership(admin, tenantId, { ...membership, scopeId });
    }
    const role = {
      capabilityKeys,
      catalogSnapshotId,
      createdBy: ownerId,
      roleId,
      roleRevisionId,
      scopeId,
      selector,
    };
    yield* insertRoleWithCells(admin, tenantId, seller === undefined ? role : { ...role, legalEntityId: seller });
    yield* insertAssignment(admin, tenantId, {
      assignedBy: ownerId,
      incarnationId,
      principalId,
      roleId,
      roleRevisionId,
      scopeId,
    });
    return {
      revoke: admin.unsafe(
        `update core.access_assignments set status = 'revoked' where tenant_id = $1 and incarnation_id = $2`,
        [tenantId, incarnationId],
      ),
    };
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
  const revisionIds = coreAdmin
    .select({ revisionId: configurationRevisions.revisionId })
    .from(configurationRevisions)
    .where(eq(configurationRevisions.tenantId, tenantId))
    .orderBy(configurationRevisions.revisionNumber)
    .pipe(Effect.map((rows) => rows.map(({ revisionId }) => revisionId)));
  /** Core's Action Audit Events of one person in this Tenant: what the product records of every attempt (#1599). */
  const auditOf = (principalId: string) =>
    coreAdmin
      .select({
        eventType: auditEvents.eventType,
        evidence: auditEvents.evidenceJson,
        outcome: auditEvents.outcome,
        outcomeCode: auditEvents.outcomeCode,
        outcomeStage: auditEvents.outcomeStage,
        target: auditEvents.targetResourceId,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.tenantId, tenantId),
          eq(auditEvents.principalId, principalId),
          inArray(auditEvents.eventType, ['action.executed', 'action.rejected']),
        ),
      )
      .orderBy(auditEvents.occurredAt);

  /** The seller's runner serves an English Guest slice of the storefront, its Products lane and its group units. */
  const seedServingShop = Effect.fn('StorefrontGrantGate.seedServingShop')(function* seedServingShop(
    storefrontAppId: string,
  ) {
    const profile = yield* servingLanes.profileForLayout(emptySliceLayout);
    return yield* servingLanes.seedConfigurationLane(admin, tenantId, legalEntityId, storefrontAppId, profile, true);
  });
  const activeGeneration = () =>
    coreAdmin
      .select({ activeGeneration: configurationHeads.activeGeneration })
      .from(configurationHeads)
      .where(eq(configurationHeads.tenantId, tenantId));
  const validate = Effect.fnUntraced(function* validate(
    principalId: string,
    storefrontAppId: string,
    revisionId: string,
  ) {
    return yield* actionRuntime.runAction({
      payload: { expectedGeneration: 0, revisionId, target: { kind: 'STOREFRONT', storefrontAppId } },
      principal: yield* scopeOf({ principalId, tenantId }),
      registration: validateStorefrontSearchConfigurationAction,
      transport: { correlationId: yield* randomUuid, idempotencyKey: yield* randomUuid },
    });
  });
  const activate = Effect.fnUntraced(function* activate(
    principalId: string,
    storefrontAppId: string,
    validation: Effect.Success<ReturnType<typeof validate>>,
  ) {
    return yield* Effect.result(
      actionRuntime.runAction({
        payload: {
          expectedGeneration: validation.observedGeneration,
          operation: { kind: 'ACTIVATE', revisionId: validation.revisionId, validationId: validation.validationId },
          storefrontAppId,
        },
        principal: yield* scopeOf({ principalId, tenantId }),
        registration: activateStorefrontSearchConfigurationAction,
        transport: { correlationId: yield* randomUuid, idempotencyKey: yield* randomUuid },
      }),
    );
  });
  const publicationDecision = Effect.fn('StorefrontGrantGate.publicationDecision')(function* decide(
    principalId: string,
    seller: string,
    shop: string,
  ) {
    const { descriptor } = publishStorefrontSearchAction;
    const scope = yield* scopeOf({ legalEntityId: seller, principalId, tenantId });
    const target = descriptor.accessTarget?.({ languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: shop }, scope);
    assert(target !== undefined);
    const decision = yield* accessDecision.decide({
      carrier: descriptor,
      legalEntityScope: descriptor.legalEntityScope,
      now: yield* DateTime.nowAsDate,
      scope,
      target: { moduleKey: ModuleKeySchema.make(target.moduleKey), recordKey: RecordKeySchema.make(target.recordKey) },
    });
    return decision.outcome;
  });
  return {
    activate,
    activeGeneration,
    auditOf,
    decisionsOf,
    grant,
    legalEntityId,
    otherSeller,
    ownerId,
    publicationDecision,
    reconcile,
    revisionCount,
    revisionIds,
    saveStorefront,
    saveTenant,
    seedServingShop,
    validate,
  };
});

/** Demo's Core access stores install tenant scope only through an enrolled login; the shared runtime login always is. */
const searchEnrollment = defineDatabaseIdentityEnrollment([]);

/** The evidence a test expects on an `action.executed` Audit Event beside the runtime's own fields. */
type ExpectedEvidence = Readonly<Record<string, string | undefined | Readonly<Record<string, string>>>>;

/** One allowed Options save as Core audits it: `action.executed` with the change evidence and the audit target. */
const executed = (evidence: ExpectedEvidence, target: string | null) => ({
  eventType: 'action.executed',
  evidence: { ...evidence, operation: 'OPTIONS', resultHash: expect.any(String) },
  outcome: 'succeeded',
  outcomeCode: 'action_executed',
  outcomeStage: 'execution',
  target,
});

const searchNodeLayer = Layer.merge(NodeChildProcessSpawner.layer, CommerceSearchCapabilitiesLive).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);

it.layer(Layer.merge(searchNodeLayer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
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
          // Core's audit model (ACTIONS.md, Events and Transactions): each refused attempt is one `action.rejected` Audit
          // Event and writes nothing; the allowed per-shop save is one `action.executed` Audit Event naming its Storefront
          // and the revision it wrote, with no previous revision for the Tenant's first draft.
          const [savedRevisionId] = yield* scenario.revisionIds;
          const refused = {
            eventType: 'action.rejected',
            outcome: 'denied',
            outcomeCode: 'spicedb_permission_denied',
            outcomeStage: 'authz',
          };
          const audit = yield* scenario.auditOf(restrictedId);
          expect(audit).toHaveLength(4);
          expect(audit).toEqual(
            expect.arrayContaining([
              { ...refused, evidence: deniedEvidence(storefrontActionKey), target: 'shop-b' },
              { ...refused, evidence: deniedEvidence(storefrontActionKey), target: 'shop-missing' },
              { ...refused, evidence: deniedEvidence(tenantActionKey), target: null },
              {
                eventType: 'action.executed',
                evidence: {
                  actionKey: storefrontActionKey,
                  operation: 'OPTIONS',
                  resultHash: expect.any(String),
                  revisionId: savedRevisionId,
                  target: { kind: 'STOREFRONT', storefrontAppId: 'shop-a' },
                },
                outcome: 'succeeded',
                outcomeCode: 'action_executed',
                outcomeStage: 'execution',
                target: 'shop-a',
              },
            ]),
          );
        }),
      ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment)),
  );

  suite.effect('a scope-wide Search grant still reaches every Storefront and the Tenant layer', () =>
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
        // Every allowed save leaves one `action.executed` Audit Event naming the draft head it was based on and the
        // revision it wrote: the Tenant layer first, then shop-b on it, then shop-missing on shop-b's revision.
        const [tenantRevisionId, shopBRevisionId, missingRevisionId] = yield* scenario.revisionIds;
        expect(yield* scenario.auditOf(broadId)).toEqual([
          executed({ actionKey: tenantActionKey, revisionId: tenantRevisionId, target: { kind: 'TENANT' } }, null),
          executed(
            {
              actionKey: storefrontActionKey,
              previousRevisionId: tenantRevisionId,
              revisionId: shopBRevisionId,
              target: { kind: 'STOREFRONT', storefrontAppId: 'shop-b' },
            },
            'shop-b',
          ),
          executed(
            {
              actionKey: storefrontActionKey,
              previousRevisionId: shopBRevisionId,
              revisionId: missingRevisionId,
              target: { kind: 'STOREFRONT', storefrontAppId: 'shop-missing' },
            },
            'shop-missing',
          ),
        ]);
      }),
    ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment)),
  );

  suite.effect(
    'revoking the shop grant after READY prevents activation and leaves the active generation unchanged',
    () =>
      Effect.scoped(
        Effect.gen(function* revokeBeforeActivation() {
          const [principalId, controlId] = yield* Effect.all([randomUuid, randomUuid], { concurrency: 1 });
          const scenario = yield* searchGateScenario([principalId, controlId]);
          const shop = 'shop-a';
          const shopGrant = { _tag: 'targets', recordKeys: [RecordKeySchema.make(shop)] } as const;
          const shopKeys = [storefrontKey, validateKey, activateKey];
          const { revoke } = yield* scenario.grant(principalId, shopKeys, shopGrant);
          // The positive control: the same shop grant for another person, never revoked.
          yield* scenario.grant(controlId, shopKeys, shopGrant);
          yield* scenario.reconcile;
          yield* scenario.seedServingShop(shop);
          const saved = yield* scenario.saveStorefront(principalId, shop, 0);
          assert(Result.isSuccess(saved));
          const validation = yield* scenario.validate(principalId, shop, saved.success.revisionId);
          expect(validation.outcome).toBe('READY');
          const before = yield* scenario.activeGeneration();
          expect(before).toEqual([{ activeGeneration: 0 }]);
          yield* revoke;
          yield* scenario.reconcile;
          const denied = yield* scenario.activate(principalId, shop, validation);
          assert(Result.isFailure(denied));
          expect(Schema.is(ActionPermissionDenied)(denied.failure)).toBe(true);
          expect(yield* scenario.decisionsOf(principalId)).toContainEqual({
            capabilityKey: activateKey,
            outcome: 'DENIED',
            target: shop,
          });
          expect(yield* scenario.activeGeneration()).toEqual(before);
          // The same READY validation activates for a person whose shop grant stands: only the revocation refused it.
          const activated = yield* scenario.activate(controlId, shop, validation);
          assert(Result.isSuccess(activated));
          expect(activated.success).toMatchObject({ generation: 1, revisionId: validation.revisionId });
          expect(yield* scenario.activeGeneration()).toEqual([{ activeGeneration: 1 }]);
        }),
      ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment)),
  );

  suite.effect(
    'publication needs its own shop grant in the selected seller; bootstrap owner has the release cells',
    () =>
      Effect.scoped(
        Effect.gen(function* publication() {
          const publisher = yield* randomUuid;
          const activator = yield* randomUuid;
          const scenario = yield* searchGateScenario([publisher, activator]);
          const { legalEntityId, otherSeller, ownerId, publicationDecision } = scenario;
          const shopGrant = { _tag: 'targets', recordKeys: [RecordKeySchema.make('shop-a')] } as const;
          yield* scenario.grant(publisher, ['commerce.search.storefront-search.publish'], shopGrant, legalEntityId);
          yield* scenario.grant(activator, [activateKey], shopGrant, legalEntityId);
          yield* scenario.reconcile;
          expect(yield* publicationDecision(ownerId, legalEntityId, 'shop-a')).toBe('ALLOWED');
          expect(yield* publicationDecision(publisher, legalEntityId, 'shop-a')).toBe('ALLOWED');
          expect(yield* publicationDecision(publisher, legalEntityId, 'shop-b')).toBe('DENIED');
          expect(yield* publicationDecision(publisher, otherSeller, 'shop-a')).toBe('DENIED');
          expect(yield* publicationDecision(activator, legalEntityId, 'shop-a')).toBe('DENIED');
        }),
      ).pipe(Effect.provideService(DatabaseIdentityEnrollmentContext, searchEnrollment)),
  );
});
