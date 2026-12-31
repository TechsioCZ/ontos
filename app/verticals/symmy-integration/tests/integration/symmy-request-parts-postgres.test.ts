import { SymmyCopyRecoveryResponseSchema } from '../../shared/apis/symmy-copy-recovery.ts';
import type { SymmyCopyRecoveryRequest } from '../../shared/apis/symmy-copy-recovery.ts';
import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, inArray, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Duration, Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmySyncAdmissions,
} from '../../src/db/schema.ts';
import type { SymmyJobCursor } from '../../shared/apis/symmy-job-status.ts';
import {
  SYMMY_REQUEST_PAGE_PARTS,
  symmyJobExecutionStore,
  symmyRequestPhase,
} from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobCursorRefused } from '../../src/persistence/symmy-job-cursor-refused.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
        Effect.andThen(admin.delete(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId))),
        Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
        Effect.orDie,
      ),
  );
  const fixturePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({ items });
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
            : {
                ...request,
                idempotencyKey: `u${index}-${of}-${requestKey}`,
                requestPart: { bodyDigest: 'b'.repeat(64), index, of, requestKey },
              },
        ),
      caller,
    );
  };
  const staffFacts = (jobId: string) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobExecutionStore(executor).readStaffFacts(jobId)),
        Effect.map(Option.getOrThrow),
      ),
    );
  return { admin, admit, other, run, scope, staffFacts, tenantId };
});

const outcomeSql = (status: string) =>
  sql`jsonb_build_object('effectId', effect_id, 'owner', 'integration.symmy', 'status', ${status}::text)`;

const verifyPagesScenario = Effect.gen(function* verifyPages() {
  const { admin, admit, other, run, tenantId } = yield* makeFixture([planItem('customer-0'), planItem('customer-1')]);
  const count = 2 * SYMMY_REQUEST_PAGE_PARTS + 3;
  const admitAll = (requestKey: string, caller?: OperationalScope) =>
    Effect.forEach(Array.from({ length: count }).keys(), (index) => admit(requestKey, index, count, caller), {
      concurrency: 1,
    }).pipe(Effect.map((parts) => parts.map(({ jobId }) => jobId)));
  const own = yield* admitAll('request-pages');
  const [second = ''] = yield* admitAll('request-other');
  const [foreign = ''] = yield* admitAll('request-pages', other);
  const [handle = ''] = own;
  const poll = (jobId: string, cursor?: SymmyJobCursor, caller?: OperationalScope) =>
    run((store) => store.poll(jobId, cursor), caller).pipe(Effect.map(Option.getOrUndefined));
  yield* admin
    .update(symmyJobEffects)
    .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
    .where(eq(symmyJobEffects.tenantId, tenantId));

  const jobs = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
  const inOrder = own.flatMap(
    (jobId) => jobs.find((job) => job.jobId === jobId)?.executionPlan?.items.map(({ itemId }) => itemId) ?? [],
  );
  const pages = [yield* poll(handle)];
  for (let cursor = pages[0]?.nextCursor; cursor !== undefined; cursor = pages.at(-1)?.nextCursor) {
    pages.push(yield* poll(handle, cursor));
  }
  expect(pages.map((page) => page?.items.length)).toEqual([32, 32, 6]);
  expect(new Set(pages.map((page) => page?.phase))).toEqual(new Set(['completed_all']));
  expect(pages.flatMap((page) => page?.items.map(({ itemId }) => itemId) ?? [])).toEqual(inOrder);

  const cursor = pages[0]?.nextCursor;
  expect(cursor).toBeDefined();
  for (const refused of [poll(second, cursor), poll(foreign, cursor, other), poll(own[1] ?? '', cursor)]) {
    expect(yield* refused.pipe(Effect.flip)).toBeInstanceOf(SymmyJobCursorRefused);
  }
  expect(yield* poll(handle, cursor, other)).toBeUndefined();
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'recovers recent settlements of old imports and open products only in the trusted company and principal',
    () =>
      Effect.gen(function* verifyRecovery() {
        const items = Array.from({ length: 203 }, (_, index) => {
          const item = planItem(`product-${index}`);
          return { ...item, source: { ...item.source, sourceRecordId: `product:erpId:P-${index}` } };
        });
        const { admin, admit, other, run, scope, tenantId } = yield* makeFixture(items);
        const { jobId } = yield* admit('interrupted', 0, 1);
        const legalEntityId = crypto.randomUUID();
        const caller = { ...scope, legalEntityId };
        yield* admin
          .update(symmyImportJobs)
          .set({ admittedAt: sql`now()-interval '6 hours'`, legalEntityId })
          .where(eq(symmyImportJobs.jobId, jobId));
        // An application already running at migration time updates state and outcome alone.
        const settled = yield* admin
          .update(symmyJobEffects)
          .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
          .where(eq(symmyJobEffects.jobId, jobId))
          .returning({ at: symmyJobEffects.settledAt, itemId: symmyJobEffects.itemId });
        expect(settled).toHaveLength(203);
        expect(settled.every(({ at }) => at !== null)).toBe(true);
        const [old, legacy, open] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.String, Schema.String, Schema.String]),
        )(settled.slice(0, 3).map(({ itemId }) => itemId));
        yield* admin
          .update(symmyJobEffects)
          .set({ settledAt: sql`now()-interval '2 hours'` })
          .where(eq(symmyJobEffects.itemId, old));
        yield* admin.update(symmyJobEffects).set({ settledAt: null }).where(eq(symmyJobEffects.itemId, legacy));
        yield* admin
          .update(symmyJobEffects)
          .set({ outcome: null, settledAt: null, state: 'planned' })
          .where(eq(symmyJobEffects.itemId, open));
        const stockRoute = crypto.randomUUID();
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['stock'],
          legalEntityId,
          mappingVersion: 'v1',
          principalId: scope.principalId,
          routeId: stockRoute,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'v1',
          tenantId,
        });
        const stockId = crypto.randomUUID();
        yield* admin.insert(symmySyncAdmissions).values(
          [0, 1].map((age) => ({
            admissionId: age === 0 ? stockId : crypto.randomUUID(),
            admittedAt: sql`now()-${age}::integer * interval '1 hour'`,
            executionPlan: sql`'{"items":[{"effects":[{"intent":{"payload":{"items":[
              {"itemExternalKey":{"externalValue":"stock-1"}}
            ]}}}]}]}'::jsonb`,
            idempotencyDigest: String(age).repeat(64),
            intentDigest: 'a'.repeat(64),
            legalEntityId,
            mappingVersion: 'v1',
            principalId: scope.principalId,
            routeId: stockRoute,
            routeKey: 'inventoryStockBatch' as const,
            routeRevision: 'v1',
            tenantId,
          })),
        );
        const startedAt = Option.getOrThrow(Option.fromNullishOr(settled[0]?.at)).getTime() + 60_000;
        const read = (as: OperationalScope, after?: SymmyCopyRecoveryRequest['after'], since = startedAt) =>
          run((store) => store.recover(after === undefined ? { startedAt: since } : { after, startedAt: since }), as);
        const first = yield* read(caller);
        expect(first).toHaveLength(200);
        const { items: page } = yield* Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)({ items: first });
        const last = Option.getOrThrow(Option.fromUndefinedOr(page.at(-1)));
        const all = [...first, ...(yield* read(caller, last))];
        expect(all).toHaveLength(202);
        expect(all).toContainEqual(
          expect.objectContaining({ codes: ['stock-1'], id: stockId, route: 'inventoryStockBatch' }),
        );
        expect(all.filter((row) => Schema.is(Schema.Struct({ settledAt: Schema.Null }))(row))).toHaveLength(1);
        // The Shell started before any of it: what settled, and the stock that was admitted, after its start and before
        // this read is neither open nor watched by anyone, so the pages name it as well.
        const earlier = startedAt - 10 * 60_000;
        expect([...(yield* read(caller, undefined, earlier)), ...(yield* read(caller, last, earlier))]).toEqual(all);
        for (const foreign of [
          { ...other, legalEntityId },
          { ...caller, legalEntityId: crypto.randomUUID() },
          { ...caller, tenantId: crypto.randomUUID() },
        ]) {
          expect(yield* read(foreign)).toEqual([]);
        }
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'pages through a queue of open jobs in order, past jobs that name no product, with nothing twice or left out',
    () =>
      Effect.gen(function* verifyRecoveryPages() {
        const items = Array.from({ length: 30 }, (_, index) => {
          const item = planItem(index % 2 === 0 ? `product-${index / 2}` : `product-${(index - 1) / 2}-price-0`);
          return { ...item, source: { ...item.source, sourceRecordId: `product:erpId:P-${Math.floor(index / 2)}` } };
        });
        const { admin, admit, run, scope, tenantId } = yield* makeFixture(items);
        const caller = { ...scope, legalEntityId: crypto.randomUUID() };
        const jobIds = yield* Effect.forEach(
          Array.from({ length: 40 }).keys(),
          (index) => admit(`queued-${index}`, 0, 1).pipe(Effect.map(({ jobId }) => jobId)),
          { concurrency: 1 },
        );
        yield* admin
          .update(symmyImportJobs)
          .set({ legalEntityId: caller.legalEntityId })
          .where(eq(symmyImportJobs.tenantId, tenantId));
        const ordered = jobIds.toSorted();
        // More jobs in a row than a page needs, all open and none naming a product, in the middle of the queue.
        const nameless = ordered.slice(10, 26);
        yield* admin
          .update(symmyJobEffects)
          .set({ effect: sql`'{}'::jsonb` })
          .where(inArray(symmyJobEffects.jobId, nameless));
        const named = ordered.filter((jobId) => !nameless.includes(jobId));
        const read = (after?: SymmyCopyRecoveryRequest['after']) =>
          run((store) => store.recover(after === undefined ? { startedAt: 0 } : { after, startedAt: 0 }), caller).pipe(
            Effect.flatMap((rows) => Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)({ items: rows })),
            Effect.map((page) => page.items),
          );
        const pages = [yield* read()];
        while (pages.at(-1)?.length === 200) {
          pages.push(yield* read(pages.at(-1)?.at(-1)));
        }
        // 24 jobs of 15 products: a full page although the queue holds nameless jobs in between, then the rest.
        expect(pages.map((page) => page.length)).toEqual([200, 160]);
        expect(pages.flat().map(({ id, index }) => `${id}:${index}`)).toEqual(
          named.flatMap((jobId) => Array.from({ length: 15 }, (_, index) => `${jobId}:${index}`)),
        );
        expect(pages.flat().every(({ codes, settledAt }) => codes.length === 1 && Option.isNone(settledAt))).toBe(true);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'reads a page of a queue of 1,000 open jobs in a fraction of the 10 seconds the Shell waits for it',
    () =>
      Effect.gen(function* verifyBusyQueue() {
        // 22 products of four items each, as the jobs of the partner are: 88,000 open effects in all.
        const items = Array.from({ length: 88 }, (_, index) => {
          const product = Math.floor(index / 4);
          const item = planItem(index % 4 === 0 ? `product-${product}` : `product-${product}-part-${index % 4}`);
          return { ...item, source: { ...item.source, sourceRecordId: `product:erpId:P-${product}` } };
        });
        const { admin, admit, run, scope } = yield* makeFixture(items);
        const { jobId } = yield* admit('queued', 0, 1);
        const caller = { ...scope, legalEntityId: crypto.randomUUID() };
        yield* admin
          .update(symmyImportJobs)
          .set({ legalEntityId: caller.legalEntityId })
          .where(eq(symmyImportJobs.jobId, jobId));
        // Copies of the admitted job. Its plan and rows were checked when it was admitted; only their number matters.
        // An effect names its own id in its document too, as the table requires.
        yield* admin.transaction((transaction) =>
          Effect.gen(function* fillQueue() {
            yield* transaction.execute(sql`set local session_replication_role = replica`);
            yield* transaction.execute(sql`with copies as (
                insert into symmy_integration.import_jobs
                select copy.* from symmy_integration.import_jobs j cross join generate_series(2, 1000) n
                cross join lateral jsonb_populate_record(j, jsonb_build_object('job_id', gen_random_uuid(),
                  'idempotency_digest', md5(n::text) || md5('x' || n::text))) copy
                where j.job_id = ${jobId} returning job_id)
              insert into symmy_integration.job_effects
              select copy.* from copies cross join symmy_integration.job_effects e
              cross join lateral (select md5(copies.job_id::text || e.effect_id::text)::uuid as effect_id) fresh
              cross join lateral jsonb_populate_record(e, jsonb_build_object('job_id', copies.job_id,
                'effect_id', fresh.effect_id,
                'effect', jsonb_set(e.effect, '{ref,effectId}', to_jsonb(fresh.effect_id::text)))) copy
              where e.job_id = ${jobId}`);
          }),
        );
        yield* admin.execute(sql`analyze symmy_integration.import_jobs, symmy_integration.job_effects`);
        const readTimed = (after?: SymmyCopyRecoveryRequest['after']) =>
          run((store) => store.recover(after === undefined ? { startedAt: 0 } : { after, startedAt: 0 }), caller).pipe(
            Effect.timed,
            TestClock.withLive,
          );
        const [firstMs, first] = yield* readTimed();
        const middle = { id: '80000000-0000-4000-8000-000000000000', index: 0, route: 'productsBatch' as const };
        const [middleMs, later] = yield* readTimed(middle);
        expect([first.length, later.length]).toEqual([200, 200]);
        const { items: laterItems } = yield* Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)({
          items: later,
        });
        expect(laterItems.every(({ id }) => id >= middle.id)).toBe(true);
        yield* Effect.logInfo('Recovery pages of 1,000 open jobs', { firstMs, middleMs });
        expect(Duration.toMillis(firstMs)).toBeLessThan(2000);
        expect(Duration.toMillis(middleMs)).toBeLessThan(2000);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    // Filling and analysing 88,000 effects takes longer than Rstest's 5 s default; each page keeps its own 2 s limit.
    { timeout: 120_000 },
  );

  suite.effect(
    'answers a request cut into jobs from the job of its first part, and its key names no other request',
    () =>
      Effect.gen(function* verifyRequestParts() {
        const { admin, admit, other, run, tenantId } = yield* makeFixture([
          planItem('customer-0'),
          planItem('customer-1'),
        ]);
        const poll = (jobId: string, caller?: OperationalScope) =>
          run((store) => store.poll(jobId), caller).pipe(Effect.map(Option.getOrUndefined));

        const [last, first] = yield* Effect.all([admit('request-a', 2, 3), admit('request-a', 0, 3)], {
          concurrency: 2,
        });
        expect(yield* poll(first.jobId)).toEqual({ items: [], jobId: first.jobId, phase: 'admitted' });
        const middle = yield* admit('request-a', 1, 3);
        expect(yield* admit('request-a', 1, 3)).toMatchObject({ inserted: false, jobId: middle.jobId });

        const jobs = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
        expect(new Set(jobs.map(({ requestDigest }) => requestDigest)).size).toBe(1);
        const itemsInOrder = [first, middle, last].flatMap(
          ({ jobId }) =>
            jobs.find((job) => job.jobId === jobId)?.executionPlan?.items.map(({ itemId }) => itemId) ?? [],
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
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('reads a finished request page by page, each item once and in order, for its own caller only', () =>
    verifyPagesScenario.pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  );

  suite.effect('answers the eight parts of 150 products in one page, in order', () =>
    Effect.gen(function* verifyEightParts() {
      const { admin, admit, run, tenantId } = yield* makeFixture([planItem('product-0'), planItem('product-1')]);
      const parts = yield* Effect.forEach(
        Array.from({ length: 8 }).keys(),
        (index) => admit('request-eight', index, 8).pipe(Effect.map(({ jobId }) => jobId)),
        { concurrency: 1 },
      );
      const poll = (jobId: string) => run((store) => store.poll(jobId)).pipe(Effect.map(Option.getOrThrow));
      expect(yield* poll(parts[0] ?? '')).toMatchObject({ items: [], phase: 'admitted' });
      yield* admin
        .update(symmyJobEffects)
        .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
        .where(eq(symmyJobEffects.tenantId, tenantId));
      const whole = yield* poll(parts[0] ?? '');
      expect(whole).toMatchObject({ jobId: parts[0], phase: 'completed_all' });
      expect(whole).not.toHaveProperty('nextCursor');
      const alone = yield* Effect.forEach(parts.slice(1), poll, { concurrency: 1 });
      expect(whole.items).toHaveLength(16);
      expect(whole.items.slice(2).map(({ itemId }) => itemId)).toEqual(
        alone.flatMap(({ items }) => items.map(({ itemId }) => itemId)),
      );
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('finds the status of a request above one page as its parts projected one by one have it', () =>
    Effect.gen(function* verifyStatus() {
      const { admin, admit, run, staffFacts, tenantId } = yield* makeFixture([planItem('customer-0', 2)]);
      const count = SYMMY_REQUEST_PAGE_PARTS + 1;
      const parts = yield* Effect.forEach(
        Array.from({ length: count }).keys(),
        (index) => admit('request-status', index, count).pipe(Effect.map(({ jobId }) => jobId)),
        { concurrency: 1 },
      );
      const [handle = ''] = parts;
      const last = parts.at(-1) ?? '';
      const poll = (jobId: string) => run((store) => store.poll(jobId)).pipe(Effect.map(Option.getOrThrow));
      const ofTenant = eq(symmyJobEffects.tenantId, tenantId);
      const ofLast = eq(symmyJobEffects.jobId, last);
      const firstOfLast = sql`${ofLast} and effect_key = 'write-0'`;
      const settled = (status: string) => ({
        claimToken: null,
        leaseUntil: null,
        outcome: outcomeSql(status),
        state: 'settled' as const,
      });
      const accepted = admin.update(symmyJobEffects).set(settled('accepted_no_change')).where(ofTenant);
      const cases = [
        ['completed_all', accepted],
        ['completed_partial', admin.update(symmyJobEffects).set(settled('unavailable')).where(ofLast)],
        ['completed_partial', admin.update(symmyJobEffects).set(settled('denied')).where(firstOfLast)],
        ['completed_none', admin.update(symmyJobEffects).set(settled('denied')).where(ofTenant)],
        [
          'blocked',
          admin
            .update(symmyJobEffects)
            .set({ outcome: outcomeSql('denied'), state: 'blocked' })
            .where(firstOfLast),
        ],
        [
          'indeterminate',
          admin.update(symmyJobEffects).set({ outcome: null, state: 'indeterminate' }).where(firstOfLast),
        ],
        [
          'indeterminate',
          admin
            .update(symmyJobEffects)
            .set({
              claimToken: crypto.randomUUID(),
              leaseUntil: sql`clock_timestamp() - interval '1 minute'`,
              outcome: null,
              state: 'attempting',
            })
            .where(firstOfLast),
        ],
        [
          'running',
          admin
            .update(symmyJobEffects)
            .set({ outcome: outcomeSql('unavailable'), state: 'indeterminate' })
            .where(firstOfLast),
        ],
        [
          'completed_partial',
          admin
            .update(symmyImportJobs)
            .set({
              executionPlan: sql`jsonb_set(execution_plan, '{items,0,unsupportedBranches}', jsonb_build_array(jsonb_build_object(
              'branchId', gen_random_uuid(), 'branchKey', 'media', 'kind', 'MediaHint')))`,
            })
            .where(eq(symmyImportJobs.jobId, last)),
        ],
      ] as const;
      for (const [expected, change] of cases) {
        yield* accepted;
        yield* change;
        // Every part but the handle, which answers for the whole request, is projected from its own effects.
        const alone = yield* Effect.forEach(parts.slice(1), poll, { concurrency: 1 });
        expect(
          symmyRequestPhase(
            alone.map(({ phase }) => phase),
            count - 1,
          ),
          expected,
        ).toBe(expected);
        expect((yield* poll(handle)).phase, expected).toBe(expected);
        // Staff see the phase the partner polls, and the version grows with the versions of the effects.
        const [versions] = yield* admin
          .select({ sum: sql<number>`sum(version)::integer` })
          .from(symmyJobEffects)
          .where(ofLast);
        expect(yield* staffFacts(last), expected).toMatchObject({
          status: (yield* poll(last)).phase,
          version: (versions?.sum ?? 0) + 1,
        });
      }
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('admits one job of any size: past 500 items, 32 effects of an item and one insert statement', () =>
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
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );
});
