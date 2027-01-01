import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, Deferred, Fiber, Effect, Exit, Match, Option, Schema, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import {
  AuthenticationNamespaceIdSchema,
  AuthenticationNamespaceRegistrationSchema,
} from '../../src/auth/external-identity-contracts.ts';
import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
} from '../../src/auth/external-identity/verifier.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import {
  actionInvocations,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  evidenceReferences,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenants,
} from '../../src/db/schema.ts';
import type { InstalledModuleCatalog, OntosModuleDeploymentContract } from '../../src/index.ts';
import { changeTenantModuleStateAction } from '../../src/modules/actions/change-tenant-module-state.action.ts';
import { TenantModuleStateValidationUnavailableError } from '../../src/modules/tenant-module-state-errors.ts';
import { InstalledModuleCatalogService } from '../../src/modules/catalog.ts';
import {
  TENANT_MODULE_INSTALLED_WITH_EVENT,
  TenantModuleStateService,
  makeTenantModuleStateService,
} from '../../src/modules/tenant-module-state-service.ts';
import type { OperationalScopeResolverService } from '../../src/operations/context.ts';
import { OperationAuthenticationRequired, OperationContextUnavailable } from '../../src/operations/errors.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver as baseTestOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { allowTenantPermissions, openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { injectStatementFaults } from '../support/database-faults.ts';
import { makeInstalledCatalogFixture as catalogFrom } from '../support/installed-catalog.ts';

const tenantOne = '70000000-0000-4000-8000-000000000001';
const tenantTwo = '70000000-0000-4000-8000-000000000002';
const principalOne = '71000000-0000-4000-8000-000000000001';
const principalTwo = '71000000-0000-4000-8000-000000000002';
const bindingOne = '72000000-0000-4000-8000-000000000001';
const bindingTwo = '72000000-0000-4000-8000-000000000002';
const FailureTagSchema = Schema.Struct({ _tag: Schema.String });
const decodeFailureTag = Schema.decodeUnknownOption(FailureTagSchema);
const tenantIds = [tenantOne, tenantTwo] as const;
const staffAuthenticationNamespaceId = Schema.decodeSync(AuthenticationNamespaceIdSchema)('test.staff.better-auth.v1');
const authenticationNamespaceRegistry = makeAuthenticationNamespaceRegistry([
  Schema.decodeSync(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: ['core-runtime-test'],
    authenticationNamespaceId: staffAuthenticationNamespaceId,
    provider: 'test-provider',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user'],
    trustedAttesterPrincipalIds: [],
  }),
]);
const testOperationalScopeResolver: OperationalScopeResolverService = {
  resolve: (input) =>
    Effect.gen(function* registeredTestOperationalScope() {
      const namespaceId = input.principal.authenticationNamespaceId;
      if (namespaceId !== undefined) {
        const registration = yield* authenticationNamespaceRegistry
          .lookup(AuthenticationNamespaceIdSchema.make(namespaceId))
          .pipe(
            Effect.mapError(
              () =>
                new OperationContextUnavailable({
                  code: 'operation_context_unavailable',
                  reason: 'The test authentication namespace registry is unavailable',
                }),
            ),
          );
        if (Option.isNone(registration)) {
          return yield* new OperationAuthenticationRequired({
            code: 'operation_authentication_required',
            reason: 'The test authentication namespace is not registered',
          });
        }
      }
      return yield* baseTestOperationalScopeResolver.resolve(input);
    }),
};

type DatabaseService = Parameters<typeof makeActionRuntime>[0];

const installedContract = (moduleId: string): OntosModuleDeploymentContract =>
  makeModuleContractFixture({
    appId: 'test-module',
    buildMarker: 'test-build',
    description: 'Integration test module',
    displayName: 'Integration test module',
    moduleId,
    supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
  });

// State-transition tests deliberately accept arbitrary module IDs without discovery.
const installedCatalog: InstalledModuleCatalog = Object.freeze({
  ...catalogFrom(),
  getByModuleId: installedContract,
});

const withDatabase = <Value, Error, Requirements>(
  operation: (
    database: DatabaseService,
  ) => Effect.Effect<Value, Error, Requirements | InstalledModuleCatalogService | TenantModuleStateService>,
) =>
  Effect.scoped(
    Effect.gen(function* tenantModuleStateDatabaseScope() {
      const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
      const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
      return yield* operation(database).pipe(
        Effect.provideService(InstalledModuleCatalogService, {
          loadForRevision: (_compositionRevision) => Effect.succeed(installedCatalog),
        }),
        Effect.provideService(TenantModuleStateService, makeTenantModuleStateService(database)),
      );
    }),
  );

const cleanup = Effect.scoped(
  Effect.gen(function* cleanFixtures() {
    const { admin } = yield* loadDatabaseConnectionPair();
    const database = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    // Keep dependent evidence ahead of its referenced identity rows.
    for (const table of [
      dataAccessEvents,
      auditEvents,
      tenantModuleStateChanges,
      tenantModuleStates,
      // A state change's domain event references its Action invocation (core_domain_events_tenant_invocation_fk), and
      // its Outbox message and any evidence reference that event; Outbox deliveries go with their messages.
      evidenceReferences,
      outboxMessages,
      domainEvents,
      actionInvocations,
      principalAuthBindings,
      principals,
    ]) {
      yield* database.executor.delete(table).where(inArray(table.tenantId, tenantIds));
    }
    // Core retains access intent (D27): each Tenant's scope and fence, and so the Tenant, stay across runs.
  }),
);

const setup = Effect.gen(function* initializeTenantModuleStateFixtures() {
  yield* cleanup;
  yield* withDatabase((database) =>
    Effect.gen(function* insertTenantModuleStateFixtures() {
      yield* database.executor
        .insert(tenants)
        .values([
          {
            defaultLocale: 'en',
            name: 'Tenant module state one',
            slug: `tenant-module-state-${tenantOne}`,
            status: 'active',
            tenantId: tenantOne,
          },
          {
            defaultLocale: 'en',
            name: 'Tenant module state two',
            slug: `tenant-module-state-${tenantTwo}`,
            status: 'active',
            tenantId: tenantTwo,
          },
        ])
        .onConflictDoNothing();
      yield* database.executor.insert(principals).values([
        {
          displayName: 'Tenant module state principal one',
          kind: 'human',
          principalId: principalOne,
          status: 'active',
          tenantId: tenantOne,
        },
        {
          displayName: 'Tenant module state principal two',
          kind: 'human',
          principalId: principalTwo,
          status: 'active',
          tenantId: tenantTwo,
        },
      ]);
      yield* database.executor.insert(principalAuthBindings).values([
        {
          authenticationNamespaceId: staffAuthenticationNamespaceId,
          principalAuthBindingId: bindingOne,
          principalId: principalOne,
          provider: 'better_auth',
          providerSubjectId: `tenant-module-state-user-${principalOne}`,
          status: 'active',
          subjectType: 'user',
          tenantId: tenantOne,
        },
        {
          authenticationNamespaceId: staffAuthenticationNamespaceId,
          principalAuthBindingId: bindingTwo,
          principalId: principalTwo,
          provider: 'better_auth',
          providerSubjectId: `tenant-module-state-user-${principalTwo}`,
          status: 'active',
          subjectType: 'user',
          tenantId: tenantTwo,
        },
      ]);
      // The governed module-state Action runs under each Tenant's real access fence.
      yield* writeTestTenantScopes(database.executor, { principalId: principalOne, tenantId: tenantOne });
      yield* writeTestTenantScopes(database.executor, { principalId: principalTwo, tenantId: tenantTwo });
    }),
  );
});

const Fixtures = Layer.mergeAll(
  Layer.effectDiscard(Effect.acquireRelease(setup, () => cleanup.pipe(Effect.orDie))),
  Layer.succeed(AuthenticationNamespaceRegistry, authenticationNamespaceRegistry),
  NodeCrypto.layer,
);

// The protected module-state Action decides at the one gate; this suite proves module state, not authority.
const moduleStateRuntimeOptions = {
  ...openActionRuntimeOptions,
  accessDecision: makeScriptedBoundAccessGate('allowed').bound,
  contextAccess: allowTenantPermissions,
};

const allowedPermission = {
  checkActionPermission: () => Effect.succeed('allowed' as const),
};

const principal = (tenantId = tenantOne, principalId = principalOne) => ({
  authBindingId: tenantId === tenantOne ? bindingOne : bindingTwo,
  authContextRef: `better-auth-session:tenant-module-state-${principalId}`,
  authenticationNamespaceId: staffAuthenticationNamespaceId,
  authMethod: 'session' as const,
  principalId,
  tenantId,
});

const testModuleKey = (prefix: string, tenantId: string): string => `${prefix}.id-${tenantId}`;

const actionInput = (
  moduleKey: string,
  newState: (typeof changeTenantModuleStateAction.descriptor.payloadSchema)['Type']['newState'],
  idempotencyKey: string,
  trustedPrincipal = principal(),
) => ({
  payload: {
    moduleKey,
    newState,
    reason: `Integration transition to ${newState}`,
  },
  principal: trustedPrincipal,
  registration: changeTenantModuleStateAction,
  transport: {
    correlationId: `tenant-module-state-${idempotencyKey}`,
    idempotencyKey,
    targetModuleKey: moduleKey,
    targetResourceId: moduleKey,
    targetResourceType: 'tenant-module-state',
  },
});

const failureTag = <Error>(exit: Exit.Exit<unknown, Error>): string | undefined => {
  const failure = Match.value(exit).pipe(
    Match.tag('Failure', ({ cause }) => Cause.findErrorOption(cause)),
    Match.tag('Success', () => Option.none<Error>()),
    Match.exhaustive,
  );
  const tag = Option.match(failure, {
    onNone: () => Option.none<string>(),
    onSome: (error) => decodeFailureTag(error).pipe(Option.map(({ _tag }) => _tag)),
  });
  return Option.getOrUndefined(tag);
};

const verifyHistoryEvidence = (database: DatabaseService, row: typeof tenantModuleStateChanges.$inferSelect) =>
  Effect.gen(function* verifyHistoryEvidenceEffect() {
    const [invocation] = yield* database.executor
      .select()
      .from(actionInvocations)
      .where(eq(actionInvocations.actionInvocationId, row.actionInvocationId ?? ''));
    expect(invocation?.principalId).toBe(principalOne);
    expect(invocation?.status).toBe('succeeded');
    const audit = yield* database.executor
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actionInvocationId, row.actionInvocationId ?? ''));
    const access = yield* database.executor
      .select()
      .from(dataAccessEvents)
      .where(eq(dataAccessEvents.actionInvocationId, row.actionInvocationId ?? ''));
    expect(audit.some((event) => event.eventType === 'action.executed')).toBe(true);
    expect(access.length).toBe(1);
    expect(access.map((event) => event.targetResourceType)).toEqual(['tenant-module-state']);
    expect(access.every((event) => event.accessKind === 'read')).toBe(true);
  });

const tenantModuleStateTest1 = withDatabase((database) =>
  Effect.gen(function* listTenantModuleStates() {
    yield* database.executor.insert(tenantModuleStates).values([
      { moduleKey: 'list.zeta', state: 'active', tenantId: tenantOne },
      { moduleKey: 'list.alpha', state: 'active', tenantId: tenantOne },
      { moduleKey: 'list.inactive', state: 'inactive', tenantId: tenantOne },
      { moduleKey: 'list.alpha', state: 'active', tenantId: tenantTwo },
    ]);

    const service = makeTenantModuleStateService(database);
    expect(yield* service.listActiveTenantModules(tenantOne)).toEqual([
      { moduleKey: 'list.alpha', state: 'active' },
      { moduleKey: 'list.zeta', state: 'active' },
    ]);
    expect(yield* service.listActiveTenantModules(tenantTwo)).toEqual([{ moduleKey: 'list.alpha', state: 'active' }]);
    expect(yield* service.listTenantModuleStates(tenantOne)).toEqual([
      { moduleKey: 'list.alpha', state: 'active' },
      { moduleKey: 'list.inactive', state: 'inactive' },
      { moduleKey: 'list.zeta', state: 'active' },
    ]);
    expect(yield* service.listTenantModuleStates(tenantTwo)).toEqual([{ moduleKey: 'list.alpha', state: 'active' }]);
  }),
);
const tenantModuleStateTest2 = Effect.gen(function* createAndTransitionTenantModuleState() {
  const crypto = yield* SecureRandom.SecureRandom;
  const moduleKey = testModuleKey('testing', tenantOne);

  yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return Effect.gen(function* transitionSequence() {
      const created = yield* runtime.runAction(actionInput(moduleKey, 'active', 'create'));
      expect(created).toEqual({
        installedWith: [],
        moduleKey,
        newState: 'active',
        previousState: null,
      });
      const suspended = yield* runtime.runAction(actionInput(moduleKey, 'suspended', 'suspend'));
      expect(suspended).toEqual({
        installedWith: [],
        moduleKey,
        newState: 'suspended',
        previousState: 'active',
      });
      const reactivated = yield* runtime.runAction(actionInput(moduleKey, 'active', 'reactivate'));
      expect(reactivated).toEqual({
        installedWith: [],
        moduleKey,
        newState: 'active',
        previousState: 'suspended',
      });
    });
  });

  yield* withDatabase((database) =>
    Effect.gen(function* verifyTenantModuleStateHistory() {
      const [current] = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(and(eq(tenantModuleStates.tenantId, tenantOne), eq(tenantModuleStates.moduleKey, moduleKey)));
      const history = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(and(eq(tenantModuleStateChanges.tenantId, tenantOne), eq(tenantModuleStateChanges.moduleKey, moduleKey)))
        .orderBy(asc(tenantModuleStateChanges.occurredAt));
      expect(current?.state).toBe('active');
      expect(history.length).toBe(3);
      expect(
        history.map(({ changeSource, newState, previousState }) => ({
          changeSource,
          newState,
          previousState,
        })),
      ).toEqual([
        { changeSource: 'user', newState: 'active', previousState: null },
        {
          changeSource: 'user',
          newState: 'suspended',
          previousState: 'active',
        },
        {
          changeSource: 'user',
          newState: 'active',
          previousState: 'suspended',
        },
      ]);
      expect(current?.lastChangeId).toBe(history.at(-1)?.moduleStateChangeId);
      expect(history.every((row) => row.changedByPrincipalId === principalOne)).toBe(true);
      expect(history.every((row) => row.actionInvocationId !== null)).toBe(true);
      expect(history.every((row) => row.reason?.startsWith('Integration transition to ') === true)).toBe(true);

      yield* Effect.forEach(history, (row) => verifyHistoryEvidence(database, row), {
        concurrency: 1,
      });
    }),
  );
});
const tenantModuleStateTest3 = Effect.gen(function* allDeclaredTenantModuleStates() {
  const crypto = yield* SecureRandom.SecureRandom;
  const otherModuleKey = testModuleKey('other', tenantOne);
  const targetModuleKey = testModuleKey('independent', tenantOne);
  const transitionCatalog = catalogFrom(installedContract(otherModuleKey), installedContract(targetModuleKey));
  const withCatalog = <Value, Error, Requirements>(
    effect: Effect.Effect<Value, Error, Requirements | InstalledModuleCatalogService>,
  ) =>
    effect.pipe(
      Effect.provideService(InstalledModuleCatalogService, {
        loadForRevision: (_compositionRevision) => Effect.succeed(transitionCatalog),
      }),
    );

  yield* withDatabase((database) =>
    database.executor.insert(tenantModuleStates).values({
      moduleKey: otherModuleKey,
      state: 'inactive',
      tenantId: tenantOne,
    }),
  );

  yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    const states = ['active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived', 'inactive'] as const;
    return Effect.forEach(
      states,
      (state) => withCatalog(runtime.runAction(actionInput(targetModuleKey, state, `independent-${state}`))),
      { concurrency: 1, discard: true },
    );
  });

  yield* withDatabase((database) =>
    Effect.gen(function* verifyAllDeclaredStates() {
      const stateRows = yield* database.executor
        .select({
          moduleKey: tenantModuleStates.moduleKey,
          state: tenantModuleStates.state,
        })
        .from(tenantModuleStates)
        .where(inArray(tenantModuleStates.moduleKey, [otherModuleKey, targetModuleKey]));
      const historyRows = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, targetModuleKey));
      expect(Object.fromEntries(stateRows.map((row) => [row.moduleKey, row.state]))).toEqual({
        [otherModuleKey]: 'inactive',
        [targetModuleKey]: 'inactive',
      });
      expect(historyRows.map(({ newState }) => newState).toSorted()).toEqual([
        'active',
        'archived',
        'deprecated',
        'inactive',
        'quarantined',
        'read_only',
        'suspended',
      ]);
    }),
  );
});
const tenantModuleStateTest4 = Effect.gen(function* idempotentReplayAndSameStateRejection() {
  const crypto = yield* SecureRandom.SecureRandom;
  const moduleKey = testModuleKey('idempotency', tenantOne);
  const input = actionInput(moduleKey, 'active', 'same-intent');

  yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return runtime.runAction(input);
  });
  const replay = yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return Effect.exit(runtime.runAction(input));
  });
  expect(failureTag(replay)).toBe('ActionAlreadyCommitted');

  const unchanged = yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return Effect.exit(runtime.runAction(actionInput(moduleKey, 'active', 'same-state')));
  });
  expect(failureTag(unchanged)).toBe('TenantModuleStateUnchangedError');

  yield* withDatabase((database) =>
    Effect.gen(function* verifyIdempotentEvidence() {
      const history = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, moduleKey));
      expect(history.length).toBe(1);
      const unchangedInvocation = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, 'same-state'));
      expect(unchangedInvocation.length).toBe(1);
      const invocationId = unchangedInvocation[0]?.actionInvocationId ?? '';
      const unchangedAudit = yield* database.executor
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actionInvocationId, invocationId));
      expect(unchangedAudit.length).toBe(0);
      const unchangedAccess = yield* database.executor
        .select()
        .from(dataAccessEvents)
        .where(eq(dataAccessEvents.actionInvocationId, invocationId));
      expect(unchangedAccess.length).toBe(0);
    }),
  );
});
const withTenantStateWriteFailure = (database: DatabaseService): DatabaseService => {
  const transaction: DatabaseService['executor']['transaction'] = (operation) =>
    database.executor.transaction((currentTransaction) =>
      operation(currentTransaction).pipe(
        injectStatementFaults((statement) =>
          statement.startsWith('insert into "core"."tenant_module_states"')
            ? Effect.fail(
                new SqlError({
                  reason: new UnknownError({
                    cause: new Error('Injected SQL failure'),
                    message: 'Injected current-state persistence failure',
                  }),
                }),
              )
            : Effect.void,
        ),
      ),
    );
  const transactionOverride = { transaction } satisfies Pick<DatabaseService['executor'], 'transaction'>;
  const executor: DatabaseService['executor'] = Object.assign(Object.create(database.executor), transactionOverride);
  return { executor };
};
const tenantModuleStateTest5 = Effect.gen(function* rollbackFailedTenantModuleStateWrite() {
  const crypto = yield* SecureRandom.SecureRandom;
  const moduleKey = testModuleKey('rollback', tenantOne);
  const failure = yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      withTenantStateWriteFailure(database),
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return Effect.exit(runtime.runAction(actionInput(moduleKey, 'active', 'forced-failure')));
  });
  expect(failureTag(failure), Exit.isFailure(failure) ? Cause.pretty(failure.cause) : 'success').toBe(
    'TenantModuleStatePersistenceUnavailableError',
  );

  yield* withDatabase((database) =>
    Effect.gen(function* verifyFailedWriteRollback() {
      const states = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, moduleKey));
      expect(states.length).toBe(0);
      const history = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, moduleKey));
      expect(history.length).toBe(0);
      const [invocation] = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, 'forced-failure'));
      expect(invocation).toBeDefined();
      const audits = yield* database.executor
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actionInvocationId, invocation?.actionInvocationId ?? ''));
      expect(audits.length).toBe(0);
    }),
  );
});
const tenantModuleStateTest6 = Effect.gen(function* serializeConcurrentTenantModuleStateTransitions() {
  const crypto = yield* SecureRandom.SecureRandom;
  const moduleKey = testModuleKey('concurrency', tenantOne);
  yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return runtime.runAction(actionInput(moduleKey, 'inactive', 'concurrent-initial'));
  });

  const exits = yield* Effect.forEach(
    [
      ['active', 'concurrent-active'],
      ['suspended', 'concurrent-suspended'],
    ] as const,
    ([state, key]) =>
      withDatabase((database) => {
        const runtime = makeActionRuntime(
          database,
          makeActionRepository(crypto),
          allowedPermission,
          testOperationalScopeResolver,
          moduleStateRuntimeOptions,
        );
        return Effect.exit(runtime.runAction(actionInput(moduleKey, state, key)));
      }),
    { concurrency: 'unbounded' },
  );
  expect(exits.every(Exit.isSuccess)).toBe(true);

  yield* withDatabase((database) =>
    Effect.gen(function* verifySerializedTransitions() {
      const [current] = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, moduleKey));
      const history = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, moduleKey));
      expect(history.length).toBe(3);
      const last = history.find((row) => row.moduleStateChangeId === current?.lastChangeId);
      const concurrentFirst = history.find(
        (row) => row.previousState === 'inactive' && row.moduleStateChangeId !== last?.moduleStateChangeId,
      );
      expect(last).toBeDefined();
      expect(concurrentFirst).toBeDefined();
      expect(last?.previousState).toBe(concurrentFirst?.newState);
      expect(current?.state).toBe(last?.newState);
    }),
  );
});
const tenantModuleStateTest7 = Effect.gen(function* deriveTrustedTenantScope() {
  const crypto = yield* SecureRandom.SecureRandom;
  const moduleKey = testModuleKey('isolation', tenantOne);
  yield* withDatabase((database) =>
    database.executor.insert(tenantModuleStates).values({
      moduleKey,
      state: 'active',
      tenantId: tenantTwo,
    }),
  );

  yield* withDatabase((database) => {
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    return runtime.runAction(actionInput(moduleKey, 'suspended', 'tenant-isolation'));
  });

  yield* withDatabase((database) =>
    Effect.gen(function* verifyTrustedTenantScope() {
      const rows = yield* database.executor
        .select({
          state: tenantModuleStates.state,
          tenantId: tenantModuleStates.tenantId,
        })
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, moduleKey))
        .orderBy(asc(tenantModuleStates.tenantId));
      expect(Object.fromEntries(rows.map((row) => [row.tenantId, row.state]))).toEqual({
        [tenantOne]: 'suspended',
        [tenantTwo]: 'active',
      });
    }),
  );
});
const intrinsicCatalogFixture = (target: string, provider: string, transitive: string) => {
  const withDependency = (moduleId: string, dependency: string): OntosModuleDeploymentContract => {
    const base = installedContract(moduleId);
    return {
      ...base,
      manifest: {
        ...base.manifest,
        requirements: {
          coreCapabilities: [],
          intrinsic: [{ moduleId: dependency, requiredOperations: [] }],
          operations: [],
          schemaVersion: '1',
        },
      },
    };
  };
  return catalogFrom(
    withDependency(target, provider),
    withDependency(provider, transitive),
    installedContract(transitive),
  );
};

/** Runs the module-state Action against one trusted catalog. */
const runAgainst =
  (runtime: ReturnType<typeof makeActionRuntime>, trustedCatalog: InstalledModuleCatalog) =>
  (moduleKey: string, state: 'active' | 'suspended' | 'inactive', key: string) =>
    runtime.runAction(actionInput(moduleKey, state, key)).pipe(
      Effect.provideService(InstalledModuleCatalogService, {
        loadForRevision: (_revision) => Effect.succeed(trustedCatalog),
      }),
    );

const tenantModuleStateIntrinsicActivation = withDatabase((database) =>
  Effect.gen(function* intrinsicActivationStateChecks() {
    const crypto = yield* SecureRandom.SecureRandom;
    const target = testModuleKey('intrinsic-target', tenantOne);
    const provider = testModuleKey('intrinsic-provider', tenantOne);
    const transitive = testModuleKey('intrinsic-transitive', tenantOne);
    const unrelated = testModuleKey('intrinsic-unrelated', tenantOne);
    const trustedCatalog = intrinsicCatalogFixture(target, provider, transitive);
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    const run = runAgainst(runtime, trustedCatalog);
    const assertNoTargetWrites = Effect.gen(function* targetRemainsAbsent() {
      const state = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, target));
      const history = yield* database.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, target));
      expect(state).toHaveLength(0);
      expect(history).toHaveLength(0);
    });
    yield* database.executor.insert(tenantModuleStates).values([
      { moduleKey: provider, state: 'suspended', tenantId: tenantOne },
      { moduleKey: transitive, state: 'active', tenantId: tenantOne },
      { moduleKey: unrelated, state: 'active', tenantId: tenantOne },
    ]);
    const suspended = yield* Effect.exit(run(target, 'active', 'intrinsic-suspended-provider'));
    expect(failureTag(suspended)).toBe('TenantModuleStateUnsatisfiedDependencyError');
    yield* assertNoTargetWrites;
    yield* database.executor
      .update(tenantModuleStates)
      .set({ state: 'active' })
      .where(eq(tenantModuleStates.moduleKey, provider));
    yield* database.executor.delete(tenantModuleStates).where(eq(tenantModuleStates.moduleKey, transitive));
    const missing = yield* Effect.exit(run(target, 'active', 'intrinsic-missing-transitive'));
    expect(failureTag(missing)).toBe('TenantModuleStateUnsatisfiedDependencyError');
    yield* assertNoTargetWrites;
    const unavailable = yield* Effect.exit(
      runtime.runAction(actionInput(target, 'active', 'intrinsic-wrong-revision')).pipe(
        Effect.provideService(InstalledModuleCatalogService, {
          loadForRevision: (_revision) =>
            Effect.fail(
              new TenantModuleStateValidationUnavailableError({
                code: 'tenant_module_state_validation_unavailable',
                reason: 'Exact revision fixture mismatch',
              }),
            ),
        }),
      ),
    );
    expect(failureTag(unavailable)).toBe('TenantModuleStateValidationUnavailableError');
    yield* assertNoTargetWrites;
    yield* database.executor
      .insert(tenantModuleStates)
      .values({ moduleKey: transitive, state: 'active', tenantId: tenantOne });
    expect(yield* run(target, 'active', 'intrinsic-active-closure')).toMatchObject({
      moduleKey: target,
      newState: 'active',
    });
    yield* run(provider, 'suspended', 'intrinsic-provider-suspend-no-cascade');
    const independentRows = yield* database.executor
      .select()
      .from(tenantModuleStates)
      .where(inArray(tenantModuleStates.moduleKey, [target, unrelated]));
    expect(independentRows).toHaveLength(2);
    expect(independentRows.every(({ state }) => state === 'active')).toBe(true);
    yield* run('uninstalled.cleanup', 'inactive', 'intrinsic-unknown-inactive-cleanup');
  }),
);

/** A selling module whose manifest installs a tax module with it, the tax module, and a module that brings nothing. */
const installsWithCatalogFixture = (seller: string, tax: string, plain: string) => {
  const base = installedContract(seller);
  return catalogFrom(
    { ...base, manifest: { ...base.manifest, activation: { ...base.manifest.activation, installsWith: [tax] } } },
    installedContract(tax),
    installedContract(plain),
  );
};

const tenantModuleStateInstallsWith = withDatabase((database) =>
  Effect.gen(function* installsWithActivation() {
    const crypto = yield* SecureRandom.SecureRandom;
    const seller = testModuleKey('installs-with-seller', tenantOne);
    const tax = testModuleKey('installs-with-tax', tenantOne);
    const plain = testModuleKey('installs-with-plain', tenantOne);
    const trustedCatalog = installsWithCatalogFixture(seller, tax, plain);
    const runtime = makeActionRuntime(
      database,
      makeActionRepository(crypto),
      allowedPermission,
      testOperationalScopeResolver,
      moduleStateRuntimeOptions,
    );
    const run = runAgainst(runtime, trustedCatalog);
    const stateOf = (moduleKey: string) =>
      database.executor
        .select({ state: tenantModuleStates.state })
        .from(tenantModuleStates)
        .where(and(eq(tenantModuleStates.tenantId, tenantOne), eq(tenantModuleStates.moduleKey, moduleKey)));
    const historyOf = (moduleKey: string) =>
      database.executor
        .select({
          actionInvocationId: tenantModuleStateChanges.actionInvocationId,
          changedByPrincipalId: tenantModuleStateChanges.changedByPrincipalId,
          changeSource: tenantModuleStateChanges.changeSource,
          newState: tenantModuleStateChanges.newState,
          previousState: tenantModuleStateChanges.previousState,
          reason: tenantModuleStateChanges.reason,
        })
        .from(tenantModuleStateChanges)
        .where(and(eq(tenantModuleStateChanges.tenantId, tenantOne), eq(tenantModuleStateChanges.moduleKey, moduleKey)))
        .orderBy(asc(tenantModuleStateChanges.occurredAt));

    const auditsOf = (actionInvocationId: string | null | undefined) =>
      database.executor
        .select({
          auditProfile: auditEvents.auditProfile,
          authContextRef: auditEvents.authContextRef,
          authMethod: auditEvents.authMethod,
          eventType: auditEvents.eventType,
          evidenceJson: auditEvents.evidenceJson,
          outcome: auditEvents.outcome,
          outcomeCode: auditEvents.outcomeCode,
          principalId: auditEvents.principalId,
          targetModuleKey: auditEvents.targetModuleKey,
        })
        .from(auditEvents)
        .where(and(eq(auditEvents.tenantId, tenantOne), eq(auditEvents.actionInvocationId, actionInvocationId ?? '')));

    // Activating the selling module in a Tenant without the tax module installs it in the same operation, recorded as
    // the same person's change in the same Action invocation; the result names it.
    expect(yield* run(seller, 'active', 'installs-with-first')).toEqual({
      installedWith: [tax],
      moduleKey: seller,
      newState: 'active',
      previousState: null,
    });
    expect(yield* stateOf(tax)).toEqual([{ state: 'active' }]);
    const [sellerChange] = yield* historyOf(seller);
    expect(yield* historyOf(tax)).toEqual([
      {
        actionInvocationId: sellerChange?.actionInvocationId,
        changedByPrincipalId: principalOne,
        changeSource: 'user',
        newState: 'active',
        previousState: null,
        reason: `Installed with ${seller}`,
      },
    ]);
    const events = yield* database.executor
      .select({ subjectModuleKey: domainEvents.subjectModuleKey })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.tenantId, tenantOne),
          eq(domainEvents.actionInvocationId, sellerChange?.actionInvocationId ?? ''),
        ),
      );
    expect(events.map(({ subjectModuleKey }) => subjectModuleKey).toSorted()).toEqual([seller, tax].toSorted());
    // The tax module gets its own audit record next to the Action's own, by the same person, as the release audits it.
    const sellerAudits = yield* auditsOf(sellerChange?.actionInvocationId);
    expect(sellerAudits.filter(({ eventType }) => eventType === 'action.executed')).toHaveLength(1);
    expect(sellerAudits.filter(({ eventType }) => eventType !== 'action.executed')).toEqual([
      {
        auditProfile: 'sensitive',
        authContextRef: sellerAudits.find(({ eventType }) => eventType === 'action.executed')?.authContextRef ?? null,
        authMethod: 'session',
        eventType: TENANT_MODULE_INSTALLED_WITH_EVENT,
        evidenceJson: {
          compositionRevision: expect.any(String),
          installedWith: seller,
          moduleKey: tax,
          newState: 'active',
          previousState: null,
          risk: 'critical',
        },
        outcome: 'succeeded',
        outcomeCode: 'module_installed',
        principalId: principalOne,
        targetModuleKey: tax,
      },
    ]);

    // An already active tax module is left untouched when the selling module is activated again.
    yield* run(seller, 'suspended', 'installs-with-suspend');
    expect(yield* run(seller, 'active', 'installs-with-reactivate')).toMatchObject({ installedWith: [] });
    expect(yield* historyOf(tax)).toHaveLength(1);
    const reactivations = yield* historyOf(seller);
    const reactivationAudits = yield* auditsOf(reactivations.at(-1)?.actionInvocationId);
    expect(reactivationAudits.map(({ eventType }) => eventType)).toEqual(['action.executed']);

    // A state somebody set is never changed by it.
    yield* run(tax, 'suspended', 'installs-with-tax-suspended');
    yield* run(seller, 'suspended', 'installs-with-suspend-again');
    yield* run(seller, 'active', 'installs-with-reactivate-again');
    expect(yield* stateOf(tax)).toEqual([{ state: 'suspended' }]);
    expect(yield* historyOf(tax)).toHaveLength(2);

    // A module that declares nothing brings nothing, and is audited once.
    expect(yield* run(plain, 'active', 'installs-with-plain')).toMatchObject({ installedWith: [] });
    const [plainChange] = yield* historyOf(plain);
    expect((yield* auditsOf(plainChange?.actionInvocationId)).map(({ eventType }) => eventType)).toEqual([
      'action.executed',
    ]);
    const sameInvocation = yield* database.executor
      .select({ moduleKey: tenantModuleStateChanges.moduleKey })
      .from(tenantModuleStateChanges)
      .where(
        and(
          eq(tenantModuleStateChanges.tenantId, tenantOne),
          eq(tenantModuleStateChanges.actionInvocationId, plainChange?.actionInvocationId ?? ''),
        ),
      );
    expect(sameInvocation).toEqual([{ moduleKey: plain }]);
  }),
);

const tenantModuleStateIntrinsicSerialization = withDatabase((observer) =>
  Effect.gen(function* serializesIntrinsicActivationWithProviderSuspension() {
    const crypto = yield* SecureRandom.SecureRandom;
    const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
    const providerDatabase = yield* makeCoreDatabase(configuration, {
      ...DATABASE_POOLS.ownerRequest,
      maxConnections: 1,
    });
    const consumerDatabase = yield* makeCoreDatabase(configuration, {
      ...DATABASE_POOLS.ownerRequest,
      maxConnections: 1,
    });
    const target = testModuleKey('serialized-target', tenantOne);
    const provider = testModuleKey('serialized-provider', tenantOne);
    const transitive = testModuleKey('serialized-transitive', tenantOne);
    const trustedCatalog = intrinsicCatalogFixture(target, provider, transitive);
    yield* observer.executor.insert(tenantModuleStates).values([
      { moduleKey: provider, state: 'active', tenantId: tenantOne },
      { moduleKey: transitive, state: 'active', tenantId: tenantOne },
    ]);
    const [blocker] = yield* providerDatabase.executor.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`,
      'objects',
    );
    const [waiter] = yield* consumerDatabase.executor.execute<{ pid: number }>(
      sql`select pg_backend_pid() as pid`,
      'objects',
    );
    expect(blocker).toBeDefined();
    expect(waiter).toBeDefined();
    const locked = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const run = (database: DatabaseService, moduleKey: string, state: 'suspended' | 'active', key: string) =>
      makeActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        moduleStateRuntimeOptions,
      )
        .runAction(actionInput(moduleKey, state, key))
        .pipe(
          Effect.provideService(InstalledModuleCatalogService, {
            loadForRevision: (_revision) => Effect.succeed(trustedCatalog),
          }),
        );
    // Reach the consumer's actual persistence lock before suspending the provider. This rules out
    // an earlier Action-invocation foreign-key wait accidentally serving as the serialization proof.
    const consumerAtLock = yield* Deferred.make<boolean>();
    const startConsumerLock = yield* Deferred.make<boolean>();
    const consumerFiber = yield* Effect.exit(
      run(consumerDatabase, target, 'active', 'intrinsic-serialized-consumer').pipe(
        injectStatementFaults((statement) =>
          statement.includes('from "core"."tenants"') && statement.endsWith('for update')
            ? Deferred.succeed(consumerAtLock, true).pipe(Effect.andThen(Deferred.await(startConsumerLock)))
            : Effect.void,
        ),
      ),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(consumerAtLock);
    const providerFiber = yield* run(providerDatabase, provider, 'suspended', 'intrinsic-serialized-provider').pipe(
      injectStatementFaults((statement) =>
        statement.startsWith('insert into "core"."tenant_module_state_changes"')
          ? Deferred.succeed(locked, true).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(locked);
    yield* Deferred.succeed(startConsumerLock, true);
    let blocked = false;
    for (let attempt = 0; attempt < 1000 && !blocked; attempt += 1) {
      const [row] = yield* observer.executor.execute<{ blocked: boolean }>(
        sql`select ${blocker?.pid}::integer = any(pg_blocking_pids(${waiter?.pid}::integer)) as blocked`,
        'objects',
      );
      blocked = row?.blocked === true;
      if (!blocked) {
        yield* Effect.yieldNow;
      }
    }
    expect(blocked).toBe(true);
    yield* Deferred.succeed(release, true);
    yield* Fiber.join(providerFiber);
    expect(failureTag(yield* Fiber.join(consumerFiber))).toBe('TenantModuleStateUnsatisfiedDependencyError');
    expect(
      yield* observer.executor.select().from(tenantModuleStates).where(eq(tenantModuleStates.moduleKey, target)),
    ).toHaveLength(0);
    expect(
      yield* observer.executor
        .select()
        .from(tenantModuleStateChanges)
        .where(eq(tenantModuleStateChanges.moduleKey, target)),
    ).toHaveLength(0);
  }),
);

it.layer(Fixtures, { excludeTestServices: true })('tenant module state', (suite) => {
  suite.effect(
    'lists exact active rows and all states for one trusted tenant in module-key order',
    () => tenantModuleStateTest1,
  );

  suite.effect(
    'atomically creates and transitions state with truthful Action history and evidence',
    () => tenantModuleStateTest2,
  );

  suite.effect(
    'supports every declared state independently of other installed module states',
    () => tenantModuleStateTest3,
  );

  suite.effect(
    'idempotent replay and same-state rejection create no duplicate history or evidence',
    () => tenantModuleStateTest4,
  );

  suite.effect(
    'rolls back history and Action evidence when current-state persistence fails',
    () => tenantModuleStateTest5,
  );

  suite.effect('serializes concurrent transitions into one truthful history chain', () => tenantModuleStateTest6);

  suite.effect('derives tenant scope only from the trusted principal', () => tenantModuleStateTest7);
  suite.effect(
    'checks transitive intrinsic states without target/history writes on failure or outage cascades',
    () => tenantModuleStateIntrinsicActivation,
  );
  suite.effect(
    'serializes provider suspension before consumer activation under the existing tenant lock',
    () => tenantModuleStateIntrinsicSerialization,
  );
  suite.effect(
    'activation installs the modules its manifest installs with it, never changing a state somebody set',
    () => tenantModuleStateInstallsWith,
  );
});
