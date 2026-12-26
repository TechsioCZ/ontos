import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationContextUnavailable, OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayRouteScopeSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, inArray } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Logger, Option, Predicate, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import type { SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { AdmitSymmyJobPayloadSchema } from '../../shared/actions/admit-symmy-job.ts';
import { symmyRouteInventoryOf } from '../../src/ops/symmy-route-enrollment.ts';
import { projectSymmyCustomerIntake } from '../../src/services/symmy-customer-intake-privacy.ts';
import { AdmitSymmySyncPayloadSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyPriceListRowsSchema } from '../../shared/domain/symmy-price-list-batch.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';

const fixtureScope = (tenantId: string, principalId: string, legalEntityId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-fixture-reference',
    authMethod: 'api_key',
    legalEntityId,
    principalId,
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'internal-fixture-storage-test',
});

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

type Store = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

// Each call builds a separate pool and transaction, so retries cannot rely on in-process state.
const withScopedStore = <A, E>(
  connectionString: string,
  scope: OperationalScope,
  run: (store: Store) => Effect.Effect<A, E>,
) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope).pipe(
          Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
          Effect.flatMap(run),
        ),
      ),
    ),
    Effect.scoped,
  );

type NativeStoreFailure = OperationContextUnavailable | SqlError | SymmyJobStoreError;

const expectJobStoreError = (error: NativeStoreFailure, code: SymmyJobStoreError['code']) => {
  expect(Schema.is(SymmyJobStoreError)(error)).toBe(true);
  expect(error).toMatchObject({ code });
};

it.effect('retains one exact scoped job across concurrent admission, lost response, and new database sessions', () =>
  Effect.gen(function* verifyDurableAdmission() {
    // This lower-level proof starts with Core's database scope; owner HTTP separately proves authentication and permissions.
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const principalId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const otherTenantId = crypto.randomUUID();
    const routeId = crypto.randomUUID();
    const owner = fixtureScope(tenantId, principalId, legalEntityId);
    const otherPrincipal = fixtureScope(tenantId, crypto.randomUUID(), legalEntityId);
    const otherLegalEntity = fixtureScope(tenantId, principalId, crypto.randomUUID());
    const otherTenant = fixtureScope(otherTenantId, principalId, legalEntityId);
    yield* Effect.addFinalizer(() =>
      admin
        .delete(symmyImportJobs)
        .where(inArray(symmyImportJobs.tenantId, [tenantId, otherTenantId]))
        .pipe(
          Effect.andThen(
            admin.delete(symmyJobRoutes).where(inArray(symmyJobRoutes.tenantId, [tenantId, otherTenantId])),
          ),
          Effect.orDie,
        ),
    );
    const routes = {
      active: true,
      fixtureIds: ['internal-product-example', 'internal-conflicting-example'],
      legalEntityId,
      mappingVersion: 'mapping-v1',
      principalId,
      routeKey: 'productsBatch' as const,
      routeRevision: 'route-v1',
    };
    yield* admin.insert(symmyJobRoutes).values([
      { ...routes, routeId, tenantId },
      { ...routes, tenantId: otherTenantId },
      { ...routes, routeCode: 'internal-eu', routeKey: 'customerGroupCustomersBatch', tenantId },
    ]);

    const scoped = <A, E>(scope: OperationalScope, run: (store: Store) => Effect.Effect<A, E>) =>
      withScopedStore(connections.runtime.connectionString, scope, run);
    const request = {
      fixtureId: 'internal-product-example',
      idempotencyKey: 'internal-test-key',
      routeKey: 'productsBatch' as const,
    };
    const admissions = yield* Effect.all(
      [scoped(owner, (store) => store.admit(request)), scoped(owner, (store) => store.admit(request))],
      { concurrency: 2 },
    );
    const [accepted, repeated] = admissions;
    expect(repeated.jobId).toBe(accepted.jobId);
    expect(admissions.filter(({ inserted }) => inserted)).toHaveLength(1);
    expect(admissions.every(({ executionReady }) => !executionReady)).toBe(true);
    expect(accepted.phase).toBe('admitted');
    const receipt = { jobId: accepted.jobId, phase: accepted.phase };
    const unrunnableReceipt = { items: [], jobId: accepted.jobId, phase: 'blocked' };
    expect(yield* scoped(owner, (store) => store.poll(accepted.jobId))).toEqual(Option.some(unrunnableReceipt));
    for (const caller of [otherPrincipal, otherLegalEntity, otherTenant]) {
      expect(yield* scoped(caller, (store) => store.poll(accepted.jobId))).toEqual(Option.none());
    }
    const wrongActor = yield* scoped(otherPrincipal, (store) => store.admit(request)).pipe(Effect.flip);
    expectJobStoreError(wrongActor, 'route_denied');
    const conflict = yield* scoped(owner, (store) =>
      store.admit({ ...request, fixtureId: 'internal-conflicting-example' }),
    ).pipe(Effect.flip);
    expectJobStoreError(conflict, 'idempotency_conflict');

    yield* admin
      .update(symmyJobRoutes)
      .set({ fixtureIds: ['internal-conflicting-example'], mappingVersion: 'mapping-v2', routeRevision: 'route-v2' })
      .where(eq(symmyJobRoutes.routeId, routeId));
    // Withdrawing the fixture denies fresh work while the accepted request still has a receipt.
    const freshOwner = fixtureScope(tenantId, principalId, legalEntityId);
    const withdrawnFixture = yield* scoped(freshOwner, (store) =>
      store.admit({ ...request, idempotencyKey: 'new-while-withdrawn' }),
    ).pipe(Effect.flip);
    expectJobStoreError(withdrawnFixture, 'route_denied');
    expect(yield* scoped(freshOwner, (store) => store.admit(request))).toMatchObject({
      inserted: false,
      jobId: accepted.jobId,
    });
    yield* admin
      .update(symmyJobRoutes)
      .set({ fixtureIds: routes.fixtureIds })
      .where(eq(symmyJobRoutes.routeId, routeId));
    // Once enrollment is restored, a fresh session recovers the original receipt without rewriting its pin.
    expect(yield* scoped(freshOwner, (store) => store.admit(request))).toEqual({
      ...receipt,
      executionReady: false,
      inserted: false,
    });
    const originalRows = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
    expect(originalRows).toHaveLength(1);
    expect(originalRows[0]).toMatchObject({
      fixtureId: request.fixtureId,
      jobId: accepted.jobId,
      legalEntityId,
      mappingVersion: 'mapping-v1',
      principalId,
      routeId,
      routeRevision: 'route-v1',
    });
    const signedCompanyScope = (routeRevision: string, mappingVersion: string) =>
      trustVerifiedGatewayPrincipalContext(
        { ...freshOwner, authenticationNamespaceId: 'internal.symmy.test' },
        'a'.repeat(64),
        undefined,
        undefined,
        undefined,
        Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
          legalEntityId,
          mappingVersion,
          operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
          principalId,
          routeId,
          routeKey: request.routeKey,
          routeRevision,
          sourceMappingVersion: mappingVersion,
          sourceRouteId: routeId,
          sourceRouteRevision: routeRevision,
          tenantId,
        }),
      );
    for (const stale of [signedCompanyScope('route-v1', 'mapping-v2'), signedCompanyScope('route-v2', 'mapping-v1')]) {
      const staleAdmission = yield* scoped(stale, (store) =>
        store.admit({ ...request, idempotencyKey: 'new-intent-with-stale-proof' }),
      ).pipe(Effect.flip);
      expectJobStoreError(staleAdmission, 'route_denied');
    }
    expect(yield* scoped(signedCompanyScope('route-v2', 'mapping-v2'), (store) => store.admit(request))).toMatchObject({
      inserted: false,
      jobId: accepted.jobId,
    });
    expect(JSON.stringify(originalRows)).not.toContain(request.idempotencyKey);
    yield* admin
      .update(symmyJobRoutes)
      .set({ fixtureIds: ['internal-conflicting-example'] })
      .where(eq(symmyJobRoutes.routeId, routeId));

    const next = yield* scoped(owner, (store) =>
      store.admit({ ...request, fixtureId: 'internal-conflicting-example', idempotencyKey: 'internal-next-key' }),
    );
    expect(next.jobId).not.toBe(accepted.jobId);
    const foreign = yield* scoped(otherTenant, (store) => store.admit(request));
    expect(foreign.jobId).not.toBe(accepted.jobId);
    const selected = { ...request, code: 'internal-eu', routeKey: 'customerGroupCustomersBatch' as const };
    const selectedJob = yield* scoped(owner, (store) => store.admit(selected));
    expect(selectedJob.jobId).not.toBe(accepted.jobId);
    const wrongCode = yield* scoped(owner, (store) => store.admit({ ...selected, code: 'internal-foreign' })).pipe(
      Effect.flip,
    );
    expectJobStoreError(wrongCode, 'route_denied');
    const unavailableFixture = yield* scoped(owner, (store) =>
      store.admit({ ...request, idempotencyKey: 'internal-denied-key' }),
    ).pipe(Effect.flip);
    expectJobStoreError(unavailableFixture, 'route_denied');

    yield* admin.update(symmyJobRoutes).set({ active: false }).where(eq(symmyJobRoutes.routeId, routeId));
    const disabled = yield* scoped(owner, (store) => store.admit(request)).pipe(Effect.flip);
    expectJobStoreError(disabled, 'route_denied');
    // Separately authorized read remains usable for work already admitted before route revocation.
    expect(yield* scoped(owner, (store) => store.poll(accepted.jobId))).toEqual(Option.some(unrunnableReceipt));
    yield* admin
      .update(symmyJobRoutes)
      .set({ principalId: crypto.randomUUID() })
      .where(eq(symmyJobRoutes.routeId, routeId));
    yield* admin.insert(symmyJobRoutes).values({ ...routes, tenantId });
    expect(yield* scoped(owner, (store) => store.admit(request))).toMatchObject({
      inserted: false,
      jobId: accepted.jobId,
    });
    const unscoped = yield* openDatabase(connections.runtime.connectionString).pipe(
      Effect.flatMap((database) => database.select().from(symmyImportJobs)),
      Effect.scoped,
    );
    expect(unscoped).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.effect('answers missing runtime retention configuration as unavailable and keeps real route denials', () =>
  Effect.gen(function* verifyRetentionPreflight() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const tenantId = crypto.randomUUID();
    const principalId = crypto.randomUUID();
    const syncRouteId = crypto.randomUUID();
    const jobRouteId = crypto.randomUUID();
    const tenantScope = (principal: string): OperationalScope => {
      const { legalEntityId: _company, ...scope } = fixtureScope(tenantId, principal, crypto.randomUUID());
      return scope;
    };
    const owner = tenantScope(principalId);
    yield* Effect.addFinalizer(() =>
      admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId)).pipe(Effect.orDie),
    );
    const lifecyclePolicy = { policyId: 'preflight-retention', revision: 'v1' };
    // The enrolled operations plan neither request, so past the retention check each admission is a real denial.
    const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: [
            {
              effectKey: 'unrelated',
              operation: {
                entrypointKey: 'integration.symmy.fixture-effect',
                moduleId: 'integration.symmy',
                schemaVersion: '1',
              },
            },
          ],
          itemKey: 'enrolled',
          source: {
            entityKind: 'CUSTOMER_GROUP',
            issuerId: 'issuer',
            sourceNamespace: 'groups',
            sourceRecordId: 'any',
          },
        },
      ],
    });
    const route = {
      active: true,
      fixtureIds: ['INTERNAL_C14'],
      fixturePlan,
      lifecyclePolicy,
      mappingVersion: 'mapping-v1',
      principalId,
      routeRevision: 'route-v1',
      tenantId,
    };
    yield* admin.insert(symmyJobRoutes).values([
      { ...route, routeId: syncRouteId, routeKey: 'customerGroupsBatch' },
      { ...route, routeId: jobRouteId, routeKey: 'priceListsBatchUpsert' },
    ]);
    const syncRequest = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
      customerGroups: [
        {
          businessCode: 'WHOLESALE_BUYERS',
          code: 'wholesale',
          description: 'Wholesale buyers',
          meaningKey: 'symmy.wholesale-buyers',
          membershipCriteria: 'Assigned by the source',
          name: 'Wholesale buyers',
          purpose: 'Classification',
        },
      ],
      idempotencyKey: 'retention-preflight-sync',
      routeKey: 'customerGroupsBatch',
    });
    const jobRequest = {
      idempotencyKey: 'retention-preflight-job',
      priceFacts: { lists: [], prices: [], variants: [] },
      priceLists: Schema.decodeUnknownSync(SymmyPriceListRowsSchema)([
        {
          businessCode: 'WHOLESALE',
          code: 'wholesale',
          description: 'Wholesale prices',
          effectiveFrom: '2026-01-01T00:00:00Z',
          name: 'Wholesale',
          purpose: 'Wholesale pricing',
        },
      ]),
      routeKey: 'priceListsBatchUpsert' as const,
    };
    const entry = (routeId: string) => ({
      ...lifecyclePolicy,
      governanceLegalEntityId: crypto.randomUUID(),
      retentionMs: 86_400_000,
      routeId,
      targetLegalEntityId: null,
      tenantId,
    });
    const entries = [entry(syncRouteId), entry(jobRouteId)];
    const logged: unknown[] = [];
    const logger = Logger.layer([
      Logger.make(({ message }) => {
        logged.push(message);
      }),
    ]);
    const refusalCodes = (configured: string | undefined, caller = owner) => {
      const environment = configured === undefined ? {} : { ONTOS_SYMMY_JOB_RETENTION_POLICIES: configured };
      const attempt = <A>(run: (store: Store) => Effect.Effect<A, SymmyJobStoreError>) =>
        withScopedStore(connections.runtime.connectionString, caller, run).pipe(
          Effect.flip,
          Effect.map((error) => (Schema.is(SymmyJobStoreError)(error) ? error.code : error)),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
          Effect.provide(logger),
        );
      return Effect.all([
        attempt((store) => store.admitSync(syncRequest, crypto.randomUUID())),
        attempt((store) => store.admit(jobRequest)),
      ]);
    };

    const misconfigured = [
      undefined,
      '[]',
      JSON.stringify(entries.map((policy) => ({ ...policy, revision: 'v2' }))),
      JSON.stringify([...entries, ...entries]),
    ];
    for (const configured of misconfigured) {
      logged.length = 0;
      expect(yield* refusalCodes(configured)).toEqual(['unavailable', 'unavailable']);
      expect(logged).toEqual([
        [{ boundary: 'symmy-retention-preflight', code: 'retention_policy_not_configured' }],
        [{ boundary: 'symmy-retention-preflight', code: 'retention_policy_not_configured' }],
      ]);
    }

    logged.length = 0;
    expect(yield* refusalCodes('not-a-policy-list')).toEqual(['unavailable', 'unavailable']);
    expect(logged).toEqual([
      [{ boundary: 'symmy-retention-preflight', code: 'retention_policy_invalid' }],
      [{ boundary: 'symmy-retention-preflight', code: 'retention_policy_invalid' }],
    ]);

    // With the policy configured the same requests are refused for what the route enrolls, as before.
    logged.length = 0;
    expect(yield* refusalCodes(JSON.stringify(entries))).toEqual(['route_denied', 'route_denied']);
    // A caller without the enrollment is denied before any configuration is read.
    expect(yield* refusalCodes(undefined, tenantScope(crypto.randomUUID()))).toEqual(['route_denied', 'route_denied']);
    expect(logged).toEqual([]);

    // A route that pins no lifecycle policy is not enrolled to admit private payload.
    yield* admin.update(symmyJobRoutes).set({ lifecyclePolicy: null }).where(eq(symmyJobRoutes.tenantId, tenantId));
    expect(yield* refusalCodes(JSON.stringify(entries))).toEqual(['route_denied', 'route_denied']);
    expect(logged).toEqual([]);
    expect(yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.effect(
  'admits a full plan whose effects exceed what one insert statement can bind',
  () =>
    Effect.gen(function* verifyFullPlanAdmission() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const tenantId = crypto.randomUUID();
      const principalId = crypto.randomUUID();
      const legalEntityId = crypto.randomUUID();
      const routeId = crypto.randomUUID();
      const owner = fixtureScope(tenantId, principalId, legalEntityId);
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmyJobEffects)
          .where(eq(symmyJobEffects.tenantId, tenantId))
          .pipe(
            Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
            Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
            Effect.orDie,
          ),
      );
      // Twenty effects an item are 10,000 effect rows: more bind parameters than PostgreSQL takes in one statement.
      const effectsPerItem = 20;
      const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
        items: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS }, (_item, item) => ({
          effects: Array.from({ length: effectsPerItem }, (_effect, effect) => ({
            effectKey: `effect-${effect}`,
            operation: {
              entrypointKey: 'integration.symmy.fixture-effect',
              moduleId: 'integration.symmy',
              schemaVersion: '1',
            },
          })),
          itemKey: `item-${item}`,
          source: {
            entityKind: 'CUSTOMER_GROUP',
            issuerId: 'issuer',
            sourceNamespace: 'groups',
            sourceRecordId: `record-${item}`,
          },
        })),
      });
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['internal-full-batch'],
        fixturePlan,
        legalEntityId,
        mappingVersion: 'mapping-v1',
        principalId,
        routeId,
        routeKey: 'productsBatch',
        routeRevision: 'route-v1',
        tenantId,
      });
      const accepted = yield* withScopedStore(connections.runtime.connectionString, owner, (store) =>
        store.admit({ fixtureId: 'internal-full-batch', idempotencyKey: 'full-batch-key', routeKey: 'productsBatch' }),
      );
      expect(accepted).toMatchObject({ executionReady: true, inserted: true });
      const effects = yield* admin
        .select({ effectId: symmyJobEffects.effectId })
        .from(symmyJobEffects)
        .where(eq(symmyJobEffects.jobId, accepted.jobId));
      expect(effects).toHaveLength(SYMMY_BATCH_MAX_PLAN_ITEMS * effectsPerItem);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
  // Ten thousand effect rows take several seconds to pin and insert.
  60_000,
);

it.effect('binds deferred organization names to the exact Party assertion pinned for public customers', () =>
  Effect.gen(function* organizationIntake() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* openDatabase(connections.admin.connectionString);
    const tenantId = crypto.randomUUID();
    const principalId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    const routeId = crypto.randomUUID();
    const sourceRouteId = crypto.randomUUID();
    const route = {
      legalEntityId,
      mappingVersion: 'mapping-v1',
      principalId,
      routeId,
      routeKey: 'customersBatch' as const,
      routeRevision: 'route-v1',
      tenantId,
    };
    const scope = trustVerifiedGatewayPrincipalContext(
      { ...fixtureScope(tenantId, principalId, legalEntityId), authenticationNamespaceId: 'internal.symmy.test' },
      'a'.repeat(64),
      undefined,
      undefined,
      undefined,
      Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
        ...route,
        operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
        sourceMappingVersion: route.mappingVersion,
        sourceRouteId,
        sourceRouteRevision: route.routeRevision,
      }),
    );
    const lifecyclePolicy = { policyId: 'customer-retention', revision: 'v1' };
    const inventory = symmyRouteInventoryOf(route.routeKey);
    if (!Option.isOption(inventory) || Option.isNone(inventory)) {
      return yield* Effect.die('Missing customers inventory');
    }
    const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: inventory.value.operations.map(({ entrypointKey, moduleId, schemaVersion }, index) => ({
            effectKey: `operation-${index}`,
            operation: { entrypointKey, moduleId, schemaVersion },
          })),
          itemKey: 'customer',
          source: { entityKind: 'CUSTOMER', issuerId: 'issuer', sourceNamespace: 'customers', sourceRecordId: 'any' },
        },
      ],
      sourceRouteId,
    });
    yield* admin
      .insert(symmyJobRoutes)
      .values({ ...route, active: true, fixtureIds: ['INTERNAL_C14'], fixturePlan, lifecyclePolicy });
    yield* Effect.addFinalizer(() =>
      admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId)).pipe(Effect.orDie),
    );
    const request = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
      customerFacts: { customers: [] },
      customers: [
        {
          addresses: [],
          businessName: 'Testovaci firma s.r.o.',
          contacts: [],
          customerId: 'test-org-1',
          kind: 'ORGANIZATION',
          officialIdentifiers: [],
        },
      ],
      idempotencyKey: 'public-organization',
      routeKey: route.routeKey,
    });
    const plan = yield* withScopedStore(connections.runtime.connectionString, scope, (store) =>
      store.prepareIntake(request),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ONTOS_SYMMY_JOB_RETENTION_POLICIES: JSON.stringify([
            {
              ...lifecyclePolicy,
              governanceLegalEntityId: legalEntityId,
              retentionMs: 60_000,
              routeId,
              targetLegalEntityId: legalEntityId,
              tenantId,
            },
          ]),
        }),
      ),
    );
    const [item] = plan.items;
    const [create, names, ...rest] = item.effects;
    if (
      !Predicate.isTagged(create?.intent, 'PartyCreate') ||
      !Predicate.isTagged(names?.intent, 'AlignPartyNamesFromParty')
    ) {
      return yield* Effect.die('Expected the public Party create and deferred name alignment');
    }
    const project = (effects: typeof item.effects) =>
      projectSymmyCustomerIntake(scope, { ...plan, items: [{ ...item, effects }] });
    const organizationOnly = { admissions: [], requests: [] };
    expect(yield* project([create, ...rest])).toEqual(organizationOnly);
    expect(yield* project(item.effects)).toEqual(organizationOnly);
    const match = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
      ...create,
      intent: { ...create.intent, _tag: 'PartyMatch' as const },
      ref: { ...create.ref, operation: { ...create.ref.operation, entrypointKey: 'party.registry.match-party' } },
    });
    expect(yield* project([match, names])).toEqual(organizationOnly);
    const changed = {
      ...create,
      intent: {
        ...create.intent,
        payload: { candidate: { ...create.intent.payload.candidate, businessName: 'Other company' } },
      },
    };
    for (const effects of [
      [changed, names, ...rest],
      [create, { ...names, intent: { ...names.intent, payload: { ...names.intent.payload, firstName: 'Personal' } } }],
      [
        create,
        {
          ...names,
          intent: { ...names.intent, fromPartyEffect: { ...names.intent.fromPartyEffect, effectKey: 'other' } },
        },
      ],
      [
        create,
        {
          ...names,
          intent: {
            ...names.intent,
            payload: { ...names.intent.payload, subjectEvidence: create.intent.payload.candidate.subjectEvidence },
          },
        },
      ],
      [create, { ...names, dependsOn: [] }, ...rest],
      [
        create,
        { ...names, ref: { ...names.ref, occurrence: { ...names.ref.occurrence, occurrenceId: 'different' } } },
        ...rest,
      ],
    ]) {
      const rejected = yield* project(
        yield* Schema.decodeUnknownEffect(Schema.Array(SymmyPinnedEffectSchema))(effects),
      ).pipe(Effect.flip);
      expect(rejected).toMatchObject({ code: 'route_denied' });
    }
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);
