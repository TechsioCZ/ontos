import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import {
  Cause,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Layer,
  Exit,
  Fiber,
  Option,
  Result,
  Schema,
  Predicate,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError, UnknownError } from 'effect/sql/SqlError';
import { commitActionThenReject } from '../../src/actions/context.ts';
import type { ActionHandlerContext } from '../../src/actions/context.ts';
import { defineAction, getActionHandler, getActionServiceFactory } from '../../src/actions/definition.ts';
import {
  ActionInvocationPersistenceError,
  ActionPolicyDenied,
  ActionTransactionError,
  createActionInvocationPersistenceErrorWithCause,
} from '../../src/actions/errors.ts';
import { createDomainEventReference } from '../../src/actions/events.ts';
import type { ActionPolicy } from '../../src/actions/policy.ts';
import { defineGlobalPolicy, defineMicroverticalPolicy, denyPolicy } from '../../src/actions/policy.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import type { ActionInvocationRecord } from '../../src/actions/repository.ts';
import { OpenDatabaseTransaction, refuseInsideDatabaseTransaction } from '../../src/db/transaction-io-guard.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import type { ActionRuntimeStage } from '../../src/actions/runtime.ts';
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
  applicationCompositionAuthority,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  legalEntities,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenants,
} from '../../src/db/schema.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import { captureRequestEvidence, CurrentRequestEvidence, storedEvidence } from '../../src/http/request-evidence.ts';
import { changeTenantModuleStateAction } from '../../src/modules/actions/change-tenant-module-state.action.ts';
import {
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  openGovernedTransaction,
} from '../../src/modules/application-composition-authority.ts';
import type { InstalledModuleCatalog } from '../../src/modules/catalog.ts';
import { InstalledModuleCatalogService } from '../../src/modules/catalog.ts';
import type { OntosModuleDeploymentContract } from '../../src/modules/manifest.ts';
import { makeModuleEntrypointGateway } from '../../src/modules/module-entrypoint-gateway.ts';
import { defineSystemModuleEntrypoint, defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeModuleStateGate } from '../../src/modules/module-state-gate.ts';
import {
  TenantModuleStateService,
  makeTenantModuleStateService,
} from '../../src/modules/tenant-module-state-service.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { testOperationalScopeResolver as baseTestOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  openActionRuntimeOptions,
  makeTestOperationOwner,
} from '../support/action-runtime-options.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { injectStatementFaults } from '../support/database-faults.ts';
import { makeObservedRecording, observeBlocked } from '../support/observed-recording.ts';
import type { OperationalScopeResolverService } from '../../src/operations/context.ts';
import { OperationAuthenticationRequired, OperationContextUnavailable } from '../../src/operations/errors.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';
import { ownerContractProjection } from '../../src/modules/owner-contract-projection.ts';

const TestPersistenceErrorContract = Schema.TaggedStruct('TestPersistenceError', {
  reason: Schema.String,
});
type TestPersistenceErrorSelf = typeof TestPersistenceErrorContract.Type;
const TestPersistenceError = Schema.TaggedError<TestPersistenceErrorSelf>()('TestPersistenceError', {
  reason: Schema.String,
});

const TestDomainRejectedContract = Schema.TaggedStruct('TestDomainRejected', {
  reason: Schema.String,
});
type TestDomainRejectedSelf = typeof TestDomainRejectedContract.Type;
const TestDomainRejected = Schema.TaggedError<TestDomainRejectedSelf>()('TestDomainRejected', {
  reason: Schema.String,
});

const TestStateIdSchema = Schema.String.pipe(Schema.brand('TestStateId'));
const ActionPolicyDeniedFailureSchema = Schema.TaggedStruct('ActionPolicyDenied', {
  policyReasonCode: Schema.String,
  reason: Schema.String,
});
const decodeActionPolicyDeniedFailure = Schema.decodeUnknownOption(ActionPolicyDeniedFailureSchema);

const staffAuthenticationNamespaceId = Schema.decodeSync(AuthenticationNamespaceIdSchema)('test.staff.better-auth.v1');

/** Bind the exact late-created TEST definition; original controlled options and native bindings stay explicit. */
const makeRegisteredTestActionRuntime = (
  ...parameters: Parameters<typeof makeActionRuntime>
): ReturnType<typeof makeActionRuntime> => {
  const [database, repository, permission, scope, options] = parameters;
  const runtime = makeActionRuntime(database, repository, permission, scope, options);
  return {
    ...runtime,
    runAction: (input) => {
      const ownerRegistration =
        options.ownerRegistration ??
        makeTestOperationOwner({
          actions: [input.registration],
          moduleId: input.registration.descriptor.owningModuleKey,
        }).ownerRegistration;
      return makeActionRuntime(database, repository, permission, scope, { ...options, ownerRegistration }).runAction(
        input,
      );
    },
  };
};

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
const makeActionRuntimeSuite = Effect.gen(function* makeActionRuntimeSuite() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const legalEntityId = yield* crypto.uuidV4();
  const principalId = yield* crypto.uuidV4();
  const authBindingId = yield* crypto.uuidV4();
  const principal = {
    authBindingId,
    authContextRef: `better-auth-session:${authBindingId}`,
    authenticationNamespaceId: staffAuthenticationNamespaceId,
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  } as const;
  return { authBindingId, crypto, legalEntityId, principal, principalId, tenantId };
});

class ActionRuntimeSuite extends Context.Service<ActionRuntimeSuite, Effect.Success<typeof makeActionRuntimeSuite>>()(
  '@app/core-runtime/tests/integration/action-runtime.test/ActionRuntimeSuite',
) {}

const transport = (idempotencyKey: string, targetResourceId = 'primary') => ({
  correlationId: `integration-${idempotencyKey}`,
  idempotencyKey,
  targetModuleKey: 'core.shell',
  targetResourceId,
  targetResourceType: 'test-state',
});

const inventoryStockContract: OntosModuleDeploymentContract = makeModuleContractFixture({
  appId: 'inventory-stock',
  buildMarker: 'integration-test',
  description: 'Inventory integration fixture',
  displayName: 'Inventory',
  moduleId: 'inventory.stock',
  supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'],
});

const inventoryInstalledCatalog: InstalledModuleCatalog = Object.freeze({
  contracts: Object.freeze([inventoryStockContract]),
  deploymentAppIds: Object.freeze(['inventory-stock']),
  deploymentStatuses: Object.freeze([
    {
      appId: 'inventory-stock',
      moduleId: 'inventory.stock',
      status: 'available' as const,
    },
  ]),
  getByDeploymentAppId: (appId: string) => (appId === 'inventory-stock' ? inventoryStockContract : undefined),
  getByModuleId: (moduleId: string) => (moduleId === 'inventory.stock' ? inventoryStockContract : undefined),
  getContractProjection: (moduleId: string) =>
    moduleId === 'inventory.stock'
      ? Result.getOrThrow(
          ownerContractProjection(
            inventoryStockContract.manifest.requirements,
            inventoryStockContract.manifest.publicSurface.operationContracts ?? [],
          ),
        )
      : undefined,
  moduleIds: Object.freeze(['inventory.stock']),
  outboxSubscriptions: Object.freeze([]),
});

const allowedPermission = {
  checkActionPermission: () => Effect.succeed('allowed' as const),
};

const withDatabase = <Value, Failure, Requirements>(
  execute: (database: ContextServiceContract) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.scoped(
    Effect.gen(function* databaseScope() {
      const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
      const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
      return yield* execute(database);
    }),
  );

type ContextServiceContract = Parameters<typeof makeActionRuntime>[0];

const withTransactionOverride = (
  database: ContextServiceContract,
  override: Pick<ContextServiceContract['executor'], 'transaction'>,
): ContextServiceContract => ({
  executor: Object.assign(Object.create(database.executor), override),
});

/**
 * Tracks which transaction is the Action commit transaction: invocation recording opens its own
 * tenant-scoped transactions first, and only the commit transaction reports `database_scope_installed`.
 */
const makeCommitTransactionTracker = () => {
  let commitStageSeen = false;
  return {
    /** Reports and clears whether the transaction body that just finished was the commit transaction. */
    consume: () => {
      const wasCommit = commitStageSeen;
      commitStageSeen = false;
      return wasCommit;
    },
    options: {
      ...openActionRuntimeOptions,
      onStage: (stage: ActionRuntimeStage) => {
        if (stage === 'database_scope_installed') {
          commitStageSeen = true;
        }
      },
    },
  };
};

/**
 * Runs every transaction normally except the Action commit transaction, which dies with `failure` once
 * it ends: after committing, or after a forced rollback when `outcome` is `rolled_back`.
 */
const loseCommitAcknowledgement = (
  database: ContextServiceContract,
  tracker: ReturnType<typeof makeCommitTransactionTracker>,
  failure: SqlError,
  outcome: 'committed' | 'rolled_back',
) =>
  ({
    transaction: (transactionBody) =>
      Effect.suspend(() => {
        let isCommit = false;
        const settleBody = Effect.suspend(() => {
          isCommit = tracker.consume();
          return isCommit && outcome === 'rolled_back'
            ? Effect.die(new Error('force rollback after the transaction body'))
            : Effect.void;
        });
        const settleTransaction = Effect.suspend(() => (isCommit ? Effect.die(failure) : Effect.void));
        return database.executor
          .transaction((transaction) => transactionBody(transaction).pipe(Effect.tap(settleBody)))
          .pipe(
            Effect.tap(settleTransaction),
            Effect.catchCause((cause) => (isCommit ? Effect.die(failure) : Effect.failCause(cause))),
          );
      }),
  }) satisfies Pick<ContextServiceContract['executor'], 'transaction'>;

const invocationEvidence = (database: ContextServiceContract, key: string) =>
  Effect.gen(function* readInvocationEvidence() {
    const [invocation] = yield* database.executor
      .select()
      .from(actionInvocations)
      .where(eq(actionInvocations.idempotencyKey, key));
    expect(invocation).toBeDefined();
    if (invocation === undefined) {
      throw new Error('Expected invocation');
    }
    const audits = yield* database.executor
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actionInvocationId, invocation.actionInvocationId));
    return { audits, invocation };
  });

const persistedActionEvidence = (database: ContextServiceContract, key: string, moduleStateKey: string) =>
  Effect.gen(function* persistedActionEvidenceProgram() {
    const { tenantId } = yield* ActionRuntimeSuite;
    return yield* Effect.all([
      database.executor.select().from(tenantModuleStates).where(eq(tenantModuleStates.moduleKey, moduleStateKey)),
      database.executor.select().from(actionInvocations).where(eq(actionInvocations.idempotencyKey, key)),
      database.executor.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)),
      database.executor.select().from(dataAccessEvents).where(eq(dataAccessEvents.tenantId, tenantId)),
      database.executor.select().from(domainEvents).where(eq(domainEvents.subjectResourceId, moduleStateKey)),
      database.executor.select().from(outboxMessages).where(eq(outboxMessages.tenantId, tenantId)),
    ]);
  });

const EvidencePersistenceStageSchema = Schema.Literals([
  'audit',
  'data-access',
  'domain-event',
  'invocation-success',
  'outbox',
]);
type EvidencePersistenceStage = typeof EvidencePersistenceStageSchema.Type;

const withEvidencePersistenceFailure = (
  database: ContextServiceContract,
  stage: EvidencePersistenceStage,
): ContextServiceContract => {
  const transactionOverride = {
    transaction: (transactionBody) =>
      database.executor.transaction((transaction) => {
        const table = {
          audit: 'audit_events',
          'data-access': 'data_access_events',
          'domain-event': 'domain_events',
          'invocation-success': 'action_invocations',
          outbox: 'outbox_messages',
        }[stage];
        const statementPrefix =
          stage === 'invocation-success'
            ? 'update "core"."action_invocations" set "status" = $1, "completed_at"'
            : `insert into "core"."${table}"`;
        return transactionBody(transaction).pipe(
          injectStatementFaults((statement) =>
            statement.startsWith(statementPrefix)
              ? Effect.fail(
                  new SqlError({
                    reason: new UnknownError({
                      cause: new Error('Injected SQL failure'),
                      message: `Injected ${stage} persistence failure`,
                    }),
                  }),
                )
              : Effect.void,
          ),
        );
      }),
  } satisfies Pick<ContextServiceContract['executor'], 'transaction'>;
  return withTransactionOverride(database, transactionOverride);
};

const liveModuleStateOptions = (database: ContextServiceContract) => {
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService(database));
  return {
    ...openActionRuntimeOptions,
    // The protected Core module-state Action decides at the one gate; this suite proves module state, not authority.
    accessDecision: makeScriptedBoundAccessGate('allowed').bound,
    contextAccess: allowTenantPermissions,
    moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
    moduleStateGate,
  };
};

const prepareTestOwnerRows = Effect.fn(function* integrationProgram1(
  database: ContextServiceContract,
  /** Tenant scopes are installed only through the shared runtime identity, never the admin login. */
  scopes: ContextServiceContract = database,
) {
  const { authBindingId, legalEntityId, principalId, tenantId } = yield* ActionRuntimeSuite;
  yield* database.executor.insert(tenants).values({
    defaultLocale: 'en',
    name: 'Action Runtime Integration',
    slug: `action-runtime-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* database.executor.insert(legalEntities).values({
    legalEntityId,
    legalName: 'Action Runtime Integration',
    registrationCountry: 'CZ',
    registrationNumber: tenantId,
    status: 'active',
    tenantId,
  });
  yield* database.executor.insert(principals).values({
    displayName: 'Action Runtime Integration',
    kind: 'human',
    principalId,
    status: 'active',
    tenantId,
  });
  yield* database.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: staffAuthenticationNamespaceId,
    principalAuthBindingId: authBindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: `action-runtime-${principalId}`,
    status: 'active',
    subjectType: 'user',
    tenantId,
  });
  yield* database.executor.insert(tenantModuleStates).values({
    moduleKey: 'inventory.stock',
    state: 'active',
    tenantId,
  });
  // The governed module-state Action runs under the Tenant's real access fence.
  yield* writeTestTenantScopes(scopes.executor, { principalId, tenantId });
});
const prepare = withDatabase(prepareTestOwnerRows);

const cleanup = Effect.scoped(
  Effect.gen(function* cleanFixtures() {
    const { admin } = yield* loadDatabaseConnectionPair();
    const database = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
    const { tenantId } = yield* ActionRuntimeSuite;
    yield* Effect.forEach(
      [
        outboxMessages,
        domainEvents,
        dataAccessEvents,
        auditEvents,
        tenantModuleStateChanges,
        tenantModuleStates,
        actionInvocations,
        principalAuthBindings,
        principals,
        legalEntities,
      ],
      (table) => database.executor.delete(table).where(eq(table.tenantId, tenantId)),
      { discard: true },
    );
    // Core retains access intent (D27): the Tenant's scope and fence, and so the Tenant, stay.
  }),
);

const TestDomainEvents = {
  'test-state.changed': Schema.Struct({ value: Schema.String }),
};

interface TestActionServices {
  readonly transaction: ScopedTransactionExecutor;
}
type TestActionContext = ActionHandlerContext<typeof TestDomainEvents, TestActionServices>;

interface RegistrationOptions {
  readonly actionKey: string;
  readonly completionGate?: Deferred.Deferred<null>;
  readonly idempotency?: 'optional' | 'required';
  readonly mode?: 'commit-reject' | 'orphan-outbox' | 'reject' | 'success';
  readonly moduleStateKey: string;
  readonly onExecute?: (context: TestActionContext) => void;
  readonly onExecuteEffect?: Effect.Effect<unknown>;
  readonly policies?: readonly ActionPolicy<{ readonly value: string }, 'core.shell'>[];
}

const makeRegistration = ({
  actionKey,
  completionGate,
  idempotency = 'required',
  mode = 'success',
  moduleStateKey,
  onExecute,
  onExecuteEffect,
  policies = [],
}: RegistrationOptions) =>
  defineAction(
    {
      accessDeclaration: fixtureActionAccess('core.shell'),
      accessEvidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: 'action-runtime.integration.v1',
      },
      actionKey,
      auditProfile: 'standard',
      domainErrorSchema: Schema.Union([TestDomainRejected, TestPersistenceError]),
      domainEvents: TestDomainEvents,
      entrypoint: defineSystemModuleEntrypoint({
        access: 'write',
        authorization: {
          kind: 'action_execution',
          provisioning: 'tenant_membership_default',
        },
        entrypointKey: actionKey,
        moduleKey: 'core.shell',
        role: 'action',
      }),
      idempotency,
      legalEntityScope: 'optional',
      owningModuleKey: 'core.shell',
      payloadSchema: Schema.Struct({ value: Schema.String }),
      policies,
      resultSchema: Schema.Struct({
        stateId: TestStateIdSchema,
        value: Schema.String,
      }),
      schemaVersion: '1',
    },
    Effect.fn(function* integrationHandler(payload, context: TestActionContext) {
      onExecute?.(context);
      if (onExecuteEffect !== undefined) {
        yield* onExecuteEffect;
      }
      const inserted = yield* context.services.transaction
        .insert(tenantModuleStates)
        .values({
          moduleKey: moduleStateKey,
          state: 'active',
          tenantId: context.scope.tenantId,
        })
        .returning({
          tenantModuleStateId: tenantModuleStates.tenantModuleStateId,
        })
        .pipe(Effect.mapError(() => new TestPersistenceError({ reason: 'test business write failed' })));

      yield* context.recordDataAccess({
        accessKind: 'read',
        queryHash: `lookup-${moduleStateKey}`,
        resultCount: 0,
        servingModuleKey: 'core.shell',
        targetModuleKey: 'core.shell',
        targetResourceId: moduleStateKey,
        targetResourceType: 'test-state',
      });

      if (mode === 'orphan-outbox') {
        yield* context.addOutboxMessage(createDomainEventReference(), {
          payloadJson: { value: payload.value },
          producerModuleKey: 'core.shell',
          topic: 'test-state.project',
        });
      }

      const domainEvent = yield* context.addDomainEvent({
        eventType: 'test-state.changed',
        payloadJson: { value: payload.value },
        producerModuleKey: 'core.shell',
        subjectModuleKey: 'core.shell',
        subjectResourceId: moduleStateKey,
        subjectResourceType: 'test-state',
      });
      yield* context.addOutboxMessage(domainEvent, {
        payloadJson: { value: payload.value },
        producerModuleKey: 'core.shell',
        topic: 'test-state.project',
      });

      if (completionGate !== undefined) {
        yield* Deferred.await(completionGate);
      }
      if (mode === 'reject') {
        return yield* new TestDomainRejected({
          reason: 'test domain rejection',
        });
      }
      if (mode === 'commit-reject') {
        return commitActionThenReject(new TestDomainRejected({ reason: 'test committed domain rejection' }));
      }

      const [row] = inserted;
      if (row === undefined) {
        return yield* new TestPersistenceError({
          reason: 'test write returned no row',
        });
      }
      return {
        stateId: TestStateIdSchema.make(row.tenantModuleStateId),
        value: payload.value,
      };
    }),
    (transaction) => Effect.succeed({ transaction }),
  );

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const hasFailure = <Failure>(exit: Exit.Exit<unknown, Failure>, tag: string): boolean =>
  Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), Predicate.isTagged(tag));

const testProgram1 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram3(database) {
      const { crypto, principal } = yield* ActionRuntimeSuite;
      yield* database.executor
        .update(tenantModuleStates)
        .set({ state: 'active' })
        .where(eq(tenantModuleStates.moduleKey, 'inventory.stock'));

      const policyReached = yield* Deferred.make<null>();
      const continuePolicy = yield* Deferred.make<null>();
      let handlerExecutions = 0;
      const action = defineAction(
        {
          accessDeclaration: fixtureActionAccess('inventory.stock'),
          accessEvidencePolicy: {
            captureMode: 'metadata_only',
            policyKey: 'inventory.stock.concurrent-gate.v1',
          },
          actionKey: 'inventory.stock.concurrent-gate',
          auditProfile: 'standard',
          domainErrorSchema: Schema.Never,
          domainEvents: {},
          entrypoint: defineTenantModuleEntrypoint({
            access: 'write',
            authorization: {
              kind: 'action_execution',
              provisioning: 'tenant_membership_default',
            },
            entrypointKey: 'inventory.stock.concurrent-gate',
            moduleKey: 'inventory.stock',
            role: 'action',
          }),
          idempotency: 'required',
          legalEntityScope: 'optional',
          owningModuleKey: 'inventory.stock',
          payloadSchema: Schema.Void,
          policies: [
            defineGlobalPolicy({
              evaluate: Effect.fn(function* pauseBetweenGates() {
                yield* Deferred.succeed(policyReached, null);
                yield* Deferred.await(continuePolicy);
              }),
              policyKey: 'global.pause-between-module-gates.v1',
            }),
          ],
          resultSchema: Schema.Void,
          schemaVersion: '1',
        },
        () =>
          Effect.sync(() => {
            handlerExecutions += 1;
          }),
      );
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        liveModuleStateOptions(database),
      );
      const firstAttempt = yield* runtime
        .runAction({
          payload: undefined,
          principal,
          registration: action,
          transport: transport('business-module-concurrent-gate'),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(policyReached);
      yield* runtime
        .runAction({
          payload: {
            expectedState: 'active',
            moduleKey: 'inventory.stock',
            newState: 'suspended',
            reason: 'integration locked recheck',
          },
          principal,
          registration: changeTenantModuleStateAction,
          transport: transport('business-module-suspend'),
        })
        .pipe(
          Effect.provideService(InstalledModuleCatalogService, {
            loadForRevision: (_compositionRevision) => Effect.succeed(inventoryInstalledCatalog),
          }),
          Effect.provideService(TenantModuleStateService, makeTenantModuleStateService(database)),
        );
      yield* Deferred.succeed(continuePolicy, null);
      const denied = yield* Fiber.join(firstAttempt);
      expect(hasFailure(denied, 'ModuleStateDeniedError')).toBe(true);
      expect(handlerExecutions).toBe(0);

      const [openInvocation] = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, 'business-module-concurrent-gate'));
      expect(openInvocation).toBeDefined();
      if (openInvocation === undefined) {
        throw new Error('Expected openInvocation');
      }
      expect(openInvocation.completedAt).toBeNull();
      const deniedEvidence = yield* database.executor
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actionInvocationId, openInvocation.actionInvocationId));
      expect(deniedEvidence).toHaveLength(0);

      yield* runtime
        .runAction({
          payload: {
            expectedState: 'suspended',
            moduleKey: 'inventory.stock',
            newState: 'active',
            reason: 'integration recovery',
          },
          principal,
          registration: changeTenantModuleStateAction,
          transport: transport('business-module-reactivate'),
        })
        .pipe(
          Effect.provideService(InstalledModuleCatalogService, {
            loadForRevision: (_compositionRevision) => Effect.succeed(inventoryInstalledCatalog),
          }),
          Effect.provideService(TenantModuleStateService, makeTenantModuleStateService(database)),
        );
      yield* runtime.runAction({
        payload: undefined,
        principal,
        registration: action,
        transport: transport('business-module-concurrent-gate'),
      });
      expect(handlerExecutions).toBe(1);
    }),
  );

const testProgram2 = Effect.fn(function* integrationProgram4() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const key = 'atomic-success';
  const moduleStateKey = `test.${key}.${tenantId}`;

  yield* withDatabase(
    Effect.fn(function* integrationProgram5(database) {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const requestEvidence = yield* captureRequestEvidence({
        cookies: {},
        headers: { 'x-real-ip': '192.0.2.7' },
        method: 'POST',
        peerAddress: Option.none(),
        url: '/actions/atomic-success',
      });
      const result = yield* runtime
        .runAction({
          payload: { value: 'committed' },
          principal,
          registration: makeRegistration({
            actionKey: 'core.shell.test.atomic-success',
            moduleStateKey,
          }),
          transport: transport(key, moduleStateKey),
        })
        .pipe(Effect.provideService(CurrentRequestEvidence, requestEvidence));

      const [states, invocations, audits, accesses, events, messages] = yield* persistedActionEvidence(
        database,
        key,
        moduleStateKey,
      );

      expect(result.value).toBe('committed');
      expect(states).toHaveLength(1);
      expect(invocations[0]?.requestEvidence).toEqual(storedEvidence(requestEvidence, { authMethod: 'session' }));
      expect(
        accesses.find((row) => row.actionInvocationId === invocations[0]?.actionInvocationId)?.requestEvidence,
      ).toEqual(storedEvidence(requestEvidence, { authMethod: 'session' }));
      expect(invocations[0]?.status).toBe('succeeded');
      expect(invocations[0]?.completedAt).toBeTruthy();
      expect(invocations[0]?.committedReplyJson).toEqual({
        encoded: { stateId: result.stateId, value: 'committed' },
        kind: 'result',
      });
      expect(audits.filter((row) => row.actionInvocationId === invocations[0]?.actionInvocationId)).toHaveLength(1);
      expect(accesses.filter((row) => row.actionInvocationId === invocations[0]?.actionInvocationId)).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(messages.filter((row) => row.domainEventId === events[0]?.domainEventId)).toHaveLength(1);
      expect((events[0]?.tenantSequenceNo ?? 0) > 0).toBe(true);

      // A same-key retry answers the saved reply and writes nothing.
      let replayExecutions = 0;
      const replay = yield* runtime.runAction({
        payload: { value: 'committed' },
        principal,
        registration: makeRegistration({
          actionKey: 'core.shell.test.atomic-success',
          moduleStateKey,
          onExecute: () => {
            replayExecutions += 1;
          },
        }),
        savedReply: 'answer',
        transport: transport(key, moduleStateKey),
      });
      const [replayStates, replayInvocations, replayAudits, replayAccesses, replayEvents, replayMessages] =
        yield* persistedActionEvidence(database, key, moduleStateKey);
      expect(replay).toEqual(result);
      expect(replayExecutions).toBe(0);
      expect(replayStates).toHaveLength(states.length);
      expect(replayInvocations).toHaveLength(invocations.length);
      expect(replayAudits).toHaveLength(audits.length);
      expect(replayAccesses).toHaveLength(accesses.length);
      expect(replayEvents).toHaveLength(events.length);
      expect(replayMessages).toHaveLength(messages.length);

      // The same key with another payload stays a request-hash conflict.
      const conflict = yield* Effect.exit(
        runtime.runAction({
          payload: { value: 'different' },
          principal,
          registration: makeRegistration({ actionKey: 'core.shell.test.atomic-success', moduleStateKey }),
          transport: transport(key, moduleStateKey),
        }),
      );
      expect(hasFailure(conflict, 'ActionRequestHashConflict')).toBe(true);
    }),
  );
});

const testProgram3 = Effect.fn(function* integrationProgram6() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const key = 'policy-allowed';
  const moduleStateKey = `test.${key}.${tenantId}`;
  const observed: string[] = [];
  const policy = defineGlobalPolicy<{ readonly value: string }>({
    evaluate: () => {
      observed.push('policy');
      return Effect.void;
    },
    policyKey: 'global.integration-allowed.v1',
  });

  yield* withDatabase(
    Effect.fn(function* integrationProgram7(database) {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      yield* runtime.runAction({
        payload: { value: 'committed' },
        principal,
        registration: makeRegistration({
          actionKey: 'core.shell.test.policy-allowed',
          moduleStateKey,
          onExecute: () => observed.push('handler'),
          policies: [policy],
        }),
        transport: transport(key, moduleStateKey),
      });

      const { audits, invocation } = yield* invocationEvidence(database, key);

      expect(observed).toEqual(['policy', 'handler']);
      expect(invocation.status).toBe('succeeded');
      expect(audits).toHaveLength(2);
      const policyAudit = audits.find((row) => row.eventType === 'action.policy_checked');
      const executionAudit = audits.find((row) => row.eventType === 'action.executed');
      expect(policyAudit?.outcome).toBe('allowed');
      expect(policyAudit?.outcomeStage).toBe('policy');
      expect(executionAudit?.outcome).toBe('succeeded');
      expect(executionAudit?.outcomeStage).toBe('execution');
      expect(encodeJson(policyAudit?.evidenceJson).includes('committed')).toBe(false);
      expect(encodeJson(policyAudit?.evidenceJson).includes(policy.policyKey)).toBe(true);
    }),
  );
});

const testCommittedDomainRejection = Effect.fn(function* committedDomainRejectionIntegration() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const key = 'committed-domain-rejection';
  const moduleStateKey = `test.${key}.${tenantId}`;

  yield* withDatabase(
    Effect.fn(function* verifyCommittedDomainRejection(database) {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const rejection = yield* Effect.flip(
        runtime.runAction({
          payload: { value: 'durable-rejection-evidence' },
          principal,
          registration: makeRegistration({
            actionKey: 'core.shell.test.committed-domain-rejection',
            mode: 'commit-reject',
            moduleStateKey,
          }),
          transport: transport(key, moduleStateKey),
        }),
      );

      const [states, invocations, audits, accesses, events, messages] = yield* persistedActionEvidence(
        database,
        key,
        moduleStateKey,
      );

      expect(Predicate.isTagged(rejection, 'TestDomainRejected')).toBe(true);
      expect(states).toHaveLength(1);
      expect(invocations).toHaveLength(1);
      expect(invocations[0]?.status).toBe('succeeded');
      expect(invocations[0]?.completedAt).toBeTruthy();
      expect(audits.filter((row) => row.actionInvocationId === invocations[0]?.actionInvocationId)).toHaveLength(1);
      expect(accesses.filter((row) => row.actionInvocationId === invocations[0]?.actionInvocationId)).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(messages.filter((row) => row.domainEventId === events[0]?.domainEventId)).toHaveLength(1);
      expect(invocations[0]?.committedReplyJson).toEqual({
        encoded: { _tag: 'TestDomainRejected', reason: 'test committed domain rejection' },
        kind: 'rejection',
      });

      // A same-key retry fails again with the saved domain rejection and writes nothing.
      const replayed = yield* Effect.flip(
        runtime.runAction({
          payload: { value: 'durable-rejection-evidence' },
          principal,
          registration: makeRegistration({
            actionKey: 'core.shell.test.committed-domain-rejection',
            mode: 'commit-reject',
            moduleStateKey,
          }),
          savedReply: 'answer',
          transport: transport(key, moduleStateKey),
        }),
      );
      const [replayStates, , replayAudits, , replayEvents] = yield* persistedActionEvidence(
        database,
        key,
        moduleStateKey,
      );
      expect(replayed).toEqual(rejection);
      expect(replayStates).toHaveLength(states.length);
      expect(replayAudits).toHaveLength(audits.length);
      expect(replayEvents).toHaveLength(events.length);
    }),
  );
});

const testProgram4 = Effect.fn(function* integrationProgram8() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const scenarios = [
    {
      actionKey: 'core.shell.test.policy-denied-global',
      key: 'policy-denied-global',
      makeRegistration(handler: () => void) {
        const policy = defineGlobalPolicy<{ readonly value: string }>({
          evaluate: () => Effect.fail(denyPolicy('tenant_suspended', 'This tenant is suspended — contact support')),
          policyKey: 'global.tenant-active.v1',
        });
        return makeRegistration({
          actionKey: this.actionKey,
          moduleStateKey: `test.${this.key}.${tenantId}`,
          onExecute: handler,
          policies: [policy],
        });
      },
      reason: 'This tenant is suspended — contact support',
      reasonCode: 'tenant_suspended',
    },
    {
      actionKey: 'inventory.stock.policy-denied-local',
      key: 'policy-denied-local',
      makeRegistration(handler: () => void) {
        const policy = defineMicroverticalPolicy<{ readonly value: string }, 'inventory.stock'>({
          evaluate: () => Effect.fail(denyPolicy('stock_locked', 'Stock is locked for reconciliation')),
          owningModuleKey: 'inventory.stock',
          policyKey: 'inventory.stock.unlocked.v1',
        });
        return defineAction(
          {
            accessDeclaration: fixtureActionAccess('inventory.stock'),
            accessEvidencePolicy: {
              captureMode: 'metadata_only',
              policyKey: 'action-runtime.integration.v1',
            },
            actionKey: this.actionKey,
            auditProfile: 'standard',
            domainErrorSchema: Schema.Union([TestDomainRejected, TestPersistenceError]),
            domainEvents: {
              'test-state.changed': Schema.Struct({ value: Schema.String }),
            },
            entrypoint: defineTenantModuleEntrypoint({
              access: 'write',
              authorization: {
                kind: 'action_execution',
                provisioning: 'tenant_membership_default',
              },
              entrypointKey: this.actionKey,
              moduleKey: 'inventory.stock',
              role: 'action',
            }),
            idempotency: 'required',
            legalEntityScope: 'optional',
            owningModuleKey: 'inventory.stock',
            payloadSchema: Schema.Struct({ value: Schema.String }),
            policies: [policy],
            resultSchema: Schema.Struct({
              stateId: TestStateIdSchema,
              value: Schema.String,
            }),
            schemaVersion: '1',
          },
          (payload, _context: TestActionContext) => {
            handler();
            return Effect.succeed({
              stateId: TestStateIdSchema.make('unreachable'),
              value: payload.value,
            });
          },
          (transaction) => Effect.succeed({ transaction }),
        );
      },
      reason: 'Stock is locked for reconciliation',
      reasonCode: 'stock_locked',
    },
  ] as const;

  yield* withDatabase(
    Effect.fn(function* integrationProgram9(database) {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      yield* Effect.forEach(
        scenarios,
        Effect.fn(function* integrationProgram10(scenario) {
          let handlerExecutions = 0;
          const beforeMessages = yield* database.executor
            .select()
            .from(outboxMessages)
            .where(eq(outboxMessages.tenantId, tenantId));
          const actionEffect = runtime.runAction({
            payload: { value: 'must-not-persist' },
            principal,
            registration: scenario.makeRegistration(() => {
              handlerExecutions += 1;
            }),
            transport: transport(scenario.key, `test.${scenario.key}.${tenantId}`),
          });
          const exit = yield* Effect.exit(actionEffect);
          const failure = Exit.isFailure(exit)
            ? exit.cause.pipe(Cause.findErrorOption, Option.flatMap(decodeActionPolicyDeniedFailure))
            : Option.none();
          expect(hasFailure(exit, 'ActionPolicyDenied')).toBe(true);
          if (Option.isSome(failure)) {
            expect(failure.value.policyReasonCode).toBe(scenario.reasonCode);
          }
          expect(handlerExecutions).toBe(0);

          const [invocation] = yield* database.executor
            .select()
            .from(actionInvocations)
            .where(eq(actionInvocations.idempotencyKey, scenario.key));
          expect(invocation).toBeDefined();
          if (invocation === undefined) {
            throw new Error('Expected invocation');
          }
          const [audits, accesses, events, states] = yield* Effect.all([
            database.executor
              .select()
              .from(auditEvents)
              .where(eq(auditEvents.actionInvocationId, invocation.actionInvocationId)),
            database.executor
              .select()
              .from(dataAccessEvents)
              .where(eq(dataAccessEvents.actionInvocationId, invocation.actionInvocationId)),
            database.executor
              .select()
              .from(domainEvents)
              .where(eq(domainEvents.actionInvocationId, invocation.actionInvocationId)),
            database.executor
              .select()
              .from(tenantModuleStates)
              .where(eq(tenantModuleStates.moduleKey, `test.${scenario.key}.${tenantId}`)),
          ]);
          const messages = yield* database.executor
            .select()
            .from(outboxMessages)
            .where(eq(outboxMessages.tenantId, tenantId));

          expect(invocation.status).toBe('rejected');
          expect(invocation.completedAt).toBeTruthy();
          expect(audits).toHaveLength(2);
          for (const eventType of ['action.policy_checked', 'action.rejected']) {
            const audit = audits.find((row) => row.eventType === eventType);
            expect(audit?.outcome).toBe('denied');
            expect(audit?.outcomeStage).toBe('policy');
            expect(audit?.outcomeCode).toBe(scenario.reasonCode);
          }
          expect(encodeJson(audits).includes(scenario.reason)).toBe(false);
          expect(accesses).toHaveLength(0);
          expect(events).toHaveLength(0);
          expect(states).toHaveLength(0);
          expect(messages).toHaveLength(beforeMessages.length);
        }),
        { discard: true },
      );
    }),
  );
});

const testProgram5 = Effect.fn(function* integrationProgram11() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const policy = defineGlobalPolicy<{ readonly value: string }>({
    evaluate: () => Effect.fail(denyPolicy('blocked', 'This operation is blocked')),
    policyKey: 'global.blocked.v1',
  });

  yield* withDatabase(
    Effect.fn(function* integrationProgram12(database) {
      const stages = ['audit', 'invocation-success'] as const;
      yield* Effect.forEach(
        stages,
        Effect.fn(function* integrationProgram13(stage) {
          const key = `policy-finalization-${stage}`;
          let handlerExecutions = 0;
          const runtime = makeRegisteredTestActionRuntime(
            withEvidencePersistenceFailure(database, stage),
            makeActionRepository(crypto),
            allowedPermission,
            testOperationalScopeResolver,
            openActionRuntimeOptions,
          );
          const exit = yield* Effect.exit(
            runtime.runAction({
              payload: { value: 'must-not-persist' },
              principal,
              registration: makeRegistration({
                actionKey: `core.shell.test.${key}`,
                moduleStateKey: `test.${key}.${tenantId}`,
                onExecute: () => {
                  handlerExecutions += 1;
                },
                policies: [policy],
              }),
              transport: transport(key),
            }),
          );
          const { audits, invocation } = yield* invocationEvidence(database, key);

          expect(
            hasFailure(exit, 'ActionInvocationPersistenceError'),
            Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'success',
          ).toBeTruthy();
          expect(handlerExecutions).toBe(0);
          expect(invocation.status).toBe('received');
          expect(invocation.completedAt).toBeNull();
          expect(audits).toHaveLength(0);
        }),
        { discard: true },
      );
    }),
  );
});

const testProgram6 = Effect.fn(function* integrationProgram14() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const scenarios = [
    {
      actionKey: 'core.shell.test.domain-rejection',
      expectedTag: 'TestDomainRejected',
      key: 'domain-rejection',
      mode: 'reject',
    },
    {
      actionKey: 'core.shell.test.evidence-failure',
      expectedTag: 'ActionTransactionError',
      key: 'evidence-failure',
      mode: 'success',
    },
    {
      actionKey: 'core.shell.test.orphan-outbox',
      expectedTag: 'ActionCollectorError',
      key: 'orphan-outbox',
      mode: 'orphan-outbox',
    },
  ] as const;

  yield* withDatabase((database) =>
    Effect.forEach(
      scenarios,
      Effect.fn(function* integrationProgram15(scenario) {
        const moduleStateKey = `test.${scenario.key}.${tenantId}`;
        const runtime = makeRegisteredTestActionRuntime(
          scenario.key === 'evidence-failure' ? withEvidencePersistenceFailure(database, 'audit') : database,
          makeActionRepository(crypto),
          allowedPermission,
          testOperationalScopeResolver,
          openActionRuntimeOptions,
        );
        const exit = yield* Effect.exit(
          runtime.runAction({
            payload: { value: scenario.key },
            principal,
            registration: makeRegistration({
              actionKey: scenario.actionKey,
              mode: scenario.mode,
              moduleStateKey,
            }),
            transport: transport(scenario.key, moduleStateKey),
          }),
        );

        const states = yield* database.executor
          .select()
          .from(tenantModuleStates)
          .where(eq(tenantModuleStates.moduleKey, moduleStateKey));
        const invocations = yield* database.executor
          .select()
          .from(actionInvocations)
          .where(eq(actionInvocations.idempotencyKey, scenario.key));
        const invocationId = invocations[0]?.actionInvocationId;
        const committedEvidence =
          invocationId === undefined
            ? []
            : yield* database.executor
                .select()
                .from(auditEvents)
                .where(eq(auditEvents.actionInvocationId, invocationId));
        const committedAccesses =
          invocationId === undefined
            ? []
            : yield* database.executor
                .select()
                .from(dataAccessEvents)
                .where(eq(dataAccessEvents.actionInvocationId, invocationId));
        const committedEvents =
          invocationId === undefined
            ? []
            : yield* database.executor
                .select()
                .from(domainEvents)
                .where(eq(domainEvents.actionInvocationId, invocationId));

        expect(hasFailure(exit, scenario.expectedTag)).toBe(true);
        expect(states).toHaveLength(0);
        expect(invocations[0]?.status).toBe('received');
        expect(invocations[0]?.completedAt).toBeNull();
        expect(committedEvidence).toHaveLength(0);
        expect(committedAccesses).toHaveLength(0);
        expect(committedEvents).toHaveLength(0);
      }),
      { discard: true },
    ),
  );
});

const testProgram7 = Effect.fn(function* integrationProgram16() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const stages: readonly EvidencePersistenceStage[] = [
    'audit',
    'data-access',
    'domain-event',
    'outbox',
    'invocation-success',
  ];
  const allowedPolicy = defineGlobalPolicy<{ readonly value: string }>({
    evaluate: () => Effect.void,
    policyKey: 'global.atomic-success-evidence.v1',
  });

  yield* withDatabase((database) =>
    Effect.forEach(
      stages,
      Effect.fn(function* integrationProgram17(stage) {
        const key = `evidence-${stage}`;
        const moduleStateKey = `test.${key}.${tenantId}`;
        const beforeOutbox = yield* database.executor
          .select()
          .from(outboxMessages)
          .where(eq(outboxMessages.tenantId, tenantId));
        const runtime = makeRegisteredTestActionRuntime(
          withEvidencePersistenceFailure(database, stage),
          makeActionRepository(crypto),
          allowedPermission,
          testOperationalScopeResolver,
          openActionRuntimeOptions,
        );
        const exit = yield* Effect.exit(
          runtime.runAction({
            payload: { value: stage },
            principal,
            registration: makeRegistration({
              actionKey: `core.shell.test.${key}`,
              moduleStateKey,
              policies: stage === 'audit' ? [allowedPolicy] : [],
            }),
            transport: transport(key, moduleStateKey),
          }),
        );

        const states = yield* database.executor
          .select()
          .from(tenantModuleStates)
          .where(eq(tenantModuleStates.moduleKey, moduleStateKey));
        const [invocation] = yield* database.executor
          .select()
          .from(actionInvocations)
          .where(eq(actionInvocations.idempotencyKey, key));
        expect(invocation).toBeDefined();
        const invocationId = invocation?.actionInvocationId ?? '';
        const [audits, accesses, events, afterOutbox] = yield* Effect.all([
          database.executor.select().from(auditEvents).where(eq(auditEvents.actionInvocationId, invocationId)),
          database.executor
            .select()
            .from(dataAccessEvents)
            .where(eq(dataAccessEvents.actionInvocationId, invocationId)),
          database.executor.select().from(domainEvents).where(eq(domainEvents.actionInvocationId, invocationId)),
          database.executor.select().from(outboxMessages).where(eq(outboxMessages.tenantId, tenantId)),
        ]);

        expect(hasFailure(exit, 'ActionTransactionError'), stage).toBe(true);
        expect(states.length, stage).toBe(0);
        expect(invocation?.status, stage).toBe('received');
        expect(invocation?.completedAt, stage).toBe(null);
        expect(audits.length, stage).toBe(0);
        expect(accesses.length, stage).toBe(0);
        expect(events.length, stage).toBe(0);
        expect(afterOutbox.length, stage).toBe(beforeOutbox.length);
      }),
      { discard: true },
    ),
  );
});

const testProgram8 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram18(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      let evaluations = 0;
      let handlerExecutions = 0;
      const policy = defineGlobalPolicy<{ readonly value: string }>({
        evaluate: () => {
          evaluations += 1;
          return Effect.fail(denyPolicy('terminal_rejection', 'This rejection is terminal'));
        },
        policyKey: 'global.terminal-rejection.v1',
      });
      const key = 'policy-terminal-retry';
      const action = makeRegistration({
        actionKey: 'core.shell.test.policy-terminal-retry',
        moduleStateKey: `test.${key}.${tenantId}`,
        onExecute: () => {
          handlerExecutions += 1;
        },
        policies: [policy],
      });
      const input = {
        payload: { value: 'same' },
        principal,
        registration: action,
        transport: transport(key),
      };
      const first = yield* Effect.exit(runtime.runAction(input));
      const retry = yield* Effect.flip(runtime.runAction(input));
      const { audits, invocation } = yield* invocationEvidence(database, key);

      expect(hasFailure(first, 'ActionPolicyDenied')).toBe(true);
      expect(Schema.is(ActionPolicyDenied)(retry) && retry.policyReasonCode).toBe('terminal_rejection');
      expect(evaluations).toBe(1);
      expect(handlerExecutions).toBe(0);
      expect(invocation.status).toBe('rejected');
      expect(audits).toHaveLength(2);

      let concurrentEvaluations = 0;
      const concurrentKey = 'policy-terminal-concurrent';
      const concurrentPoliciesReached = yield* Deferred.make<null>();
      const concurrentPolicy = defineGlobalPolicy<{ readonly value: string }>({
        evaluate: Effect.fn(function* delayedDenial() {
          concurrentEvaluations += 1;
          if (concurrentEvaluations === 2) {
            yield* Deferred.succeed(concurrentPoliciesReached, null);
          }
          yield* Deferred.await(concurrentPoliciesReached);
          return yield* denyPolicy('concurrent_rejection', 'Concurrent request rejected');
        }),
        policyKey: 'global.concurrent-rejection.v1',
      });
      const concurrentInput = {
        payload: { value: 'same' },
        principal,
        registration: makeRegistration({
          actionKey: 'core.shell.test.policy-terminal-concurrent',
          moduleStateKey: `test.${concurrentKey}.${tenantId}`,
          onExecute: () => {
            handlerExecutions += 1;
          },
          policies: [concurrentPolicy],
        }),
        transport: transport(concurrentKey),
      };
      const concurrent = yield* Effect.all(
        [Effect.exit(runtime.runAction(concurrentInput)), Effect.exit(runtime.runAction(concurrentInput))],
        { concurrency: 'unbounded' },
      );
      const [concurrentInvocation] = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, concurrentKey));
      expect(concurrentInvocation).toBeDefined();
      if (concurrentInvocation === undefined) {
        throw new Error('Expected concurrentInvocation');
      }
      const concurrentAudits = yield* database.executor
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.actionInvocationId, concurrentInvocation.actionInvocationId));

      expect(concurrent).toHaveLength(2);
      for (const outcome of concurrent) {
        expect(hasFailure(outcome, 'ActionPolicyDenied')).toBe(true);
      }
      expect(concurrentEvaluations).toBe(2);
      expect(handlerExecutions).toBe(0);
      expect(concurrentInvocation.status).toBe('rejected');
      expect(concurrentAudits).toHaveLength(2);
    }),
  );

const testProgram9 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram19(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const repository = makeActionRepository(crypto);
      const allowedRuntime = makeRegisteredTestActionRuntime(
        database,
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const deniedRuntime = makeRegisteredTestActionRuntime(
        database,
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const handlerStarted = yield* Deferred.make<null>();
      const denialEvaluated = yield* Deferred.make<null>();
      const key = 'policy-loses-to-success';
      const moduleStateKey = `test.${key}.${tenantId}`;
      const actionKey = 'core.shell.test.policy-loses-to-success';
      const allowed = makeRegistration({
        actionKey,
        completionGate: denialEvaluated,
        moduleStateKey,
        onExecuteEffect: Deferred.succeed(handlerStarted, null),
      });
      const denial = defineGlobalPolicy<{ readonly value: string }>({
        evaluate: () =>
          Deferred.succeed(denialEvaluated, null).pipe(
            Effect.andThen(Effect.fail(denyPolicy('late_denial', 'This denial arrived too late'))),
          ),
        policyKey: 'global.late-denial.v1',
      });
      const denied = makeRegistration({
        actionKey,
        moduleStateKey,
        policies: [denial],
      });
      const sharedInput = {
        payload: { value: 'same' },
        principal,
        savedReply: 'answer' as const,
        transport: transport(key, moduleStateKey),
      };

      const success = yield* Effect.forkScoped(allowedRuntime.runAction({ ...sharedInput, registration: allowed }));
      yield* Deferred.await(handlerStarted);
      const rejected = yield* deniedRuntime
        .runAction({ ...sharedInput, registration: denied })
        .pipe(Effect.exit, Effect.forkScoped);
      const [successResult, rejectedExit] = yield* Effect.all([Fiber.join(success), Fiber.join(rejected)], {
        concurrency: 'unbounded',
      });
      const { audits, invocation } = yield* invocationEvidence(database, key);

      expect(successResult.value).toBe('same');
      // The loser's denial found the invocation already committed, so it is a same-key retry of a
      // committed Action: it answers the saved reply, and its denial is recorded nowhere.
      expect(Exit.isSuccess(rejectedExit) && rejectedExit.value.value).toBe('same');
      expect(invocation.status).toBe('succeeded');
      expect(audits.filter((row) => row.eventType === 'action.rejected')).toHaveLength(0);
    }),
  );

const testProgram10 = () =>
  withDatabase(
    Effect.fn(function* concurrencyProof(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const handlerStarted = yield* Deferred.make<null>();
      const handlerRelease = yield* Deferred.make<null>();
      const secondPermissionChecked = yield* Deferred.make<null>();
      let permissionChecks = 0;
      const concurrentAllowedPermission = {
        checkActionPermission: Effect.fn(function* recordPermissionCheck() {
          permissionChecks += 1;
          if (permissionChecks === 2) {
            yield* Deferred.succeed(secondPermissionChecked, null);
          }
          return 'allowed' as const;
        }),
      };
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        concurrentAllowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      let executions = 0;
      const concurrentKey = 'concurrent-once';
      const concurrentModule = `test.concurrent.${tenantId}`;
      const concurrentInput = {
        payload: { value: 'same' },
        principal,
        registration: makeRegistration({
          actionKey: 'core.shell.test.concurrent',
          completionGate: handlerRelease,
          moduleStateKey: concurrentModule,
          onExecute: () => {
            executions += 1;
          },
          onExecuteEffect: Deferred.succeed(handlerStarted, null),
        }),
        savedReply: 'answer' as const,
        transport: transport(concurrentKey, concurrentModule),
      };
      const firstAttempt = yield* Effect.exit(runtime.runAction(concurrentInput)).pipe(Effect.forkChild);
      yield* Deferred.await(handlerStarted);
      const secondAttempt = yield* Effect.exit(runtime.runAction(concurrentInput)).pipe(Effect.forkChild);
      yield* Deferred.await(secondPermissionChecked);
      yield* Deferred.succeed(handlerRelease, null);
      const concurrentResults = yield* Effect.all([Fiber.join(firstAttempt), Fiber.join(secondAttempt)]);

      // The attempt that waited on the invocation lock answers the saved reply of the one that committed.
      expect(executions).toBe(1);
      const [firstExit, secondExit] = concurrentResults;
      expect(firstExit !== undefined && Exit.isSuccess(firstExit)).toBe(true);
      expect(secondExit !== undefined && Exit.isSuccess(secondExit)).toBe(true);
      const committedReply = firstExit !== undefined && Exit.isSuccess(firstExit) ? firstExit.value : undefined;
      expect(secondExit !== undefined && Exit.isSuccess(secondExit) ? secondExit.value : undefined).toEqual(
        committedReply,
      );

      const committedRetry = yield* runtime.runAction({
        ...concurrentInput,
        transport: {
          ...concurrentInput.transport,
          correlationId: 'integration-concurrent-retry',
          traceId: 'retry-trace',
        },
      });
      expect(committedRetry).toEqual(committedReply);
      expect(executions).toBe(1);
      const concurrentEvidence = yield* persistedActionEvidence(database, concurrentKey, concurrentModule);
      const [concurrentStates, concurrentInvocations, concurrentAudits, , concurrentEvents] = concurrentEvidence;
      expect(concurrentStates).toHaveLength(1);
      expect(concurrentInvocations).toHaveLength(1);
      expect(
        concurrentAudits.filter(
          (row) =>
            row.actionInvocationId === concurrentInvocations[0]?.actionInvocationId &&
            row.eventType === 'action.executed',
        ),
      ).toHaveLength(1);
      expect(
        concurrentEvents.filter((row) => row.actionInvocationId === concurrentInvocations[0]?.actionInvocationId),
      ).toHaveLength(1);

      const conflict = yield* Effect.exit(
        runtime.runAction({
          ...concurrentInput,
          payload: { value: 'different' },
        }),
      );
      expect(hasFailure(conflict, 'ActionRequestHashConflict')).toBe(true);

      const openKey = 'open-retry';
      const openModule = `test.open-retry.${tenantId}`;
      const rejected = yield* Effect.exit(
        runtime.runAction({
          payload: { value: 'retryable' },
          principal,
          registration: makeRegistration({
            actionKey: 'core.shell.test.open-retry',
            mode: 'reject',
            moduleStateKey: openModule,
          }),
          transport: transport(openKey, openModule),
        }),
      );
      expect(hasFailure(rejected, 'TestDomainRejected')).toBe(true);

      const retried = yield* runtime.runAction({
        payload: { value: 'retryable' },
        principal,
        registration: makeRegistration({
          actionKey: 'core.shell.test.open-retry',
          moduleStateKey: openModule,
        }),
        transport: transport(openKey, openModule),
      });
      expect(retried.value).toBe('retryable');
    }),
  );

const keylessTransport = (name: string) => ({
  correlationId: `integration-${name}`,
  targetModuleKey: 'core.shell',
  targetResourceId: 'primary',
  targetResourceType: 'test-state',
});

const testKeylessInvocations = () =>
  withDatabase(
    Effect.fn(function* keylessInvocations(database) {
      const { crypto, principal, principalId, tenantId } = yield* ActionRuntimeSuite;
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const actionKey = 'core.shell.test.keyless';
      const run = (name: string) =>
        runtime.runAction({
          payload: { value: 'same' },
          principal,
          registration: makeRegistration({
            actionKey,
            idempotency: 'optional',
            moduleStateKey: `test.${name}.${tenantId}`,
          }),
          transport: keylessTransport(name),
        });
      const first = yield* run('keyless-first');
      const second = yield* run('keyless-second');

      // Without a key nothing is a retry: the same request runs again and is recorded again.
      expect(first.value).toBe('same');
      expect(second.stateId).not.toBe(first.stateId);
      const invocations = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(and(eq(actionInvocations.tenantId, tenantId), eq(actionInvocations.actionKey, actionKey)));
      expect(invocations).toHaveLength(2);
      expect(new Set(invocations.map(({ correlationId }) => correlationId))).toEqual(
        new Set(['integration-keyless-first', 'integration-keyless-second']),
      );
      for (const invocation of invocations) {
        expect(invocation).toMatchObject({
          committedReplyJson: null,
          idempotencyKey: null,
          principalId,
          status: 'succeeded',
          targetModuleKey: 'core.shell',
          targetResourceId: 'primary',
          targetResourceType: 'test-state',
        });
        expect(invocation.startedAt).toBeInstanceOf(Date);
        expect(invocation.completedAt).toBeInstanceOf(Date);
      }
    }),
  );

const reportRecordedId =
  (recorded: Deferred.Deferred<string>) =>
  ({ actionInvocationId }: ActionInvocationRecord) =>
    Deferred.succeed(recorded, actionInvocationId);

const sessionWaitsFor = (database: ContextServiceContract, blocker: number, waiter: number) => () =>
  database.executor
    .execute<{ readonly blocked: boolean }>(
      sql`select ${blocker}::integer = any(pg_blocking_pids(${waiter}::integer)) as blocked`,
      'objects',
    )
    .pipe(Effect.map(([status]) => status?.blocked === true));

const testUncommittedInvocationRace = () =>
  withDatabase(
    Effect.fn(function* uncommittedInvocationRace(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const repository = makeActionRepository(crypto);
      const release = yield* Deferred.make<null>();
      const key = 'uncommitted-invocation-race';
      const moduleStateKey = `test.${key}.${tenantId}`;
      let executions = 0;
      const registration = makeRegistration({
        actionKey: 'core.shell.test.uncommitted-invocation-race',
        moduleStateKey,
        onExecute: () => {
          executions += 1;
        },
      });
      /** Runs the Action, reports the session that records its invocation and may hold that session's commit. */
      const attempt = Effect.fn(function* startAttempt(beforeCommit: Effect.Effect<unknown>) {
        const recorded = yield* Deferred.make<string>();
        const { observe, signalsOf } = yield* makeObservedRecording(beforeCommit);
        const observedRepository: typeof repository = {
          ...repository,
          createOrResolveInvocation: (executor, input) =>
            repository.createOrResolveInvocation(observe(executor), input).pipe(Effect.tap(reportRecordedId(recorded))),
        };
        const runtime = makeRegisteredTestActionRuntime(
          database,
          observedRepository,
          allowedPermission,
          testOperationalScopeResolver,
          openActionRuntimeOptions,
        );
        const fiber = yield* runtime
          .runAction({
            payload: { value: 'same' },
            principal,
            registration,
            savedReply: 'answer' as const,
            transport: transport(key, moduleStateKey),
          })
          .pipe(Effect.forkScoped);
        return { ...signalsOf(fiber), fiber, recorded: Deferred.await(recorded) };
      });

      yield* Effect.gen(function* raceTwoSessions() {
        const winner = yield* attempt(release.pipe(Deferred.await));
        yield* winner.inserted;
        const loser = yield* attempt(Effect.void);
        const [winnerPid, loserPid] = [yield* winner.session, yield* loser.session];
        expect(loserPid).not.toBe(winnerPid);
        const blocked = yield* observeBlocked(sessionWaitsFor(database, winnerPid, loserPid));
        // The second insert waits for the uncommitted first one, which no lookup can see yet.
        expect(blocked).toBe(true);
        expect(executions).toBe(0);
        expect(
          yield* database.executor.select().from(actionInvocations).where(eq(actionInvocations.idempotencyKey, key)),
        ).toEqual([]);

        yield* Deferred.succeed(release, null);
        const [winnerReply, loserReply] = yield* Effect.all([Fiber.join(winner.fiber), Fiber.join(loser.fiber)]);
        expect(loserReply).toEqual(winnerReply);
        expect(executions).toBe(1);
        const [states, invocations, audits, , events] = yield* persistedActionEvidence(database, key, moduleStateKey);
        expect(states).toHaveLength(1);
        expect(invocations).toHaveLength(1);
        expect(events).toHaveLength(1);
        const winnerId = yield* winner.recorded;
        expect(yield* loser.recorded).toBe(winnerId);
        expect(invocations[0]).toMatchObject({ actionInvocationId: winnerId, status: 'succeeded' });
        expect(
          audits.filter((row) => row.actionInvocationId === winnerId && row.eventType === 'action.executed'),
        ).toHaveLength(1);
      }).pipe(Effect.ensuring(Deferred.succeed(release, null)));
    }),
  );

const testProgram11 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram20(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const firstCommitRelease = yield* Deferred.make<null>();
      const firstFlushed = yield* Deferred.make<null>();
      const secondInsertStarted = yield* Deferred.make<null>();
      const commitTracker = makeCommitTransactionTracker();
      const delayedTransaction = {
        transaction: (transactionBody) =>
          database.executor.transaction(
            Effect.fn(function* delayCommit(transaction) {
              const result = yield* transactionBody(transaction);
              if (commitTracker.consume()) {
                yield* Deferred.succeed(firstFlushed, null);
                yield* Deferred.await(firstCommitRelease);
              }
              return result;
            }),
          ),
      } satisfies Pick<ContextServiceContract['executor'], 'transaction'>;
      const delayedExecutor: ContextServiceContract['executor'] = Object.assign(
        Object.create(database.executor),
        delayedTransaction,
      );
      const repository = makeActionRepository(crypto);
      const firstRuntime = makeRegisteredTestActionRuntime(
        { executor: delayedExecutor },
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        commitTracker.options,
      );
      const secondRuntime = makeRegisteredTestActionRuntime(
        database,
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const firstModule = `test.sequence.first.${tenantId}`;
      const secondModule = `test.sequence.second.${tenantId}`;

      const first = yield* Effect.forkScoped(
        firstRuntime.runAction({
          payload: { value: 'first' },
          principal,
          registration: makeRegistration({
            actionKey: 'core.shell.test.sequence-first',
            moduleStateKey: firstModule,
          }),
          transport: transport('sequence-first', firstModule),
        }),
      );
      yield* Deferred.await(firstFlushed);

      // The first Action has written its event and not committed. An insert that references the Tenant does not wait.
      yield* database.executor.transaction((transaction) =>
        transaction.execute(sql`set local lock_timeout = '1s'`, 'objects').pipe(
          Effect.andThen(
            transaction.insert(auditEvents).values({
              auditProfile: 'standard',
              authMethod: 'system',
              eventType: 'test.beside-uncommitted-event',
              outcome: 'succeeded',
              outcomeCode: 'test',
              outcomeStage: 'execution',
              tenantId,
            }),
          ),
        ),
      );

      let secondCompleted = false;
      const second = yield* Effect.forkScoped(
        secondRuntime
          .runAction({
            payload: { value: 'second' },
            principal,
            registration: makeRegistration({
              actionKey: 'core.shell.test.sequence-second',
              moduleStateKey: secondModule,
            }),
            transport: transport('sequence-second', secondModule),
          })
          .pipe(
            injectStatementFaults(() => Deferred.succeed(secondInsertStarted, null).pipe(Effect.asVoid)),
            Effect.ensuring(
              Effect.sync(() => {
                secondCompleted = true;
              }),
            ),
          ),
      );

      yield* Deferred.await(secondInsertStarted);
      expect(secondCompleted).toBe(false);

      yield* Deferred.succeed(firstCommitRelease, null);
      yield* Effect.forEach([first, second], Fiber.join, {
        concurrency: 'unbounded',
      });

      const events = yield* database.executor.select().from(domainEvents).where(eq(domainEvents.tenantId, tenantId));
      const firstEvent = events.find((event) => event.subjectResourceId === firstModule);
      const secondEvent = events.find((event) => event.subjectResourceId === secondModule);

      expect(firstEvent).toBeDefined();
      if (firstEvent === undefined) {
        throw new Error('Expected firstEvent');
      }
      expect(secondEvent).toBeDefined();
      if (secondEvent === undefined) {
        throw new Error('Expected secondEvent');
      }
      expect(firstEvent.tenantSequenceNo < secondEvent.tenantSequenceNo).toBeTruthy();
    }),
  );

const testProgram12 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram21(database) {
      const { authBindingId, crypto, principal, principalId, tenantId } = yield* ActionRuntimeSuite;
      const repository = makeActionRepository(crypto);
      const key = 'lost-acknowledgement';
      const moduleStateKey = `test.lost-ack.${tenantId}`;
      const actionRegistration = makeRegistration({
        actionKey: 'core.shell.test.lost-ack',
        moduleStateKey,
      });

      const acknowledgementLost = new SqlError({
        reason: new ConnectionError({ cause: { code: '08007' } }),
      });
      const commitTracker = makeCommitTransactionTracker();
      const uncertainTransaction = loseCommitAcknowledgement(database, commitTracker, acknowledgementLost, 'committed');

      const uncertainRuntime = makeRegisteredTestActionRuntime(
        withTransactionOverride(database, uncertainTransaction),
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        commitTracker.options,
      );
      const first = yield* Effect.exit(
        uncertainRuntime.runAction({
          payload: { value: 'committed-with-lost-ack' },
          principal,
          registration: actionRegistration,
          transport: transport(key, moduleStateKey),
        }),
      );
      expect(hasFailure(first, 'ActionCommitIndeterminate')).toBe(true);

      const resolvingRuntime = makeRegisteredTestActionRuntime(
        database,
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const invocations = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, key));
      const invocationId = invocations[0]?.actionInvocationId;
      expect(invocationId).toBeDefined();
      const wrongActionResolution = yield* Effect.exit(
        resolvingRuntime.resolveActionCommit({
          expectedActionKey: 'commerce.inventory.define-source-provisioning-policy',
          invocationId,
          principal,
        }),
      );
      const unauthorizedResolution = yield* Effect.exit(
        resolvingRuntime.resolveActionCommit({
          invocationId,
          principal: {
            ...principal,
            principalId: yield* crypto.uuidV4(),
          },
        }),
      );
      const unavailableRuntime = makeRegisteredTestActionRuntime(
        database,
        {
          ...repository,
          resolveInvocation: () =>
            Effect.fail(
              new ActionInvocationPersistenceError({
                code: 'action_invocation_persistence_failed',
                reason: 'test database unavailable',
              }),
            ),
        },
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const unavailableResolution = yield* Effect.exit(
        unavailableRuntime.resolveActionCommit({
          invocationId,
          principal,
        }),
      );
      const committedResolution = yield* Effect.flip(
        resolvingRuntime.resolveActionCommit({
          expectedActionKey: actionRegistration.descriptor.actionKey,
          invocationId,
          principal,
        }),
      );
      // The reply of the commit whose acknowledgement was lost is answered from the saved reply.
      const resolved = yield* resolvingRuntime.runAction({
        payload: { value: 'committed-with-lost-ack' },
        principal,
        registration: actionRegistration,
        savedReply: 'answer',
        transport: transport(key, moduleStateKey),
      });
      const states = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, moduleStateKey));

      const keyedLookup = { actionKey: 'core.shell.test.lost-ack', idempotencyKey: key, principal };
      expect(yield* resolvingRuntime.resolveActionExecution(keyedLookup)).toEqual({
        actionKey: 'core.shell.test.lost-ack',
        invocationId,
        retryCommand: false,
        state: 'COMMITTED',
      });
      expect(yield* resolvingRuntime.resolveActionExecution({ invocationId, principal })).toEqual({
        actionKey: 'core.shell.test.lost-ack',
        invocationId,
        retryCommand: false,
        state: 'COMMITTED',
      });
      const unavailableExecution = yield* resolvingRuntime.resolveActionExecution({
        ...keyedLookup,
        idempotencyKey: 'never-dispatched',
      });
      expect(unavailableExecution).toEqual({ retryCommand: true, state: 'NOT_STARTED' });
      const executionFailure = yield* unavailableRuntime.resolveActionExecution(keyedLookup).pipe(Effect.flip);
      expect(Schema.is(ActionInvocationPersistenceError)(executionFailure)).toBe(true);
      for (const outsideScope of [
        { ...keyedLookup, actionKey: 'core.shell.test.other-action' },
        { ...keyedLookup, idempotencyKey: 'unknown-key' },
        { ...keyedLookup, principal: { ...principal, tenantId: yield* crypto.uuidV4() } },
        { ...keyedLookup, principal: { ...principal, principalId: yield* crypto.uuidV4() } },
        { ...keyedLookup, principal: { ...principal, legalEntityId: yield* crypto.uuidV4() } },
        {
          ...keyedLookup,
          principal: {
            authBindingId,
            authContextRef: principal.authContextRef,
            authenticationNamespaceId: staffAuthenticationNamespaceId,
            authMethod: 'session',
            principalId,
            tenantId,
          },
        },
      ]) {
        expect(yield* resolvingRuntime.resolveActionExecution(outsideScope)).toEqual({
          retryCommand: true,
          state: 'NOT_STARTED',
        });
        if (outsideScope.principal !== principal) {
          expect(
            yield* resolvingRuntime.resolveActionExecution({ invocationId, principal: outsideScope.principal }),
          ).toEqual({ retryCommand: true, state: 'NOT_STARTED' });
          const deniedLookup = yield* Effect.flip(
            resolvingRuntime.resolveActionCommit({
              expectedActionKey: actionRegistration.descriptor.actionKey,
              invocationId,
              principal: outsideScope.principal,
            }),
          );
          expect(Predicate.isTagged(deniedLookup, 'ActionInvocationNotFound')).toBe(true);
        }
      }
      expect(Predicate.isTagged(committedResolution, 'ActionAlreadyCommitted')).toBe(true);
      expect(committedResolution).toMatchObject({ invocationId });
      expect(hasFailure(wrongActionResolution, 'ActionInvocationNotFound')).toBe(true);
      expect(hasFailure(unauthorizedResolution, 'ActionInvocationNotFound')).toBe(true);
      expect(hasFailure(unavailableResolution, 'ActionCommitIndeterminate')).toBe(true);
      expect(resolved).toEqual({ stateId: states[0]?.tenantModuleStateId, value: 'committed-with-lost-ack' });
      expect(invocations[0]?.status).toBe('succeeded');
      expect(invocations[0]?.committedReplyJson).toEqual({
        encoded: { stateId: states[0]?.tenantModuleStateId, value: 'committed-with-lost-ack' },
        kind: 'result',
      });
      expect(states).toHaveLength(1);

      // An invocation committed before replies were saved keeps answering ActionAlreadyCommitted.
      yield* database.executor
        .update(actionInvocations)
        .set({ committedReplyJson: null })
        .where(eq(actionInvocations.idempotencyKey, key));
      const legacy = yield* Effect.exit(
        resolvingRuntime.runAction({
          payload: { value: 'committed-with-lost-ack' },
          principal,
          registration: actionRegistration,
          savedReply: 'answer',
          transport: transport(key, moduleStateKey),
        }),
      );
      expect(hasFailure(legacy, 'ActionAlreadyCommitted')).toBe(true);

      const openKey = 'lost-acknowledgement-open';
      const openModuleStateKey = `test.lost-ack-open.${tenantId}`;
      const openRegistration = makeRegistration({
        actionKey: 'core.shell.test.lost-ack-open',
        moduleStateKey: openModuleStateKey,
      });
      const openCommitTracker = makeCommitTransactionTracker();
      const uncertainRollbackTransaction = loseCommitAcknowledgement(
        database,
        openCommitTracker,
        acknowledgementLost,
        'rolled_back',
      );

      const uncertainOpenRuntime = makeRegisteredTestActionRuntime(
        withTransactionOverride(database, uncertainRollbackTransaction),
        repository,
        allowedPermission,
        testOperationalScopeResolver,
        openCommitTracker.options,
      );
      const openFirst = yield* Effect.exit(
        uncertainOpenRuntime.runAction({
          payload: { value: 'rolled-back-with-lost-ack' },
          principal,
          registration: openRegistration,
          transport: transport(openKey, openModuleStateKey),
        }),
      );
      expect(hasFailure(openFirst, 'ActionCommitIndeterminate')).toBe(true);

      const openInvocations = yield* database.executor
        .select()
        .from(actionInvocations)
        .where(eq(actionInvocations.idempotencyKey, openKey));
      const openInvocationId = openInvocations[0]?.actionInvocationId;
      expect(openInvocationId).toBeDefined();
      const openResolution = yield* resolvingRuntime.resolveActionCommit({
        invocationId: openInvocationId,
        principal,
      });
      expect(
        yield* resolvingRuntime.resolveActionExecution({
          actionKey: 'core.shell.test.lost-ack-open',
          idempotencyKey: openKey,
          principal,
        }),
      ).toEqual({ invocationId: openInvocationId, retryCommand: true, state: 'RETRYABLE' });
      expect(openInvocations[0]?.status).toBe('received');
      const changedPayload = yield* resolvingRuntime
        .runAction({
          payload: { value: 'changed-original-payload' },
          principal,
          registration: openRegistration,
          transport: transport(openKey, openModuleStateKey),
        })
        .pipe(Effect.exit);
      expect(hasFailure(changedPayload, 'ActionRequestHashConflict')).toBe(true);
      const openResolved = yield* resolvingRuntime.runAction({
        payload: { value: 'rolled-back-with-lost-ack' },
        principal,
        registration: openRegistration,
        transport: transport(openKey, openModuleStateKey),
      });
      const openStates = yield* database.executor
        .select()
        .from(tenantModuleStates)
        .where(eq(tenantModuleStates.moduleKey, openModuleStateKey));

      expect(Predicate.isTagged(openResolution, 'ActionCommitOpen')).toBe(true);
      expect(openResolved.value).toBe('rolled-back-with-lost-ack');
      expect(openStates).toHaveLength(1);
    }),
  );

const testProgram13 = () =>
  withDatabase(
    Effect.fn(function* integrationProgram22(database) {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const moduleKey = 'inventory.state-matrix';
      yield* database.executor
        .insert(tenantModuleStates)
        .values({ moduleKey, state: 'active', tenantId })
        .onConflictDoNothing();
      let handlerExecutions = 0;
      const action = defineAction(
        {
          accessDeclaration: fixtureActionAccess(moduleKey),
          accessEvidencePolicy: {
            captureMode: 'metadata_only',
            policyKey: 'inventory.state-matrix.write.v1',
          },
          actionKey: 'inventory.state-matrix.write',
          auditProfile: 'standard',
          domainErrorSchema: Schema.Never,
          domainEvents: {},
          entrypoint: defineTenantModuleEntrypoint({
            access: 'write',
            authorization: {
              kind: 'action_execution',
              provisioning: 'tenant_membership_default',
            },
            entrypointKey: 'inventory.state-matrix.write',
            moduleKey,
            role: 'action',
          }),
          idempotency: 'required',
          legalEntityScope: 'optional',
          owningModuleKey: moduleKey,
          payloadSchema: Schema.Void,
          policies: [],
          resultSchema: Schema.Void,
          schemaVersion: '1',
        },
        () =>
          Effect.sync(() => {
            handlerExecutions += 1;
          }),
      );
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        liveModuleStateOptions(database),
      );
      yield* runtime.runAction({
        payload: undefined,
        principal,
        registration: action,
        transport: transport('module-state-active'),
      });
      expect(handlerExecutions).toBe(1);

      const deniedStates = ['inactive', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'] as const;
      yield* Effect.forEach(
        deniedStates,
        Effect.fn(function* integrationProgram23(state, index) {
          yield* database.executor
            .update(tenantModuleStates)
            .set({ state })
            .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, moduleKey)));
          const idempotencyKey = `module-state-denied-${index}`;
          const exit = yield* Effect.exit(
            runtime.runAction({
              payload: undefined,
              principal,
              registration: action,
              transport: transport(idempotencyKey),
            }),
          );
          expect(hasFailure(exit, 'ModuleStateDeniedError'), state).toBe(true);
          const invocations = yield* database.executor
            .select()
            .from(actionInvocations)
            .where(eq(actionInvocations.idempotencyKey, idempotencyKey));
          expect(invocations.length, state).toBe(0);
        }),
        { discard: true },
      );

      yield* database.executor
        .delete(tenantModuleStates)
        .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, moduleKey)));
      const missingExit = yield* Effect.exit(
        runtime.runAction({
          payload: undefined,
          principal,
          registration: action,
          transport: transport('module-state-missing'),
        }),
      );
      expect(hasFailure(missingExit, 'ModuleStateDeniedError')).toBe(true);
      expect(handlerExecutions).toBe(1);
    }),
  );

const fixtureOwnerConnectionFailure = (cause: unknown) =>
  createActionInvocationPersistenceErrorWithCause(
    {
      code: 'action_invocation_persistence_failed',
      reason: 'Unable to observe the fixture owner connection',
    },
    cause,
  );

const testCompositionTransactionFence = () =>
  Effect.scoped(
    Effect.gen(function* nativeCompositionTransactionFence() {
      const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        mode: 'empty',
        purpose: 'stabilization-1287-core-operation-fence',
      });
      yield* isolated.migrateCoreSchema();
      const database = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
      const adminDatabase = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
      yield* prepareTestOwnerRows(adminDatabase, database);

      const handlerStarted = yield* Deferred.make<null>();
      const handlerRelease = yield* Deferred.make<null>();
      const ownerBackend = yield* Deferred.make<number>();
      const drainStarted = yield* Deferred.make<null>();
      const repository = makeActionRepository(crypto);
      let handlerExecutions = 0;
      let invocationLocks = 0;
      const key = `composition-owner-${yield* crypto.uuidV4()}`;
      const moduleStateKey = `core.composition-owner-${yield* crypto.uuidV4()}`;
      const admittedRevision = { current: Option.none<string>() };
      const registration = makeRegistration({
        actionKey: 'core.shell.test.composition-write',
        completionGate: handlerRelease,
        moduleStateKey,
        onExecute: (context) => {
          expect(context.compositionRevision).toBe(Option.getOrThrow(admittedRevision.current));
          handlerExecutions += 1;
        },
        onExecuteEffect: Deferred.succeed(handlerStarted, null),
      });

      const fixtureOwner = makeTestOperationOwner({
        actions: [registration],
        moduleId: registration.descriptor.owningModuleKey,
      });
      const { revision } = fixtureOwner.composition;
      admittedRevision.current = Option.some(revision);
      yield* isolated.publishInitialComposition(yield* fixtureOwner.snapshot);
      const runtime = makeRegisteredTestActionRuntime(
        database,
        {
          ...repository,
          lockInvocation: (transaction, invocationId) =>
            Effect.gen(function* observeOwnerConnection() {
              invocationLocks += 1;
              const [backend] = yield* transaction
                .execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`, 'objects')
                .pipe(Effect.mapError(fixtureOwnerConnectionFailure));
              yield* Deferred.succeed(ownerBackend, Option.getOrThrow(Option.fromNullishOr(backend)).pid);
              return yield* repository.lockInvocation(transaction, invocationId);
            }),
        },
        allowedPermission,
        testOperationalScopeResolver,
        {
          ...openActionRuntimeOptions,
          applicationComposition: fixtureOwner.applicationComposition,
          expectedDeployment: fixtureOwner.expectedDeployment,
          openGovernedTransaction,
          ownerRegistration: fixtureOwner.ownerRegistration,
        },
      );

      yield* Effect.gen(function* verifyNativeFence() {
        const owner = yield* runtime
          .runAction({ payload: { value: 'approved' }, principal, registration, transport: transport(key) })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(handlerStarted);
        const ownerPid = yield* Deferred.await(ownerBackend);
        const drain = yield* adminDatabase.executor
          .transaction(
            Effect.fn(function* drainWhileOwnerIsActive(transaction) {
              yield* Deferred.succeed(drainStarted, null);
              yield* drainApplicationCompositionAuthority(transaction, revision);
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(drainStarted);
        let blocked = false;
        for (let observation = 0; observation < 1000 && !blocked; observation += 1) {
          const [status] = yield* adminDatabase.executor.execute<{ readonly blocked: boolean }>(
            sql`select exists (
              select 1 from pg_locks
              where locktype = 'advisory' and not granted
                and ${ownerPid} = any(pg_blocking_pids(pid))
            ) as blocked`,
            'objects',
          );
          blocked = status?.blocked === true;
        }
        expect(blocked).toBe(true);
        expect(drain.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(handlerRelease, null);
        expect((yield* Fiber.join(owner)).value).toBe('approved');
        yield* Fiber.join(drain);

        const { invocation } = yield* invocationEvidence(database, key);
        expect(invocation.status).toBe('succeeded');
        const committedOutbox = yield* database.executor
          .select({ messageId: outboxMessages.outboxMessageId })
          .from(outboxMessages)
          .innerJoin(domainEvents, eq(outboxMessages.domainEventId, domainEvents.domainEventId))
          .where(and(eq(domainEvents.tenantId, tenantId), eq(domainEvents.subjectResourceId, moduleStateKey)));
        expect(committedOutbox).toHaveLength(1);
        const [authority] = yield* adminDatabase.executor.select().from(applicationCompositionAuthority);
        expect(authority?.phase).toBe('draining');

        const drainingFailure = yield* Effect.flip(
          runtime.runAction({
            payload: { value: 'draining' },
            principal,
            registration,
            transport: transport(`composition-draining-${yield* crypto.uuidV4()}`),
          }),
        );
        expect(Schema.is(ActionTransactionError)(drainingFailure)).toBe(true);

        // Inject a different genuine TEST composition identity only into this owned database.
        // The original receiving source remains pinned, proving stale native admissions fail closed.
        const replacement = makeTestOperationOwner({
          actions: [registration],
          compositionLabel: 'replacement',
          moduleId: registration.descriptor.owningModuleKey,
        });
        yield* adminDatabase.executor.transaction(
          Effect.fn(function* seedLaterFixtureRelease(transaction) {
            yield* lockApplicationCompositionPublication(transaction);
            yield* transaction
              .update(applicationCompositionAuthority)
              .set({ phase: 'active', revision: replacement.composition.revision })
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
          }),
        );
        const staleFailure = yield* Effect.flip(
          runtime.runAction({
            payload: { value: 'superseded' },
            principal,
            registration,
            transport: transport(`composition-stale-${yield* crypto.uuidV4()}`),
          }),
        );
        expect(Schema.is(ActionTransactionError)(staleFailure)).toBe(true);
        expect(handlerExecutions).toBe(1);
        expect(invocationLocks).toBe(1);
      }).pipe(Effect.ensuring(Deferred.succeed(handlerRelease, null)));
    }),
  );

const testGuardedActionRemoteIo = Effect.fn('ActionRuntimeIntegration.refuseRemoteIo')(function* refuseRemoteIo(
  configuration: Readonly<Record<string, boolean>>,
) {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const key =
    configuration['ONTOS_ACTION_TRANSACTION_IO_GUARD'] === false
      ? 'guarded-remote-io-disabled'
      : 'guarded-remote-io-default';
  const moduleStateKey = `test.${key}.${tenantId}`;
  let preflightSawNoTransaction = false;
  let handlerSawTransaction = false;
  const prepareRemoteWork = Effect.gen(function* prepareRemoteWorkEffect() {
    preflightSawNoTransaction = Option.isNone(yield* OpenDatabaseTransaction);
    return { outcome: 'not_applicable' } as const;
  });
  const forbiddenRemoteWork = Effect.gen(function* forbiddenRemoteWorkEffect() {
    handlerSawTransaction = Option.isSome(yield* OpenDatabaseTransaction);
    yield* refuseInsideDatabaseTransaction('outbound-fetch', 'https://owner.fixture.invalid/read');
  });
  yield* withDatabase((database) =>
    Effect.gen(function* guardedAction() {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        {
          ...openActionRuntimeOptions,
          authorizationPreflight: { prepare: () => prepareRemoteWork },
        },
      );
      const action = makeRegistration({
        actionKey: 'core.shell.test.guarded-remote-io',
        moduleStateKey,
        onExecuteEffect: forbiddenRemoteWork,
      });
      const exit = yield* runtime
        .runAction({
          payload: { value: 'must-not-commit' },
          principal,
          registration: action,
          transport: transport(key, moduleStateKey),
        })
        .pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(configuration)),
          Effect.exit,
        );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(preflightSawNoTransaction).toBe(true);
      expect(handlerSawTransaction).toBe(true);
      expect(Option.isNone(yield* OpenDatabaseTransaction)).toBe(true);
      const [states] = yield* persistedActionEvidence(database, key, moduleStateKey);
      expect(states).toHaveLength(0);
    }),
  );
});

const ownerSnapshotUnavailable = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'Owner snapshot unavailable',
  });

const testActionServicePreparation = Effect.fn('ActionRuntimeIntegration.prepareServices')(function* prepareServices() {
  const { crypto, principal, tenantId } = yield* ActionRuntimeSuite;
  const key = 'prepared-owner-services';
  const moduleStateKey = `test.${key}.${tenantId}`;
  const phases: string[] = [];
  const base = makeRegistration({ actionKey: 'core.shell.test.prepared-owner-services', moduleStateKey });
  const action = defineAction(base.descriptor, getActionHandler(base), getActionServiceFactory(base), {
    prepareServices: Effect.fn('ActionRuntimeIntegration.prepareOwnerServices')(
      function* prepareOwnerServices(payload, context) {
        expect(Option.isNone(yield* OpenDatabaseTransaction)).toBe(true);
        const before = yield* context.transaction((transaction) =>
          Effect.gen(function* loadSnapshot() {
            expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
            phases.push('snapshot');
            const rows = yield* transaction
              .select({ tenantId: tenants.tenantId })
              .from(tenants)
              .where(eq(tenants.tenantId, tenantId))
              .pipe(Effect.mapError(() => new TestPersistenceError({ reason: 'snapshot unavailable' })));
            return rows[0]?.tenantId;
          }),
        );
        yield* refuseInsideDatabaseTransaction('outbound-fetch', 'https://owner.fixture.invalid/read');
        phases.push('remote');
        const capturedValue = payload.value;
        return (transaction, scope, revision) =>
          Effect.gen(function* revalidateSnapshot() {
            expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
            const rows = yield* transaction
              .select({ tenantId: tenants.tenantId })
              .from(tenants)
              .where(eq(tenants.tenantId, tenantId))
              .pipe(Effect.mapError(ownerSnapshotUnavailable));
            expect(rows[0]?.tenantId).toBe(before);
            expect(capturedValue).toBe('prepared-value');
            expect(context.compositionRevision).toBe(revision);
            expect(context.scope.principalId).toBe(scope.principalId);
            phases.push('commit');
            return { transaction };
          });
      },
    ),
  });
  yield* withDatabase((database) =>
    Effect.gen(function* preparedAction() {
      const runtime = makeRegisteredTestActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        openActionRuntimeOptions,
      );
      const result = yield* runtime
        .runAction({
          payload: { value: 'prepared-value' },
          principal,
          registration: action,
          transport: transport(key, moduleStateKey),
        })
        .pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              ONTOS_ACTION_TRANSACTION_IO_GUARD: true,
            }),
          ),
        );
      expect(result.value).toBe('prepared-value');
      expect(phases).toEqual(['snapshot', 'remote', 'commit']);
      expect(Option.isNone(yield* OpenDatabaseTransaction)).toBe(true);
    }),
  );
});

it.layer(
  Layer.mergeAll(
    NodeCrypto.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    Layer.effectDiscard(Effect.acquireRelease(prepare, () => cleanup.pipe(Effect.orDie))).pipe(
      Layer.provideMerge(Layer.effect(ActionRuntimeSuite, makeActionRuntimeSuite)),
      Layer.provideMerge(NodeCrypto.layer),
    ),
    Layer.succeed(AuthenticationNamespaceRegistry, authenticationNamespaceRegistry),
  ),
  {
    excludeTestServices: true,
  },
)('Action runtime', (suite) => {
  suite.effect(
    'prepares invocation-local remote facts between guarded owner transactions',
    testActionServicePreparation,
  );
  suite.effect('guards every Action transaction by default and leaves preflight outside it', () =>
    testGuardedActionRemoteIo({}),
  );
  suite.effect('does not let the retired rollout flag disable Action transaction protection', () =>
    testGuardedActionRemoteIo({ ONTOS_ACTION_TRANSACTION_IO_GUARD: false }),
  );
  suite.effect(
    'fences release draining behind committed owner writes and their Outbox evidence',
    testCompositionTransactionFence,
  );

  suite.effect('rechecks business module state under the tenant lock and retries after Core recovery', testProgram1);

  suite.effect('atomically commits business state, all success evidence, and the succeeded marker', testProgram2);

  suite.effect('commits allowed Policy checkpoints atomically before handler success evidence', testProgram3);

  suite.effect(
    'commits business state, evidence, and succeeded marker before a declared domain rejection',
    testCommittedDomainRejection,
  );

  suite.effect(
    'atomically rejects denied global and same-owner MicroVertical Policies without handler evidence',
    testProgram4,
  );

  suite.effect('rolls back every denied-Policy finalization persistence failure', testProgram5);

  suite.effect('rolls back domain rejection, evidence persistence failure, and orphan outbox attempts', testProgram6);

  suite.effect('rolls back every individual success-evidence persistence failure', testProgram7);

  suite.effect('keeps Policy rejection terminal and deduplicates repeated and concurrent evidence', testProgram8);

  suite.effect('never lets a losing Policy denial replace a running or successful invocation', testProgram9);

  suite.effect(
    'serializes concurrent requests, answers the saved reply, and keeps open-retry and hash-conflict behavior',
    testProgram10,
  );

  suite.effect('serializes Domain Event allocation by tenant commit order', testProgram11);

  suite.effect(
    'answers a lost commit acknowledgement with the saved reply and a legacy row with ActionAlreadyCommitted',
    testProgram12,
  );

  suite.effect('persists no invocation or evidence for every non-writable business module state', testProgram13);

  suite.effect('records every request without an idempotency key as its own invocation', testKeylessInvocations);

  suite.effect(
    'executes once when a same-key request meets an invocation that is inserted and not committed',
    testUncommittedInvocationRace,
  );
});
