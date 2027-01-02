import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, inArray, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { SymmyCustomerPaces } from '../../src/persistence/symmy-customer-pacing.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const topic = 'integration.symmy.job-admitted.v1';
const fixtureId = 'internal-pacing';
/** Each job of this plan holds four effects. */
const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: Array.from({ length: 4 }, (_, index) => ({
    effects: [
      {
        effectKey: 'write',
        operation: {
          entrypointKey: 'integration.symmy.fixture-effect',
          moduleId: 'integration.symmy',
          schemaVersion: '1',
        },
      },
    ],
    itemKey: `item-${index}`,
    source: {
      entityKind: 'customer',
      issuerId: 'internal-issuer',
      sourceNamespace: 'internal-fixtures',
      sourceRecordId: `item-${index}`,
    },
  })),
});
const PacedRouteSchema = Schema.Literals(['customersBatch', 'productsBatch']);
type PacedRoute = typeof PacedRouteSchema.Type;

const makeFixture = Effect.fn('CustomerPacingFixture.make')(function* makeFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:internal-pacing',
      authMethod: 'api_key',
      principalId: crypto.randomUUID(),
      tenantId: crypto.randomUUID(),
    })),
    audience: 'symmy-integration',
    correlationId: 'internal-pacing-test',
  };
  const { principalId, tenantId } = scope;
  yield* Effect.addFinalizer(() =>
    admin
      .execute(
        sql`delete from core.outbox_deliveries d using core.outbox_messages m
          where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid`,
      )
      .pipe(
        Effect.andThen(admin.execute(sql`delete from core.outbox_messages where tenant_id = ${tenantId}::uuid`)),
        Effect.andThen(admin.execute(sql`delete from core.domain_events where tenant_id = ${tenantId}::uuid`)),
        Effect.andThen(admin.execute(sql`delete from core.tenants where tenant_id = ${tenantId}::uuid`)),
        Effect.andThen(admin.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  for (const routeKey of PacedRouteSchema.literals) {
    yield* admin.insert(symmyJobRoutes).values({
      active: true,
      fixtureIds: [fixtureId],
      fixturePlan,
      mappingVersion: 'mapping-1',
      principalId,
      routeKey,
      routeRevision: 'route-1',
      tenantId,
    });
  }
  const run = <A, E>(use: (store: JobStore) => Effect.Effect<A, E>) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
        Effect.flatMap(use),
      ),
    );
  const effects = admin
    .select({ effectId: symmyJobEffects.effectId, state: symmyJobEffects.state })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.tenantId, tenantId));
  return {
    admin,
    admit: (idempotencyKey: string, routeKey: PacedRoute = 'customersBatch') =>
      run((store) => store.admit({ fixtureId, idempotencyKey, routeKey })),
    admitPart: (requestKey: string, index: number, of: number) =>
      run((store) =>
        store.admit({
          fixtureId,
          idempotencyKey: `u${index}-${of}-${requestKey}`,
          requestPart: { bodyDigest: 'b'.repeat(64), index, of, requestKey },
          routeKey: 'customersBatch',
        }),
      ),
    /** Moves the execution delivery of every job to this status. */
    deliver: Effect.fnUntraced(function* deliver(status: 'dead' | 'pending') {
      yield* admin.execute(sql`insert into core.tenants (tenant_id, name, slug, status, default_locale)
        values (${tenantId}::uuid, 'Customer pacing', ${tenantId}, 'active', 'en') on conflict do nothing`);
      // The event, message and delivery of a job take the job's own id.
      yield* admin.execute(sql`insert into core.domain_events
        (domain_event_id, tenant_id, producer_module_key, event_type, subject_module_key, subject_resource_type,
          subject_resource_id)
        select job_id, tenant_id, 'integration.symmy', ${topic}, 'integration.symmy', 'integration.symmy.import-job',
          job_id::text
        from symmy_integration.import_jobs where tenant_id = ${tenantId}::uuid on conflict do nothing`);
      yield* admin.execute(sql`insert into core.outbox_messages
        (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic, payload_json, matched_at)
        select job_id, tenant_id, job_id, 'integration.symmy', ${topic}, jsonb_build_object('jobId', job_id), now()
        from symmy_integration.import_jobs where tenant_id = ${tenantId}::uuid on conflict do nothing`);
      yield* admin.execute(sql`insert into core.outbox_deliveries
        (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status)
        select job_id, job_id, 'integration.symmy.execute-symmy-job', 'integration.symmy', ${status}
        from symmy_integration.import_jobs where tenant_id = ${tenantId}::uuid
        on conflict (outbox_delivery_id) do update set status = excluded.status`);
    }),
    jobs: admin.$count(symmyImportJobs, eq(symmyImportJobs.tenantId, tenantId)),
    settle: Effect.fnUntraced(function* settle(amount: number) {
      const open = (yield* effects).filter(({ state }) => state !== 'settled').slice(0, amount);
      yield* admin
        .update(symmyJobEffects)
        .set({
          outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
          state: 'settled',
        })
        .where(
          inArray(
            symmyJobEffects.effectId,
            open.map(({ effectId }) => effectId),
          ),
        );
    }),
    tenantId,
    /** What a bulk request under this key is told once the last count is no longer used. */
    wait: (bulkRequestKey: string, routeKey: PacedRoute = 'customersBatch') =>
      TestClock.adjust('30 seconds').pipe(
        Effect.andThen(run((store) => store.routeContext({ bulkRequestKey, routeKey }))),
        Effect.map(({ retryAfterSeconds }) => retryAfterSeconds),
      ),
  };
});

const paced = <A, E, R>(limit: string | undefined, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(SymmyCustomerPaces, new Map()),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(limit === undefined ? {} : { ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT: limit }),
    ),
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    withStandInDatabaseClock,
  );

it.layer(NodeServices.layer)((suite) => {
  suite.effect('holds new bulk customers back above the limit, and admits the same key once the work is done', () =>
    paced(
      '8',
      Effect.gen(function* holdsBack() {
        const { admit, jobs, settle, wait } = yield* makeFixture();
        yield* admit('first');
        yield* admit('second');
        // Eight open effects are at the limit, not above it. Work of another route is not counted.
        yield* admit('products', 'productsBatch');
        expect(yield* wait('new')).toBeUndefined();

        yield* admit('third');
        expect(yield* wait('new')).toBe(60);
        expect(yield* wait('new', 'productsBatch')).toBeUndefined();
        expect(yield* jobs).toBe(4);
        // A saved request replays as before.
        expect(yield* wait('first')).toBeUndefined();
        expect(yield* admit('first')).toMatchObject({ inserted: false });

        yield* settle(Number.MAX_SAFE_INTEGER);
        expect(yield* wait('new')).toBeUndefined();
        expect(yield* admit('new')).toMatchObject({ inserted: true });
      }),
    ),
  );

  suite.effect('goes on with a request that has only some of its parts, and keeps refusing between the two marks', () =>
    paced(
      '8',
      Effect.gen(function* continues() {
        const { admit, admitPart, settle, wait } = yield* makeFixture();
        yield* admitPart('cut', 0, 2);
        yield* admit('second');
        yield* admit('third');
        expect(yield* wait('new')).toBe(60);
        expect(yield* wait('cut')).toBeUndefined();
        // Below the limit of eight and above the mark of six.
        yield* settle(5);
        expect(yield* wait('new')).toBe(60);
        yield* settle(1);
        expect(yield* wait('new')).toBeUndefined();
        // Open again, it takes requests up to the limit.
        yield* admitPart('cut', 1, 2).pipe(Effect.andThen(settle(3)));
        expect(yield* wait('new')).toBeUndefined();
      }),
    ),
  );

  suite.effect('leaves out the work of dead jobs, blocked effects too, and counts it again once it is redriven', () =>
    paced(
      '4',
      Effect.gen(function* deadJobs() {
        const { admin, admit, deliver, tenantId, wait } = yield* makeFixture();
        yield* admit('first');
        yield* admit('second');
        yield* deliver('pending');
        expect(yield* wait('new')).toBe(60);

        yield* admin
          .update(symmyJobEffects)
          .set({
            outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'denied')`,
            state: 'blocked',
          })
          .where(eq(symmyJobEffects.tenantId, tenantId));
        expect(yield* wait('new')).toBe(60);
        yield* deliver('dead');
        expect(yield* wait('new')).toBeUndefined();

        // Four effects of a live job are at the limit: the dead ones beside them do not add up.
        yield* admit('third');
        expect(yield* wait('new')).toBeUndefined();
        yield* deliver('pending');
        expect(yield* wait('new')).toBe(60);
      }),
    ),
  );

  suite.effect('counts work left open for days, and never refuses unless a limit is stated', () =>
    Effect.gen(function* oldAndOff() {
      const { admin, admit, tenantId, wait } = yield* makeFixture();
      yield* admit('first');
      yield* admin
        .update(symmyImportJobs)
        .set({ admittedAt: sql`now() - interval '4 days'` })
        .where(eq(symmyImportJobs.tenantId, tenantId));
      expect(yield* paced('1', wait('new'))).toBe(60);
      expect(yield* paced('0', wait('new'))).toBeUndefined();
      expect(yield* paced(undefined, wait('new'))).toBeUndefined();
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );
});
