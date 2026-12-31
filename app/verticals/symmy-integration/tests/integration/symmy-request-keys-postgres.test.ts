import { createHash } from 'node:crypto';

import { loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { bindActionTestCommitTransaction, installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Duration, Effect, Fiber, Option, Redacted, Result, Schedule, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { AdmitSymmySyncPayloadSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { symmyAdmissionUnitKey } from '../../shared/domain/symmy-admission-units.ts';
import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobRetentionPolicySchema } from '../../shared/domain/symmy-job-retention.ts';
import { admitSymmySyncAction } from '../../src/actions/admit-symmy-sync.action.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyRouteRetentionPolicies,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
} from '../../src/db/schema.ts';
import {
  SymmyJobStoreError,
  symmyJobStoreFactory,
  symmySourceWorkloadEnrollmentFor,
} from '../../src/persistence/symmy-job-store.ts';
import { writeSymmyRetentionPolicy } from '../../src/persistence/symmy-route-settings-store.ts';
import { stockOperation } from '../../src/persistence/symmy-stock-plan.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const scopeOf = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-request-keys',
    authMethod: 'api_key',
    principalId,
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'internal-request-keys-test',
});

/** The rows of a request as it is cut: one list per unit. */
type Cut = readonly (readonly string[])[];
/** The key, the rows and the part of every unit of a request, as the Shell names them. */
const unitsOf = (requestKey: string, cut: Cut) => {
  const bodyDigest = sha256(cut.flat().join('\n'));
  return cut.map((rows, index) =>
    cut.length === 1
      ? { admission: { idempotencyKey: requestKey }, rows }
      : {
          admission: {
            idempotencyKey: String(symmyAdmissionUnitKey(sha256(requestKey), index, cut.length)),
            requestPart: { bodyDigest, index, of: cut.length, requestKey },
          },
          rows,
        },
  );
};
type Unit = ReturnType<typeof unitsOf>[number];
const AnswerSchema = Schema.Literals(['admitted', 'conflict', 'replayed']);
type Answer = typeof AnswerSchema.Type;

/** Every way a key can come back with another body than the one it was first sent with. */
const reuses: readonly (readonly [string, Cut, Cut])[] = [
  ['one unit, other rows', [['a']], [['b']]],
  ['several units, every row another', [['a'], ['b']], [['c'], ['d']]],
  ['several units, the rows of the last one others', [['a'], ['b']], [['a'], ['c']]],
  ['several units, the rows of the first one others', [['a'], ['b']], [['c'], ['b']]],
  ['more units', [['a'], ['b']], [['a'], ['b'], ['c']]],
  ['fewer units', [['a'], ['b'], ['c']], [['a'], ['b']]],
  ['one unit, then several', [['a']], [['a'], ['b']]],
  ['several units, then one', [['a'], ['b']], [['a']]],
];
/** Sends each pair under a key of its own and expects one admission per unit of the first body, and none of the second. */
const expectOneBodyPerKey = Effect.fn('RequestKeys.expectOneBodyPerKey')(function* expectOneBody<Problem>(
  send: (unit: Unit) => Effect.Effect<Answer, Problem>,
  saved: Effect.Effect<number, Problem>,
) {
  const sendAll = (requestKey: string, cut: Cut) => Effect.forEach(unitsOf(requestKey, cut), send, { concurrency: 1 });
  let expected = 0;
  for (const [index, [name, first, second]] of reuses.entries()) {
    const requestKey = `key-${index}`;
    expect(yield* sendAll(requestKey, first), name).toEqual(first.map(() => 'admitted'));
    expected += first.length;
    expect(yield* sendAll(requestKey, second), name).toEqual(second.map(() => 'conflict'));
    expect(yield* sendAll(requestKey, first), name).toEqual(first.map(() => 'replayed'));
    expect(yield* saved, name).toBe(expected);
  }
});

/**
 * Runs `late` beside an admission that has saved and not committed yet. `late` must wait for it on the lock of their key
 * and not go on beside it; only then does the first one commit, and both answer.
 */
const besideUncommitted = Effect.fn('RequestKeys.besideUncommitted')(function* besideUncommitted<First, Late, E, F>(
  admin: Effect.Success<ReturnType<typeof openDatabase>>,
  first: (saved: Effect.Effect<void>) => Effect.Effect<First, E>,
  late: Effect.Effect<Late, F>,
) {
  const admitted = yield* Deferred.make<true>();
  const commit = yield* Deferred.make<true>();
  const winner = yield* Effect.forkChild(
    first(Deferred.succeed(admitted, true).pipe(Effect.andThen(Deferred.await(commit)), Effect.asVoid)),
  );
  yield* Deferred.await(admitted);
  const second = yield* Effect.forkChild(Effect.result(late));
  yield* admin
    .execute<{ waiting: boolean }>(
      sql`select exists(select 1 from pg_locks where locktype = 'advisory' and not granted) as waiting`,
      'objects',
    )
    .pipe(
      Effect.flatMap(([row]) => (row?.waiting === true ? Effect.void : Effect.fail('not_waiting' as const))),
      Effect.retry(Schedule.spaced(Duration.millis(20))),
      Effect.timeoutOrElse({
        duration: Duration.seconds(30),
        orElse: () => Effect.die('The second admission never waited for the first'),
      }),
      TestClock.withLive,
      Effect.ensuring(Deferred.succeed(commit, true)),
    );
  return { first: yield* Fiber.join(winner), late: yield* Fiber.join(second) };
});

const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const durablePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [{ effectKey: 'write', operation }],
      itemKey: 'customer-0',
      source: {
        entityKind: 'customer',
        issuerId: 'internal-issuer',
        sourceNamespace: 'internal-fixtures',
        sourceRecordId: 'customer-0',
      },
    },
  ],
});
/** A fixture ID stands for the rows of a unit: it is the caller's intent, as public rows are. */
const admit = (store: JobStore, { admission, rows }: Unit) =>
  store.admit({ ...admission, fixtureId: rows.join(','), routeKey: 'productsBatch' });
const admitAndHold = (unit: Unit, saved: Effect.Effect<void>) => (store: JobStore) =>
  admit(store, unit).pipe(Effect.tap(() => saved));
const durableFixture = Effect.fn('RequestKeys.durableFixture')(function* durableFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const beside = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const scope = scopeOf(tenantId, crypto.randomUUID());
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* admin.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId));
      yield* admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
      yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
    }).pipe(Effect.orDie),
  );
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['a', 'b', 'c', 'd', 'INTERNAL_C14'],
    fixturePlan: durablePlan,
    mappingVersion: 'mapping-1',
    principalId: scope.principalId,
    routeKey: 'productsBatch',
    routeRevision: 'route-1',
    tenantId,
  });
  const run = <A, E>(use: (store: JobStore) => Effect.Effect<A, E>, database = runtime) =>
    database.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
        Effect.flatMap(use),
      ),
    );
  return {
    admin,
    /** Admits the unit on a connection of its own, in a transaction that stays open while `saved` runs. */
    holdOpen: (unit: Unit) => (saved: Effect.Effect<void>) => run(admitAndHold(unit, saved), beside),
    jobs: admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId)),
    run,
    send: (unit: Unit) => run((store) => admit(store, unit)),
    tenantId,
  };
});

const synchronousKeysScenario = Effect.gen(function* synchronousKeys() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const scope = scopeOf(tenantId, crypto.randomUUID());
  const governanceLegalEntityId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  const executorId = crypto.randomUUID();
  const inventoryRef = (kind: string) => ({
    moduleId: 'commerce.inventory',
    resourceId: crypto.randomUUID(),
    resourceType: `commerce.inventory.${kind}`,
    tenantId,
  });
  const policyRef = inventoryRef('source-provisioning-policy');
  const stockLocationRef = inventoryRef('stock-location');
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: crypto.randomUUID(),
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  const qualification = {
    customerConfigurationId: 'configuration',
    externalScope: 'scope',
    issuer: { backendId: 'backend', backendKind: 'external_business_system' },
    namespace: 'stock',
  };
  const receiver = symmySourceWorkloadEnrollmentFor('commerce.inventory');
  const tenantSlug = `request-keys-${tenantId}`;
  yield* admin.execute(sql`insert into core.tenants (tenant_id, name, slug, status, default_locale)
      values (${tenantId}, 'Request keys', ${tenantSlug}, 'active', 'en')`);
  yield* admin.execute(sql`insert into core.principals
      (principal_id, tenant_id, kind, status, display_name, system_workload_key)
      values (${scope.principalId}, ${tenantId}, 'integration', 'active', 'Request key submitter', null),
        (${executorId}, ${tenantId}, 'system', 'active', 'Request key executor', 'integration.symmy.execute-symmy-job')`);
  yield* admin.execute(sql`insert into core.access_workload_bindings
      (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
      values (${crypto.randomUUID()}, ${crypto.randomUUID()}, ${executorId}, ${tenantId}, ${receiver?.workloadKey}, 'active')`);
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* admin.delete(symmySyncAdmissionAttempts).where(eq(symmySyncAdmissionAttempts.tenantId, tenantId));
      yield* admin.delete(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId));
      yield* admin.delete(symmyRouteRetentionPolicies).where(eq(symmyRouteRetentionPolicies.tenantId, tenantId));
      yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
    }).pipe(Effect.orDie),
  );
  const lifecyclePolicy = { policyId: 'request-key-retention', revision: 'v1' };
  yield* admin.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['INTERNAL_C14'],
    fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      inventoryBackendId: 'backend',
      inventorySource: {
        ...qualification,
        locations: [{ locationKey: 'warehouse', stockLocationRef }],
        policyRef,
        unitRef,
      },
      items: [
        {
          effects: [{ effectKey: 'stock', operation: stockOperation }],
          itemKey: 'stock',
          source: { entityKind: 'STOCK', issuerId: 'erp', sourceNamespace: 'stock', sourceRecordId: 'enrollment' },
        },
      ],
    }),
    lifecyclePolicy,
    mappingVersion: 'v1',
    principalId: scope.principalId,
    routeId,
    routeKey: 'inventoryStockBatch',
    routeRevision: 'r1',
    tenantId,
  });
  const policy = yield* Schema.decodeUnknownEffect(SymmyJobRetentionPolicySchema)({
    ...lifecyclePolicy,
    governanceLegalEntityId,
    retentionMs: 86_400_000,
    routeId,
    targetLegalEntityId: null,
    tenantId,
  });
  yield* runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => writeSymmyRetentionPolicy(executor, policy)),
    ),
  );
  const payloadOf = ({ admission, rows }: Unit) =>
    Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
      ...admission,
      routeKey: 'inventoryStockBatch',
      stock: rows.map((itemKey) => ({
        businessObservedAt: '2026-01-01T00:00:00.000Z',
        itemKey,
        locationKey: 'warehouse',
        quantity: { amount: '1', unitRef },
        revision: 'r1',
        sourceReference: itemKey,
      })),
      stockFacts: rows.map((itemKey) => ({
        request: { ...qualification, itemKey, locationKey: 'warehouse' },
        resolution: {
          _tag: 'RESOLVED',
          policyRef,
          positionRef: inventoryRef('stock-position'),
          stockItemRef: inventoryRef('stock-item'),
          stockLocationRef,
          unitRef,
        },
      })),
    });
  const saved = admin.select().from(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId));
  /** Runs in the transaction of the Action that admits the unit. */
  const admitIn = Effect.fnUntraced(function* admitIn(
    installed: Parameters<typeof symmyJobStoreFactory>[0],
    unit: Unit,
    actionInvocationId: string,
  ) {
    const bound = bindActionTestCommitTransaction(installed, {
      actionInvocationId,
      registration: admitSymmySyncAction,
      scope,
    });
    const store = yield* symmyJobStoreFactory(bound.transaction, scope);
    return yield* store.admitSync(payloadOf(unit), actionInvocationId).pipe(Effect.ensuring(Effect.sync(bound.close)));
  });
  const admitUnit = Effect.fnUntraced(function* admitUnit(
    unit: Unit,
    beforeCommit: Effect.Effect<void> = Effect.void,
    database: typeof runtime = runtime,
  ) {
    // The Action that admits a unit: its running invocation is what the owner opens its execution fence for.
    const actionInvocationId = crypto.randomUUID();
    yield* admin.execute(sql`insert into core.action_invocations
            (action_invocation_id, tenant_id, principal_id, action_key, status, request_hash, auth_context_ref, idempotency_key)
            values (${actionInvocationId}, ${tenantId}, ${scope.principalId}, 'integration.symmy.admit-symmy-sync',
              'running', ${sha256(actionInvocationId)}, ${scope.authContextRef}, ${actionInvocationId})`);
    return yield* database.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((installed) => admitIn(installed, unit, actionInvocationId)),
        // A waiter must see the succeeded invocation and the admission in the same commit, as in Core.
        Effect.tap(() =>
          transaction.execute(sql`update core.action_invocations set status = 'succeeded'
            where action_invocation_id = ${actionInvocationId}`),
        ),
        Effect.tap(() => beforeCommit),
      ),
    );
  });
  yield* expectOneBodyPerKey(
    (unit) =>
      admitUnit(unit).pipe(
        Effect.map(({ replayed }): Answer => (replayed ? 'replayed' : 'admitted')),
        Effect.catchIf(
          (error) => Schema.is(SymmyJobStoreError)(error) && error.code === 'idempotency_conflict',
          () => Effect.succeed('conflict' as const),
        ),
      ),
    saved.pipe(Effect.map(({ length }) => length)),
  );
  const beside = yield* openDatabase(connections.runtime.connectionString);
  const count = saved.pipe(Effect.map(({ length }) => length));
  for (const [index, [name, first, second]] of reuses.entries()) {
    const [held] = unitsOf(`at-once-${index}`, first);
    const late = unitsOf(`at-once-${index}`, second).at(-1);
    if (held === undefined || late === undefined) {
      return yield* Effect.die('Every request has a unit');
    }
    const before = yield* count;
    const holdOpen = (committed: Effect.Effect<void>) => admitUnit(held, committed, beside);
    const bodies = yield* besideUncommitted(admin, holdOpen, admitUnit(late).pipe(Effect.flip));
    expect(bodies.first.replayed, name).toBe(false);
    expect(Result.getOrThrow(bodies.late), name).toMatchObject({ code: 'idempotency_conflict' });
    expect(yield* count, name).toBe(before + 1);
  }
  for (const [index, cut] of [[['a']], [['a'], ['b']]].entries()) {
    const [unit] = unitsOf(`repeated-at-once-${index}`, cut);
    if (unit === undefined) {
      return yield* Effect.die('Every request has a unit');
    }
    const before = yield* count;
    const holdOpen = (committed: Effect.Effect<void>) => admitUnit(unit, committed, beside);
    const repeat = yield* besideUncommitted(admin, holdOpen, admitUnit(unit));
    expect(repeat.first.replayed).toBe(false);
    expect(Result.getOrThrow(repeat.late)).toMatchObject({ admissionId: repeat.first.admissionId, replayed: true });
    expect(yield* count).toBe(before + 1);
  }
  // A part names its request; a request that is one admission names none.
  for (const { requestBodyDigest, requestDigest, requestPart, requestParts } of yield* saved) {
    const named = [requestBodyDigest, requestDigest, requestPart, requestParts].filter((value) => value !== null);
    expect([0, 4]).toContain(named.length);
  }
  return yield* Effect.void;
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('keeps the key of a durable request to one body, whatever number of jobs the request is', () =>
    Effect.gen(function* durableKeys() {
      const { jobs, send } = yield* durableFixture();
      yield* expectOneBodyPerKey(
        (unit) =>
          send(unit).pipe(
            Effect.map(({ inserted }): Answer => (inserted ? 'admitted' : 'replayed')),
            Effect.catchIf(
              (error) => Schema.is(SymmyJobStoreError)(error) && error.code === 'idempotency_conflict',
              () => Effect.succeed('conflict' as const),
            ),
          ),
        jobs.pipe(Effect.map(({ length }) => length)),
      );
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('refuses a whole request when a part of it was saved for another body, before any other part is', () =>
    Effect.gen(function* partlySaved() {
      const { jobs, send } = yield* durableFixture();
      // Only the second part of the first request was saved: its caller repeats it with another third part.
      const [, second] = unitsOf('partly-saved', [['a'], ['b'], ['c']]);
      yield* send(second ?? (yield* Effect.die('The request has three parts')));
      for (const unit of unitsOf('partly-saved', [['a'], ['b'], ['d']])) {
        expect(yield* send(unit).pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
      }
      expect(yield* jobs).toHaveLength(1);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('never answers a part with a job admitted on its own under the key of that part', () =>
    Effect.gen(function* occupiedUnitKey() {
      const { jobs, send } = yield* durableFixture();
      const [first] = unitsOf('occupied', [['a'], ['b']]);
      const occupied = first ?? (yield* Effect.die('The request has two parts'));
      yield* send({ admission: { idempotencyKey: occupied.admission.idempotencyKey }, rows: occupied.rows });
      expect(yield* send(occupied).pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
      expect(yield* jobs).toHaveLength(1);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('lets one of two bodies sent at once under one key win', () =>
    Effect.gen(function* concurrentBodies() {
      const { admin, holdOpen, jobs, send } = yield* durableFixture();
      for (const [index, [name, first, second]] of reuses.entries()) {
        const requestKey = `at-once-${index}`;
        const before = (yield* jobs).length;
        const [held] = unitsOf(requestKey, first);
        const late = unitsOf(requestKey, second).at(-1);
        if (held === undefined || late === undefined) {
          return yield* Effect.die('Every request has a unit');
        }
        const answers = yield* besideUncommitted(admin, holdOpen(held), send(late).pipe(Effect.flip));
        expect(answers.first.inserted, name).toBe(true);
        expect(Result.getOrThrow(answers.late), name).toMatchObject({ code: 'idempotency_conflict' });
        expect((yield* jobs).length, name).toBe(before + 1);
      }
      return yield* Effect.void;
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('answers a request sent twice at once with its one job, and admits its other parts beside it', () =>
    Effect.gen(function* concurrentRepeat() {
      const { admin, holdOpen, jobs, send } = yield* durableFixture();
      const [whole] = unitsOf('repeated-whole', [['a']]);
      const [first, second] = unitsOf('repeated-parts', [['a'], ['b']]);
      if (whole === undefined || first === undefined || second === undefined) {
        return yield* Effect.die('Every request has a unit');
      }
      for (const unit of [whole, first]) {
        const answers = yield* besideUncommitted(admin, holdOpen(unit), send(unit));
        expect(answers.first.inserted).toBe(true);
        expect(Result.getOrThrow(answers.late)).toEqual({ ...answers.first, inserted: false });
      }
      const [other] = unitsOf('parts-at-once', [['a'], ['b']]);
      const next = unitsOf('parts-at-once', [['a'], ['b']]).at(1);
      if (other === undefined || next === undefined) {
        return yield* Effect.die('The request has two parts');
      }
      const parts = yield* besideUncommitted(admin, holdOpen(other), send(next));
      expect([parts.first.inserted, Result.getOrThrow(parts.late).inserted]).toEqual([true, true]);
      expect(yield* jobs).toHaveLength(4);
      return yield* Effect.void;
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect(
    'keeps a request open while the refusal of a part could not be recorded, until a repeat records it',
    () =>
      Effect.gen(function* unrecordedPart() {
        const { admin, run, send, tenantId } = yield* durableFixture();
        const [first, second] = unitsOf('retired-meanwhile', [['a'], ['b']]);
        if (first === undefined || second === undefined) {
          return yield* Effect.die('The request has two parts');
        }
        const handle = yield* send(first);
        const poll = run((store) => store.poll(handle.jobId)).pipe(Effect.map(Option.getOrThrow));
        const setActive = (active: boolean) =>
          admin.update(symmyJobRoutes).set({ active }).where(eq(symmyJobRoutes.tenantId, tenantId));
        const customers = yield* Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)([
          {
            addresses: [],
            contacts: [],
            customerId: 'b',
            firstName: 'Jana',
            kind: 'PERSON',
            lastName: 'Nováková',
            officialIdentifiers: [],
          },
        ]);
        const refuse = run((store) =>
          store.admit({ ...second.admission, customers, refusal: { status: 'invalid' }, routeKey: 'productsBatch' }),
        );
        yield* setActive(false);
        expect(yield* refuse.pipe(Effect.flip)).toMatchObject({ code: 'route_denied', refusal: 'route_not_enrolled' });
        expect(yield* poll).toEqual({ items: [], jobId: handle.jobId, phase: 'admitted' });
        yield* admin
          .update(symmyJobEffects)
          .set({
            outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
            state: 'settled',
          })
          .where(eq(symmyJobEffects.tenantId, tenantId));
        // Every admitted row is accepted, and the request still does not read as complete.
        expect(yield* poll).toEqual({ items: [], jobId: handle.jobId, phase: 'running' });

        yield* setActive(true);
        yield* refuse;
        const whole = yield* poll;
        expect(whole.phase).toBe('completed_partial');
        expect(whole.items.map(({ effects }) => effects.map(({ status }) => status))).toEqual([
          ['accepted_change'],
          ['invalid'],
        ]);
        return yield* Effect.void;
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('keeps the key of a stock request to one body, whatever number of admissions the request is', () =>
    synchronousKeysScenario.pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  );
});
