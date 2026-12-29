import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Clock, Context, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { LockTimeoutError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { TenantAccessBootstrap } from '../../src/access/bootstrap/index.ts';
import { AccessProjectionError } from '../../src/access/compiler/projection-error.ts';
import type { AccessProjectionCompiler as AccessProjectionCompilerEngine } from '../../src/access/compiler/spice-db-compiler.ts';
import type { TenantId } from '../../src/access/ids.ts';
import { AccessProjectionWriter, isFenceBusy } from '../../src/access/intent/projection-writer.ts';
import { makeAccessFenceSweepBackoffs, sweepLapsedAccessFences } from '../../src/access/lifecycle/fence-sweeper.ts';
import type { AccessFenceSweepBackoffs, AccessFenceSweepReport } from '../../src/access/lifecycle/fence-sweeper.ts';
import type { TenantIntentLoaderService } from '../../src/access/intent/tenant-intent-loader.ts';
import type { AccessCatalogModule } from '../../src/authorization/access-declaration.ts';
import {
  ensureReleaseActor,
  RELEASE_ACTOR_WORKLOAD_KEY,
  ReleaseFullAccessError,
} from '../../src/install/release-full-access.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { CoreWorkerFenceWait, reconcileLifecycleTenant } from '../../src/outbox/core-system-worker-entry.ts';
import {
  ActionAuthorizationLifecycle,
  ActionAuthorizationLifecycleLive,
} from '../../src/permissions/action-authorization-lifecycle.ts';
import {
  ownerScope,
  SCENARIO_COMPANY,
  scenarioUid,
  withProjectionTenant,
} from '../support/projection-tenant-scenario.ts';
import { projectionScenarioLayer } from '../support/access-scenarios/template.ts';

/*
 * The tenant scope fence under the real writer, journal store, PostgreSQL and SpiceDB: what happens to the fence when
 * the process that holds it is interrupted or dies in the middle of the engine write.
 */
const MODULE = 'billing.invoices';
const deployment: readonly AccessCatalogModule[] = [
  {
    descriptors: [
      {
        accessDeclaration: {
          key: `${MODULE}.invoice.read`,
          kind: 'read',
          modes: ['run'],
          placement: { group: 'invoices', level: 'basic' },
          risk: 'routine',
          selectors: [],
        },
        entrypoint: defineTenantModuleEntrypoint({
          access: 'read',
          authorization: { kind: 'protected' },
          entrypointKey: `${MODULE}.api.list`,
          moduleKey: MODULE,
          role: 'api',
        }),
      },
    ],
    moduleId: MODULE,
  },
];

const FenceRowSchema = Schema.Struct({
  owning_operation_id: Schema.OptionFromNullOr(Schema.String),
  state: Schema.String,
});
const JournalRowSchema = Schema.Struct({ operation_id: Schema.String, phase: Schema.String });

export const tenantFence = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `select f.state, f.owning_operation_id from core.access_scope_fences f
         join core.access_scopes s on s.scope_id = f.scope_id
        where f.tenant_id = '${tenantId}' and s.legal_entity_id is null`,
    )
    .pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(FenceRowSchema))), Effect.orDie);

export const journals = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `select operation_id, phase from core.access_operation_journals where tenant_id = '${tenantId}' order by started_at`,
    )
    .pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(JournalRowSchema))), Effect.orDie);

const journalPhases = (admin: PgClient.PgClient, tenantId: TenantId) =>
  journals(admin, tenantId).pipe(Effect.map((rows) => rows.map((journal) => journal.phase)));

export const bootstrapTenant = (tenantId: TenantId) =>
  Effect.gen(function* bootstrapScenarioTenant() {
    const scope = yield* ownerScope(tenantId);
    const bootstrap = yield* TenantAccessBootstrap;
    yield* bootstrap
      .bootstrapTenantAccess({ legalEntityIds: [SCENARIO_COMPANY], modules: deployment, scope })
      .pipe(Effect.orDie);
    const writer = yield* AccessProjectionWriter;
    yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
    return scope;
  });

const DEAD_HOLDER = scenarioUid(900);
const LeaseRowSchema = Schema.Struct({ lease_live: Schema.OptionFromNullOr(Schema.Boolean) });

/**
 * What a holder that died in the middle of its engine write leaves behind (OOM kill, SIGKILL, host loss): its
 * journal at `fenced` and the tenant fence `Changing` in its name, with the given lease (`null` = taken before leases
 * existed) and a journal last touched `journalAge` ago. No finalizer ever ran.
 */
const plantDeadHolder = (
  admin: PgClient.PgClient,
  tenantId: TenantId,
  hold: { readonly journalAge: string; readonly lease: string | null },
) =>
  Effect.gen(function* plantDeadHolderEffect() {
    const scopes = yield* admin
      .unsafe(
        `select s.scope_id from core.access_scopes s where s.tenant_id = '${tenantId}' and s.legal_entity_id is null`,
      )
      .pipe(
        Effect.orDie,
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ scope_id: Schema.String })))),
        Effect.orDie,
      );
    const [scope] = scopes;
    if (scope === undefined) {
      return yield* Effect.die('the tenant has no tenant-context scope');
    }
    yield* admin
      .unsafe(
        `insert into core.access_operation_journals
           (operation_id, tenant_id, scope_id, command_digest, phase, started_at, updated_at) values
           ('${DEAD_HOLDER}', '${tenantId}', '${scope.scope_id}', '${'d'.repeat(64)}', 'fenced',
            now() - interval '1 hour', now() - interval '${hold.journalAge}')`,
      )
      .pipe(Effect.orDie);
    yield* admin
      .unsafe(
        `update core.access_scope_fences
            set state = 'Changing', owning_operation_id = '${DEAD_HOLDER}', revision = revision + 1,
                lease_expires_at = ${hold.lease === null ? 'null' : `now() + interval '${hold.lease}'`}
          where tenant_id = '${tenantId}' and scope_id = '${scope.scope_id}'`,
      )
      .pipe(Effect.orDie);
    return yield* Effect.void;
  });

/** A sweep tick on the given test clock. */
const sweepOnClock =
  (backoffs: AccessFenceSweepBackoffs, clock: Context.Context<TestClock.TestClock>) => (tick: string) =>
    sweepLapsedAccessFences(backoffs, tick).pipe(Effect.provide(clock));

/** Each failed tenant of a tick with the wait before its next try. */
const retriesOf = (report: AccessFenceSweepReport) =>
  report.failed.map(({ retryInMillis, tenantId }) => [tenantId, retryInMillis] as const);

/** An Action in flight: a transaction holding the tenant fence's shared lock until `release` completes. */
const actionHoldingFence = (
  admin: PgClient.PgClient,
  tenantId: TenantId,
  lock: { readonly held: Deferred.Deferred<boolean>; readonly release: Deferred.Deferred<boolean> },
) =>
  admin
    .withTransaction(
      admin
        .unsafe(`select 1 from core.access_scope_fences where tenant_id = '${tenantId}' for share`)
        .pipe(Effect.andThen(Deferred.succeed(lock.held, true)), Effect.andThen(Deferred.await(lock.release))),
    )
    .pipe(Effect.orDie);

const LeaseLeftSchema = Schema.Array(Schema.Struct({ seconds: Schema.Number }));

/** Observe the initial take after the row lock, before any projection, RPC or renewal.
 * Sampling the database clock from the engine gate instead charges that work to the lease.
 * This trigger belongs only to the case's private database and never changes the fence. */
const observeFenceTake = (admin: PgClient.PgClient) =>
  Effect.forEach(
    [
      'create table public.fence_takes (operation_id uuid primary key, seconds float8 not null)',
      'grant insert on public.fence_takes to ontos_runtime',
      `create function public.observe_fence_take() returns trigger language plpgsql as $$
         begin
           insert into public.fence_takes values
             (new.owning_operation_id, extract(epoch from new.lease_expires_at - clock_timestamp()));
           return null;
         end $$`,
      `create trigger observe_fence_take after update on core.access_scope_fences
         for each row when (old.state = 'Ready' and new.state = 'Changing')
         execute function public.observe_fence_take()`,
    ],
    (statement) => admin.unsafe(statement).pipe(Effect.orDie),
    { discard: true },
  );

const leaseAtTake = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin`select t.seconds from public.fence_takes t
    join core.access_scope_fences f on f.owning_operation_id = t.operation_id
    where f.tenant_id = ${tenantId} and f.state = 'Changing'`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(LeaseLeftSchema)),
    Effect.orDie,
  );

/** The Action is the sole holder of a shared fence lock in this case. Start the two
 * real seconds only once PostgreSQL sees the writer waiting behind it. */
const waitForBlockedTake = (admin: PgClient.PgClient) =>
  admin`select 1 from pg_stat_activity w join pg_locks b on b.pid = any(pg_blocking_pids(w.pid))
    where w.datname = current_database() and b.relation = 'core.access_scope_fences'::regclass
      and b.granted and b.mode = 'RowShareLock'`.pipe(
    Effect.tap((rows) => (rows.length === 0 ? Effect.sleep('20 millis') : Effect.void)),
    Effect.repeat({ until: (rows) => rows.length > 0 }),
    Effect.timeout('10 seconds'),
    Effect.orDie,
  );

/** The runtime role can no longer write the fence: every lease renewal fails, and none is refused. */
const renewalsFail = (admin: PgClient.PgClient, failing: boolean) =>
  admin
    .unsafe(
      failing
        ? 'revoke update on core.access_scope_fences from ontos_runtime'
        : 'grant update on core.access_scope_fences to ontos_runtime',
    )
    .pipe(Effect.orDie, Effect.asVoid);

const refusedJournals = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `select count(*)::int as refused from core.access_operation_journals
        where tenant_id = '${tenantId}' and phase = 'failed' and failure_code = 'fence_refused'`,
    )
    .pipe(Effect.orDie);

/** The statements of one of this branch's Core migrations, as the migrator runs them. */
const migrationStatements = (name: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((files) =>
      files.readFileString(new URL(`../../drizzle/${name}/migration.sql`, import.meta.url).pathname),
    ),
    Effect.orDie,
    Effect.map((text) =>
      text
        .split('--> statement-breakpoint')
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0),
    ),
  );

/** Apply the lease migration in one transaction, as the deploy's migrator does. */
const applyLeaseMigration = (admin: PgClient.PgClient, statements: readonly string[]) =>
  admin.withTransaction(Effect.forEach(statements, (statement) => admin.unsafe(statement), { discard: true }));

/** The database as it was before this branch's two fence migrations. */
const beforeFenceMigrations = (admin: PgClient.PgClient) =>
  Effect.forEach(
    [
      'drop function core.lapsed_access_fence_tenants(integer, interval, uuid[])',
      'drop index core.access_scope_fences_held_ix',
      'alter table core.access_scope_fences drop constraint access_scope_fences_lease_ck',
      'alter table core.access_scope_fences drop column lease_expires_at',
    ],
    (statement) => admin.unsafe(statement).pipe(Effect.orDie),
    { discard: true },
  );

/** The finalizer that gives the runtime role its fence writes back. */
const renewalsRestored = (admin: PgClient.PgClient) => () => renewalsFail(admin, false);

const OTHER_HEALER = scenarioUid(901);

/** Another writer takes the tenant's fence under a fresh lease (another sweep, a deploy's activation). */
const otherHealerTakes = (admin: PgClient.PgClient, tenantId: TenantId) =>
  Effect.forEach(
    [
      `insert into core.access_operation_journals
         (operation_id, tenant_id, scope_id, command_digest, phase, started_at, updated_at)
       select '${OTHER_HEALER}', f.tenant_id, f.scope_id, '${'e'.repeat(64)}', 'fenced', now(), now()
         from core.access_scope_fences f where f.tenant_id = '${tenantId}' and f.state = 'Changing'`,
      `update core.access_scope_fences
          set owning_operation_id = '${OTHER_HEALER}', revision = revision + 1,
              lease_expires_at = now() + interval '2 minutes'
        where tenant_id = '${tenantId}' and state = 'Changing'`,
    ],
    (statement) => admin.unsafe(statement).pipe(Effect.orDie),
    { discard: true },
  );

/** Whoever holds the tenant's fence gives it back, as a completed projection does. */
const holderReleases = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `update core.access_scope_fences
          set state = 'Ready', owning_operation_id = null, lease_expires_at = null, revision = revision + 1
        where tenant_id = '${tenantId}' and state = 'Changing'`,
    )
    .pipe(Effect.orDie);

/** The dead holder's journal last moved `age` ago. */
const idleJournal = (admin: PgClient.PgClient, age: string) =>
  admin
    .unsafe(
      `update core.access_operation_journals set updated_at = now() - interval '${age}' where operation_id = '${DEAD_HOLDER}'`,
    )
    .pipe(Effect.orDie);

/** The lapse of the hold, as time passing would bring it. */
const lapseLease = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `update core.access_scope_fences set lease_expires_at = now() - interval '1 second'
        where tenant_id = '${tenantId}' and state = 'Changing'`,
    )
    .pipe(Effect.orDie);

const journalOf = (admin: PgClient.PgClient, operationId: string) =>
  admin
    .unsafe(`select phase, failure_code from core.access_operation_journals where operation_id = '${operationId}'`)
    .pipe(Effect.orDie);

const leaseLive = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `select f.lease_expires_at > now() as lease_live from core.access_scope_fences f
         join core.access_scopes s on s.scope_id = f.scope_id
        where f.tenant_id = '${tenantId}' and s.legal_entity_id is null`,
    )
    .pipe(Effect.orDie, Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(LeaseRowSchema))), Effect.orDie);

/** The finalizer that lets a held engine write go. */
const letGoOf = (letGo: Deferred.Deferred<boolean>) => () => Deferred.succeed(letGo, true);

/** The armed write, taken so it runs once; nothing when none is armed. */
const runArmed = (afterRead: Ref.Ref<Option.Option<Effect.Effect<void>>>) =>
  Ref.getAndSet(afterRead, Option.none()).pipe(Effect.flatMap(Option.getOrElse(() => Effect.void)));

/** A loader that runs the armed write once, right after the writer's next read of the tenant's intent. */
const interleavedLoader =
  (afterRead: Ref.Ref<Option.Option<Effect.Effect<void>>>) =>
  (loader: TenantIntentLoaderService): TenantIntentLoaderService => ({
    ...loader,
    loadProjection: (scope) => loader.loadProjection(scope).pipe(Effect.tap(runArmed(afterRead))),
  });

/** An engine that fails its write while `failing` is set, as an unreachable SpiceDB would. */
const failingEngine =
  (failing: Ref.Ref<boolean>) =>
  (engine: AccessProjectionCompilerEngine): AccessProjectionCompilerEngine => ({
    ...engine,
    reconcile: (intent, options) =>
      Ref.get(failing).pipe(
        Effect.flatMap((fail) =>
          fail
            ? Effect.fail([new AccessProjectionError({ code: 'access_projection_unavailable', reason: 'engine down' })])
            : engine.reconcile(intent, options),
        ),
      ),
  });

/** The connection lost in the middle of an engine write. */
const midWriteLoss = [
  new AccessProjectionError({ code: 'access_projection_unavailable', reason: 'SpiceDB client operation timed out' }),
];

/**
 * An engine whose next `failures` reconciles send their first relationship write (the compiler's `beforeWrite` runs)
 * and then lose the connection: from then on the graph may be half-written.
 */
const failingMidWrite =
  (failures: Ref.Ref<number>) =>
  (engine: AccessProjectionCompilerEngine): AccessProjectionCompilerEngine => ({
    ...engine,
    reconcile: (intent, options) =>
      Ref.modify(failures, (left) => [left, Math.max(0, left - 1)] as const).pipe(
        Effect.flatMap((left) =>
          left > 0
            ? (options.beforeWrite ?? Effect.void).pipe(Effect.andThen(Effect.fail(midWriteLoss)))
            : engine.reconcile(intent, options),
        ),
      ),
  });

const lastJournal = (admin: PgClient.PgClient, tenantId: TenantId) =>
  journals(admin, tenantId).pipe(Effect.map((rows) => rows.at(-1)));

/**
 * An engine that, once armed, sends its first relationship write and waits inside it until the suite lets it go, then
 * sends the next one: `wroteAfterLoss` records a write that went out after the hold was lost.
 */
const writingAcrossLoss =
  (gate: {
    readonly armed: Ref.Ref<boolean>;
    readonly entered: Deferred.Deferred<boolean>;
    readonly letGo: Deferred.Deferred<boolean>;
    readonly wroteAfterLoss: Ref.Ref<boolean>;
  }) =>
  (engine: AccessProjectionCompilerEngine): AccessProjectionCompilerEngine => ({
    ...engine,
    reconcile: (intent, options) =>
      Effect.gen(function* writeAcrossLoss() {
        if (yield* Ref.get(gate.armed)) {
          const beforeWrite = options.beforeWrite ?? Effect.void;
          yield* beforeWrite;
          yield* Deferred.succeed(gate.entered, true);
          yield* Deferred.await(gate.letGo);
          yield* beforeWrite;
          yield* Ref.set(gate.wroteAfterLoss, true);
        }
        return yield* engine.reconcile(intent, options);
      }),
  });

/** An engine whose write waits, once armed, until the suite lets it go: the holder is inside its engine write. */
const holdingEngine =
  (gate: {
    readonly armed: Ref.Ref<boolean>;
    readonly entered: Deferred.Deferred<boolean>;
    readonly finished: Ref.Ref<boolean>;
    readonly letGo: Deferred.Deferred<boolean>;
  }) =>
  (engine: AccessProjectionCompilerEngine): AccessProjectionCompilerEngine => ({
    ...engine,
    reconcile: (intent, options) =>
      Effect.gen(function* heldEngineWrite() {
        if (yield* Ref.get(gate.armed)) {
          yield* Deferred.succeed(gate.entered, true);
          yield* Deferred.await(gate.letGo);
        }
        const report = yield* engine.reconcile(intent, options);
        yield* Ref.set(gate.finished, true);
        return report;
      }),
  });

/**
 * Another writer holds the tenant's fence under a live lease; it read the tenant before a change and will give the
 * fence back without reading it again. The change commits while it holds the fence, the way an intent write that
 * does not take the fence's lock (person invitation acceptance) can. A lifecycle wake-up must not settle on that
 * holder's word: it waits, and its own reconcile projects the change.
 */
const changeBehindAHolder = (tenantId: TenantId, admin: PgClient.PgClient) =>
  Effect.gen(function* changeBehindAHolderEffect() {
    const scope = yield* bootstrapTenant(tenantId);
    yield* plantDeadHolder(admin, tenantId, { journalAge: '0 seconds', lease: '2 minutes' });
    yield* admin
      .unsafe(
        `update core.tenant_module_states set state = 'suspended'
          where tenant_id = '${tenantId}' and module_key = '${MODULE}'`,
      )
      .pipe(Effect.orDie);
    const lifecycle = Context.get(yield* Layer.build(ActionAuthorizationLifecycleLive), ActionAuthorizationLifecycle);
    const settled = yield* Ref.make(false);
    const wakeUp = yield* reconcileLifecycleTenant(scope).pipe(
      Effect.andThen((written) => Ref.set(settled, true).pipe(Effect.as(written))),
      Effect.provideService(ActionAuthorizationLifecycle, lifecycle),
      Effect.provideService(CoreWorkerFenceWait, { budget: Duration.seconds(20), spacing: Duration.millis(200) }),
      Effect.forkChild,
    );
    // Still waiting while the fence is held.
    yield* Effect.sleep(Duration.seconds(1));
    expect(yield* Ref.get(settled)).toBe(false);
    yield* holderReleases(admin, tenantId);
    const written = yield* Fiber.join(wakeUp).pipe(Effect.orDie);
    // Its own reconcile removed the suspended module's tuples, which the holder left in place.
    expect(written.deletions).toBeGreaterThan(0);
    const writer = yield* AccessProjectionWriter;
    const again = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
    expect({ deletions: again.deletions, touches: again.touches }).toEqual({ deletions: 0, touches: 0 });
    expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
    return yield* Effect.void;
  });

const nativeServices = projectionScenarioLayer({ envPath: '/dev/null' }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

it.layer(nativeServices, { concurrent: true, excludeTestServices: true })('the tenant scope fence', (suite) => {
  suite.effect('a reconcile interrupted inside its engine write still finishes, commits and releases the fence', () =>
    Effect.gen(function* interruptedReconcile() {
      const gate = {
        armed: yield* Ref.make(false),
        entered: yield* Deferred.make<boolean>(),
        finished: yield* Ref.make(false),
        letGo: yield* Deferred.make<boolean>(),
      };
      yield* withProjectionTenant({ activeModules: [MODULE], wrapCompiler: holdingEngine(gate) }, (tenantId, admin) =>
        Effect.gen(function* interruptMidWrite() {
          const scope = yield* bootstrapTenant(tenantId);
          yield* Ref.set(gate.armed, true);
          // A failed expectation must never leave the held write waiting: it is uninterruptible by design.
          yield* gate.letGo.pipe(letGoOf, Effect.addFinalizer);
          const writer = yield* AccessProjectionWriter;
          const fiber = yield* writer.reconcileTenant({ scope }).pipe(Effect.forkChild);
          yield* Deferred.await(gate.entered);
          // The holder is stopped (a SIGTERM to its process, a caller's budget) while its engine write is open.
          const stopping = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
          yield* Deferred.succeed(gate.letGo, true);
          yield* Fiber.join(stopping);
          expect(yield* Ref.get(gate.finished)).toBe(true);
          expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
          expect((yield* journals(admin, tenantId)).at(-1)?.phase).toBe('committed');
        }),
      );
    }),
  );

  suite.effect(
    'a dead holder keeps the tenant closed while its lease is live; once it lapsed a reconcile takes over',
    () =>
      withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
        Effect.gen(function* deadHolderRecovered() {
          const scope = yield* bootstrapTenant(tenantId);
          yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
          const writer = yield* AccessProjectionWriter;
          // A live lease is never preempted: the reconcile is refused and the tenant stays closed to every Action
          // (`lockActionAccessFence` admits only a Ready fence).
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          expect(yield* tenantFence(admin, tenantId)).toEqual([
            { owning_operation_id: Option.some(DEAD_HOLDER), state: 'Changing' },
          ]);
          // Each refused attempt ended its own journal as `fence_refused`: none is left `validated` with nobody to
          // finish it.
          expect(yield* journalPhases(admin, tenantId)).not.toContain('validated');
          expect(yield* refusedJournals(admin, tenantId)).toEqual([{ refused: 2 }]);

          yield* lapseLease(admin, tenantId);
          const recovered = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
          expect(recovered.verified).toBe(true);
          // The fence opens only after the taker's whole reconcile committed, and the dead holder can never resume.
          expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
          expect(yield* journalOf(admin, DEAD_HOLDER)).toEqual([{ failure_code: 'lease_expired', phase: 'failed' }]);
          expect(yield* journalOf(admin, recovered.operationId)).toEqual([{ failure_code: null, phase: 'committed' }]);
          // And the next reconcile is an ordinary one.
          yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
          expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
        }),
      ),
  );

  suite.effect(
    'a hold taken before leases existed is recovered after 30 idle minutes and a skew margin, not before',
    () =>
      withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
        Effect.gen(function* legacyHold() {
          const scope = yield* bootstrapTenant(tenantId);
          yield* plantDeadHolder(admin, tenantId, { journalAge: '10 seconds', lease: null });
          const writer = yield* AccessProjectionWriter;
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          // A writer of the previous release moves its journal only between phases: ten quiet minutes inside one long
          // engine write is no lapse.
          yield* idleJournal(admin, '10 minutes');
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          // Thirty minutes plus the five-minute margin for the writer's clock against the database's is.
          yield* idleJournal(admin, '34 minutes');
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          yield* idleJournal(admin, '36 minutes');
          yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
          expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
        }),
      ),
  );

  suite.effect('a live holder in the middle of its write is never preempted, and holds a lease while it works', () =>
    Effect.gen(function* liveHolder() {
      const gate = {
        armed: yield* Ref.make(false),
        entered: yield* Deferred.make<boolean>(),
        finished: yield* Ref.make(false),
        letGo: yield* Deferred.make<boolean>(),
      };
      yield* withProjectionTenant({ activeModules: [MODULE], wrapCompiler: holdingEngine(gate) }, (tenantId, admin) =>
        Effect.gen(function* concurrentReconciles() {
          const scope = yield* bootstrapTenant(tenantId);
          yield* Ref.set(gate.armed, true);
          // A failed expectation must never leave the held write waiting: it is uninterruptible by design.
          yield* gate.letGo.pipe(letGoOf, Effect.addFinalizer);
          const writer = yield* AccessProjectionWriter;
          const holder = yield* writer.reconcileTenant({ scope }).pipe(Effect.forkChild);
          yield* Deferred.await(gate.entered);
          expect(yield* leaseLive(admin, tenantId)).toEqual([{ lease_live: Option.some(true) }]);
          const [held] = yield* tenantFence(admin, tenantId);
          yield* Ref.set(gate.armed, false);
          expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
          expect(yield* tenantFence(admin, tenantId)).toEqual([held]);
          yield* Deferred.succeed(gate.letGo, true);
          yield* Fiber.join(holder).pipe(Effect.orDie);
          expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
          expect(yield* leaseLive(admin, tenantId)).toEqual([{ lease_live: Option.none() }]);
        }),
      );
    }),
  );

  suite.effect('a take-over whose reconcile fails keeps the tenant closed for the next taker', () =>
    Effect.gen(function* failedTakeOver() {
      const failing = yield* Ref.make(false);
      yield* withProjectionTenant(
        {
          activeModules: [MODULE],
          wrapCompiler: failingEngine(failing),
        },
        (tenantId, admin) =>
          Effect.gen(function* takeOverThatFails() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
            yield* lapseLease(admin, tenantId);
            yield* Ref.set(failing, true);
            const writer = yield* AccessProjectionWriter;
            yield* Effect.flip(writer.reconcileTenant({ scope }));
            const [held] = yield* tenantFence(admin, tenantId);
            // The graph may be half-written by the dead holder: the fence does not open on a failed reconcile.
            expect(held?.state).toBe('Changing');
            expect(held?.owning_operation_id).not.toEqual(Option.some(DEAD_HOLDER));
            yield* Ref.set(failing, false);
            yield* lapseLease(admin, tenantId);
            yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
          }),
      );
    }),
  );

  suite.effect('a lifecycle wake-up that finds the fence busy waits and projects a change its holder never saw', () =>
    withProjectionTenant({ activeModules: [MODULE] }, changeBehindAHolder),
  );

  suite.effect('an intent that moved between the read and the fence is read again, never projected stale', () =>
    Effect.gen(function* movedIntent() {
      const afterRead = yield* Ref.make(Option.none<Effect.Effect<void>>());
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapIntentLoader: interleavedLoader(afterRead) },
        (tenantId, admin) =>
          Effect.gen(function* revocationInTheGap() {
            const scope = yield* bootstrapTenant(tenantId);
            // Right after the writer read the tenant, an intent write suspends the module. Like an Action, it commits
            // while the fence is Ready and moves no revision, so the fence's compare-and-set cannot see it.
            yield* Ref.set(
              afterRead,
              Option.some(
                admin
                  .unsafe(
                    `update core.tenant_module_states set state = 'suspended'
                      where tenant_id = '${tenantId}' and module_key = '${MODULE}'`,
                  )
                  .pipe(Effect.orDie, Effect.asVoid),
              ),
            );
            const writer = yield* AccessProjectionWriter;
            const written = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            // The suspension was projected, not the plan read before it.
            expect(written.deletions).toBeGreaterThan(0);
            const again = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect({ deletions: again.deletions, touches: again.touches }).toEqual({ deletions: 0, touches: 0 });
            expect((yield* journalPhases(admin, tenantId)).slice(-3)).toEqual(['failed', 'committed', 'committed']);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
          }),
      );
    }),
  );

  suite.effect('a projection that failed after it wrote to the engine keeps the tenant closed for the next taker', () =>
    Effect.gen(function* failedAfterEngineWrite() {
      const failures = yield* Ref.make(0);
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapCompiler: failingMidWrite(failures) },
        (tenantId, admin) =>
          Effect.gen(function* keptClosed() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* Ref.set(failures, 99);
            const writer = yield* AccessProjectionWriter;
            yield* Effect.flip(writer.reconcileTenant({ scope }));
            // Tried once and twice more under the same fence, then given up without opening the tenant.
            expect(yield* Ref.get(failures)).toBe(96);
            const [held] = yield* tenantFence(admin, tenantId);
            const failed = yield* lastJournal(admin, tenantId);
            expect(held).toEqual({
              owning_operation_id: Option.fromNullishOr(failed?.operation_id),
              state: 'Changing',
            });
            expect(yield* journalOf(admin, failed?.operation_id ?? '')).toEqual([
              { failure_code: 'projection_failed', phase: 'failed' },
            ]);
            // The write that failed (a client-side timeout, say) may still be under way in the engine until its
            // deadline passes: neither a reconcile nor the sweep takes the hold over before its lease lapsed.
            yield* Ref.set(failures, 0);
            expect(isFenceBusy(yield* Effect.flip(writer.reconcileTenant({ scope })))).toBe(true);
            const backoffs = yield* makeAccessFenceSweepBackoffs;
            expect(yield* sweepLapsedAccessFences(backoffs, 'tick-1')).toEqual({
              busy: [],
              deferred: 0,
              failed: [],
              healed: [],
            });
            // Once the lease lapsed the next reconcile takes the fence over and opens it on a full projection.
            yield* lapseLease(admin, tenantId);
            yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
          }),
      );
    }),
  );

  suite.effect('a projection that failed before any engine write gives the fence back', () =>
    Effect.gen(function* failedBeforeEngineWrite() {
      const failing = yield* Ref.make(false);
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapCompiler: failingEngine(failing) },
        (tenantId, admin) =>
          Effect.gen(function* releasedUntouched() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* Ref.set(failing, true);
            const writer = yield* AccessProjectionWriter;
            yield* Effect.flip(writer.reconcileTenant({ scope }));
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
            expect((yield* lastJournal(admin, tenantId))?.phase).toBe('failed');
          }),
      );
    }),
  );

  suite.effect('a projection that lost the engine mid-write is tried again under the same fence and opens it', () =>
    Effect.gen(function* retriedUnderFence() {
      const failures = yield* Ref.make(0);
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapCompiler: failingMidWrite(failures) },
        (tenantId, admin) =>
          Effect.gen(function* recoveredInProcess() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* Ref.set(failures, 1);
            const writer = yield* AccessProjectionWriter;
            const written = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect(written.verified).toBe(true);
            expect(yield* journalOf(admin, written.operationId)).toEqual([{ failure_code: null, phase: 'committed' }]);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
          }),
      );
    }),
  );

  suite.effect('a holder whose hold was lost stops before its next engine write and leaves the fence alone', () =>
    Effect.gen(function* lostHold() {
      const gate = {
        armed: yield* Ref.make(false),
        entered: yield* Deferred.make<boolean>(),
        letGo: yield* Deferred.make<boolean>(),
        wroteAfterLoss: yield* Ref.make(false),
      };
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapCompiler: writingAcrossLoss(gate) },
        (tenantId, admin) =>
          Effect.gen(function* holdTakenMidWrite() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* Ref.set(gate.armed, true);
            yield* gate.letGo.pipe(letGoOf, Effect.addFinalizer);
            // The holder runs on a test clock, so its renewals and its own sense of time move only when told.
            const clock = yield* Layer.build(TestClock.layer());
            yield* TestClock.setTime(yield* Clock.currentTimeMillis).pipe(Effect.provide(clock));
            const writer = yield* AccessProjectionWriter;
            const holder = yield* writer.reconcileTenant({ scope }).pipe(Effect.provide(clock), Effect.forkChild);
            yield* Deferred.await(gate.entered);
            // Another operation now holds the fence (a taker that judged this hold lapsed), and the holder's renewals
            // fail to prove its hold for longer than it may go unproved.
            yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
            yield* TestClock.adjust('95 seconds').pipe(Effect.provide(clock));
            yield* Deferred.succeed(gate.letGo, true);
            expect(yield* holder.pipe(Fiber.join, Effect.flip)).toMatchObject({
              code: 'access_projection_write_unavailable',
            });
            expect(yield* Ref.get(gate.wroteAfterLoss)).toBe(false);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.some(DEAD_HOLDER), state: 'Changing' },
            ]);
          }),
      );
    }),
  );

  suite.effect('the sweeper reopens a tenant whose hold lapsed, never a live hold, and does nothing when idle', () =>
    withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
      Effect.gen(function* sweptOpen() {
        yield* bootstrapTenant(tenantId);
        const backoffs = yield* makeAccessFenceSweepBackoffs;
        const idle = { busy: [], deferred: 0, failed: [], healed: [] };
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-1')).toEqual(idle);
        const before = yield* journals(admin, tenantId);
        yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
        // A live lease is not the sweeper's: nothing is reconciled, no journal is opened.
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-2')).toEqual(idle);
        expect(yield* journals(admin, tenantId)).toHaveLength(before.length + 1);
        yield* lapseLease(admin, tenantId);
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-3')).toEqual({ ...idle, healed: [tenantId] });
        expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
        expect(yield* journalOf(admin, DEAD_HOLDER)).toEqual([{ failure_code: 'lease_expired', phase: 'failed' }]);
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-4')).toEqual(idle);
      }),
    ),
  );

  suite.effect('a tenant the sweeper cannot heal waits out a doubling backoff, then is healed', () =>
    Effect.gen(function* sweptWithBackoff() {
      const failing = yield* Ref.make(false);
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapCompiler: failingEngine(failing) },
        (tenantId, admin) =>
          Effect.gen(function* backedOff() {
            yield* bootstrapTenant(tenantId);
            const clock = yield* Layer.build(TestClock.layer());
            yield* TestClock.setTime(yield* Clock.currentTimeMillis).pipe(Effect.provide(clock));
            const backoffs = yield* makeAccessFenceSweepBackoffs;
            const sweep = sweepOnClock(backoffs, clock);
            yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
            yield* lapseLease(admin, tenantId);
            yield* Ref.set(failing, true);
            const first = yield* sweep('tick-1');
            expect(first.healed).toEqual([]);
            expect(retriesOf(first)).toEqual([[tenantId, 60_000]]);
            // The failed take-over keeps the tenant closed; once that lease lapses too the tenant is due again, but
            // only after its backoff.
            yield* lapseLease(admin, tenantId);
            const journaled = (yield* journals(admin, tenantId)).length;
            expect(yield* sweep('tick-2')).toEqual({ busy: [], deferred: 1, failed: [], healed: [] });
            expect(yield* journals(admin, tenantId)).toHaveLength(journaled);
            yield* TestClock.adjust('61 seconds').pipe(Effect.provide(clock));
            const second = yield* sweep('tick-3');
            expect(retriesOf(second)).toEqual([[tenantId, 120_000]]);
            yield* lapseLease(admin, tenantId);
            yield* Ref.set(failing, false);
            yield* TestClock.adjust('121 seconds').pipe(Effect.provide(clock));
            expect(yield* sweep('tick-4')).toEqual({ busy: [], deferred: 0, failed: [], healed: [tenantId] });
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
          }),
      );
    }),
  );

  suite.effect(
    'the 90-second limit counts from before a take that waited behind an Action, and alone stops writes',
    () =>
      Effect.gen(function* unprovedHold() {
        const gate = {
          armed: yield* Ref.make(false),
          entered: yield* Deferred.make<boolean>(),
          letGo: yield* Deferred.make<boolean>(),
          wroteAfterLoss: yield* Ref.make(false),
        };
        const lock = { held: yield* Deferred.make<boolean>(), release: yield* Deferred.make<boolean>() };
        yield* withProjectionTenant(
          { activeModules: [MODULE], wrapCompiler: writingAcrossLoss(gate) },
          (tenantId, admin) =>
            Effect.gen(function* takeBehindAction() {
              const scope = yield* bootstrapTenant(tenantId);
              yield* observeFenceTake(admin);
              yield* Ref.set(gate.armed, true);
              yield* gate.letGo.pipe(letGoOf, Effect.addFinalizer);
              yield* lock.release.pipe(letGoOf, Effect.addFinalizer);
              yield* Effect.addFinalizer(renewalsRestored(admin));
              const clock = yield* Layer.build(TestClock.layer());
              yield* TestClock.setTime(yield* Clock.currentTimeMillis).pipe(Effect.provide(clock));
              const action = yield* actionHoldingFence(admin, tenantId, lock).pipe(Effect.forkChild);
              yield* Deferred.await(lock.held);
              const writer = yield* AccessProjectionWriter;
              const holder = yield* writer.reconcileTenant({ scope }).pipe(Effect.provide(clock), Effect.forkChild);
              // The take waits behind the Action: two real seconds, and a minute on the holder's clock.
              const blocked = yield* Effect.exit(waitForBlockedTake(admin));
              yield* Effect.sleep('2 seconds');
              yield* TestClock.adjust('60 seconds').pipe(Effect.provide(clock));
              yield* Deferred.succeed(lock.release, true);
              yield* Fiber.join(action);
              yield* Deferred.await(gate.entered);
              // From now on no renewal succeeds, and none is refused: only the 90-second limit can stop the holder.
              yield* renewalsFail(admin, true);
              yield* TestClock.adjust('35 seconds').pipe(Effect.provide(clock));
              yield* Deferred.succeed(gate.letGo, true);
              expect(yield* holder.pipe(Fiber.join, Effect.flip)).toMatchObject({
                code: 'access_projection_write_unavailable',
              });
              expect(yield* Ref.get(gate.wroteAfterLoss)).toBe(false);
              yield* renewalsFail(admin, false);
              const [held] = yield* tenantFence(admin, tenantId);
              expect(held?.state).toBe('Changing');
              // Assert only after releasing and joining the uninterruptible writer. A failed
              // observation must not strand it on its private, no-longer-advancing clock.
              yield* blocked;
              const [left] = yield* leaseAtTake(admin, tenantId);
              expect(left?.seconds).toBeGreaterThan(119);
            }),
        );
      }),
  );

  for (const code of ['fence_refused', 'intent_moved', 'intent_unavailable', 'projection_failed']) {
    suite.effect(
      `the sweep respects a live lease after ${code} according to whether the engine could have been written`,
      () =>
        withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
          Effect.gen(function* failedHolder() {
            yield* bootstrapTenant(tenantId);
            yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
            yield* admin`update core.access_operation_journals set phase = 'failed', failure_code = ${code}
            where operation_id = ${DEAD_HOLDER} and tenant_id = ${tenantId}`;
            const eligible =
              yield* admin`select tenant_id from core.lapsed_access_fence_tenants(50, interval '35 minutes', null)
            where tenant_id = ${tenantId}`;
            expect(eligible).toHaveLength(code === 'projection_failed' ? 0 : 1);
          }),
        ),
    );
  }

  suite.effect(
    'the lapsed-fence query skips the tenants the sweep waits out, and only the runtime role may run it',
    () =>
      withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
        Effect.gen(function* lapsedQuery() {
          yield* bootstrapTenant(tenantId);
          yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
          yield* lapseLease(admin, tenantId);
          const lapsedWithout = (skip: string) =>
            admin
              .unsafe(
                `select tenant_id::text as tenant_id
                 from core.lapsed_access_fence_tenants(50, interval '35 minutes', ${skip})`,
              )
              .pipe(Effect.orDie);
          expect(yield* lapsedWithout('null')).toEqual([{ tenant_id: tenantId }]);
          expect(yield* lapsedWithout(`array['${tenantId}']::uuid[]`)).toEqual([]);
          const grantees = yield* admin
            .unsafe(
              `select coalesce(nullif(a.grantee::regrole::text, '-'), 'PUBLIC') as grantee
               from pg_proc p, aclexplode(p.proacl) a
              where p.proname = 'lapsed_access_fence_tenants' and a.privilege_type = 'EXECUTE'`,
            )
            .pipe(Effect.orDie);
          expect(grantees).toContainEqual({ grantee: 'ontos_runtime' });
          expect(grantees).not.toContainEqual({ grantee: 'PUBLIC' });
        }),
      ),
  );

  suite.effect(
    'a sweep that loses the take to another healer leaves the tenant to it, quietly and without backoff',
    () =>
      Effect.gen(function* lostToOtherHealer() {
        const afterRead = yield* Ref.make(Option.none<Effect.Effect<void>>());
        yield* withProjectionTenant(
          { activeModules: [MODULE], wrapIntentLoader: interleavedLoader(afterRead) },
          (tenantId, admin) =>
            Effect.gen(function* otherHealerFirst() {
              yield* bootstrapTenant(tenantId);
              yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
              yield* lapseLease(admin, tenantId);
              // Right after this sweep read the tenant, another healer takes the lapsed fence.
              yield* Ref.set(afterRead, Option.some(otherHealerTakes(admin, tenantId)));
              const backoffs = yield* makeAccessFenceSweepBackoffs;
              expect(yield* sweepLapsedAccessFences(backoffs, 'tick-1')).toEqual({
                busy: [tenantId],
                deferred: 0,
                failed: [],
                healed: [],
              });
              expect((yield* Ref.get(backoffs)).size).toBe(0);
              expect(yield* tenantFence(admin, tenantId)).toEqual([
                { owning_operation_id: Option.some(OTHER_HEALER), state: 'Changing' },
              ]);
            }),
        );
      }),
  );

  suite.effect('a conflicting release actor with a different id is neither adopted nor replaced', () =>
    withProjectionTenant({}, (tenantId, admin) =>
      Effect.gen(function* conflictingActor() {
        const other = scenarioUid(702);
        yield* admin`insert into core.principals
          (tenant_id, principal_id, kind, display_name, status, platform_role, system_workload_key)
          values (${tenantId}, ${other}, 'system', 'other actor', 'active', 'access_release_actor', ${RELEASE_ACTOR_WORKLOAD_KEY})`;
        const failure = yield* Effect.flip(ensureReleaseActor(tenantId));
        expect(Schema.is(ReleaseFullAccessError)(failure)).toBe(true);
        expect(
          yield* admin`select principal_id from core.principals
            where tenant_id = ${tenantId} and platform_role = 'access_release_actor'`,
        ).toEqual([{ principal_id: other }]);
      }),
    ),
  );

  suite.effect('two sweeps at once heal a lapsed tenant once, and neither reports a failure', () =>
    withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
      Effect.gen(function* twoSweeps() {
        yield* bootstrapTenant(tenantId);
        yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
        yield* lapseLease(admin, tenantId);
        const reports = yield* Effect.all(
          [
            makeAccessFenceSweepBackoffs.pipe(Effect.flatMap((backoffs) => sweepLapsedAccessFences(backoffs, 'a'))),
            makeAccessFenceSweepBackoffs.pipe(Effect.flatMap((backoffs) => sweepLapsedAccessFences(backoffs, 'b'))),
          ],
          { concurrency: 2 },
        );
        expect(reports.flatMap(({ healed }) => healed)).toEqual([tenantId]);
        expect(reports.flatMap(({ failed }) => failed)).toEqual([]);
        expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
      }),
    ),
  );

  suite.effect('a take-over that finds the intent moved projects the fresh intent before the fence opens', () =>
    Effect.gen(function* movedUnderTakeOver() {
      const afterRead = yield* Ref.make(Option.none<Effect.Effect<void>>());
      yield* withProjectionTenant(
        { activeModules: [MODULE], wrapIntentLoader: interleavedLoader(afterRead) },
        (tenantId, admin) =>
          Effect.gen(function* freshIntentUnderHeldFence() {
            const scope = yield* bootstrapTenant(tenantId);
            yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: '5 minutes' });
            yield* lapseLease(admin, tenantId);
            yield* Ref.set(
              afterRead,
              Option.some(
                admin
                  .unsafe(
                    `update core.tenant_module_states set state = 'suspended'
                      where tenant_id = '${tenantId}' and module_key = '${MODULE}'`,
                  )
                  .pipe(Effect.orDie, Effect.asVoid),
              ),
            );
            const writer = yield* AccessProjectionWriter;
            const written = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect(written.deletions).toBeGreaterThan(0);
            expect(yield* tenantFence(admin, tenantId)).toEqual([
              { owning_operation_id: Option.none(), state: 'Ready' },
            ]);
            // The first take-over ended its journal when the intent moved; the second took the fence from it at once.
            expect((yield* journalPhases(admin, tenantId)).slice(-2)).toEqual(['failed', 'committed']);
            const again = yield* writer.reconcileTenant({ scope }).pipe(Effect.orDie);
            expect({ deletions: again.deletions, touches: again.touches }).toEqual({ deletions: 0, touches: 0 });
          }),
      );
    }),
  );

  suite.effect('the sweep finds a hold taken before leases only after 35 idle minutes', () =>
    withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
      Effect.gen(function* preLeaseSweep() {
        yield* bootstrapTenant(tenantId);
        yield* plantDeadHolder(admin, tenantId, { journalAge: '1 second', lease: null });
        const backoffs = yield* makeAccessFenceSweepBackoffs;
        const idle = { busy: [], deferred: 0, failed: [], healed: [] };
        yield* idleJournal(admin, '34 minutes');
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-1')).toEqual(idle);
        yield* idleJournal(admin, '36 minutes');
        expect(yield* sweepLapsedAccessFences(backoffs, 'tick-2')).toEqual({ ...idle, healed: [tenantId] });
        expect(yield* tenantFence(admin, tenantId)).toEqual([{ owning_operation_id: Option.none(), state: 'Ready' }]);
      }),
    ),
  );

  suite.effect('the lease migration fails within seconds instead of queueing Actions behind its lock', () =>
    Effect.gen(function* migrationLockBudget() {
      const lock = { held: yield* Deferred.make<boolean>(), release: yield* Deferred.make<boolean>() };
      yield* withProjectionTenant({ activeModules: [MODULE] }, (tenantId, admin) =>
        Effect.gen(function* migrateUnderLiveAction() {
          yield* bootstrapTenant(tenantId);
          yield* lock.release.pipe(letGoOf, Effect.addFinalizer);
          const statements = yield* migrationStatements('20261112024527_scope-fence-lease');
          yield* beforeFenceMigrations(admin);
          // An Action of the release still serving holds the fence's shared lock.
          const action = yield* actionHoldingFence(admin, tenantId, lock).pipe(Effect.forkChild);
          yield* Deferred.await(lock.held);
          const started = yield* Clock.currentTimeMillis;
          const refused = yield* Effect.flip(applyLeaseMigration(admin, statements));
          expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(15_000);
          expect(Schema.is(LockTimeoutError)(refused.cause)).toBe(true);
          yield* Deferred.succeed(lock.release, true);
          yield* Fiber.join(action);
          // Run again once the Action committed, the migration applies.
          yield* applyLeaseMigration(admin, statements).pipe(Effect.orDie);
        }),
      );
    }),
  );
});
