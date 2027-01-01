/**
 * Bulk imports and everybody else at one Tenant's row, each through the Action runtime against the migrated Core schema:
 * who gets the row next, what happens to an import that waits too long, is interrupted or loses its authority while it
 * waits, that a Tenant administrator's workload registration beside them neither deadlocks nor is lost, and that an
 * import which prepares before it takes the row keeps nobody waiting and writes only on what it prepared from.
 */
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { allowOwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { PrincipalIdSchema } from '../../src/access/ids.ts';
import { BULK_IMPORT_WAIT_MS } from '../../src/actions/bulk-import-queue.ts';
import type { TrustedPrincipalContext } from '../../src/actions/context.ts';
import { defineAction } from '../../src/actions/definition.ts';
import type { ActionTenantLockPreparation } from '../../src/actions/definition.ts';
import { preparedFactsChanged } from '../../src/actions/prepared-facts-changed.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { AuthenticationNamespaceIdSchema } from '../../src/auth/external-identity-contracts.ts';
import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
} from '../../src/auth/external-identity/verifier.ts';
import {
  RegisteredGatewayRouteScopeSchema,
  trustResolvedSystemPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { DatabasePoolRegistryLive, DatabasePools } from '../../src/db/database-client.ts';
import {
  accessWorkloadBindings,
  actionInvocations,
  applicationCompositionAuthority,
  domainEvents,
  legalEntities,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../../src/db/schema.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import { registerIntegrationWorkloadsAction } from '../../src/modules/actions/register-integration-workloads.action.ts';
import { InstalledModuleCatalogService } from '../../src/modules/catalog.ts';
import { makeModuleEntrypointGateway } from '../../src/modules/module-entrypoint-gateway.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeModuleStateGate } from '../../src/modules/module-state-gate.ts';
import { makeTenantModuleStateService } from '../../src/modules/tenant-module-state-service.ts';
import { defineOutboxWorker, extractOutboxWorkerSubscriptions } from '../../src/outbox/definition.ts';
import { OutboxStopping } from '../../src/outbox/interruption.ts';
import { makeOutboxRepository } from '../../src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../src/outbox/runtime.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  makeTestOperationOwner,
  openActionRuntimeOptions,
} from '../support/action-runtime-options.ts';
import { bindFixedAccessGate } from '../support/fixed-access-gate.ts';
import {
  PARTNER_ADMISSION_WORKLOAD,
  PARTNER_MODULE,
  integrationWorkloadCatalog,
} from '../support/integration-workload-catalog.ts';
import { makeNativeOutboxWorkerFixture } from '../support/outbox-worker-native-fixture.ts';
import { cell, makeAuthority, makeCheck, principalHolder } from '../unit/access-decision-support.ts';

const REVISION = 'a'.repeat(64);
/** The limit as a test's own clock may measure it: the server's timer need not agree with it to the millisecond. */
const SHORTEST_FULL_WAIT_MS = BULK_IMPORT_WAIT_MS - 500;
const IMPORT = { owner: 'commerce.inventory', workload: 'commerce.inventory.source-write' } as const;
const ORDER = { owner: 'demo.merchandise', workload: 'demo.storefront-client' } as const;
const PAYMENT = { owner: 'payment.core', workload: 'payment.provider-notification-ingress' } as const;
const WRITERS = [IMPORT, ORDER, PAYMENT] as const;
type Writer = (typeof WRITERS)[number];
const actionKeyOf = ({ owner }: Writer) => `${owner}.queue-write`;
const staffNamespace = Schema.decodeSync(AuthenticationNamespaceIdSchema)('test.staff.better-auth.v1');

interface WriteServices {
  readonly transaction: ScopedTransactionExecutor;
}

/** Where a write runs. By default each one runs in the next of the processes, as a first owner. */
interface Placement {
  /** The import reads the Tenant's name before the row, runs this, and under the row expects the name unchanged. */
  readonly beforeRow?: Effect.Effect<void>;
  /** The import also asks for a row lock while it prepares. */
  readonly locksBeforeRow?: boolean;
  readonly owner?: 0 | 1;
  readonly prepares?: boolean;
  readonly process?: 0 | 1 | 2;
}

const services = (transaction: ScopedTransactionExecutor) => Effect.succeed({ transaction });
/** The Tenant's name as `source` sees it now. */
const nameIn = (source: Pick<ScopedTransactionExecutor, 'scope' | 'select'>) =>
  source
    .select({ name: tenants.name })
    .from(tenants)
    .where(eq(tenants.tenantId, source.scope.tenantId))
    .pipe(Effect.orDie);
const machine = (principalId: string, machineTenantId: string) =>
  Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: `job:queue-write:run:${principalId}`,
    authMethod: 'system',
    principalId,
    tenantId: machineTenantId,
  }).pipe(Effect.map(trustResolvedSystemPrincipalContext));

const failsWith = <Value, Failure>(exit: Exit.Exit<Value, Failure>, tag: string) =>
  Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), Predicate.isTagged(tag));

const fixture = Effect.gen(function* bulkImportFixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'stabilization-1287-core-operation-fence',
  });
  yield* isolated.migrateCoreSchema();
  /** One host process: a pool registry of its own and the clients of two owners, which share one native pool. */
  const hostProcess = Effect.gen(function* startHostProcess() {
    const registry = Context.get(
      yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer))),
      DatabasePools,
    );
    const owner = makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest).pipe(
      Effect.provideService(DatabasePools, registry),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_DATABASE_POOL_SHARED: 'true' }),
      ),
    );
    return [yield* owner, yield* owner] as const;
  });
  const processes = [yield* hostProcess, yield* hostProcess, yield* hostProcess] as const;
  const [[database]] = processes;
  const { executor: observer } = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const crypto = yield* SecureRandom.SecureRandom;

  const machinePrincipalId = yield* crypto.uuidV4();
  const administratorId = yield* crypto.uuidV4();
  const partnerId = yield* crypto.uuidV4();
  const companyId = yield* crypto.uuidV4();
  const authBindingId = yield* crypto.uuidV4();
  const keyBindingId = yield* crypto.uuidV4();
  const seedTenant = Effect.fn(function* seedTenant(principalId: string) {
    const tenantId = yield* crypto.uuidV4();
    yield* observer
      .insert(tenants)
      .values({ defaultLocale: 'en', name: 'Imports', slug: `imports-${tenantId}`, status: 'active', tenantId });
    yield* observer
      .insert(principals)
      .values({ displayName: 'Machine', kind: 'integration', principalId, status: 'active', tenantId });
    yield* observer.insert(tenantModuleStates).values(
      [...WRITERS.map(({ owner }) => owner), PARTNER_MODULE].map((moduleKey) => ({
        moduleKey,
        state: 'active' as const,
        tenantId,
      })),
    );
    return tenantId;
  });
  const tenantId = yield* seedTenant(machinePrincipalId);
  const otherMachineId = yield* crypto.uuidV4();
  const otherTenantId = yield* seedTenant(otherMachineId);
  yield* observer.insert(legalEntities).values({
    legalEntityId: companyId,
    legalName: 'Imports',
    registrationCountry: 'CZ',
    registrationNumber: tenantId,
    status: 'active',
    tenantId,
  });
  yield* observer.insert(principals).values([
    { displayName: 'Administrator', kind: 'human', principalId: administratorId, status: 'active', tenantId },
    { displayName: 'Partner', kind: 'integration', principalId: partnerId, status: 'active', tenantId },
  ]);
  yield* observer.insert(principalAuthBindings).values(
    [
      { bindingId: authBindingId, principalId: administratorId, subjectType: 'user' as const },
      { bindingId: keyBindingId, principalId: machinePrincipalId, subjectType: 'api_key' as const },
    ].map(({ bindingId, principalId, subjectType }) => ({
      authenticationNamespaceId: staffNamespace,
      principalAuthBindingId: bindingId,
      principalId,
      provider: 'better_auth' as const,
      providerSubjectId: `imports-${bindingId}`,
      status: 'active' as const,
      subjectType,
      tenantId,
    })),
  );
  yield* writeTestTenantScopes(database.executor, {
    legalEntityIds: [companyId],
    principalId: administratorId,
    tenantId,
  });
  yield* writeTestTenantScopes(database.executor, { principalId: otherMachineId, tenantId: otherTenantId });

  const routeId = yield* crypto.uuidV4();
  const callers = {
    /** A provider's notification: a signed route scope that names exactly its one operation. */
    notification: trustVerifiedGatewayPrincipalContext(
      yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authBindingId: keyBindingId,
        authContextRef: `better-auth-api-key:${keyBindingId}`,
        authenticationNamespaceId: staffNamespace,
        authMethod: 'api_key',
        principalId: machinePrincipalId,
        tenantId,
      }),
      REVISION,
      undefined,
      undefined,
      undefined,
      yield* Schema.decodeUnknownEffect(RegisteredGatewayRouteScopeSchema)({
        operations: [{ entrypointKey: actionKeyOf(PAYMENT), schemaVersion: '1' }],
        principalId: machinePrincipalId,
        routeId,
        routeKey: 'provider-binding-route',
        routeRevision: '1',
        sourceRouteId: routeId,
        sourceRouteRevision: '1',
        tenantId,
      }),
    ),
    other: yield* machine(otherMachineId, otherTenantId),
    own: yield* machine(machinePrincipalId, tenantId),
  };

  const everyWorkload = WRITERS.map(({ workload }) => workload);
  /** The workloads each machine may run now; a test revokes them by replacing its list. */
  const workloads = {
    [machinePrincipalId]: everyWorkload,
    [otherMachineId]: everyWorkload,
  };
  const identityAuthority = {
    cells: [
      cell({
        capability: 'core.identity.integration-workloads.register',
        holder: principalHolder(PrincipalIdSchema.make(administratorId)),
      }),
    ],
  };
  const moduleStateGate = makeModuleStateGate(makeTenantModuleStateService(database));
  const runtimeOptions = {
    ...openActionRuntimeOptions,
    accessDecision: bindFixedAccessGate({
      authorityFor: () => makeAuthority(identityAuthority).port,
      check: makeCheck({ authority: identityAuthority }).port,
      executor: database.executor,
      workloads,
    }),
    contextAccess: allowTenantPermissions,
    moduleEntrypointGateway: makeModuleEntrypointGateway(moduleStateGate),
    moduleStateGate,
    ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
  };
  /** Builds one more Action runtime, as an owner does for every request. */
  const runtimeWith = (options: Partial<Parameters<typeof makeActionRuntime>[4]>, client = database) =>
    makeActionRuntime(
      client,
      makeActionRepository(crypto),
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      testOperationalScopeResolver,
      { ...runtimeOptions, ...options },
    );

  /** The labels of the writes whose handler ran under the Tenant row, in that order, and their statement deadline. */
  const started: string[] = [];
  const deadlines = new Map<string, string>();
  let writes = 0;
  /** The Tenant's name as each preparation before the row read it. */
  const preparedNames: string[] = [];
  /** The Tenant's name as an import that found its preparation outdated read it under the row. */
  const unpreparedNames: string[] = [];
  /** How many preparation snapshots were read. */
  let snapshots = 0;
  const writeAction = (
    writer: Writer,
    gate: { readonly reached: Deferred.Deferred<null>; readonly release: Deferred.Deferred<null> },
    { beforeRow, locksBeforeRow = false, prepares = false }: Placement,
  ) => {
    const descriptor = {
      accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${writer.owner}.queue-write.v1` },
      accessWorkload: { reason: 'One machine writes here', workloads: [writer.workload] },
      actionKey: actionKeyOf(writer),
      auditProfile: 'standard',
      domainErrorSchema: Schema.Never,
      domainEvents: {},
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: { kind: 'protected' },
        entrypointKey: actionKeyOf(writer),
        moduleKey: writer.owner,
        role: 'action',
      }),
      idempotency: 'required',
      legalEntityScope: 'optional',
      owningModuleKey: writer.owner,
      payloadSchema: Schema.Struct({ label: Schema.String }),
      policies: [],
      resultSchema: Schema.Void,
      schemaVersion: '1',
    } as const;
    const handler = Effect.fn(function* queueWrite(
      { label }: { readonly label: string },
      context: { readonly services: WriteServices },
    ) {
      started.push(label);
      const [row] = yield* context.services.transaction
        .select({ deadline: sql<string>`current_setting('statement_timeout')` })
        .from(tenants)
        .limit(1)
        .pipe(Effect.orDie);
      deadlines.set(label, row?.deadline ?? 'unread');
      yield* Deferred.succeed(gate.reached, null);
      yield* Deferred.await(gate.release);
    });
    if (beforeRow !== undefined) {
      const beforeTenantLock: ActionTenantLockPreparation<WriteServices> = Effect.fn(function* readName(reader) {
        const [prepared] = yield* nameIn(reader);
        preparedNames.push(prepared?.name ?? 'unread');
        if (locksBeforeRow) {
          yield* reader.select({ name: tenants.name }).from(tenants).for('no key update').pipe(Effect.orDie);
        }
        yield* beforeRow;
        return Effect.fn(function* confirmName(transaction: ScopedTransactionExecutor) {
          const [current] = yield* nameIn(transaction);
          return current?.name === prepared?.name ? { transaction } : yield* preparedFactsChanged();
        });
      });
      return defineAction(descriptor, handler, services, {
        prepareServices: () =>
          Effect.succeed(
            Object.assign(
              Effect.fn(function* readNameUnderTheRow(transaction: ScopedTransactionExecutor) {
                const [current] = yield* nameIn(transaction);
                unpreparedNames.push(current?.name ?? 'unread');
                return { transaction };
              }),
              { beforeTenantLock },
            ),
          ),
      });
    }
    return prepares
      ? defineAction(descriptor, handler, services, {
          prepareServices: Effect.fn(function* prepareQueueWrite(_payload, context) {
            yield* context.transaction(() =>
              Effect.sync(() => {
                snapshots += 1;
              }),
            );
            return services;
          }),
        })
      : defineAction(descriptor, handler, services);
  };
  /** One write that has not begun; it keeps the Tenant row from its handler on until `release`. */
  const prepareWrite = Effect.fn(function* prepareWrite(
    writer: Writer,
    label: string,
    principal: TrustedPrincipalContext,
    placement: Placement,
    idempotencyKey: string,
  ) {
    const process = processes[placement.process ?? ([0, 1, 2] as const)[writes % 3] ?? 0];
    writes += 1;
    const gate = { reached: yield* Deferred.make<null>(), release: yield* Deferred.make<null>() };
    const registration = writeAction(writer, gate, placement);
    const { ownerRegistration } = makeTestOperationOwner({ actions: [registration], moduleId: writer.owner });
    const run = runtimeWith({ ownerRegistration }, process[placement.owner ?? 0]).runAction({
      payload: { label },
      principal,
      registration,
      transport: { correlationId: label, idempotencyKey },
    });
    return { reached: Deferred.await(gate.reached), release: Deferred.succeed(gate.release, null), run };
  });
  const start = Effect.fn(function* startWrite(
    writer: Writer,
    label: string,
    principal: TrustedPrincipalContext = callers.own,
    placement: Placement = {},
  ) {
    const key = `${label}-${yield* crypto.uuidV4()}`;
    const { reached, release, run } = yield* prepareWrite(writer, label, principal, placement, key);
    const fiber = yield* run.pipe(Effect.exit, Effect.forkScoped);
    yield* Effect.addFinalizer(() => release);
    return { done: Fiber.join(fiber), interrupt: Fiber.interrupt(fiber), reached, release };
  });
  /** Waits until exactly `count` sessions of this database wait for another one. */
  const awaitWaiting = Effect.fn(function* awaitWaiting(count: number) {
    let waiting = -1;
    for (let attempt = 0; attempt < 2000 && waiting !== count; attempt += 1) {
      const [row] = yield* observer.execute<{ readonly waiting: number }>(
        sql`select count(*)::integer as waiting from pg_stat_activity
          where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`,
        'objects',
      );
      waiting = row?.waiting ?? -1;
    }
    expect(waiting).toBe(count);
  });
  /** Expects that no session still holds a turn or a lock on the Tenants, and that no other transaction is open. */
  const expectNothingHeld = Effect.gen(function* expectNothingHeld() {
    const held = yield* observer.execute<{ readonly mode: string }>(
      sql`select held.mode from pg_locks held
        left join pg_class relation on relation.oid = held.relation
        where held.database = (select oid from pg_database where datname = current_database())
          and held.pid <> pg_backend_pid()
          and (held.locktype = 'advisory' or (relation.relname = 'tenants' and held.mode = 'RowShareLock'))`,
      'objects',
    );
    expect(held).toEqual([]);
    const open = yield* observer.execute<{ readonly state: string }>(
      sql`select state from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
          and backend_type = 'client backend' and xact_start is not null`,
      'objects',
    );
    expect(open).toEqual([]);
  });
  const register = Effect.gen(function* registerWorkload() {
    return yield* runtimeWith({}).runAction({
      payload: { principalId: partnerId, workloadKeys: [PARTNER_ADMISSION_WORKLOAD] },
      principal: {
        authBindingId,
        authContextRef: `better-auth-session:${authBindingId}`,
        authenticationNamespaceId: staffNamespace,
        authMethod: 'session' as const,
        legalEntityId: companyId,
        principalId: administratorId,
        tenantId,
      },
      registration: registerIntegrationWorkloadsAction,
      transport: { correlationId: 'register', idempotencyKey: `register-${yield* crypto.uuidV4()}` },
    });
  }).pipe(
    Effect.provideService(InstalledModuleCatalogService, {
      loadForRevision: () => Effect.succeed(integrationWorkloadCatalog()),
    }),
    Effect.provideService(AuthenticationNamespaceRegistry, makeAuthenticationNamespaceRegistry([])),
  );
  return {
    awaitWaiting,
    callers,
    connections: isolated.connections,
    deadlines,
    expectNothingHeld,
    machinePrincipalId,
    observer,
    partnerId,
    preparedNames,
    prepareWrite,
    register,
    snapshots: () => snapshots,
    start,
    started,
    tenantId,
    unpreparedNames,
    workloads,
  };
});

const JOB_TOPIC = 'producer.fixture.import-admitted';
const JobSchema = Schema.Struct({ label: Schema.String });
const importJobs = defineOutboxWorker(
  {
    consumerModuleKey: IMPORT.owner,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: `${IMPORT.owner}.import-job`,
      moduleKey: IMPORT.owner,
      role: 'worker',
    }),
    leaseDurationMs: 60_000,
    // As an import job declares it: a stopped one is continued after its lease, not at once.
    maxClaimDurationMs: 600_000,
    payloadSchema: JobSchema,
    producerModuleKey: 'producer.fixture',
    retryPolicy: { initialBackoffMs: 0, maxAttempts: 3, maxBackoffMs: 0, multiplier: 1 },
    topic: JOB_TOPIC,
    workerKey: `${IMPORT.owner}.import-job`,
  },
  () => Effect.void,
);

/** Import jobs a release's worker runs from the outbox; each sends one import write under a key it keeps for good. */
const jobFixture = Effect.gen(function* importJobFixture() {
  const base = yield* fixture;
  const { callers, connections, observer, prepareWrite, tenantId } = base;
  const composition = makeNativeOutboxWorkerFixture([importJobs]);
  const { revision } = composition;
  yield* observer.insert(applicationCompositionAuthority).values({
    authorityKey: 'active',
    phase: 'active',
    revision,
    subscriptionsJson: extractOutboxWorkerSubscriptions([importJobs]),
    validUntil: sql`now() + interval '1 hour'`,
  });
  const { executor } = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.worker);
  const native = makeOutboxRepository(executor, yield* SecureRandom.SecureRandom);
  const jobs = makeOutboxRuntime({
    ...native,
    claimNext: (registrations, ...rest) => composition.bind(registrations, native.claimNext(registrations, ...rest)),
  });
  const admit = Effect.fn(function* admitJob(label: string) {
    const [event] = yield* executor
      .insert(domainEvents)
      .values({
        eventType: JOB_TOPIC,
        payloadJson: { label },
        producerModuleKey: 'producer.fixture',
        subjectModuleKey: 'producer.fixture',
        subjectResourceId: label,
        subjectResourceType: 'import-job',
        tenantId,
      })
      .returning({ domainEventId: domainEvents.domainEventId });
    const { domainEventId } = Option.getOrThrow(Option.fromUndefinedOr(event));
    yield* executor.insert(outboxMessages).values({
      domainEventId,
      payloadJson: { label },
      producerModuleKey: 'producer.fixture',
      tenantId,
      topic: JOB_TOPIC,
    });
    yield* jobs.matchMessages({ compositionRevision: revision });
  });
  /** A release's worker takes the one job that is due and calls the owner in `process`. */
  const work = Effect.fn(function* workOnJob(label: string, process: 0 | 1 | 2) {
    const stopping = yield* Ref.make(false);
    const entered = yield* Deferred.make<null>();
    const write = yield* prepareWrite(IMPORT, label, callers.own, { process }, `job-${label}`);
    yield* Effect.addFinalizer(() => write.release);
    const worker = defineOutboxWorker(importJobs.descriptor, (payload) => {
      expect(payload.label).toBe(label);
      return Deferred.succeed(entered, null).pipe(Effect.andThen(write.run), Effect.asVoid);
    });
    const cycle = yield* jobs
      .runCycle({
        claimOwner: `worker-${label}`,
        compositionRevision: revision,
        maxDeliveries: 1,
        registrations: [worker],
        subscriptions: [worker.descriptor],
      })
      .pipe(Effect.provideService(OutboxStopping, Ref.get(stopping)), Effect.forkScoped);
    yield* Deferred.await(entered);
    return {
      done: Fiber.join(cycle),
      reached: write.reached,
      release: write.release,
      /** What the worker host does when its release is replaced. */
      stop: Ref.set(stopping, true).pipe(Effect.andThen(Fiber.interrupt(cycle))),
    };
  });
  const deliveryOf = (label: string) =>
    observer
      .select({
        attemptsCount: outboxDeliveries.attemptsCount,
        claimedBy: outboxDeliveries.claimedBy,
        deliveryId: outboxDeliveries.outboxDeliveryId,
        status: outboxDeliveries.status,
      })
      .from(outboxDeliveries)
      .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
      .where(sql`${outboxMessages.payloadJson}->>'label' = ${label}`)
      .pipe(Effect.map(([row]) => Option.getOrThrow(Option.fromUndefinedOr(row))));
  /** Lets the time pass that a continued job waits for its old lease. */
  const letLeasePass = Effect.fn(function* letLeasePass(label: string) {
    const { deliveryId } = yield* deliveryOf(label);
    yield* observer
      .update(outboxDeliveries)
      .set({ availableAt: sql`now() - interval '1 second'` })
      .where(eq(outboxDeliveries.outboxDeliveryId, deliveryId));
  });
  const claimsOf = Effect.fn(function* claimsOf(label: string) {
    const { deliveryId } = yield* deliveryOf(label);
    return yield* observer
      .select({ finishedAt: outboxAttempts.finishedAt })
      .from(outboxAttempts)
      .where(eq(outboxAttempts.outboxDeliveryId, deliveryId));
  });
  /** The recorded state of the writes these jobs sent, one row for each. */
  const writesOf = (labels: readonly string[]) =>
    observer
      .select({ key: actionInvocations.idempotencyKey, status: actionInvocations.status })
      .from(actionInvocations)
      .where(
        inArray(
          actionInvocations.idempotencyKey,
          labels.map((label) => `job-${label}`),
        ),
      )
      .orderBy(actionInvocations.idempotencyKey);
  return { ...base, admit, claimsOf, deliveryOf, letLeasePass, work, writesOf };
});

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.layer(nativeServices, { excludeTestServices: true })('bulk import queue', (suite) => {
  suite.effect('an order and a payment pass every waiting import; another Tenant waits for none of them', () =>
    Effect.gen(function* othersPassImports() {
      const { awaitWaiting, callers, deadlines, start, started } = yield* fixture;
      const running = yield* start(IMPORT, 'running');
      yield* running.reached;
      const second = yield* start(IMPORT, 'second');
      yield* awaitWaiting(1);
      const third = yield* start(IMPORT, 'third');
      yield* awaitWaiting(2);
      const order = yield* start(ORDER, 'order');
      yield* awaitWaiting(3);
      const payment = yield* start(PAYMENT, 'payment', callers.notification);
      yield* awaitWaiting(4);
      const other = yield* start(IMPORT, 'other-tenant', callers.other);
      yield* other.reached;
      yield* other.release;
      expect(Exit.isSuccess(yield* other.done)).toBe(true);

      yield* running.release;
      yield* order.reached;
      // The payment, the import whose turn came and the one behind it.
      yield* awaitWaiting(3);
      for (const write of [order, payment, second, third]) {
        yield* write.reached;
        yield* write.release;
        expect(Exit.isSuccess(yield* write.done)).toBe(true);
      }
      expect(started).toEqual(['running', 'other-tenant', 'order', 'payment', 'second', 'third']);
      // An import runs its own statements under the same deadline as everybody else.
      expect(new Set(deadlines.values()).size).toBe(1);
    }),
  );

  suite.effect(
    'owners that share a pool hold one connection of it for a company, and another company finds a place',
    () =>
      Effect.gen(function* onePoolOfTwoOwners() {
        const { awaitWaiting, callers, start, started } = yield* fixture;
        const running = yield* start(IMPORT, 'running', callers.own, { owner: 0, process: 0 });
        yield* running.reached;
        const queueFrom = (owner: 0 | 1, label: string) => start(IMPORT, label, callers.own, { owner, process: 0 });
        const queued = [yield* queueFrom(0, 'second'), yield* queueFrom(1, 'third'), yield* queueFrom(1, 'fourth')];
        const order = yield* start(ORDER, 'order', callers.own, { owner: 1, process: 0 });
        yield* Effect.sleep('1 second');
        // The order alone: no queued import keeps a connection to wait for the row.
        yield* awaitWaiting(1);
        const other = yield* start(IMPORT, 'other-tenant', callers.other, { owner: 1, process: 0 });
        yield* other.reached;
        yield* other.release;
        yield* running.release;
        yield* order.reached;
        for (const write of [order, ...queued]) {
          yield* write.release;
        }
        for (const write of [running, other, order, ...queued]) {
          expect(Exit.isSuccess(yield* write.done)).toBe(true);
        }
        expect(started.slice(0, 3)).toEqual(['running', 'other-tenant', 'order']);
        expect(started).toHaveLength(6);
      }),
  );

  suite.effect('an import waits for its turn already in its preparation transaction', () =>
    Effect.gen(function* preparationWaits() {
      const { awaitWaiting, callers, snapshots, start, started } = yield* fixture;
      const running = yield* start(IMPORT, 'running');
      yield* running.reached;
      const prepared = yield* start(IMPORT, 'prepared', callers.own, { prepares: true });
      yield* awaitWaiting(1);
      const order = yield* start(ORDER, 'order');
      yield* awaitWaiting(2);
      expect(snapshots()).toBe(0);
      yield* running.release;
      yield* order.reached;
      yield* order.release;
      yield* prepared.reached;
      yield* prepared.release;
      expect(Exit.isSuccess(yield* prepared.done)).toBe(true);
      expect(snapshots()).toBe(1);
      expect(started).toEqual(['running', 'order', 'prepared']);
    }),
  );

  suite.effect('an import that loses its workload or its module while it waits writes nothing', () =>
    Effect.gen(function* authorityLostWhileWaiting() {
      const { awaitWaiting, machinePrincipalId, observer, start, started, tenantId, workloads } = yield* fixture;
      const running = yield* start(IMPORT, 'running');
      yield* running.reached;
      const unbound = yield* start(IMPORT, 'unbound');
      yield* awaitWaiting(1);
      const granted = workloads[machinePrincipalId] ?? [];
      workloads[machinePrincipalId] = [];
      yield* running.release;
      expect(Exit.isSuccess(yield* running.done)).toBe(true);
      expect(failsWith(yield* unbound.done, 'ActionPermissionDenied')).toBe(true);

      workloads[machinePrincipalId] = granted;
      const next = yield* start(IMPORT, 'next');
      yield* next.reached;
      const suspended = yield* start(IMPORT, 'suspended');
      yield* awaitWaiting(1);
      yield* observer
        .update(tenantModuleStates)
        .set({ state: 'suspended' })
        .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, IMPORT.owner)));
      yield* next.release;
      expect(failsWith(yield* suspended.done, 'ModuleStateDeniedError')).toBe(true);
      expect(started).toEqual(['running', 'next']);
    }),
  );

  suite.effect('an interrupted import leaves the queue to the next one', () =>
    Effect.gen(function* interruptedWhileWaiting() {
      const { awaitWaiting, start, started } = yield* fixture;
      const running = yield* start(IMPORT, 'running');
      yield* running.reached;
      const interrupted = yield* start(IMPORT, 'interrupted');
      yield* awaitWaiting(1);
      yield* interrupted.interrupt;
      const next = yield* start(IMPORT, 'next');
      yield* running.release;
      yield* next.reached;
      yield* next.release;
      expect(Exit.isSuccess(yield* next.done)).toBe(true);
      expect(started).toEqual(['running', 'next']);
    }),
  );

  suite.effect('imports of several processes get the turn in the order they asked, past one that was interrupted', () =>
    Effect.gen(function* turnsInOrder() {
      const { awaitWaiting, callers, expectNothingHeld, start, started } = yield* fixture;
      const running = yield* start(IMPORT, 'running', callers.own, { process: 0 });
      yield* running.reached;
      const interrupted = yield* start(IMPORT, 'interrupted', callers.own, { process: 1 });
      yield* awaitWaiting(1);
      const second = yield* start(IMPORT, 'second', callers.own, { process: 2 });
      yield* awaitWaiting(2);
      yield* interrupted.interrupt;
      yield* awaitWaiting(1);
      // The process of the interrupted import has its place back, and its next import goes to the end.
      const third = yield* start(IMPORT, 'third', callers.own, { process: 1 });
      yield* awaitWaiting(2);
      yield* running.release;
      yield* second.reached;
      yield* awaitWaiting(1);
      yield* second.release;
      yield* third.reached;
      yield* third.release;
      for (const write of [running, second, third]) {
        expect(Exit.isSuccess(yield* write.done)).toBe(true);
      }
      expect(started).toEqual(['running', 'second', 'third']);
      yield* expectNothingHeld;
    }),
  );

  suite.effect(
    'an import whose turn never comes ends at the limit, and its process imports again under the usual deadline',
    () =>
      Effect.gen(function* turnNeverComes() {
        const { awaitWaiting, callers, deadlines, expectNothingHeld, start, started } = yield* fixture;
        const running = yield* start(IMPORT, 'running', callers.own, { process: 0 });
        yield* running.reached;
        const startedAt = yield* Clock.currentTimeMillis;
        const late = yield* start(IMPORT, 'late', callers.own, { process: 1 });
        yield* awaitWaiting(1);
        // The running import holds the turn all along, so only the limit can end this wait.
        expect(failsWith(yield* late.done, 'ModuleStateCheckUnavailableError')).toBe(true);
        const waited = (yield* Clock.currentTimeMillis) - startedAt;
        expect(waited).toBeGreaterThanOrEqual(SHORTEST_FULL_WAIT_MS);
        expect(waited).toBeLessThan(25_000);
        yield* awaitWaiting(0);
        const next = yield* start(IMPORT, 'next', callers.own, { process: 1 });
        yield* awaitWaiting(1);
        yield* running.release;
        yield* next.reached;
        yield* next.release;
        for (const write of [running, next]) {
          expect(Exit.isSuccess(yield* write.done)).toBe(true);
        }
        // An order never has an import's limit set, so its deadline is the connection's own.
        const order = yield* start(ORDER, 'order', callers.own, { process: 1 });
        yield* order.reached;
        yield* order.release;
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        expect(started).toEqual(['running', 'next', 'order']);
        expect(deadlines.get('next')).toBe(deadlines.get('order'));
        yield* expectNothingHeld;
      }),
    60_000,
  );

  suite.effect(
    'an import waits 15 seconds for its turn and the row together, not for each',
    () =>
      Effect.gen(function* oneLimit() {
        const { awaitWaiting, start, started } = yield* fixture;
        const running = yield* start(IMPORT, 'running');
        yield* running.reached;
        const startedAt = yield* Clock.currentTimeMillis;
        const late = yield* start(IMPORT, 'late');
        yield* awaitWaiting(1);
        const order = yield* start(ORDER, 'order');
        yield* awaitWaiting(2);
        yield* Effect.sleep('7 seconds');
        // Its turn comes halfway, but the order has the row and keeps it.
        yield* running.release;
        yield* order.reached;
        expect(failsWith(yield* late.done, 'ModuleStateCheckUnavailableError')).toBe(true);
        const waited = (yield* Clock.currentTimeMillis) - startedAt;
        expect(waited).toBeGreaterThanOrEqual(SHORTEST_FULL_WAIT_MS);
        expect(waited).toBeLessThan(25_000);
        yield* order.release;
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        expect(started).toEqual(['running', 'order']);
      }),
    90_000,
  );

  suite.effect(
    'a release that takes over continues the import with the turn and those waiting for one, and an order goes first',
    () =>
      Effect.gen(function* releaseTakesOver() {
        const { admit, awaitWaiting, claimsOf, deliveryOf, letLeasePass, start, started, work, writesOf } =
          yield* jobFixture;
        yield* admit('holder');
        const holder = yield* work('holder', 0);
        yield* holder.reached;
        yield* admit('turn');
        const turn = yield* work('turn', 1);
        yield* awaitWaiting(1);
        // This one waits for the place in its pool that the holder has, without a connection.
        yield* admit('place');
        const place = yield* work('place', 0);
        const order = yield* start(ORDER, 'order');
        yield* awaitWaiting(2);

        for (const { stop } of [place, turn, holder]) {
          yield* stop;
        }
        yield* order.reached;
        yield* awaitWaiting(0);
        for (const label of ['holder', 'turn', 'place']) {
          expect(yield* deliveryOf(label)).toMatchObject({ attemptsCount: 0, claimedBy: null, status: 'pending' });
        }

        // The next release meets the order at the row. Swapped processes prove that both places came back.
        yield* letLeasePass('holder');
        const nextHolder = yield* work('holder', 1);
        yield* awaitWaiting(1);
        yield* letLeasePass('turn');
        const nextTurn = yield* work('turn', 0);
        yield* awaitWaiting(2);
        yield* letLeasePass('place');
        const nextPlace = yield* work('place', 2);
        yield* awaitWaiting(3);
        const secondOrder = yield* start(ORDER, 'second-order');
        yield* awaitWaiting(4);
        for (const write of [order, nextHolder, secondOrder]) {
          yield* write.reached;
          yield* write.release;
        }
        yield* nextTurn.release;
        yield* nextPlace.release;
        for (const job of [nextHolder, nextTurn, nextPlace]) {
          expect(yield* job.done).toMatchObject({ claimed: 1, dead: 0, failed: 0, succeeded: 1 });
        }
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        expect(Exit.isSuccess(yield* secondOrder.done)).toBe(true);

        // The holder's first run was rolled back with its turn; the two that waited had not begun.
        expect(started.slice(0, 4)).toEqual(['holder', 'order', 'holder', 'second-order']);
        expect(started.slice(4).toSorted()).toEqual(['place', 'turn']);
        expect(yield* writesOf(['holder', 'place', 'turn'])).toEqual([
          { key: 'job-holder', status: 'succeeded' },
          { key: 'job-place', status: 'succeeded' },
          { key: 'job-turn', status: 'succeeded' },
        ]);
        for (const label of ['holder', 'turn', 'place']) {
          expect(yield* deliveryOf(label)).toMatchObject({ attemptsCount: 1, claimedBy: null, status: 'done' });
          const claims = yield* claimsOf(label);
          expect(claims).toHaveLength(2);
          expect(claims.every(({ finishedAt }) => finishedAt !== null)).toBe(true);
        }
      }),
    90_000,
  );

  suite.effect(
    'an import that waited 15 seconds stays due, and a takeover during its next wait costs it nothing more',
    () =>
      Effect.gen(function* limitThenTakeover() {
        const { admit, awaitWaiting, deliveryOf, letLeasePass, start, started, work, writesOf } = yield* jobFixture;
        const order = yield* start(ORDER, 'order');
        yield* order.reached;
        yield* admit('late');
        const late = yield* work('late', 0);
        expect(yield* late.done).toMatchObject({ claimed: 1, dead: 0, failed: 1, succeeded: 0 });
        yield* awaitWaiting(0);
        expect(yield* deliveryOf('late')).toMatchObject({ attemptsCount: 1, claimedBy: null, status: 'pending' });

        yield* letLeasePass('late');
        const again = yield* work('late', 0);
        yield* awaitWaiting(1);
        yield* again.stop;
        yield* awaitWaiting(0);
        expect(yield* deliveryOf('late')).toMatchObject({ attemptsCount: 1, claimedBy: null, status: 'pending' });

        yield* order.release;
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        yield* letLeasePass('late');
        const next = yield* work('late', 0);
        yield* next.release;
        expect(yield* next.done).toMatchObject({ claimed: 1, dead: 0, failed: 0, succeeded: 1 });
        expect(started).toEqual(['order', 'late']);
        expect(yield* writesOf(['late'])).toEqual([{ key: 'job-late', status: 'succeeded' }]);
        expect(yield* deliveryOf('late')).toMatchObject({ attemptsCount: 2, claimedBy: null, status: 'done' });
      }),
    90_000,
  );

  suite.effect('a workload registration beside waiting imports commits, and so do they', () =>
    Effect.gen(function* registrationBesideImports() {
      const { awaitWaiting, observer, partnerId, register, start, started } = yield* fixture;
      const running = yield* start(IMPORT, 'running');
      yield* running.reached;
      const second = yield* start(IMPORT, 'second');
      yield* awaitWaiting(1);
      const registration = yield* register.pipe(Effect.exit, Effect.forkScoped);
      yield* awaitWaiting(2);
      yield* running.release;
      expect(Exit.isSuccess(yield* Fiber.join(registration))).toBe(true);
      yield* second.reached;
      yield* second.release;
      expect(Exit.isSuccess(yield* running.done)).toBe(true);
      expect(Exit.isSuccess(yield* second.done)).toBe(true);
      expect(started).toEqual(['running', 'second']);
      const bindings = yield* observer
        .select({ workloadKey: accessWorkloadBindings.workloadKey })
        .from(accessWorkloadBindings)
        .where(eq(accessWorkloadBindings.principalId, partnerId));
      expect(bindings).toEqual([{ workloadKey: PARTNER_ADMISSION_WORKLOAD }]);
    }),
  );

  suite.effect(
    'an order, a payment and a registration pass an import that prepares; the next import waits for it',
    () =>
      Effect.gen(function* preparationHoldsNoRow() {
        const { awaitWaiting, callers, preparedNames, register, start, started } = yield* fixture;
        const preparing = yield* Deferred.make<null>();
        const go = yield* Deferred.make<null>();
        const beforeRow = Deferred.succeed(preparing, null).pipe(Effect.andThen(Deferred.await(go)), Effect.asVoid);
        const prepared = yield* start(IMPORT, 'prepared', callers.own, { beforeRow });
        yield* Deferred.await(preparing);
        const next = yield* start(IMPORT, 'next');
        yield* awaitWaiting(1);
        // Each of them takes the Tenant row and commits while the import still prepares.
        for (const begin of [start(ORDER, 'order'), start(PAYMENT, 'payment', callers.notification)]) {
          const write = yield* begin;
          yield* write.reached;
          yield* write.release;
          expect(Exit.isSuccess(yield* write.done)).toBe(true);
        }
        expect(Exit.isSuccess(yield* Effect.exit(register))).toBe(true);
        yield* Deferred.succeed(go, null);
        for (const write of [prepared, next]) {
          yield* write.reached;
          yield* write.release;
          expect(Exit.isSuccess(yield* write.done)).toBe(true);
        }
        expect(started).toEqual(['order', 'payment', 'prepared', 'next']);
        expect(preparedNames).toHaveLength(1);
      }),
  );

  suite.effect('an import whose facts keep moving commits on the new ones, before the 14 imports behind it', () =>
    Effect.gen(function* factsMoved() {
      const { awaitWaiting, callers, observer, preparedNames, start, started, tenantId, unpreparedNames } =
        yield* fixture;
      const preparing = yield* Deferred.make<null>();
      const queued = yield* Deferred.make<null>();
      const renamed = yield* Deferred.make<unknown>();
      // Another write commits between the preparation and the row, on a fiber of its own as every other request is.
      yield* Deferred.await(queued).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            observer
              .update(tenants)
              .set({ name: `Renamed ${preparedNames.length}` })
              .where(eq(tenants.tenantId, tenantId)),
          ),
        ),
        Effect.orDie,
        Deferred.into(renamed),
        Effect.forkScoped,
      );
      const beforeRow = Deferred.succeed(preparing, null).pipe(Effect.andThen(Deferred.await(renamed)), Effect.asVoid);
      const moving = yield* start(IMPORT, 'moving', callers.own, { beforeRow, process: 0 });
      yield* Deferred.await(preparing);
      const others = yield* Effect.forEach(
        Array.from({ length: 14 }, (_, index) => index),
        (index) => start(IMPORT, `other-${index}`, callers.own, { process: ([0, 1, 2] as const)[index % 3] ?? 0 }),
      );
      // One import of each other process waits for the turn in PostgreSQL, the rest for a place in their own process.
      yield* awaitWaiting(2);
      yield* Effect.forEach([moving, ...others], ({ release }) => release, { discard: true });
      yield* Deferred.succeed(queued, null);
      for (const write of [moving, ...others]) {
        expect(Exit.isSuccess(yield* write.done)).toBe(true);
      }
      expect(started[0]).toBe('moving');
      expect(started).toHaveLength(15);
      expect(preparedNames).toEqual(['Imports']);
      expect(unpreparedNames).toEqual(['Renamed 1']);
      const invocations = yield* observer
        .select({ status: actionInvocations.status })
        .from(actionInvocations)
        .where(and(eq(actionInvocations.tenantId, tenantId), eq(actionInvocations.actionKey, actionKeyOf(IMPORT))));
      expect(invocations).toEqual(Array.from({ length: 15 }, () => ({ status: 'succeeded' })));
    }),
  );

  suite.effect(
    'an import that waited for the row behind the write that moved its facts sees what that one committed',
    () =>
      Effect.gen(function* movedBehindTheRow() {
        const { awaitWaiting, callers, observer, preparedNames, start, started, tenantId, unpreparedNames } =
          yield* fixture;
        const renamed = yield* Deferred.make<null>();
        const commit = yield* Deferred.make<null>();
        const renaming = yield* observer
          .transaction((transaction) =>
            transaction
              .update(tenants)
              .set({ name: 'Renamed' })
              .where(eq(tenants.tenantId, tenantId))
              .pipe(Effect.andThen(Deferred.succeed(renamed, null)), Effect.andThen(Deferred.await(commit))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(renamed);
        const write = yield* start(IMPORT, 'behind', callers.own, { beforeRow: Effect.void });
        yield* awaitWaiting(1);
        yield* Deferred.succeed(commit, null);
        yield* Fiber.join(renaming);
        yield* write.release;
        expect(Exit.isSuccess(yield* write.done)).toBe(true);
        expect(preparedNames).toEqual(['Imports']);
        expect(unpreparedNames).toEqual(['Renamed']);
        expect(started).toEqual(['behind']);
      }),
  );

  suite.effect(
    'a slow preparation and a held row share the 15 seconds, and the import answers the retryable refusal',
    () =>
      Effect.gen(function* slowPreparation() {
        const { callers, start, started } = yield* fixture;
        const preparing = yield* Deferred.make<null>();
        const prepared = yield* Deferred.make<null>();
        const startedAt = yield* Clock.currentTimeMillis;
        const slow = yield* start(IMPORT, 'slow', callers.own, {
          beforeRow: Deferred.succeed(preparing, null).pipe(Effect.andThen(Deferred.await(prepared)), Effect.asVoid),
        });
        yield* Deferred.await(preparing);
        const order = yield* start(ORDER, 'order');
        yield* order.reached;
        yield* Effect.sleep('9 seconds');
        yield* Deferred.succeed(prepared, null);
        expect(failsWith(yield* slow.done, 'ModuleStateCheckUnavailableError')).toBe(true);
        expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(20_000);
        yield* order.release;
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        expect(started).toEqual(['order']);
      }),
    60_000,
  );

  suite.effect('PostgreSQL refuses a preparation that locks a row, and nothing is written', () =>
    Effect.gen(function* preparationLocks() {
      const { callers, start, started } = yield* fixture;
      const locking = yield* start(IMPORT, 'locking', callers.own, { beforeRow: Effect.void, locksBeforeRow: true });
      yield* locking.release;
      expect(Exit.isFailure(yield* locking.done)).toBe(true);
      expect(started).toEqual([]);
    }),
  );

  suite.effect('an import that loses its workload or its module while it prepares writes nothing', () =>
    Effect.gen(function* authorityLostWhilePreparing() {
      const { callers, machinePrincipalId, observer, start, started, tenantId, workloads } = yield* fixture;
      const granted = workloads[machinePrincipalId] ?? [];
      const unbound = yield* start(IMPORT, 'unbound', callers.own, {
        beforeRow: Effect.sync(() => {
          workloads[machinePrincipalId] = [];
        }),
      });
      expect(failsWith(yield* unbound.done, 'ActionPermissionDenied')).toBe(true);
      workloads[machinePrincipalId] = granted;
      const preparing = yield* Deferred.make<null>();
      const switchedOff = yield* Deferred.make<unknown>();
      yield* Deferred.await(preparing).pipe(
        Effect.andThen(
          observer
            .update(tenantModuleStates)
            .set({ state: 'suspended' })
            .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, IMPORT.owner))),
        ),
        Effect.orDie,
        Deferred.into(switchedOff),
        Effect.forkScoped,
      );
      const suspended = yield* start(IMPORT, 'suspended', callers.own, {
        beforeRow: Deferred.succeed(preparing, null).pipe(Effect.andThen(Deferred.await(switchedOff)), Effect.asVoid),
      });
      expect(failsWith(yield* suspended.done, 'ModuleStateDeniedError')).toBe(true);
      expect(started).toEqual([]);
    }),
  );
});
