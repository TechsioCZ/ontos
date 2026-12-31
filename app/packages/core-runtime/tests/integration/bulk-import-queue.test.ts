/**
 * Bulk imports and everybody else at one Tenant's row, each through the Action runtime against the migrated Core schema:
 * who gets the row next, what happens to an import that waits too long, is interrupted or loses its authority while it
 * waits, and that a Tenant administrator's workload registration beside them neither deadlocks nor is lost.
 */
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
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
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { allowOwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import { PrincipalIdSchema } from '../../src/access/ids.ts';
import type { TrustedPrincipalContext } from '../../src/actions/context.ts';
import { defineAction } from '../../src/actions/definition.ts';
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
  legalEntities,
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
import { cell, makeAuthority, makeCheck, principalHolder } from '../unit/access-decision-support.ts';

const REVISION = 'a'.repeat(64);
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
  readonly owner?: 0 | 1;
  readonly prepares?: boolean;
  readonly process?: 0 | 1 | 2;
}

const services = (transaction: ScopedTransactionExecutor) => Effect.succeed({ transaction });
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
  /** How many preparation snapshots were read. */
  let snapshots = 0;
  const writeAction = (
    writer: Writer,
    gate: { readonly reached: Deferred.Deferred<null>; readonly release: Deferred.Deferred<null> },
    prepares: boolean,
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
  /** Starts one write; it keeps the Tenant row from its handler on until `release`. */
  const start = Effect.fn(function* startWrite(
    writer: Writer,
    label: string,
    principal: TrustedPrincipalContext = callers.own,
    placement: Placement = {},
  ) {
    const process = processes[placement.process ?? ([0, 1, 2] as const)[writes % 3] ?? 0];
    writes += 1;
    const gate = { reached: yield* Deferred.make<null>(), release: yield* Deferred.make<null>() };
    const registration = writeAction(writer, gate, placement.prepares === true);
    const { ownerRegistration } = makeTestOperationOwner({ actions: [registration], moduleId: writer.owner });
    const fiber = yield* runtimeWith({ ownerRegistration }, process[placement.owner ?? 0])
      .runAction({
        payload: { label },
        principal,
        registration,
        transport: { correlationId: label, idempotencyKey: `${label}-${yield* crypto.uuidV4()}` },
      })
      .pipe(Effect.exit, Effect.forkScoped);
    yield* Effect.addFinalizer(() => Deferred.succeed(gate.release, null));
    return {
      done: Fiber.join(fiber),
      interrupt: Fiber.interrupt(fiber),
      reached: Deferred.await(gate.reached),
      release: Deferred.succeed(gate.release, null),
    };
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
    deadlines,
    machinePrincipalId,
    observer,
    partnerId,
    register,
    snapshots: () => snapshots,
    start,
    started,
    tenantId,
    workloads,
  };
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
        expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(25_000);
        yield* order.release;
        expect(Exit.isSuccess(yield* order.done)).toBe(true);
        expect(started).toEqual(['running', 'order']);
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
});
