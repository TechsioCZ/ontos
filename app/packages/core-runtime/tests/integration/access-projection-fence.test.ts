import { fileURLToPath } from 'node:url';

import { v1 } from '@authzed/authzed-node';
import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Cause, Clock, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Ref, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TenantAccessBootstrap, TenantAccessBootstrapLive } from '../../src/access/bootstrap/index.ts';
import { tenantContextScopeId } from '../../src/access/bootstrap/persistence.ts';
import { AccessChangesStoreLive } from '../../src/access/changes/persistence/drizzle-store.ts';
import { tenantObjectId } from '../../src/access/compiler/object-id.ts';
import { AccessProjectionError } from '../../src/access/compiler/projection-error.ts';
import type { AccessRelationship } from '../../src/access/compiler/relationship.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../src/access/compiler/spice-db-compiler.ts';
import {
  AccessOperationIdSchema,
  LegalEntityIdSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../../src/access/ids.ts';
import type { AccessOperationId, LegalEntityId, PrincipalId, TenantId } from '../../src/access/ids.ts';
import { AccessCatalogSnapshotWriterLive } from '../../src/access/intent/catalog-snapshot-writer.ts';
import {
  AccessMembershipIdSchema,
  AccessMembershipStore,
  AccessMembershipStoreLive,
} from '../../src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../../src/access/intent/projection-compiler.ts';
import {
  AccessProjectionWriter,
  AccessProjectionWriterLive,
  recoverTenantAccessWrite,
} from '../../src/access/intent/projection-writer.ts';
import type { TenantAccessWriteRecovery } from '../../src/access/intent/projection-writer.ts';
import { TenantIntentLoader, TenantIntentLoaderLive } from '../../src/access/intent/tenant-intent-loader.ts';
import type { AccessProjectionWriteError } from '../../src/access/intent/projection-write-error.ts';
import type { TenantIntentLoaderService } from '../../src/access/intent/tenant-intent-loader.ts';
import { lifecycleRefusal } from '../../src/access/lifecycle/errors.ts';
import {
  AccessWriteJournalStore,
  AccessWriteJournalStoreLive,
} from '../../src/access/lifecycle/persistence/journal-store.ts';
import type { AccessDeclarationInput, AccessCatalogModule } from '../../src/authorization/access-declaration.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { CoreDatabaseExecutor } from '../../src/db/types.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { loadSpiceDbConfig } from '../../src/permissions/config.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../src/permissions/schema.ts';
import { newSpiceDbGrpcClient } from '../../src/permissions/spicedb-grpc-rpc.ts';
import { createTemplateDatabase, replacedDatabase } from '../support/access-scenarios/database.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * The tenant's fence covers the intent read, not only the graph write (R5a-1).
 *
 * The single projection writer used to load and plan a tenant *before* taking that tenant's fence, so a
 * reconciliation that read a tenant while a person was still a member could project that snapshot after
 * a revocation had replaced it — restoring a member tuple nobody holds, whose still-active role then
 * grants the revoked person access. The fence now comes first: nothing is read until this operation holds
 * it, and the fence's revision proves the snapshot was not overtaken when the graph is written.
 *
 * Each case is that interleaving, paused where the old order read intent: before the fence (case 1) and
 * after the read with the fence already held (case 2). Revoking a membership and reconciling in the
 * middle is what a second Core request does, and the assertions are what the old order got wrong.
 *
 * Each case gets its own database beside the integration environment's, and its own random tenant in the
 * environment's SpiceDB.
 */

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

const MODULE = 'billing.invoices';
const CAPABILITY = 'billing.invoices.invoice.read';

const entrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'billing.invoices.api.list',
  moduleKey: MODULE,
  role: 'api',
});
const declaration: AccessDeclarationInput = {
  key: CAPABILITY,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'invoices', level: 'basic' },
  risk: 'routine',
  selectors: [],
};
const modules: readonly AccessCatalogModule[] = [
  { descriptors: [{ accessDeclaration: declaration, entrypoint }], moduleId: MODULE },
];

const owner = PrincipalIdSchema.make(uid(2));
const member = PrincipalIdSchema.make(uid(3));
const company = LegalEntityIdSchema.make(uid(4));
const memberMembership = uid(20);

/** The tenant as the product creates it: identity rows and one installed module, never any access. */
const seedTenant = (admin: PgClient.PgClient, tenantId: TenantId) =>
  Effect.gen(function* seedTenantEffect() {
    for (const statement of [
      `insert into core.tenants (tenant_id, slug, name, status, default_locale)
         values ('${tenantId}', 'c26-${tenantId}', 'C26 tenant', 'active', 'cs')`,
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
         values ('${company}', '${tenantId}', 'C26 s.r.o.', 'CZ', '12345678', 'active')`,
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values
         ('${owner}', '${tenantId}', 'human', 'Vlastník', 'active'),
         ('${member}', '${tenantId}', 'human', 'Člen', 'active')`,
      `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state) values
         ('${uid(5)}', '${tenantId}', '${MODULE}', 'active')`,
    ]) {
      yield* admin.unsafe(statement).pipe(Effect.orDie);
    }
  });

/** One trusted request scope: the acting person, the tenant and the selected company when given (O66). */
const scopeFor = (tenantId: TenantId, principalId: PrincipalId, legalEntityId?: LegalEntityId) => {
  const session = {
    authBindingId: uid(300),
    authContextRef: 'session:access-projection-fence:1',
    authMethod: 'session' as const,
    principalId,
    tenantId,
  };
  return Schema.decodeEffect(TrustedPrincipalContextSchema)(
    legalEntityId === undefined ? session : { ...session, legalEntityId },
  ).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'access-projection-fence' }) satisfies OperationalScope),
    Effect.orDie,
  );
};

/**
 * Where one reconciliation stops: before it pins the tenant fence (`fence_scope`), right after it read the
 * snapshot the pin covers (`projection`), or after it took the fence and is about to write the graph
 * (`fenced`).
 */
const PAUSE_POINTS = ['fence_scope', 'projection', 'fenced'] as const;

interface LoadPause {
  readonly at: (typeof PAUSE_POINTS)[number];
  readonly reached: Deferred.Deferred<null>;
  readonly resume: Deferred.Deferred<null>;
}

const holdUntilResumed = <Value, Failure>(effect: Effect.Effect<Value, Failure>, pause: LoadPause) =>
  effect.pipe(
    Effect.tap(() =>
      Deferred.succeed(pause.reached, null).pipe(Effect.andThen(Deferred.await(pause.resume)), Effect.asVoid),
    ),
  );

/** Holds an effect before it runs, so a reconciliation can be stopped between its fence and its write. */
const pauseBefore = <Value, Failure>(effect: Effect.Effect<Value, Failure>, pause: LoadPause) =>
  Effect.gen(function* pauseBeforeEffect() {
    yield* Deferred.succeed(pause.reached, null);
    yield* Deferred.await(pause.resume);
    return yield* effect;
  });

/** The loader one paused reconciliation reads through: it holds the call its pause point names. */
const pausingLoader = (base: TenantIntentLoaderService, pause: LoadPause): TenantIntentLoaderService => ({
  ...base,
  loadProjection: (scope) =>
    pause.at === 'projection' ? holdUntilResumed(base.loadProjection(scope), pause) : base.loadProjection(scope),
  loadTenantContextScopeId: (scope) =>
    pause.at === 'fence_scope'
      ? holdUntilResumed(base.loadTenantContextScopeId(scope), pause)
      : base.loadTenantContextScopeId(scope),
});

interface Tenant {
  readonly admin: PgClient.PgClient;
  /** The privileged connection string of this case's database, as an operator command is given it. */
  readonly adminUrl: string;
  readonly bootstrap: (typeof TenantAccessBootstrap)['Service'];
  readonly compiler: ReturnType<typeof makeAccessProjectionCompiler>;
  readonly memberships: (typeof AccessMembershipStore)['Service'];
  readonly pause: LoadPause;
  /** The writer of the paused reconciliation this case forks (A). */
  readonly pausedWriter: (typeof AccessProjectionWriter)['Service'];
  /** The recovery an operator runs, over the same store, loader and engine, or over faulted ones. */
  readonly recover: (
    operationId: AccessOperationId,
    faults?: WriterFaults,
  ) => Effect.Effect<TenantAccessWriteRecovery, AccessProjectionWriteError>;
  readonly tenantId: TenantId;
  /** The writer of every reconciliation that is not paused (B, and the repair after A). */
  readonly writer: (typeof AccessProjectionWriter)['Service'];
  /** A writer whose journal store, engine or transport fails the way `faults` says. */
  readonly writerWith: (faults: WriterFaults) => Effect.Effect<(typeof AccessProjectionWriter)['Service']>;
}

interface WriterFaults {
  readonly engine?: (engine: ReturnType<typeof makeAccessProjectionCompiler>) => typeof engine;
  readonly store?: (store: (typeof AccessWriteJournalStore)['Service']) => typeof store;
  readonly transport?: (transport: ReturnType<typeof makeAccessProjectionTransport>) => typeof transport;
}

/**
 * One tenant of this suite's own. The writer is built twice: over the real intent loader, and over a
 * loader that holds one call, which is the only way to observe the order of "fence, then read".
 */
const withTenant = <Value, Failure>(
  pauseAt: (typeof PAUSE_POINTS)[number],
  run: (tenant: Tenant) => Effect.Effect<Value, Failure>,
) =>
  Effect.gen(function* tenantScenario() {
    const crypto = yield* SecureRandom.SecureRandom;
    const [connections, configuration] = yield* Effect.all([loadDatabaseConnectionPair(), loadSpiceDbConfig()], {
      concurrency: 2,
    }).pipe(Effect.orDie);
    const bootstrapConnection = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
    const database = `access_projection_fence_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
    yield* bootstrapConnection.unsafe(`create database "${database}"`).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() =>
      bootstrapConnection.unsafe(`drop database if exists "${database}" with (force)`).pipe(Effect.orDie),
    );
    const admin = yield* makeTestPgClient(replacedDatabase(connections.admin.connectionString, database), {
      maxConnections: 2,
    });
    // The whole committed migration set, its login roles and their grants: the same schema every suite uses.
    yield* createTemplateDatabase(admin);
    const tenantId = TenantIdSchema.make(yield* crypto.uuidV4());
    yield* seedTenant(admin, tenantId);
    const runtime = yield* makeTestPgClient(replacedDatabase(connections.runtime.connectionString, database), {
      maxConnections: 4,
    });
    const executor: CoreDatabaseExecutor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
    // The suite owns the engine's schema, so it starts from exactly the v2 definitions Core serves.
    yield* Effect.acquireUseRelease(
      Effect.sync(() => newSpiceDbGrpcClient(configuration)),
      (client) =>
        Effect.tryPromise(() =>
          client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA })),
        ).pipe(Effect.orDie),
      (client) => Effect.sync(() => client.close()),
    );
    const transport = makeAccessProjectionTransport(configuration);
    const compiler = makeAccessProjectionCompiler(transport);
    const core = Layer.succeed(CoreDatabase, { executor });
    const engine = Layer.succeed(AccessProjectionCompiler, compiler);
    const pause: LoadPause = {
      at: pauseAt,
      reached: yield* Deferred.make<null>(),
      resume: yield* Deferred.make<null>(),
    };
    // The paused writer's engine holds the write itself, which is the only way to stand between the fence
    // a reconciliation took and the tuples it writes under it.
    const pausedEngine = Layer.succeed(AccessProjectionCompiler, {
      ...compiler,
      reconcile: (intent, options) =>
        pause.at === 'fenced'
          ? pauseBefore(compiler.reconcile(intent, options), pause)
          : compiler.reconcile(intent, options),
    });
    const platforms = Layer.mergeAll(core, engine, NodeServices.layer);
    const intent = TenantIntentLoaderLive.pipe(Layer.provide(platforms));
    const journal = AccessWriteJournalStoreLive.pipe(Layer.provide(platforms));
    const changes = AccessChangesStoreLive.pipe(Layer.provide(platforms));
    const stores = Layer.mergeAll(platforms, intent, journal, changes);
    const base = Layer.mergeAll(
      stores,
      AccessMembershipStoreLive.pipe(Layer.provide(platforms)),
      AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores)),
      AccessProjectionWriterLive.pipe(Layer.provide(stores)),
    );
    const context = yield* Layer.build(Layer.mergeAll(base, TenantAccessBootstrapLive.pipe(Layer.provide(base))));
    const pausedIntent = Layer.effect(
      TenantIntentLoader,
      Effect.gen(function* pausingLoaderLayerEffect() {
        return pausingLoader(yield* TenantIntentLoader, pause);
      }),
    ).pipe(Layer.provide(intent));
    const pausedPlatforms = Layer.mergeAll(core, pausedEngine, NodeServices.layer);
    const pausedContext = yield* Layer.build(
      AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(pausedPlatforms, pausedIntent, journal, changes))),
    );
    const caseScope = yield* Effect.scope;
    const journalStore = Context.get(yield* Layer.build(journal), AccessWriteJournalStore);
    const faulted = (faults: WriterFaults) => {
      const overTransport =
        faults.transport === undefined ? compiler : makeAccessProjectionCompiler(faults.transport(transport));
      return Layer.mergeAll(
        core,
        Layer.succeed(AccessProjectionCompiler, faults.engine?.(overTransport) ?? overTransport),
        NodeServices.layer,
        SecureRandom.layerWebCrypto,
        intent,
        Layer.succeed(AccessWriteJournalStore, faults.store?.(journalStore) ?? journalStore),
        changes,
      );
    };
    const writerWith = (faults: WriterFaults) =>
      Layer.buildWithScope(AccessProjectionWriterLive.pipe(Layer.provide(faulted(faults))), caseScope).pipe(
        Effect.map((built) => Context.get(built, AccessProjectionWriter)),
      );
    const recover = (operationId: AccessOperationId, faults: WriterFaults = {}) =>
      Layer.buildWithScope(faulted(faults), caseScope).pipe(
        Effect.flatMap((services) =>
          recoverTenantAccessWrite({
            operationId,
            operator: 'ops@example.test',
            reason: 'writer process was killed',
            tenantId,
          }).pipe(Effect.provideContext(services)),
        ),
      );
    return yield* run({
      admin,
      adminUrl: replacedDatabase(connections.admin.connectionString, database),
      bootstrap: Context.get(context, TenantAccessBootstrap),
      compiler,
      memberships: Context.get(context, AccessMembershipStore),
      pause,
      pausedWriter: Context.get(pausedContext, AccessProjectionWriter),
      recover,
      tenantId,
      writer: Context.get(context, AccessProjectionWriter),
      writerWith,
    });
  }).pipe(Effect.scoped);

/** The tenant's `member` tuples as the graph holds them: one subject object id per member. */
const tenantMembers = (relationships: readonly AccessRelationship[], tenantId: TenantId): readonly string[] =>
  relationships
    .filter(
      ({ relation, resourceId, resourceType }) =>
        relation === 'member' && resourceType === 'access_tenant' && resourceId === tenantObjectId(tenantId),
    )
    .map(({ subject }) => subject.objectId)
    .toSorted();

const asFailure = (cause: { readonly code: string; readonly reason: string }) =>
  new Error(`${cause.code}: ${cause.reason}`);

/** The tenant as a product creates it, with one member who is not the owner, projected into the graph. */
const preparedTenant = (tenant: Tenant) =>
  Effect.gen(function* preparedTenantEffect() {
    const scope = yield* scopeFor(tenant.tenantId, owner);
    yield* tenant.bootstrap
      .bootstrapTenantAccess({ legalEntityIds: [company], modules, scope })
      .pipe(Effect.mapError(asFailure), Effect.orDie);
    yield* tenant.admin
      .unsafe(`insert into core.access_memberships
        (membership_id, tenant_id, scope_id, principal_id, kind, status, valid_from, recorded_by)
        values ('${memberMembership}', '${tenant.tenantId}', '${tenantContextScopeId(tenant.tenantId)}', '${member}',
                'member', 'active', '1970-01-01T00:00:00Z'::timestamptz, '${owner}')`)
      .pipe(Effect.orDie);
    yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.mapError(asFailure), Effect.orDie);
    expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual(
      [member, owner].toSorted(),
    );
    return scope;
  });

/** The revocation a second Core request commits while the first one is still reconciling. */
const revokeMember = (tenant: Tenant, scope: OperationalScope) =>
  tenant.memberships
    .setMembershipStatus(scope, {
      membershipId: AccessMembershipIdSchema.make(memberMembership),
      status: 'revoked',
    })
    .pipe(Effect.mapError(asFailure), Effect.orDie);

/** One reconciliation that stops at this case's pause point, and the fiber it is running on. */
const forkPausedReconciliation = (tenant: Tenant, scope: OperationalScope) =>
  Effect.gen(function* forkPausedReconciliationEffect() {
    const fiber = yield* Effect.forkChild(
      tenant.pausedWriter.reconcileTenant({ scope }).pipe(Effect.mapError((cause) => asFailure(cause))),
    );
    yield* Deferred.await(tenant.pause.reached);
    return fiber;
  });

/** The tenant's own fence as the database holds it. */
const tenantFence = (tenant: Tenant) =>
  tenant.admin
    .unsafe<{ owner: string | null; state: string }>(
      `select state, owning_operation_id as owner from core.access_scope_fences
       where scope_id = '${tenantContextScopeId(tenant.tenantId)}'`,
    )
    .pipe(Effect.orDie);

const journalPhase = (tenant: Tenant, operationId: AccessOperationId) =>
  tenant.admin
    .unsafe<{ phase: string }>(`select phase from core.access_operation_journals where operation_id = '${operationId}'`)
    .pipe(Effect.orDie);

/** A store that can no longer release anything, which is what a process that ended leaves behind. */
const withoutRelease: NonNullable<WriterFaults['store']> = (store) => ({
  ...store,
  releaseFence: () => Effect.fail(lifecycleRefusal('fence_store_unavailable', 'the writing process ended')),
});

/**
 * A reconcile whose process ends after it took the fence and before the graph is written: the engine never
 * answers, and nothing the interrupted fiber does can release the fence.
 */
const killedWhileProjecting = (tenant: Tenant, scope: OperationalScope, operationId: AccessOperationId) =>
  Effect.gen(function* killedWhileProjectingEffect() {
    const stalled = yield* Deferred.make<null>();
    const writer = yield* tenant.writerWith({
      engine: (engine) => ({
        ...engine,
        reconcile: () => Deferred.succeed(stalled, null).pipe(Effect.andThen(Effect.never)),
      }),
      store: withoutRelease,
    });
    const fiber = yield* Effect.forkChild(writer.reconcileTenant({ operationId, scope }));
    yield* Deferred.await(stalled);
    yield* Fiber.interrupt(fiber);
    expect(yield* tenantFence(tenant)).toEqual([{ owner: operationId, state: 'Changing' }]);
    expect(yield* journalPhase(tenant, operationId)).toEqual([{ phase: 'fenced' }]);
  });

/** A store whose fence is taken and whose answer never reaches the writer. */
const stallingAfterAcquire =
  (taken: Deferred.Deferred<null>): NonNullable<WriterFaults['store']> =>
  (store) => ({
    ...store,
    acquireFence: (scope, command) =>
      store
        .acquireFence(scope, command)
        .pipe(Effect.tap(() => Deferred.succeed(taken, null).pipe(Effect.andThen(Effect.never)))),
  });

/** A store whose write of the `committed` journal entry fails once, as a dropped database connection does. */
const failingCommittedJournalOnce =
  (failed: Ref.Ref<boolean>): NonNullable<WriterFaults['store']> =>
  (store) => ({
    ...store,
    writeJournal: (scope, journal) =>
      journal.phase === 'committed'
        ? Ref.getAndSet(failed, true).pipe(
            Effect.flatMap((already) =>
              already
                ? store.writeJournal(scope, journal)
                : Effect.fail(lifecycleRefusal('operation_store_unavailable', 'the database connection dropped')),
            ),
          )
        : store.writeJournal(scope, journal),
  });

/** A store whose write of the `committed` journal entry dies with a defect, not a typed failure. */
const dyingCommittedJournal: NonNullable<WriterFaults['store']> = (store) => ({
  ...store,
  writeJournal: (scope, journal) =>
    journal.phase === 'committed'
      ? Effect.die(new Error('a defect after the graph was projected'))
      : store.writeJournal(scope, journal),
});

const extraMembers = [PrincipalIdSchema.make(uid(6)), PrincipalIdSchema.make(uid(7))] as const;

/** One more member of the tenant, whose membership optionally ends at an instant. */
const addMember = (tenant: Tenant, principalId: PrincipalId, membershipId: string, validUntil?: string) =>
  Effect.gen(function* addMemberEffect() {
    const end = validUntil === undefined ? 'null' : `'${validUntil}'::timestamptz`;
    for (const statement of [
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${principalId}', '${tenant.tenantId}', 'human', 'Další', 'active')`,
      `insert into core.access_memberships
         (membership_id, tenant_id, scope_id, principal_id, kind, status, valid_from, valid_until, recorded_by)
         values ('${membershipId}', '${tenant.tenantId}', '${tenantContextScopeId(tenant.tenantId)}', '${principalId}',
                 'member', 'active', '1970-01-01T00:00:00Z'::timestamptz,
                 ${end}, '${owner}')`,
    ]) {
      yield* tenant.admin.unsafe(statement).pipe(Effect.orDie);
    }
  });

const members = (tenant: Tenant) =>
  tenant.compiler
    .readProjection([tenant.tenantId])
    .pipe(Effect.map((relationships) => tenantMembers(relationships, tenant.tenantId)));

/** The operation the fence names while a recovery has not succeeded. */
const holderOf = (tenant: Tenant) =>
  tenantFence(tenant).pipe(
    Effect.map((rows) => {
      expect(rows.map(({ state }) => state)).toEqual(['Changing']);
      return AccessOperationIdSchema.make(rows[0]?.owner ?? '');
    }),
  );

/** A transport that refuses every write request, as an unreachable engine does. */
const unwritable: NonNullable<WriterFaults['transport']> = (transport) => ({
  ...transport,
  writeRelationships: () =>
    Effect.fail(
      new AccessProjectionError({ code: 'access_projection_unavailable', reason: 'the engine is unreachable' }),
    ),
});

/** A transport that applies the first update of the first request and then never answers. */
const halfWriting =
  (written: Deferred.Deferred<null>): NonNullable<WriterFaults['transport']> =>
  (transport) => ({
    ...transport,
    writeRelationships: (request) =>
      transport
        .writeRelationships(v1.WriteRelationshipsRequest.create({ updates: request.updates.slice(0, 1) }))
        .pipe(Effect.andThen(Deferred.succeed(written, null)), Effect.andThen(Effect.never)),
  });

/** A store whose two claimants wait for each other before either claims. */
const claimingTogether =
  (arrived: Ref.Ref<number>, both: Deferred.Deferred<null>): NonNullable<WriterFaults['store']> =>
  (store) => ({
    ...store,
    claimFence: (scope, command) =>
      Ref.updateAndGet(arrived, (count) => count + 1).pipe(
        Effect.tap((count) => (count === 2 ? Deferred.succeed(both, null) : Effect.void)),
        Effect.andThen(Deferred.await(both)),
        Effect.andThen(store.claimFence(scope, command)),
      ),
  });

/** An engine that stops with its difference computed, before the writer's own pre-write check. */
const pausedBeforeWrite =
  (reached: Deferred.Deferred<null>, resume: Deferred.Deferred<null>): NonNullable<WriterFaults['engine']> =>
  (engine) => ({
    ...engine,
    reconcile: (intent, options) =>
      engine.reconcile(intent, {
        ...options,
        beforeWrite: Deferred.succeed(reached, null).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(options.beforeWrite ?? Effect.void),
        ),
      }),
  });

const countingWrites =
  (sent: Ref.Ref<number>): NonNullable<WriterFaults['transport']> =>
  (transport) => ({
    ...transport,
    writeRelationships: (request) =>
      Ref.update(sent, (count) => count + 1).pipe(Effect.andThen(transport.writeRelationships(request))),
  });

/** Long enough to project the member and be interrupted before the membership ends. */
const MEMBERSHIP_LIFETIME_MILLIS = 8000;

const interrupted = AccessOperationIdSchema.make(uid(40));
/** An operation that ends with a failure, not an interrupt. */
const failed = AccessOperationIdSchema.make(uid(41));

const refusalOf = <Value>(effect: Effect.Effect<Value, { readonly code: string; readonly reason: string }>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ code, reason }) => `${code}: ${reason}`),
    Effect.orDie,
  );

/** The exit code of `access:write:recover` for the interrupted operation of this tenant. */
const recoveryCommand = (
  spawner: (typeof ChildProcessSpawner.ChildProcessSpawner)['Service'],
  tenant: Tenant,
  ...confirmation: readonly string[]
) =>
  spawner
    .exitCode(
      ChildProcess.make(
        process.execPath,
        [
          fileURLToPath(new URL('../../../../scripts/access-write-recover.mts', import.meta.url)),
          '--tenant-id',
          tenant.tenantId,
          '--operation-id',
          interrupted,
          ...confirmation,
        ],
        { env: { DATABASE_ADMIN_URL: tenant.adminUrl }, extendEnv: true },
      ),
    )
    .pipe(Effect.map(Number), Effect.orDie);

const nativeServices = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);

it.layer(nativeServices)('access projection fence', (suite) => {
  suite.effect('does not restore a revoked member when a reconcile was still waiting for the fence', () =>
    withTenant('fence_scope', (tenant) =>
      Effect.gen(function* revokedWhileWaitingForTheFence() {
        const scope = yield* preparedTenant(tenant);
        // A waits before its fence, so it has not read a single intent row yet.
        const a = yield* forkPausedReconciliation(tenant, scope);
        // The revocation commits and B projects it while A waits: the graph loses the member tuple.
        yield* revokeMember(tenant, scope);
        const b = yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.mapError(asFailure), Effect.orDie);
        expect(b.deletions).toBeGreaterThan(0);
        expect(b.verified).toBe(true);
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual([
          owner,
        ]);

        // A resumes and takes the fence: it reads the intent as it is now, so its plan already lacks the
        // member and there is nothing to write back — under the old order this is where a tuple returned.
        yield* Deferred.succeed(tenant.pause.resume, null);
        const resumed = yield* Fiber.join(a).pipe(Effect.orDie);
        expect(resumed.verified).toBe(true);
        expect(resumed.touches).toBe(0);
        expect(resumed.deletions).toBe(0);
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual([
          owner,
        ]);
      }),
    ),
  );

  suite.effect('refuses a snapshot the fence moved past instead of projecting a revoked member back', () =>
    withTenant('projection', (tenant) =>
      Effect.gen(function* snapshotOvertakenWhileReading() {
        const scope = yield* preparedTenant(tenant);
        // A pinned the tenant's fence revision and read a snapshot that still carries the member.
        const a = yield* forkPausedReconciliation(tenant, scope);
        // The revocation commits and B projects it: the fence moves two revisions while A holds its snapshot.
        yield* revokeMember(tenant, scope);
        const b = yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.mapError(asFailure), Effect.orDie);
        expect(b.deletions).toBeGreaterThan(0);
        expect(b.verified).toBe(true);
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual([
          owner,
        ]);

        // A resumes: its compare-and-set finds the fence at another revision, so the snapshot it planned is
        // refused instead of written — the stale projection never reaches the graph (R5a-1).
        yield* Deferred.succeed(tenant.pause.resume, null);
        const exit = yield* a.pipe(Fiber.join, Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'projected').toContain(
          'access_projection_write_fence_refused',
        );
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual([
          owner,
        ]);
      }),
    ),
  );

  suite.effect('keeps a revocation from being overwritten: a snapshot read under the fence cannot be pre-empted', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* noSnapshotOutsideTheFence() {
        const scope = yield* preparedTenant(tenant);
        // A holds the fence and has read the tenant's intent; it is paused before writing it.
        const a = yield* forkPausedReconciliation(tenant, scope);
        // The revocation commits, but B cannot project it: this tenant's fence belongs to A.
        yield* revokeMember(tenant, scope);
        const b = yield* Effect.result(tenant.writer.reconcileTenant({ scope }));
        expect(Result.isFailure(b)).toBe(true);
        expect(Result.isFailure(b) ? b.failure.code : 'allowed').toBe('access_projection_write_fence_refused');
        expect(Result.isFailure(b) ? b.failure.reason : '').toContain('held by operation');

        // A's snapshot still carries the member and nothing projected in between, so A writes nothing and
        // releases the fence; the graph is exactly the snapshot A read under its own fence.
        yield* Deferred.succeed(tenant.pause.resume, null);
        const resumed = yield* Fiber.join(a).pipe(Effect.orDie);
        expect(resumed.verified).toBe(true);
        expect(resumed.touches).toBe(0);
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual(
          [member, owner].toSorted(),
        );

        // The next reconciliation is the revocation's own and removes the tuple A could not overwrite.
        const repair = yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.mapError(asFailure), Effect.orDie);
        expect(repair.deletions).toBeGreaterThan(0);
        expect(repair.verified).toBe(true);
        expect(tenantMembers(yield* tenant.compiler.readProjection([tenant.tenantId]), tenant.tenantId)).toEqual([
          owner,
        ]);
      }),
    ),
  );

  suite.effect('gives the fence back when a reconcile is interrupted while it is taking it', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* interruptedWhileTaking() {
        const scope = yield* preparedTenant(tenant);
        const taken = yield* Deferred.make<null>();
        // The store took the fence and the interrupt arrives before the take returned to the writer.
        const writer = yield* tenant.writerWith({ store: stallingAfterAcquire(taken) });
        const fiber = yield* Effect.forkChild(writer.reconcileTenant({ operationId: interrupted, scope }));
        yield* Deferred.await(taken);
        yield* Fiber.interrupt(fiber);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
      }),
    ),
  );

  suite.effect('gives the fence back when a journal write fails after the graph was projected', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* releasesAfterTypedFailure() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        const writer = yield* tenant.writerWith({ store: failingCommittedJournalOnce(yield* Ref.make(false)) });
        const refusal = yield* refusalOf(writer.reconcileTenant({ operationId: failed, scope }));
        expect(refusal).toContain('operation_store_unavailable');
        // A typed failure is not a killed process: the next reconcile heals the tenant without an operator.
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        const next = yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.mapError(asFailure), Effect.orDie);
        expect(next.verified).toBe(true);
        expect(yield* members(tenant)).toEqual([owner]);
      }),
    ),
  );

  suite.effect('keeps the fence when a defect ends a reconcile after its write was sent', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* keepsAfterDefect() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        const writer = yield* tenant.writerWith({ store: dyingCommittedJournal });
        yield* writer.reconcileTenant({ operationId: failed, scope }).pipe(Effect.exit);
        // A defect leaves the journal short of committed and the graph possibly half written: only a recovery may take over.
        expect(yield* tenantFence(tenant)).toEqual([{ owner: failed, state: 'Changing' }]);
        expect(yield* journalPhase(tenant, failed)).toEqual([{ phase: 'projected' }]);
      }),
    ),
  );

  suite.effect('recovers the write a killed process left holding the fence, only for the operation that holds it', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* recoversKilledWrite() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        yield* killedWhileProjecting(tenant, scope, interrupted);
        expect(yield* refusalOf(tenant.writer.reconcileTenant({ scope }))).toContain('held by operation');
        expect(yield* refusalOf(tenant.recover(AccessOperationIdSchema.make(uid(41))))).toContain(
          `does not hold the tenant's scope fence (held by ${interrupted})`,
        );
        expect(yield* tenantFence(tenant)).toEqual([{ owner: interrupted, state: 'Changing' }]);

        const recovered = yield* tenant.recover(interrupted).pipe(Effect.orDie);
        expect(recovered).toMatchObject({ outcome: 'completed', supersededOperationId: interrupted });
        expect(recovered.operationId).not.toBe(interrupted);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* journalPhase(tenant, interrupted)).toEqual([{ phase: 'failed' }]);
        expect(yield* journalPhase(tenant, recovered.operationId)).toEqual([{ phase: 'committed' }]);
        expect(yield* members(tenant)).toEqual([owner]);
        expect(yield* refusalOf(tenant.recover(interrupted))).toContain('nothing it may recover');
      }),
    ),
  );

  suite.effect('projects the current intent when it changed after the interrupted write', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* recoversChangedIntent() {
        const scope = yield* preparedTenant(tenant);
        yield* killedWhileProjecting(tenant, scope, interrupted);
        yield* revokeMember(tenant, scope);
        yield* tenant.recover(interrupted).pipe(Effect.orDie);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* members(tenant)).toEqual([owner]);
      }),
    ),
  );

  suite.effect('projects the current intent when a membership expired after the interrupted write', () =>
    // The engine expires tuples by its own wall clock, so Core reads the live clock too.
    TestClock.withLive(
      withTenant('fenced', (tenant) =>
        Effect.gen(function* recoversExpiredIntent() {
          const scope = yield* preparedTenant(tenant);
          const end = (yield* Clock.currentTimeMillis) + MEMBERSHIP_LIFETIME_MILLIS;
          yield* addMember(tenant, extraMembers[0], uid(21), DateTime.formatIso(DateTime.makeUnsafe(end)));
          yield* tenant.writer.reconcileTenant({ scope }).pipe(Effect.orDie);
          expect(yield* members(tenant)).toEqual([extraMembers[0], member, owner].toSorted());
          yield* killedWhileProjecting(tenant, scope, interrupted);
          // Nobody writes anything: the membership only passes its end.
          yield* Effect.sleep(end - (yield* Clock.currentTimeMillis) + 1000);
          yield* tenant.recover(interrupted).pipe(Effect.orDie);
          expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
          expect(yield* members(tenant)).toEqual([member, owner].toSorted());
        }),
      ),
    ),
  );

  suite.effect('keeps the fence over a half-written graph and repairs it by recovery', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* repairsHalfWrittenGraph() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        yield* addMember(tenant, extraMembers[0], uid(21));
        yield* addMember(tenant, extraMembers[1], uid(22));
        const written = yield* Deferred.make<null>();
        const writer = yield* tenant.writerWith({ transport: halfWriting(written) });
        const fiber = yield* Effect.forkChild(writer.reconcileTenant({ operationId: interrupted, scope }));
        yield* Deferred.await(written);
        // Interrupted after its first write: the writer may not give the fence back over this graph.
        yield* Fiber.interrupt(fiber);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: interrupted, state: 'Changing' }]);
        const intended = [...extraMembers, owner].toSorted();
        const half = yield* members(tenant);
        expect(half).not.toEqual(intended);
        expect(half).not.toEqual([member, owner].toSorted());

        yield* tenant.recover(interrupted).pipe(Effect.orDie);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* members(tenant)).toEqual(intended);
      }),
    ),
  );

  suite.effect('keeps the fence when the recovery cannot project, and succeeds on the next run', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* retriesFailedRecovery() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        yield* killedWhileProjecting(tenant, scope, interrupted);
        const refused = yield* refusalOf(tenant.recover(interrupted, { transport: unwritable }));
        const successor = yield* holderOf(tenant);
        expect(successor).not.toBe(interrupted);
        expect(refused).toContain(`stays held by operation ${successor}`);
        expect(yield* journalPhase(tenant, successor)).toEqual([{ phase: 'fenced' }]);

        yield* tenant.recover(successor).pipe(Effect.orDie);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* members(tenant)).toEqual([owner]);
      }),
    ),
  );

  suite.effect('lets only one of two concurrent recoveries take the fence over', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* oneRecovererOnly() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        yield* killedWhileProjecting(tenant, scope, interrupted);
        const arrived = yield* Ref.make(0);
        const both = yield* Deferred.make<null>();
        // Both have read the same held revision before either claims it.
        const faults: WriterFaults = { store: claimingTogether(arrived, both) };
        const results = yield* Effect.all(
          [Effect.result(tenant.recover(interrupted, faults)), Effect.result(tenant.recover(interrupted, faults))],
          { concurrency: 2 },
        );
        expect(results.filter(Result.isSuccess)).toHaveLength(1);
        expect(results.flatMap((result) => (Result.isFailure(result) ? [result.failure.reason] : []))).toEqual([
          expect.stringContaining('moved while operation'),
        ]);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* members(tenant)).toEqual([owner]);
      }),
    ),
  );

  suite.effect('refuses the replaced writer at its next write once a recovery took its fence', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* refusesReplacedWriter() {
        const scope = yield* preparedTenant(tenant);
        yield* revokeMember(tenant, scope);
        const reached = yield* Deferred.make<null>();
        const resume = yield* Deferred.make<null>();
        const sent = yield* Ref.make(0);
        // The original writer is alive after all: it holds a diff and has not sent its first write.
        const writer = yield* tenant.writerWith({
          engine: pausedBeforeWrite(reached, resume),
          transport: countingWrites(sent),
        });
        const fiber = yield* writer
          .reconcileTenant({ operationId: interrupted, scope })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(reached);
        const recovered = yield* tenant.recover(interrupted).pipe(Effect.orDie);
        yield* Deferred.succeed(resume, null);
        const stale = yield* Fiber.join(fiber);
        expect(Result.isFailure(stale) ? stale.failure.reason : 'written').toContain('moved from revision');
        expect(yield* Ref.get(sent)).toBe(0);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        expect(yield* journalPhase(tenant, recovered.operationId)).toEqual([{ phase: 'committed' }]);
      }),
    ),
  );

  suite.effect('only releases the fence of an operation that had committed', () =>
    withTenant('fenced', (tenant) =>
      Effect.gen(function* releasesEndedOperation() {
        const scope = yield* preparedTenant(tenant);
        const writer = yield* tenant.writerWith({ store: withoutRelease });
        yield* writer.reconcileTenant({ operationId: interrupted, scope }).pipe(Effect.flip, Effect.orDie);
        expect(yield* tenantFence(tenant)).toEqual([{ owner: interrupted, state: 'Changing' }]);

        expect(yield* tenant.recover(interrupted).pipe(Effect.orDie)).toEqual({
          operationId: interrupted,
          outcome: 'released',
        });
        expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
      }),
    ),
  );

  suite.effect('recovers through the operator command only once the writer is confirmed stopped', () =>
    Effect.gen(function* recoversThroughCommand() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* withTenant('fenced', (tenant) =>
        Effect.gen(function* recoversKilledTenant() {
          const scope = yield* preparedTenant(tenant);
          yield* killedWhileProjecting(tenant, scope, interrupted);
          expect(yield* recoveryCommand(spawner, tenant)).not.toBe(0);
          expect(yield* tenantFence(tenant)).toEqual([{ owner: interrupted, state: 'Changing' }]);
          // The operator and the reason are required evidence of who recovered the tenant and why.
          expect(yield* recoveryCommand(spawner, tenant, '--confirm-writer-stopped')).not.toBe(0);
          expect(
            yield* recoveryCommand(spawner, tenant, '--confirm-writer-stopped', '--operator', 'ops@example.test'),
          ).not.toBe(0);
          expect(yield* tenantFence(tenant)).toEqual([{ owner: interrupted, state: 'Changing' }]);
          expect(
            yield* recoveryCommand(
              spawner,
              tenant,
              '--confirm-writer-stopped',
              '--operator',
              'ops@example.test',
              '--reason',
              'writer process was killed',
            ),
          ).toBe(0);
          expect(yield* tenantFence(tenant)).toEqual([{ owner: null, state: 'Ready' }]);
        }),
      );
    }),
  );
});
