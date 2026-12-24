import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { symmyImportJobs, symmyIntegrationRelations, symmyJobEffects, symmyJobRoutes } from '../../src/db/schema.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';

const makeScope = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-request-parts',
    authMethod: 'api_key',
    principalId,
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'internal-request-parts-test',
});

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const planItem = (itemKey: string, effects = 1) => ({
  effects: Array.from({ length: effects }, (_, index) => ({ effectKey: `write-${index}`, operation })),
  itemKey,
  source: {
    entityKind: 'customer',
    issuerId: 'internal-issuer',
    sourceNamespace: 'internal-fixtures',
    sourceRecordId: itemKey,
  },
});

const makeFixture = Effect.fn('RequestPartsFixture.make')(function* makeFixture(
  items: readonly ReturnType<typeof planItem>[],
) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const tenantId = crypto.randomUUID();
  const scope = makeScope(tenantId, crypto.randomUUID());
  const other = makeScope(tenantId, crypto.randomUUID());
  yield* Effect.addFinalizer(() =>
    admin
      .delete(symmyJobEffects)
      .where(eq(symmyJobEffects.tenantId, tenantId))
      .pipe(
        Effect.andThen(admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  const fixturePlan = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({ items });
  yield* admin.insert(symmyJobRoutes).values(
    [scope, other].map(({ principalId }) => ({
      active: true,
      fixtureIds: ['internal-parts'],
      fixturePlan,
      mappingVersion: 'mapping-1',
      principalId,
      routeKey: 'productsBatch' as const,
      routeRevision: 'route-1',
      tenantId,
    })),
  );
  const run = <A, E>(use: (store: JobStore) => Effect.Effect<A, E>, caller = scope) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobStoreFactory(executor, caller)),
        Effect.flatMap(use),
      ),
    );
  /** Admits part `index` of a request cut into `of`, or the request as one job when it is not cut. */
  const admit = (requestKey: string, index: number, of: number, caller = scope) => {
    const request = { fixtureId: 'internal-parts', routeKey: 'productsBatch' as const };
    return run(
      (store) =>
        store.admit(
          of === 1
            ? { ...request, idempotencyKey: requestKey }
            : { ...request, idempotencyKey: `u${index}-${of}-${requestKey}`, requestPart: { index, of, requestKey } },
        ),
      caller,
    );
  };
  return { admin, admit, other, run, tenantId };
});

it.effect('answers a request cut into jobs from the job of its first part, and its key names no other request', () =>
  Effect.gen(function* verifyRequestParts() {
    const { admin, admit, other, run, tenantId } = yield* makeFixture([planItem('customer-0'), planItem('customer-1')]);
    const poll = (jobId: string, caller?: OperationalScope) =>
      run((store) => store.poll(jobId), caller).pipe(Effect.map(Option.getOrUndefined));

    const [last, first] = yield* Effect.all([admit('request-a', 2, 3), admit('request-a', 0, 3)], { concurrency: 2 });
    expect(yield* poll(first.jobId)).toEqual({ items: [], jobId: first.jobId, phase: 'admitted' });
    const middle = yield* admit('request-a', 1, 3);
    expect(yield* admit('request-a', 1, 3)).toMatchObject({ inserted: false, jobId: middle.jobId });

    const jobs = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
    expect(new Set(jobs.map(({ requestDigest }) => requestDigest)).size).toBe(1);
    const itemsInOrder = [first, middle, last].flatMap(
      ({ jobId }) => jobs.find((job) => job.jobId === jobId)?.executionPlan?.items.map(({ itemId }) => itemId) ?? [],
    );
    expect(itemsInOrder).toHaveLength(6);
    // An open request answers its phase alone.
    expect(yield* poll(first.jobId)).toEqual({ items: [], jobId: first.jobId, phase: 'admitted' });
    const alone = yield* poll(middle.jobId);
    expect(alone?.items.map(({ itemId }) => itemId)).toEqual(itemsInOrder.slice(2, 4));

    const settle = (jobId: string) =>
      admin
        .update(symmyJobEffects)
        .set({
          outcome: sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', 'accepted_change')`,
          state: 'settled',
        })
        .where(eq(symmyJobEffects.jobId, jobId));
    yield* settle(middle.jobId);
    expect(yield* poll(first.jobId)).toMatchObject({ phase: 'running' });
    expect(yield* poll(middle.jobId)).toMatchObject({ phase: 'completed_all' });

    // The same key of another principal is another request, and neither reads the other's jobs.
    const foreign = yield* admit('request-a', 0, 3, other);
    expect(yield* poll(foreign.jobId, other)).toEqual({ items: [], jobId: foreign.jobId, phase: 'admitted' });
    expect(yield* poll(first.jobId, other)).toBeUndefined();
    expect(yield* poll(first.jobId)).toEqual({ items: [], jobId: first.jobId, phase: 'running' });

    // Finished, it answers the items of every part in request order.
    yield* settle(last.jobId);
    yield* settle(first.jobId);
    const finished = yield* poll(first.jobId);
    expect(finished).toMatchObject({ jobId: first.jobId, phase: 'completed_all' });
    expect(finished?.items.map(({ itemId }) => itemId)).toEqual(itemsInOrder);

    // A key names one request: neither another cut of it nor one job under the bare key is a second one.
    const whole1 = yield* admit('request-b', 0, 1);
    expect(whole1.inserted).toBe(true);
    for (const reused of [admit('request-a', 0, 2), admit('request-a', 0, 1), admit('request-b', 1, 2)]) {
      expect(yield* reused.pipe(Effect.flip)).toMatchObject({ code: 'idempotency_conflict' });
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);

it.effect('admits one job of any size: past 500 items, 32 effects of an item and one insert statement', () =>
  Effect.gen(function* verifyLargePlan() {
    const items = [
      planItem('product-0', 8300),
      ...Array.from({ length: 600 }, (_, index) => planItem(`product-${index + 1}`)),
    ];
    const { admin, admit, run } = yield* makeFixture(items);
    const admitted = yield* admit('large-request', 0, 1);
    expect(yield* admin.$count(symmyJobEffects, eq(symmyJobEffects.jobId, admitted.jobId))).toBe(8900);
    const answer = Option.getOrThrow(yield* run((store) => store.poll(admitted.jobId)));
    expect(answer.items).toHaveLength(601);
    expect(answer.items[0]?.effects).toHaveLength(8300);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer))),
);
