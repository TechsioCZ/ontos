import { NodeChildProcessSpawner, NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Cause, Context, DateTime, Effect, Exit, Layer, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { AccessIntent } from '../../src/access/decision/authority.ts';
import { makeDrizzleAccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import { makeDrizzleAccessDecisionLog } from '../../src/access/enforcement/decision-log.ts';
import { AccessIntentLive } from '../../src/access/enforcement/intent-reader.ts';
import { makeDrizzleLegalEntityCandidates } from '../../src/access/enforcement/legal-entities.ts';
import { allowOwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../src/access/ids.ts';
import { TenantIntentLoader, makeTenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { makeAccessWorkloadBindingDrizzleStore } from '../../src/access/workloads/binding-store.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { AccessWorkloadBindingIdSchema } from '../../src/access/workloads/store.ts';
import { defineAction } from '../../src/actions/definition.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { makePersistedActionTestAccessGate } from '../../src/testing/access-gate.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';
import { makeTestOperationOwner, openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The registered workload's one registry read answers its keys, its companies and the proof that the tenant owns each
 * company, and one admission asks it once. PostgreSQL proves what a scripted connection cannot: row security decides
 * the joined ownership row, and the owner transaction reads the binding again after it holds the access fence.
 *
 * PostgreSQL-backed: CI is its first run (the sharded `packages/core-runtime` integration jobs).
 */
const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const tenantA = uid(1);
const tenantB = uid(2);
const workloadA = uid(3);
const workloadB = uid(4);
const ownedCompany = uid(10);
/** An active, registered company that has no access scope: registration alone never proves ownership. */
const unscopedCompany = uid(11);
const foreignCompany = uid(12);
const authBinding = uid(20);
const storefrontBinding = uid(30);
const STOREFRONT = 'core.storefront-client';
const BACK_OFFICE = 'core.back-office-client';

let handlerRuns = 0;
const PayloadSchema = Schema.Struct({ amount: Schema.Finite });
/** A company Action only the registered Storefront client runs. */
const storefrontAction = defineAction(
  {
    accessDeclaration: fixtureActionAccess('core.shell'),
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: 'workload-authority.v1' },
    accessWorkload: { reason: 'The registered Storefront places its own orders', workloads: [STOREFRONT] },
    actionKey: 'core.shell.workload-authority.change',
    auditProfile: 'standard',
    domainErrorSchema: Schema.Never,
    domainEvents: {},
    entrypoint: defineSystemModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: 'core.shell.workload-authority.change',
      moduleKey: 'core.shell',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'required',
    owningModuleKey: 'core.shell',
    payloadSchema: PayloadSchema,
    policies: [],
    resultSchema: Schema.Struct({ total: Schema.Finite }),
    schemaVersion: '1',
  },
  (payload) =>
    Effect.sync(() => {
      handlerRuns += 1;
      return { total: payload.amount };
    }),
);

const scopeOf = (tenantId: string, principalId: string, legalEntityId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: authBinding,
    authContextRef: 'api-key:workload-company-authority',
    authMethod: 'api_key',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'workload-company-authority',
});

const seed = Effect.fn('WorkloadCompanyAuthorityTest.seed')(function* seed(admin: PgClient.PgClient) {
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values
       ($1, 'workload-a', 'Workload tenant A', 'active', 'en'), ($2, 'workload-b', 'Workload tenant B', 'active', 'en')`,
    [tenantA, tenantB],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values
       ($1, $2, 'integration', 'Storefront client A', 'active'), ($3, $4, 'integration', 'Storefront client B', 'active')`,
    [workloadA, tenantA, workloadB, tenantB],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings
       (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, provider_subject_id, subject_type, status)
     values ($1, $2, $3, 'workload-authority.fixture', 'better_auth', $4, 'api_key', 'active')`,
    [authBinding, tenantA, workloadA, authBinding],
  );
  for (const [companyId, tenantId] of [
    [ownedCompany, tenantA],
    [unscopedCompany, tenantA],
    [foreignCompany, tenantB],
  ]) {
    yield* admin.unsafe(
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
       values ($1, $2, 'Workload company', 'CZ', $3, 'active')`,
      [companyId, tenantId, companyId],
    );
  }
  for (const [index, binding] of [
    { companyId: ownedCompany, key: STOREFRONT, principalId: workloadA, tenantId: tenantA },
    { companyId: unscopedCompany, key: BACK_OFFICE, principalId: workloadA, tenantId: tenantA },
    { companyId: foreignCompany, key: STOREFRONT, principalId: workloadB, tenantId: tenantB },
  ].entries()) {
    yield* admin.unsafe(
      `insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
       values ($1, $2, $3, $4, $5, 'active')`,
      [uid(30 + index), uid(40 + index), binding.principalId, binding.tenantId, binding.key],
    );
    yield* admin.unsafe(
      `insert into core.access_workload_company_bindings
         (company_binding_id, incarnation, legal_entity_id, status, tenant_id, workload_binding_id)
       values ($1, $2, $3, 'active', $4, $5)`,
      [uid(50 + index), uid(60 + index), binding.companyId, binding.tenantId, uid(30 + index)],
    );
  }
});

/** A migrated database of this test's own, read and written by the real `ontos_runtime` login. */
const workloadDatabase = Effect.gen(function* workloadDatabase() {
  const owner = makeTestOperationOwner({ actions: [storefrontAction], moduleId: 'core.shell' });
  const snapshot = yield* owner.snapshot;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
  const executor = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(isolated.connections.runtime.connectionString),
    coreRelations,
  );
  yield* seed(admin);
  for (const [tenantId, principalId, companyId] of [
    [tenantA, workloadA, ownedCompany],
    [tenantB, workloadB, foreignCompany],
  ] as const) {
    yield* writeTestTenantScopes(executor, {
      databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      legalEntityIds: [companyId],
      principalId,
      tenantId,
    });
  }
  const database = { enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor };
  return {
    admin,
    database,
    owner,
    reader: makeDrizzleAccessWorkloadBindings(database),
    revision: snapshot.composition.revision,
  };
});

type WorkloadDatabase = Effect.Success<typeof workloadDatabase>;

/** The production Action runtime over the shipped gate readers; `beforeOwner` runs once the admission has decided. */
const actionRuntime = Effect.fn('WorkloadCompanyAuthorityTest.actionRuntime')(function* actionRuntime(
  { database, owner, reader, revision }: WorkloadDatabase,
  beforeOwner: () => Effect.Effect<void>,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const live = yield* Layer.build(
    AccessIntentLive.pipe(Layer.provide(Layer.succeed(TenantIntentLoader, makeTenantIntentLoader(database)))),
  );
  const { authorityFor, joined } = Context.get(live, AccessIntent);
  if (joined === undefined) {
    return yield* Effect.die('The shipped intent source joins the owner transaction');
  }
  const accessDecision = yield* makePersistedActionTestAccessGate({
    database,
    ports: {
      candidates: makeDrizzleLegalEntityCandidates(database),
      check: { checkBulk: () => Effect.die('A registered workload never asks the engine') },
      decisionLog: makeDrizzleAccessDecisionLog(database, crypto),
      intent: { authorityFor, joined },
      principalKinds: makeDrizzleAccessPrincipalKinds(database),
      workloadBindings: reader,
    },
  });
  return makeActionRuntime(
    { executor: database.executor },
    makeActionRepository(crypto),
    { checkActionPermission: () => Effect.die('A protected Action asks the access gate only') },
    testOperationalScopeResolver,
    {
      accessDecision,
      databaseIdentities: database.enrollment,
      moduleEntrypointGateway: openActionRuntimeOptions.moduleEntrypointGateway,
      moduleStateGate: openActionRuntimeOptions.moduleStateGate,
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: owner.ownerRegistration,
      // The runtime admits the composition after its access decision and before it opens the owner transaction.
      resolveCompositionRevision: () => beforeOwner().pipe(Effect.as(revision)),
    },
  );
});

it.layer(nativeServices, { excludeTestServices: true })('The authority of a registered workload', (suite) => {
  suite.effect(
    "proves a company's ownership from its own tenant's access scope only",
    () =>
      Effect.gen(function* ownershipUnderRowSecurity() {
        const { reader } = yield* workloadDatabase;
        const authorityOf = (scope: OperationalScope, principalId: string, tenantId: string) =>
          reader.readWorkloadAuthority({
            principalId: PrincipalIdSchema.make(principalId),
            scope,
            tenantId: TenantIdSchema.make(tenantId),
          });
        const inA = yield* authorityOf(scopeOf(tenantA, workloadA, ownedCompany), workloadA, tenantA);
        expect([...inA.workloadKeys].toSorted()).toEqual([BACK_OFFICE, STOREFRONT]);
        expect([...inA.activeCompanyIds].toSorted()).toEqual([ownedCompany, unscopedCompany]);
        expect([...(inA.ownedCompanyIds ?? [])]).toEqual([ownedCompany]);
        const inB = yield* authorityOf(scopeOf(tenantB, workloadB, foreignCompany), workloadB, tenantB);
        expect([...(inB.ownedCompanyIds ?? [])]).toEqual([foreignCompany]);
        // The question itself names the other tenant, so only row security keeps its rows out of this scope.
        const across = yield* authorityOf(scopeOf(tenantA, workloadA, ownedCompany), workloadB, tenantB);
        expect([across.workloadKeys.size, across.activeCompanyIds.size, across.ownedCompanyIds?.size]).toEqual([
          0, 0, 0,
        ]);
      }),
    120_000,
  );

  suite.effect(
    'refuses an Action whose binding was revoked after its admission allowed it',
    () =>
      Effect.gen(function* revokedBeforeOwnerFence() {
        const test = yield* workloadDatabase;
        const store = makeAccessWorkloadBindingDrizzleStore(test.database);
        const revoke = Effect.gen(function* revokeBinding() {
          yield* store.revokeBinding(scopeOf(tenantA, workloadA, ownedCompany), {
            bindingId: AccessWorkloadBindingIdSchema.make(storefrontBinding),
            revokedAt: yield* DateTime.nowAsDate,
          });
        }).pipe(Effect.orDie);
        const { correlationId: _correlationId, ...context } = scopeOf(tenantA, workloadA, ownedCompany);
        const principal = trustVerifiedGatewayPrincipalContext(context, test.revision, {
          assertion: Redacted.make('workload-company-authority'),
          audience: 'catalog',
        });
        const call = Effect.fnUntraced(function* call(idempotencyKey: string, beforeOwner: () => Effect.Effect<void>) {
          const runtime = yield* actionRuntime(test, beforeOwner);
          return yield* runtime.runAction({
            payload: { amount: 2 },
            principal,
            registration: storefrontAction,
            transport: { correlationId: idempotencyKey, idempotencyKey },
          });
        });
        const runsBefore = handlerRuns;
        expect(yield* call('bound', () => Effect.void)).toEqual({ total: 2 });
        expect(handlerRuns).toBe(runsBefore + 1);

        let revocations = 0;
        const refused = yield* Effect.exit(
          call('revoked', () =>
            Effect.sync(() => {
              revocations += 1;
            }).pipe(Effect.andThen(revoke)),
          ),
        );
        // The admission had already allowed the call: only then does the runtime ask for the composition.
        expect(revocations).toBe(1);
        const failures = Exit.isFailure(refused) ? refused.cause.reasons.filter(Cause.isFailReason) : [];
        expect(failures.map(({ error }) => Predicate.isTagged(error, 'ActionPermissionDenied'))).toEqual([true]);
        expect(handlerRuns).toBe(runsBefore + 1);
        const succeeded = yield* test.admin.unsafe<{ readonly idempotency_key: string }>(
          `select idempotency_key from core.action_invocations where tenant_id = $1 and status = 'succeeded'`,
          [tenantA],
        );
        expect(succeeded).toEqual([{ idempotency_key: 'bound' }]);
      }),
    120_000,
  );
});
