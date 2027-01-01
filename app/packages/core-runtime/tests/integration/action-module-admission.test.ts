import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import type { ActionHandlerContext } from '../../src/actions/context.ts';
import type { AnyActionRegistration } from '../../src/actions/definition.ts';
import { defineAction } from '../../src/actions/definition.ts';
import { defineGlobalPolicy } from '../../src/actions/policy.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { ActionTransactionError, getActionTransactionErrorCause } from '../../src/actions/transaction-error.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import {
  actionInvocations,
  auditEvents,
  dataAccessEvents,
  domainEvents,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStateChanges,
  tenantModuleStates,
  tenants,
} from '../../src/db/schema.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import { changeTenantModuleStateAction } from '../../src/modules/actions/change-tenant-module-state.action.ts';
import {
  ApplicationCompositionAuthorityError,
  openGovernedTransaction,
} from '../../src/modules/application-composition-authority.ts';
import { InstalledModuleCatalogService } from '../../src/modules/catalog.ts';
import { makeModuleEntrypointGateway } from '../../src/modules/module-entrypoint-gateway.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeModuleStateGate } from '../../src/modules/module-state-gate.ts';
import {
  TenantModuleStateService,
  makeTenantModuleStateService,
} from '../../src/modules/tenant-module-state-service.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { fixtureActionAccess } from '../support/access-declaration-fixtures.ts';
import {
  allowTenantPermissions,
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../support/action-runtime-options.ts';
import { makeInstalledCatalogFixture } from '../support/installed-catalog.ts';
import { observeBlocked } from '../support/observed-recording.ts';

type Database = Parameters<typeof makeActionRuntime>[0];
type RuntimeOptions = Parameters<typeof makeActionRuntime>[4];

const MODULE_KEY = 'inventory.stock';
const WRITTEN_KEY = 'inventory.stock.admission-written';
const WRITE_REQUEST = 'module-admission-write';
const DISABLE_REQUEST = 'module-admission-disable';

const AdmissionWriteRejectedContract = Schema.TaggedStruct('AdmissionWriteRejected', { reason: Schema.String });
type AdmissionWriteRejectedSelf = typeof AdmissionWriteRejectedContract.Type;
const AdmissionWriteRejected = Schema.TaggedError<AdmissionWriteRejectedSelf>()('AdmissionWriteRejected', {
  reason: Schema.String,
});

const admissionDomainEvents = { 'test-state.changed': Schema.Struct({ value: Schema.String }) };
type AdmissionContext = ActionHandlerContext<
  typeof admissionDomainEvents,
  { readonly transaction: ScopedTransactionExecutor }
>;

const installedCatalog = makeInstalledCatalogFixture(
  makeModuleContractFixture({
    appId: 'inventory-stock',
    moduleId: MODULE_KEY,
    supportedStates: ['inactive', 'active', 'read_only'],
  }),
);

const hasFailure = <Failure>(exit: Exit.Exit<unknown, Failure>, tag: string): boolean =>
  Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), Predicate.isTagged(tag));

/** A tenant-module write with business, data-access and Domain Event effects, so a lost rollback shows in each. */
const makeWriteAction = (input: {
  readonly beforeOwnerTransaction?: Effect.Effect<void>;
  readonly onExecute: () => void;
  readonly rejects?: boolean;
}) =>
  defineAction(
    {
      accessDeclaration: fixtureActionAccess(MODULE_KEY),
      accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: 'inventory.stock.admission.v1' },
      actionKey: 'inventory.stock.admission',
      auditProfile: 'standard',
      domainErrorSchema: AdmissionWriteRejected,
      domainEvents: admissionDomainEvents,
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: { kind: 'action_execution', provisioning: 'tenant_membership_default' },
        entrypointKey: 'inventory.stock.admission',
        moduleKey: MODULE_KEY,
        role: 'action',
      }),
      idempotency: 'required',
      legalEntityScope: 'optional',
      owningModuleKey: MODULE_KEY,
      payloadSchema: Schema.Struct({}),
      // Policies run after the module preflight and the committed invocation record, before the owner transaction.
      policies: [
        defineGlobalPolicy({
          evaluate: () => input.beforeOwnerTransaction ?? Effect.void,
          policyKey: 'global.module-admission-barrier.v1',
        }),
      ],
      resultSchema: Schema.Void,
      schemaVersion: '1',
    },
    Effect.fn(function* writeAdmittedState(_payload, context: AdmissionContext) {
      input.onExecute();
      yield* context.services.transaction
        .insert(tenantModuleStates)
        .values({ moduleKey: WRITTEN_KEY, state: 'active', tenantId: context.scope.tenantId })
        .pipe(Effect.mapError(() => new AdmissionWriteRejected({ reason: 'business write failed' })));
      yield* context.recordDataAccess({
        accessKind: 'read',
        queryHash: 'module-admission',
        resultCount: 0,
        servingModuleKey: MODULE_KEY,
        targetModuleKey: MODULE_KEY,
        targetResourceId: WRITTEN_KEY,
        targetResourceType: 'test-state',
      });
      yield* context.addDomainEvent({
        eventType: 'test-state.changed',
        payloadJson: { value: 'written' },
        producerModuleKey: MODULE_KEY,
        subjectModuleKey: MODULE_KEY,
        subjectResourceId: WRITTEN_KEY,
        subjectResourceType: 'test-state',
      });
      if (input.rejects === true) {
        return yield* new AdmissionWriteRejected({ reason: 'rejected after the business write' });
      }
      return yield* Effect.void;
    }),
    (transaction) => Effect.succeed({ transaction }),
  );

const openDatabase = Effect.gen(function* openIndependentDatabase() {
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  return yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
});

const withTransaction = (database: Database, transaction: Database['executor']['transaction']): Database => ({
  executor: Object.assign(Object.create(database.executor), { transaction }),
});

const liveModuleStateOptions = (database: Database) => {
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService(database));
  return {
    ...openActionRuntimeOptions,
    accessDecision: makeScriptedBoundAccessGate('allowed').bound,
    contextAccess: allowTenantPermissions,
    moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
    moduleStateGate,
  } satisfies RuntimeOptions;
};

/** An attempt that ends before `signal` fails the test here instead of hanging it. */
const signalled = <Signal, Value, Failure>(signal: Deferred.Deferred<Signal>, fiber: Fiber.Fiber<Value, Failure>) =>
  Deferred.await(signal).pipe(
    Effect.raceFirst(
      Fiber.await(fiber).pipe(
        Effect.flatMap((exit) =>
          Effect.die(
            new Error(
              `The attempt ended before its signal: ${Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'success'}`,
            ),
          ),
        ),
      ),
    ),
  );

const makeAdmissionFixture = Effect.gen(function* makeAdmissionFixture() {
  const crypto = yield* SecureRandom.SecureRandom;
  const [tenantId, principalId, authBindingId] = yield* Effect.all([crypto.uuidV4(), crypto.uuidV4(), crypto.uuidV4()]);
  const { admin } = yield* loadDatabaseConnectionPair();
  const { executor: cleanupExecutor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
  const observer = yield* openDatabase;
  // Registered before any attempt is forked, so it runs after every attempt has ended.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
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
      ],
      (table) => cleanupExecutor.delete(table).where(eq(table.tenantId, tenantId)),
      // Core retains access intent (D27): the Tenant's scope and fence, and so the Tenant, stay.
      { discard: true },
    ).pipe(Effect.orDie),
  );
  yield* observer.executor.insert(tenants).values({
    defaultLocale: 'en',
    name: 'Action module admission',
    slug: `action-admission-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* observer.executor
    .insert(principals)
    .values({ displayName: 'Admission principal', kind: 'human', principalId, status: 'active', tenantId });
  yield* observer.executor.insert(principalAuthBindings).values({
    authenticationNamespaceId: 'test.staff.better-auth.v1',
    principalAuthBindingId: authBindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: `action-admission-${principalId}`,
    status: 'active',
    subjectType: 'user',
    tenantId,
  });
  yield* observer.executor.insert(tenantModuleStates).values({ moduleKey: MODULE_KEY, state: 'active', tenantId });
  yield* writeTestTenantScopes(observer.executor, { principalId, tenantId });

  const principal = {
    authBindingId,
    authContextRef: `better-auth-session:${authBindingId}`,
    authenticationNamespaceId: 'test.staff.better-auth.v1',
    authMethod: 'session',
    principalId,
    tenantId,
  } as const;
  const transport = (idempotencyKey: string) => ({
    correlationId: `integration-${idempotencyKey}`,
    idempotencyKey,
    targetModuleKey: MODULE_KEY,
    targetResourceId: MODULE_KEY,
    targetResourceType: 'test-state',
  });

  /**
   * One ActionRuntime over its own pool. It reports the session and isolation of its owner transaction as that
   * transaction starts locking. `hold` keeps the transaction open after its whole body, flushed evidence included,
   * has succeeded or failed, until `release`.
   */
  const openAttempt = Effect.fn('ActionModuleAdmission.openAttempt')(function* openAttempt(
    registration: AnyActionRegistration,
    hold: boolean,
  ) {
    const database = yield* openDatabase;
    const repository = makeActionRepository(crypto);
    const owner = yield* Deferred.make<{ readonly isolation: string; readonly pid: number }>();
    const bodyEnded = yield* Deferred.make<null>();
    const release = yield* Deferred.make<null>();
    let ownerTransactionOpen = false;
    const holdOwnerTransaction = <Value, Failure, Requirements>(body: Effect.Effect<Value, Failure, Requirements>) =>
      Effect.gen(function* awaitOwnerRelease() {
        const exit = yield* Effect.exit(body);
        if (hold && ownerTransactionOpen) {
          yield* Deferred.succeed(bodyEnded, null);
          yield* Deferred.await(release);
        }
        return yield* exit;
      });
    const held = withTransaction(database, (body, config) =>
      database.executor.transaction((transaction) => holdOwnerTransaction(body(transaction)), config),
    );
    const observedRepository: typeof repository = {
      ...repository,
      lockInvocation: (transaction, invocationId) =>
        Effect.gen(function* observeOwnerTransaction() {
          const [session] = yield* transaction
            .execute<{ readonly isolation: string; readonly pid: number }>(
              sql`select pg_backend_pid() as pid, current_setting('transaction_isolation') as isolation`,
              'objects',
            )
            .pipe(Effect.orDie);
          ownerTransactionOpen = true;
          yield* Deferred.succeed(owner, Option.getOrThrow(Option.fromUndefinedOr(session)));
          return yield* repository.lockInvocation(transaction, invocationId);
        }),
    };
    const runtime = makeActionRuntime(
      held,
      observedRepository,
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      testOperationalScopeResolver,
      {
        ...liveModuleStateOptions(database),
        ownerRegistration: makeTestOperationOwner({
          actions: [registration],
          moduleId: registration.descriptor.owningModuleKey,
        }).ownerRegistration,
      },
    );
    return { bodyEnded, database, owner, release, runtime };
  });

  const startWrite = Effect.fn('ActionModuleAdmission.startWrite')(function* startWrite(
    registration: ReturnType<typeof makeWriteAction>,
    hold: boolean,
  ) {
    const attempt = yield* openAttempt(registration, hold);
    const fiber = yield* attempt.runtime
      .runAction({ payload: {}, principal, registration, transport: transport(WRITE_REQUEST) })
      .pipe(Effect.forkScoped);
    return {
      bodyEnded: signalled(attempt.bodyEnded, fiber),
      fiber,
      owner: signalled(attempt.owner, fiber),
      release: Deferred.succeed(attempt.release, null),
    };
  });

  const startDisable = Effect.fn('ActionModuleAdmission.startDisable')(function* startDisable(hold: boolean) {
    const attempt = yield* openAttempt(changeTenantModuleStateAction, hold);
    const fiber = yield* attempt.runtime
      .runAction({
        payload: { expectedState: 'active', moduleKey: MODULE_KEY, newState: 'read_only', reason: 'admission race' },
        principal,
        registration: changeTenantModuleStateAction,
        transport: transport(DISABLE_REQUEST),
      })
      .pipe(
        Effect.provideService(InstalledModuleCatalogService, {
          loadForRevision: (_compositionRevision) => Effect.succeed(installedCatalog),
        }),
        Effect.provideService(TenantModuleStateService, makeTenantModuleStateService(attempt.database)),
        Effect.forkScoped,
      );
    return {
      bodyEnded: signalled(attempt.bodyEnded, fiber),
      fiber,
      owner: signalled(attempt.owner, fiber),
      release: Deferred.succeed(attempt.release, null),
    };
  });

  /** Proves from PostgreSQL's own lock graph that `waiter` waits for `holder`, in two READ COMMITTED sessions. */
  const expectBlocked = Effect.fn('ActionModuleAdmission.expectBlocked')(function* expectBlocked(
    holder: { readonly isolation: string; readonly pid: number },
    waiter: { readonly isolation: string; readonly pid: number },
  ) {
    expect(waiter.pid).not.toBe(holder.pid);
    expect([holder.isolation, waiter.isolation]).toEqual(['read committed', 'read committed']);
    const blocked = yield* observeBlocked(() =>
      observer.executor
        .execute<{ readonly blocked: boolean }>(
          sql`select ${holder.pid}::integer = any(pg_blocking_pids(${waiter.pid}::integer)) as blocked`,
          'objects',
        )
        .pipe(Effect.map(([status]) => status?.blocked === true)),
    );
    expect(blocked).toBe(true);
  });

  const moduleState = (moduleKey: string) =>
    observer.executor
      .select({ state: tenantModuleStates.state })
      .from(tenantModuleStates)
      .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, moduleKey)))
      .pipe(Effect.map((rows) => rows.map(({ state }) => state)));

  const stateChanges = observer.executor
    .select({
      newState: tenantModuleStateChanges.newState,
      previousState: tenantModuleStateChanges.previousState,
    })
    .from(tenantModuleStateChanges)
    .where(eq(tenantModuleStateChanges.tenantId, tenantId));

  /** What one request durably left: its invocation, and the evidence that must commit or vanish with its write. */
  const evidenceOf = Effect.fn('ActionModuleAdmission.evidenceOf')(function* evidenceOf(idempotencyKey: string) {
    const invocations = yield* observer.executor
      .select()
      .from(actionInvocations)
      .where(and(eq(actionInvocations.tenantId, tenantId), eq(actionInvocations.idempotencyKey, idempotencyKey)));
    expect(invocations).toHaveLength(1);
    const invocation = Option.getOrThrow(Option.fromUndefinedOr(invocations[0]));
    const { actionInvocationId } = invocation;
    const audits = yield* observer.executor
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actionInvocationId, actionInvocationId));
    const accesses = yield* observer.executor
      .select()
      .from(dataAccessEvents)
      .where(eq(dataAccessEvents.actionInvocationId, actionInvocationId));
    const events = yield* observer.executor
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.actionInvocationId, actionInvocationId));
    return {
      accesses: accesses.length,
      audits: audits.length,
      completed: invocation.completedAt !== null,
      events: events.length,
      executed: audits.filter(({ eventType }) => eventType === 'action.executed').length,
      status: invocation.status,
    };
  });
  const expectCommitted = (idempotencyKey: string) =>
    evidenceOf(idempotencyKey).pipe(
      Effect.map((evidence) =>
        expect(evidence).toMatchObject({ accesses: 1, completed: true, events: 1, executed: 1, status: 'succeeded' }),
      ),
    );
  const expectUncommitted = (idempotencyKey: string) =>
    evidenceOf(idempotencyKey).pipe(
      Effect.map((evidence) =>
        expect(evidence).toEqual({
          accesses: 0,
          audits: 0,
          completed: false,
          events: 0,
          executed: 0,
          status: 'received',
        }),
      ),
    );

  return {
    crypto,
    expectBlocked,
    expectCommitted,
    expectUncommitted,
    moduleState,
    observer,
    principal,
    startDisable,
    startWrite,
    stateChanges,
    tenantId,
    transport,
  };
});

/** A write parked after its module preflight and committed invocation, before its owner transaction. */
const startParkedWrite = Effect.fn('ActionModuleAdmission.startParkedWrite')(function* startParkedWrite(
  fixture: Effect.Success<typeof makeAdmissionFixture>,
  onExecute: () => void,
) {
  const parked = yield* Deferred.make<null>();
  const proceed = yield* Deferred.make<null>();
  const write = yield* fixture.startWrite(
    makeWriteAction({
      beforeOwnerTransaction: Deferred.succeed(parked, null).pipe(
        Effect.andThen(Deferred.await(proceed)),
        Effect.asVoid,
      ),
      onExecute,
    }),
    false,
  );
  yield* signalled(parked, write.fiber);
  return { ...write, proceed: Deferred.succeed(proceed, null) };
});

const writeCommitsBeforeDisable = Effect.gen(function* writeCommitsBeforeDisable() {
  const fixture = yield* makeAdmissionFixture;
  let executions = 0;
  const write = yield* fixture.startWrite(
    makeWriteAction({
      onExecute: () => {
        executions += 1;
      },
    }),
    true,
  );
  yield* Effect.gen(function* raceAdmittedWrite() {
    yield* write.bodyEnded;
    const disable = yield* fixture.startDisable(false);
    yield* fixture.expectBlocked(yield* write.owner, yield* disable.owner);

    // An independent session's tenant-referencing evidence commits beside the held write; waiting would fail it.
    yield* fixture.observer.executor.transaction((transaction) =>
      transaction.execute(sql`set local lock_timeout = '1s'`, 'objects').pipe(
        Effect.andThen(
          transaction.insert(dataAccessEvents).values({
            accessKind: 'read',
            authMethod: 'session',
            evidenceCaptureMode: 'metadata_only',
            evidencePolicyKey: 'module-admission-test',
            outcome: 'allowed',
            outcomeCode: 'allowed',
            outcomeStage: 'evidence',
            principalId: fixture.principal.principalId,
            resultCount: 1,
            servingModuleKey: MODULE_KEY,
            targetResourceId: 'nested-read',
            tenantId: fixture.tenantId,
          }),
        ),
      ),
    );
    const nested = yield* fixture.observer.executor
      .select()
      .from(dataAccessEvents)
      .where(
        and(eq(dataAccessEvents.tenantId, fixture.tenantId), eq(dataAccessEvents.targetResourceId, 'nested-read')),
      );
    expect(nested).toHaveLength(1);

    // The write has flushed everything and committed nothing; the disable has changed nothing.
    yield* fixture.expectUncommitted(WRITE_REQUEST);
    yield* fixture.expectUncommitted(DISABLE_REQUEST);
    expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual([]);
    expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['active']);

    yield* write.release;
    yield* Fiber.join(write.fiber);
    expect(yield* Fiber.join(disable.fiber)).toMatchObject({ newState: 'read_only', previousState: 'active' });
  }).pipe(Effect.ensuring(write.release));

  expect(executions).toBe(1);
  yield* fixture.expectCommitted(WRITE_REQUEST);
  yield* fixture.expectCommitted(DISABLE_REQUEST);
  expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual(['active']);
  expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['read_only']);
  expect(yield* fixture.stateChanges).toEqual([{ newState: 'read_only', previousState: 'active' }]);
});

const writeRollsBackBeforeDisable = Effect.gen(function* writeRollsBackBeforeDisable() {
  const fixture = yield* makeAdmissionFixture;
  let executions = 0;
  const write = yield* fixture.startWrite(
    makeWriteAction({
      onExecute: () => {
        executions += 1;
      },
      rejects: true,
    }),
    true,
  );
  yield* Effect.gen(function* raceRejectedWrite() {
    yield* write.bodyEnded;
    const disable = yield* fixture.startDisable(false);
    yield* fixture.expectBlocked(yield* write.owner, yield* disable.owner);
    expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['active']);

    yield* write.release;
    expect(hasFailure(yield* Fiber.await(write.fiber), 'AdmissionWriteRejected')).toBe(true);
    yield* Fiber.join(disable.fiber);
  }).pipe(Effect.ensuring(write.release));

  expect(executions).toBe(1);
  yield* fixture.expectUncommitted(WRITE_REQUEST);
  yield* fixture.expectCommitted(DISABLE_REQUEST);
  expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual([]);
  expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['read_only']);
});

const disableCommitsBeforeWrite = Effect.gen(function* disableCommitsBeforeWrite() {
  const fixture = yield* makeAdmissionFixture;
  let executions = 0;
  const write = yield* startParkedWrite(fixture, () => {
    executions += 1;
  });
  const disable = yield* fixture.startDisable(true);
  yield* Effect.gen(function* raceCommittingDisable() {
    yield* disable.bodyEnded;
    yield* write.proceed;
    yield* fixture.expectBlocked(yield* disable.owner, yield* write.owner);
    // The write waits while the committed state still reads `active`: only a reread after the wait can refuse it.
    expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['active']);
    expect(executions).toBe(0);

    yield* disable.release;
    yield* Fiber.join(disable.fiber);
    expect(hasFailure(yield* Fiber.await(write.fiber), 'ModuleStateDeniedError')).toBe(true);
  }).pipe(Effect.ensuring(disable.release));

  expect(executions).toBe(0);
  yield* fixture.expectUncommitted(WRITE_REQUEST);
  yield* fixture.expectCommitted(DISABLE_REQUEST);
  expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual([]);
  expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['read_only']);
});

const disableIsInterruptedBeforeWrite = Effect.gen(function* disableIsInterruptedBeforeWrite() {
  const fixture = yield* makeAdmissionFixture;
  let executions = 0;
  const write = yield* startParkedWrite(fixture, () => {
    executions += 1;
  });
  const disable = yield* fixture.startDisable(true);
  yield* Effect.gen(function* raceInterruptedDisable() {
    yield* disable.bodyEnded;
    yield* write.proceed;
    yield* fixture.expectBlocked(yield* disable.owner, yield* write.owner);
    expect(executions).toBe(0);

    yield* Fiber.interrupt(disable.fiber);
    yield* Fiber.join(write.fiber);
  }).pipe(Effect.ensuring(disable.release));

  expect(executions).toBe(1);
  yield* fixture.expectCommitted(WRITE_REQUEST);
  yield* fixture.expectUncommitted(DISABLE_REQUEST);
  expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual(['active']);
  expect(yield* fixture.moduleState(MODULE_KEY)).toEqual(['active']);
  expect(yield* fixture.stateChanges).toEqual([]);
});

/**
 * Under a transaction-wide snapshot the reread after a lock wait would still see `active`. The production opener must
 * therefore refuse the owner transaction before the invocation lock, the module reread and the handler.
 */
const refusesSnapshotIsolation = (isolationLevel: 'repeatable read' | 'serializable') =>
  Effect.gen(function* refusesSnapshotIsolationProgram() {
    const fixture = yield* makeAdmissionFixture;
    const database = yield* openDatabase;
    let executions = 0;
    let invocationLocks = 0;
    const registration = makeWriteAction({
      onExecute: () => {
        executions += 1;
      },
    });
    const repository = makeActionRepository(fixture.crypto);
    const runtime = makeActionRuntime(
      withTransaction(database, (body, config) => database.executor.transaction(body, { ...config, isolationLevel })),
      {
        ...repository,
        lockInvocation: (transaction, invocationId) => {
          invocationLocks += 1;
          return repository.lockInvocation(transaction, invocationId);
        },
      },
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      testOperationalScopeResolver,
      {
        ...liveModuleStateOptions(database),
        openGovernedTransaction,
        ownerRegistration: makeTestOperationOwner({ actions: [registration], moduleId: MODULE_KEY }).ownerRegistration,
      },
    );
    const failure = yield* runtime
      .runAction({
        payload: {},
        principal: fixture.principal,
        registration,
        transport: fixture.transport(WRITE_REQUEST),
      })
      .pipe(Effect.flip);
    expect(Schema.is(ActionTransactionError)(failure)).toBe(true);
    // The retained cause separates this refusal from a missing or different composition authority.
    const refusal = Option.liftPredicate(failure, Schema.is(ActionTransactionError)).pipe(
      Option.flatMapNullishOr(getActionTransactionErrorCause),
      Option.map(Cause.squash),
      Option.filter(Schema.is(ApplicationCompositionAuthorityError)),
      Option.getOrThrow,
    );
    expect(refusal.reason).toBe('Application Composition admission requires READ COMMITTED transaction isolation');
    expect([executions, invocationLocks]).toEqual([0, 0]);
    yield* fixture.expectUncommitted(WRITE_REQUEST);
    expect(yield* fixture.moduleState(WRITTEN_KEY)).toEqual([]);
  });

it.layer(NodeCrypto.layer.pipe(Layer.provideMerge(NodeServices.layer)), { excludeTestServices: true })(
  'Action module admission',
  (suite) => {
    suite.effect('commits an admitted write with its evidence before the disable that waits for it', () =>
      Effect.scoped(writeCommitsBeforeDisable),
    );
    suite.effect('rolls back a rejected write completely, then lets the waiting disable commit', () =>
      Effect.scoped(writeRollsBackBeforeDisable),
    );
    suite.effect('denies a preflighted write after it waited for a disable that committed', () =>
      Effect.scoped(disableCommitsBeforeWrite),
    );
    suite.effect('admits a waiting write after the disable it waited for was interrupted and rolled back', () =>
      Effect.scoped(disableIsInterruptedBeforeWrite),
    );
    suite.effect('refuses a repeatable read owner transaction before any owner statement', () =>
      Effect.scoped(refusesSnapshotIsolation('repeatable read')),
    );
    suite.effect('refuses a serializable owner transaction before any owner statement', () =>
      Effect.scoped(refusesSnapshotIsolation('serializable')),
    );
  },
);
