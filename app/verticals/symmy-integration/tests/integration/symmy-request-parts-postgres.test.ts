import { SymmyCopyRecoveryResponseSchema } from '../../shared/apis/symmy-copy-recovery.ts';
import { SymmyShopCopyIdSchema } from '../../shared/actions/record-symmy-copies.ts';
import type { RecordSymmyCopiesPayload, SymmySentCopy } from '../../shared/actions/record-symmy-copies.ts';
import { ProductUuidSchema } from '@app/catalog/domain/product';
import { TrustedPrincipalContextSchema, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { OutboxPayloadSchema } from '@app/pricing/outbox/commerce-pricing-base-prices-changed-v1';
import { SymmyEffectIdSchema } from '@app/shared-contracts/symmy';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, desc, eq, gt, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Clock, DateTime, Duration, Effect, Fiber, FileSystem, Option, Redacted, Schedule, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyShopCopies,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
  symmyVariantCompanyTerms,
  symmyVariantSalesTerms,
} from '../../src/db/schema.ts';
import type { SymmyJobCursor } from '../../shared/apis/symmy-job-status.ts';
import {
  SYMMY_REQUEST_PAGE_PARTS,
  symmyJobExecutionStore,
  symmyRequestPhase,
} from '../../src/persistence/symmy-job-execution-store.ts';
import { recordSymmyPriceChange } from '../../src/persistence/symmy-price-changes.ts';
import { SymmyJobCursorRefused } from '../../src/persistence/symmy-job-cursor-refused.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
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

/** Product `index` of an import, of two steps. */
const productItem = (index: number) => {
  const item = planItem(`product-${index}`, 2);
  return { ...item, source: { ...item.source, sourceRecordId: `product:erpId:P-${index}` } };
};
type Due = (typeof SymmyCopyRecoveryResponseSchema.Type)['due'];
/** What is due but the copy of every product. */
const productsDue = ({ due }: typeof SymmyCopyRecoveryResponseSchema.Type): Due =>
  due.filter(({ kind }) => kind !== 'EVERY_PRODUCT');
const changedFrom = (due: Due, code: string) =>
  due.filter(({ codes, kind }) => kind === 'CHANGED' && codes[0]?.startsWith(code) === true).length;

const runStore = <A, E>(
  database: Effect.Success<ReturnType<typeof openDatabase>>,
  caller: OperationalScope,
  use: (store: JobStore) => Effect.Effect<A, E>,
) =>
  database.transaction((transaction) =>
    installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => symmyJobStoreFactory(executor, caller)),
      Effect.flatMap(use),
    ),
  );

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
  const run = <A, E>(use: (store: JobStore) => Effect.Effect<A, E>, caller = scope) => runStore(runtime, caller, use);
  /** The same in a session of its own: a client has one connection, so what shares it takes turns and never meets. */
  const openRun = openDatabase(connections.runtime.connectionString).pipe(
    Effect.map(
      (database) =>
        <A, E>(use: (store: JobStore) => Effect.Effect<A, E>, caller = scope) =>
          runStore(database, caller, use),
    ),
  );
  /** Hands a message of Pricing to the company of the caller; how many records it left. */
  const announce = Effect.fn('RequestPartsFixture.announce')(function* announce(
    change: typeof OutboxPayloadSchema.Encoded,
    caller: OperationalScope,
  ) {
    const decoded = yield* Schema.decodeEffect(OutboxPayloadSchema)(change);
    const [answer] = yield* runtime.transaction((transaction) =>
      installOperationalScope(transaction, caller, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((invoker) => recordSymmyPriceChange(invoker, decoded)),
      ),
    );
    return answer?.recorded;
  });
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
  /** What a worker does with the steps of a job, as the runtime role. */
  const execute = <A, E>(use: (store: ReturnType<typeof symmyJobExecutionStore>) => Effect.Effect<A, E>) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => use(symmyJobExecutionStore(executor))),
      ),
    );
  /** One claim of several steps for one call of their owner. */
  const claimTogether = (jobId: string, effectIds: readonly string[], token: string) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.andThen(
          transaction.execute(sql`select * from symmy_integration.claim_symmy_owner_call(${tenantId}::uuid,
            ${jobId}::uuid, string_to_array(${effectIds.join(',')}, ',')::uuid[], ${token}::uuid, 2)`),
        ),
        Effect.asVoid,
      ),
    );
  return { admin, admit, announce, claimTogether, execute, openRun, other, run, scope, staffFacts, tenantId };
});

/**
 * Beside its first company the integration imports products into a second one, by a route it has twice, and no longer
 * into a third; another integration imports into a fourth, and the same one in another tenant.
 */
const addProductRoutes = Effect.fn('RequestPartsFixture.addProductRoutes')(function* addProductRoutes(
  admin: Effect.Success<ReturnType<typeof makeFixture>>['admin'],
  { principalId, tenantId }: OperationalScope,
  secondCompany: string,
) {
  const foreignTenant = crypto.randomUUID();
  const route = {
    active: true,
    fixtureIds: ['internal-parts'],
    legalEntityId: secondCompany,
    mappingVersion: 'v1',
    principalId,
    routeKey: 'productsBatch' as const,
    routeRevision: 'v1',
    tenantId,
  };
  yield* Effect.addFinalizer(() =>
    admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, foreignTenant)).pipe(Effect.orDie),
  );
  yield* admin
    .insert(symmyJobRoutes)
    .values([
      route,
      { ...route, active: false },
      { ...route, active: false, legalEntityId: crypto.randomUUID() },
      { ...route, legalEntityId: crypto.randomUUID(), principalId: crypto.randomUUID() },
      { ...route, legalEntityId: crypto.randomUUID(), tenantId: foreignTenant },
    ]);
});

/** The statement of a migration that brings over what was there before it, by its comment. */
const backfillOf = Effect.fn('RequestPartsFixture.backfillOf')(function* backfillOf(name: string, comment: string) {
  const files = yield* FileSystem.FileSystem;
  const migration = yield* files.readFileString(
    new URL(`../../drizzle/${name}/migration.sql`, import.meta.url).pathname,
  );
  const statement = migration.split('--> statement-breakpoint').find((each) => each.includes(comment)) ?? '';
  expect(statement).not.toBe('');
  return statement;
});

/** Records what a run left that read the owners just before, by the database's clock as every run. */
const recordNow = (store: JobStore, copies: RecordSymmyCopiesPayload['copies']) =>
  store.recover().pipe(Effect.flatMap(({ readAt }) => store.recordCopies({ copies, readAt })));
/** Products in a known order. */
const productOf = (index: number) =>
  ProductUuidSchema.make(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
type Database = Effect.Success<ReturnType<typeof openDatabase>>;
/**
 * Waits until so many sessions wait for the one that asks. It asks inside its own transaction, so it reads the locks:
 * `pg_stat_activity` stays as that transaction first saw it and would never show a session opened later.
 */
const blockedSessions = (holder: Pick<Database, 'execute'>, count: number) =>
  holder
    .execute<{ readonly waiting: number }>(
      sql`select count(distinct pid)::integer as waiting from pg_locks
        where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
      'objects',
    )
    .pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: ([row]) => row?.waiting === count }),
      Effect.timeout('30 seconds'),
      TestClock.withLive,
    );
const copiedOf = (due: Due): RecordSymmyCopiesPayload['copies'] =>
  due.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' }));
const onlySent = ([write]: readonly SymmySentCopy[]) => {
  assert.isDefined(write);
  return write;
};
/** The records of a run about to send the products, each saying something of its own. */
const writesOf = (
  products: readonly (typeof ProductUuidSchema.Type)[],
  id: string,
): RecordSymmyCopiesPayload['copies'] =>
  products.map((catalogProductId, index) => ({
    attempt: { digest: String(index).repeat(64), id: `${id}-${String(index)}`, observedAt: {} },
    catalogProductId,
    codes: [],
    copyIds: [],
    outcome: 'SENT',
  }));
/** The request each product is sent as. */
const sentAs = (sent: readonly SymmySentCopy[]) =>
  new Map(sent.map((write) => [write.catalogProductId, write.attempt.id] as const));
const termsIn = <Terms>(entries: readonly { readonly salesTerms: Terms }[]) =>
  entries.map(({ salesTerms }) => salesTerms);
const asksForAll = ({ due }: typeof SymmyCopyRecoveryResponseSchema.Encoded) =>
  due.filter(({ kind }) => kind === 'EVERY_PRODUCT');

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
    'records what an import changed with the change, and keeps it until a copy that read it reached the shop',
    () =>
      Effect.gen(function* verifyShopCopies() {
        const { admin, admit, announce, other, run, scope, tenantId } = yield* makeFixture(
          Array.from({ length: 103 }, (_, index) => {
            const item = planItem(`product-${index}`);
            return { ...item, source: { ...item.source, sourceRecordId: `product:erpId:P-${index}` } };
          }),
        );
        const legalEntityId = crypto.randomUUID();
        const caller = { ...scope, legalEntityId };
        const { jobId } = yield* admit('changed', 0, 1);
        yield* admin.update(symmyImportJobs).set({ legalEntityId }).where(eq(symmyImportJobs.jobId, jobId));
        const settle = admin
          .update(symmyJobEffects)
          .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
          .where(eq(symmyJobEffects.jobId, jobId));
        const read = (as: OperationalScope = caller) =>
          run((store) => store.recover(), as).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
          );
        const record = (...copies: RecordSymmyCopiesPayload['copies']) =>
          run((store) => recordNow(store, copies), caller);
        const rows = admin
          .select()
          .from(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), ne(symmyShopCopies.state, 'answered')));

        // A company without a record of a copy of every product never had one: its lack makes one due, whoever asks.
        const every = { catalogProductId: null, codes: [], copyIds: [], kind: 'EVERY_PRODUCT' };
        expect((yield* read()).due).toEqual([every]);
        yield* record({ codes: [], copyIds: [], outcome: 'LISTED' });
        yield* record({ codes: [], copyIds: [], outcome: 'LISTED' });
        expect((yield* read()).due).toEqual([]);
        const [standing] = yield* rows;
        expect(yield* rows).toHaveLength(1);
        // The next one is due a day later by the record, not by the time any process started.
        const day = (standing?.retryAt.getTime() ?? 0) - (standing?.createdAt.getTime() ?? 0);
        expect(Math.abs(day - 86_400_000)).toBeLessThan(60_000);
        yield* settle;
        expect(yield* rows).toHaveLength(104);
        const { due } = yield* read();
        expect(due).toHaveLength(100);
        expect(due.every(({ codes, copyIds }) => codes.length === 1 && copyIds.length === 1)).toBe(true);
        for (const foreign of [
          { ...caller, legalEntityId: crypto.randomUUID() },
          { ...other, legalEntityId },
        ]) {
          expect((yield* read(foreign)).due).toEqual([every]);
        }

        // The same products change again while the first copy runs: each step keeps its one record, under a new id, so
        // that copy settles none of them.
        yield* admin
          .update(symmyJobEffects)
          .set({ outcome: null, state: 'planned' })
          .where(eq(symmyJobEffects.jobId, jobId));
        yield* settle;
        yield* record(...due.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' as const })));
        expect(yield* rows).toHaveLength(104);
        yield* admin.delete(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
        yield* record({ codes: [], copyIds: [], outcome: 'LISTED' });

        // A failed product is due again after its pause, one record however often it fails, and is never dropped.
        yield* record({ codes: ['P-0'], copyIds: [], outcome: 'FAILED', variants: 2 });
        yield* record({ codes: ['P-0', 'P-0-V'], copyIds: [], outcome: 'FAILED', variants: 2 });
        yield* record({ codes: ['P-1'], copyIds: [], outcome: 'DIFFERS', reason: 'NO_PRICE', variants: 1 });
        yield* record(
          { codes: ['P-0'], copyIds: [], outcome: 'DUE', variants: 2 },
          { codes: ['P-2'], copyIds: [], outcome: 'DUE', variants: 3 },
        );
        const failed = yield* read();
        expect(failed.prices).toMatchObject({ differing: 1, due: 0, failed: 2, unchecked: 3, unpriced: 1 });
        expect(failed.due).toMatchObject([{ codes: ['P-2'], kind: 'UNCHANGED' }]);
        yield* admin
          .update(symmyShopCopies)
          .set({ retryAt: sql`now() - interval '1 second'` })
          .where(and(eq(symmyShopCopies.tenantId, tenantId), isNotNull(symmyShopCopies.codes)));
        const again = yield* read();
        expect(again.due).toMatchObject([
          { codes: ['P-0', 'P-0-V'], kind: 'CHANGED' },
          { codes: ['P-2'], kind: 'UNCHANGED' },
        ]);
        const differingId = ProductUuidSchema.make(crypto.randomUUID());
        const named = { catalogProductId: differingId, codes: ['P-1'], copyIds: [] };
        const attempt = { digest: 'c'.repeat(64), id: 'request-1', observedAt: {} };
        const send = record({ ...named, attempt, codes: [], outcome: 'SENT' }).pipe(
          Effect.map(onlySent),
          Effect.map(({ sentId }) => [sentId] as const),
        );
        // Every reason counts for itself. A refusal recorded after a write was made is newer than its answer: it stays.
        const earlier = yield* send;
        yield* record({
          ...named,
          differences: [
            { reason: 'NO_PRICE', variants: 1 },
            { reason: 'PRICE_PRECISION', variants: 2 },
          ],
          outcome: 'DIFFERS',
        });
        yield* record({ ...named, endsWrite: true, outcome: 'COPIED', sentIds: earlier });
        expect((yield* read()).prices).toMatchObject({ imprecise: 2, unpriced: 1 });
        const afterwards = yield* send;
        yield* record(
          { ...named, endsWrite: true, outcome: 'COPIED', sentIds: afterwards },
          ...again.due.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' as const })),
        );
        expect((yield* read()).prices).toMatchObject({ differing: 0, due: 0, failed: 0, oldestDueSeconds: 0 });

        // What Pricing announces is due for its own company alone, a scheduled price from its start on.
        const productId = crypto.randomUUID();
        const later = '2100-01-01T00:00:00.000Z';
        const change = {
          _tag: 'PRODUCT',
          currentAt: ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', later],
          prices: 1,
          productRef: {
            moduleId: 'commerce.catalog',
            resourceId: productId,
            resourceType: 'commerce.catalog.product',
            tenantId,
          },
          sellingLegalEntityId: legalEntityId,
          tenantId,
        } as const;
        // A company without an active products route copies nothing into the shop.
        expect(yield* announce(change, caller)).toBe(0);
        yield* admin
          .update(symmyJobRoutes)
          .set({ legalEntityId })
          .where(eq(symmyJobRoutes.principalId, scope.principalId));
        expect(yield* announce(change, caller)).toBe(2);
        expect(yield* announce(change, { ...caller, legalEntityId: crypto.randomUUID() })).toBe(0);
        // The next change a copy read of Pricing is recorded once, also when it was announced already.
        const announced = { at: DateTime.makeUnsafe(later), catalogProductId: productId };
        const scheduled = { at: DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'), catalogProductId: productId };
        for (const nextPriceChange of [announced, scheduled, scheduled]) {
          yield* record({ codes: [], copyIds: [], nextPriceChange, outcome: 'COPIED' });
        }
        const instants = yield* admin
          .select({ retryAt: symmyShopCopies.retryAt })
          .from(symmyShopCopies)
          .where(
            and(
              eq(symmyShopCopies.catalogProductId, productId),
              gt(symmyShopCopies.retryAt, sql`now() + interval '1 day'`),
            ),
          );
        expect(instants.map(({ retryAt }) => retryAt.toISOString()).toSorted()).toEqual([
          '2099-01-01T00:00:00.000Z',
          later,
        ]);
        yield* admin
          .delete(symmyShopCopies)
          .where(
            and(
              eq(symmyShopCopies.catalogProductId, productId),
              eq(symmyShopCopies.retryAt, sql`'2099-01-01T00:00:00Z'::timestamptz`),
            ),
          );
        expect((yield* read()).due).toEqual([]);
        yield* admin
          .update(symmyShopCopies)
          .set({ retryAt: sql`now() - interval '1 second'` })
          .where(
            and(
              eq(symmyShopCopies.catalogProductId, productId),
              lt(symmyShopCopies.retryAt, sql`${later}::timestamptz`),
            ),
          );
        const priced = yield* read();
        expect(priced.prices).toMatchObject({ due: 1, unchecked: 0 });
        expect(priced.due).toMatchObject([{ catalogProductId: productId, codes: [], kind: 'CHANGED' }]);
        yield* record(...priced.due.map(({ copyIds }) => ({ codes: [], copyIds, outcome: 'COPIED' as const })));
        // The scheduled start and the next copy of every product wait on.
        expect(yield* rows).toHaveLength(2);

        // A change of the supported currencies concerns every product.
        expect(
          yield* announce({ _tag: 'EVERY_PRODUCT', currentAt: ['2026-01-01T00:00:00.000Z'], tenantId }, caller),
        ).toBe(1);
        yield* admin
          .update(symmyShopCopies)
          .set({ retryAt: sql`now() - interval '1 second'` })
          .where(and(eq(symmyShopCopies.tenantId, tenantId), lt(symmyShopCopies.retryAt, sql`${later}::timestamptz`)));
        const all = yield* read();
        expect(all.due).toMatchObject([{ copyIds: [expect.any(String), expect.any(String)], kind: 'EVERY_PRODUCT' }]);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('puts off a product its import still works on, while the others of the job are copied', () =>
    Effect.gen(function* verifyUnfinished() {
      const { admin, admit, run, scope, tenantId } = yield* makeFixture([0, 1, 2].map(productItem));
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      const { jobId } = yield* admit('unfinished', 0, 1);
      yield* admin
        .update(symmyImportJobs)
        .set({ legalEntityId: caller.legalEntityId })
        .where(eq(symmyImportJobs.jobId, jobId));
      const [job] = yield* admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.jobId, jobId));
      const [open = '', done = '', blocked = ''] = job?.executionPlan?.items.map(({ itemId }) => itemId) ?? [];
      const step = (itemId: string, index: number) =>
        and(
          eq(symmyJobEffects.jobId, jobId),
          eq(symmyJobEffects.itemId, itemId),
          eq(symmyJobEffects.effectKey, `write-${index}`),
        );
      const settle = (itemId: string, index: number) =>
        admin
          .update(symmyJobEffects)
          .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
          .where(step(itemId, index));
      const read = run((store) => store.recover(), caller).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
        Effect.map(({ due }) => due.filter(({ kind }) => kind !== 'EVERY_PRODUCT')),
      );
      const record = (...copies: RecordSymmyCopiesPayload['copies']) =>
        run((store) => recordNow(store, copies), caller);
      const rows = admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));

      yield* settle(open, 0);
      yield* settle(done, 0);
      yield* settle(done, 1);
      yield* settle(blocked, 0);
      yield* admin
        .update(symmyJobEffects)
        .set({ outcome: outcomeSql('denied'), state: 'blocked' })
        .where(step(blocked, 1));
      const [unfinished, ...finished] = yield* read;
      expect(unfinished).toMatchObject({ codes: [], copyIds: [expect.any(String)], kind: 'UNFINISHED' });
      expect(finished.flatMap(({ codes }) => codes).toSorted()).toEqual(['P-1', 'P-2']);

      // Its last step settles between the read and the record: the product is due at once, with every record of it.
      const putOff = { codes: [], copyIds: unfinished?.copyIds ?? [], outcome: 'UNFINISHED' as const };
      yield* record(putOff, ...finished.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' as const })));
      expect(yield* read).toEqual([]);
      yield* settle(open, 1);
      yield* record(putOff);
      const last = yield* read;
      expect(last).toMatchObject([{ codes: ['P-0'], kind: 'CHANGED' }]);
      expect(last[0]?.copyIds).toHaveLength(2);
      yield* record(...last.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' as const })));
      expect(yield* rows).toEqual([]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'answers what 1,000 open jobs just finished and a long backlog in the first read, and comes to the end of both',
    () =>
      Effect.gen(function* verifyBusyImport() {
        const { admin, admit, run, scope, tenantId } = yield* makeFixture([productItem(0), productItem(1)]);
        const { jobId } = yield* admit('busy', 0, 1);
        const caller = { ...scope, legalEntityId: crypto.randomUUID() };
        yield* admin
          .update(symmyImportJobs)
          .set({ legalEntityId: caller.legalEntityId })
          .where(eq(symmyImportJobs.jobId, jobId));
        // Copies of the admitted job, each with the first step of both products settled and recorded an hour ago.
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
            yield* transaction.execute(sql`update symmy_integration.job_effects
              set state = 'settled', outcome = ${outcomeSql('accepted_change')}
              where tenant_id = ${tenantId} and effect_key = 'write-0'`);
            yield* transaction.execute(sql`insert into symmy_integration.shop_copies
                (tenant_id, legal_entity_id, principal_id, job_id, item_id, effect_id, created_at, retry_at)
              select tenant_id, ${caller.legalEntityId}::uuid, ${caller.principalId}::uuid, job_id, item_id, effect_id, now() - interval '1 hour',
                now() - interval '1 hour'
              from symmy_integration.job_effects where tenant_id = ${tenantId} and effect_key = 'write-0'`);
            // A backlog older than the import, and products that are only to be checked.
            yield* transaction.execute(sql`insert into symmy_integration.shop_copies
                (tenant_id, legal_entity_id, principal_id, codes, check_only, created_at, retry_at)
              select ${tenantId}::uuid, ${caller.legalEntityId}::uuid, ${caller.principalId}::uuid, array['OLD-' || n], n > 600, now() - interval '2 hours',
                now() - interval '2 hours'
              from generate_series(1, 700) n`);
          }),
        );
        const jobs = yield* admin
          .select({ jobId: symmyImportJobs.jobId })
          .from(symmyImportJobs)
          .where(eq(symmyImportJobs.tenantId, tenantId))
          .orderBy(symmyImportJobs.jobId);
        const finished = jobs.slice(500, 503).map((job) => job.jobId);
        yield* admin
          .update(symmyJobEffects)
          .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
          .where(and(inArray(symmyJobEffects.jobId, finished), eq(symmyJobEffects.effectKey, 'write-1')));
        yield* admin.execute(
          sql`analyze symmy_integration.import_jobs, symmy_integration.job_effects, symmy_integration.shop_copies`,
        );

        const read = run((store) => store.recover(), caller).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
          Effect.timed,
          TestClock.withLive,
        );
        const [firstMs, first] = yield* read;
        // The six products of the three finished jobs, and the oldest of the backlog, in one read.
        expect(changedFrom(first.due, 'P-')).toBe(6);
        expect(changedFrom(first.due, 'OLD-')).toBeGreaterThan(20);
        expect(first.due.some(({ kind }) => kind === 'UNCHANGED')).toBe(true);
        expect(first.due.length).toBeLessThanOrEqual(200);
        yield* Effect.logInfo('Due products of 1,000 open jobs', { firstMs });
        expect(Duration.toMillis(firstMs)).toBeLessThan(2000);

        // Every read moves on: the backlog ends, and all that is left are the products the import still works on.
        const moveOn = Effect.fn('BusyImport.moveOn')(function* moveOn(due: Due) {
          const copies = due.flatMap(({ codes, copyIds, kind }) =>
            kind === 'EVERY_PRODUCT'
              ? []
              : [{ codes, copyIds, outcome: kind === 'UNFINISHED' ? ('UNFINISHED' as const) : ('COPIED' as const) }],
          );
          yield* run((store) => recordNow(store, copies), caller);
          const [, next] = yield* read;
          return next.due;
        });
        let reads = 0;
        let left = first.due;
        while (left.some(({ kind }) => kind !== 'EVERY_PRODUCT') && reads < 100) {
          reads += 1;
          left = yield* moveOn(left);
        }
        expect(reads).toBeLessThan(60);
        const kept = yield* admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
        expect(kept).toHaveLength(2 * 997);
        expect(kept.every((row) => row.jobId !== null && !finished.includes(row.jobId))).toBe(true);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    { timeout: 120_000 },
  );

  suite.effect('copies a product without the record of a price step that ended with no proof of its price', () =>
    Effect.gen(function* verifyUnprovenPrice() {
      const item = planItem('product-0');
      const priceStep = {
        entrypointKey: 'commerce.pricing.define-price',
        moduleId: 'commerce.pricing',
        schemaVersion: '1',
      };
      const { admin, admit, run, scope, tenantId } = yield* makeFixture([
        {
          ...item,
          effects: [
            { effectKey: 'price', operation: priceStep },
            { effectKey: 'other', operation },
          ],
          source: { ...item.source, sourceRecordId: 'product:erpId:P-0' },
        },
      ]);
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      const { jobId } = yield* admit('unproven', 0, 1);
      yield* admin
        .update(symmyImportJobs)
        .set({ legalEntityId: caller.legalEntityId })
        .where(eq(symmyImportJobs.jobId, jobId));
      const step = (effectKey: string) =>
        and(eq(symmyJobEffects.jobId, jobId), eq(symmyJobEffects.effectKey, effectKey));
      const end = (effectKey: string, status: string) =>
        admin
          .update(symmyJobEffects)
          .set({ claimToken: null, leaseUntil: null, outcome: outcomeSql(status), state: 'settled' })
          .where(step(effectKey));
      const rows = admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
      const read = run((store) => store.recover(), caller).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
        Effect.map(productsDue),
      );
      // The call is sent, and its record waits for the end of its lease.
      yield* admin
        .update(symmyJobEffects)
        .set({ claimToken: crypto.randomUUID(), leaseUntil: sql`now() + interval '2 minutes'`, state: 'attempting' })
        .where(step('price'));
      const [asked, ...others] = yield* rows;
      expect(others).toEqual([]);
      assert.isDefined(asked);
      // Its worker gives up on an answer; the price can still be committed. The product is due by its other step alone.
      yield* end('price', 'unavailable');
      yield* end('other', 'accepted_change');
      const due = yield* read;
      expect(due).toMatchObject([{ codes: ['P-0'], copyIds: [expect.any(String)], kind: 'CHANGED' }]);
      expect(due[0]?.copyIds).not.toContain(asked.copyId);
      yield* run((store) => recordNow(store, copiedOf(due)), caller);
      expect(yield* rows).toEqual([asked]);
      expect(yield* read).toEqual([]);
      // When the lease is over the product is copied once more.
      yield* admin
        .update(symmyShopCopies)
        .set({ retryAt: sql`now() - interval '1 second'` })
        .where(eq(symmyShopCopies.copyId, asked.copyId));
      expect(yield* read).toMatchObject([{ codes: ['P-0'], copyIds: [asked.copyId], kind: 'CHANGED' }]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('records a price step for its copy before Pricing is asked, due when its lease is over', () =>
    Effect.gen(function* verifyPriceStep() {
      const item = planItem('product-0');
      const priceStep = {
        entrypointKey: 'commerce.pricing.define-price',
        moduleId: 'commerce.pricing',
        schemaVersion: '1',
      };
      const { admin, admit, claimTogether, execute, run, scope, tenantId } = yield* makeFixture([
        {
          ...item,
          effects: [
            { effectKey: 'price', operation: priceStep },
            { effectKey: 'other', operation },
          ],
          source: { ...item.source, sourceRecordId: 'product:erpId:P-0' },
        },
      ]);
      const legalEntityId = crypto.randomUUID();
      const { jobId } = yield* admit('priced', 0, 1);
      yield* admin.update(symmyImportJobs).set({ legalEntityId }).where(eq(symmyImportJobs.jobId, jobId));
      yield* admin
        .update(symmyJobRoutes)
        .set({ legalEntityId })
        .where(and(eq(symmyJobRoutes.tenantId, tenantId), eq(symmyJobRoutes.principalId, scope.principalId)));
      const rows = admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
      const planned = yield* admin.select().from(symmyJobEffects).where(eq(symmyJobEffects.jobId, jobId));
      const effectOf = (effectId: string) =>
        admin.select().from(symmyJobEffects).where(eq(symmyJobEffects.effectId, effectId));
      const leaseOf = (effectId: string) => effectOf(effectId).pipe(Effect.map(([row]) => row?.leaseUntil));
      const read = run((store) => store.recover(), { ...scope, legalEntityId }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
        Effect.map(({ due }) => due.filter(({ kind }) => kind === 'CHANGED')),
      );
      const record = (copies: RecordSymmyCopiesPayload['copies']) =>
        run((store) => recordNow(store, copies), { ...scope, legalEntityId });
      const copied = (due: Due) =>
        record(due.map(({ codes, copyIds }) => ({ codes, copyIds, outcome: 'COPIED' as const })));
      const leaseOver = admin
        .update(symmyJobEffects)
        .set({ leaseUntil: sql`now() - interval '1 minute'` })
        .where(and(eq(symmyJobEffects.jobId, jobId), eq(symmyJobEffects.state, 'attempting')));

      // Both steps start; only the one that can change a price is recorded, and not before its answer can be lost.
      const [priced, unpriced] = ['price', 'other'].map(
        (key) => planned.find(({ effectKey }) => effectKey === key)?.effectId ?? '',
      );
      assert.isDefined(priced);
      assert.isDefined(unpriced);
      yield* execute((store) => store.claim(jobId, unpriced, crypto.randomUUID()));
      expect(yield* rows).toEqual([]);
      yield* execute((store) => store.claim(jobId, priced, crypto.randomUUID()));
      const [asked, ...others] = yield* rows;
      expect(others).toEqual([]);
      expect(asked).toMatchObject({
        effectId: priced,
        prices: 1,
        principalId: scope.principalId,
        state: 'due',
      });
      expect(asked?.retryAt).toEqual((yield* leaseOf(priced)) ?? null);
      expect(yield* read).toEqual([]);

      // Nobody settles the step: once its lease is over the product is copied all the same.
      yield* leaseOver;
      const lost = yield* read;
      expect(lost).toMatchObject([{ codes: ['P-0'] }]);
      yield* copied(lost);
      expect(yield* rows).toEqual([]);

      // Another worker takes the expired claim over, alone or in one call with others. Pricing commits, and that worker
      // stops before it settles the step: the product is due once more when the new lease is over.
      const token = crypto.randomUUID();
      for (const takeOver of [
        execute((store) => store.claim(jobId, priced, crypto.randomUUID())).pipe(Effect.asVoid),
        claimTogether(jobId, [priced], token),
      ]) {
        yield* takeOver;
        const [again, ...more] = yield* rows;
        expect(more).toEqual([]);
        expect(again).toMatchObject({ effectId: priced, state: 'due' });
        expect(again?.retryAt).toEqual((yield* leaseOf(priced)) ?? null);
        expect(again?.retryAt.getTime()).toBeGreaterThan(yield* Clock.currentTimeMillis.pipe(TestClock.withLive));
        expect(yield* read).toEqual([]);
        yield* leaseOver;
        const due = yield* read;
        expect(due).toMatchObject([{ codes: ['P-0'] }]);
        yield* copied(due);
        expect(yield* rows).toEqual([]);
      }

      // Another step of the product expired, so the product is copied while this call is still open: its record is not
      // answered, and a copy cannot settle what the call may yet commit.
      yield* admin
        .update(symmyJobEffects)
        .set({ claimToken: null, leaseUntil: null, outcome: outcomeSql('accepted_change'), state: 'settled' })
        .where(eq(symmyJobEffects.effectId, unpriced ?? ''));
      yield* claimTogether(jobId, [priced], crypto.randomUUID());
      const live = (yield* rows).find(({ effectId }) => effectId === priced);
      yield* admin
        .update(symmyJobEffects)
        .set({
          claimToken: crypto.randomUUID(),
          leaseUntil: sql`now() - interval '1 minute'`,
          outcome: null,
          state: 'attempting',
        })
        .where(eq(symmyJobEffects.effectId, unpriced ?? ''));
      const partly = yield* read;
      expect(partly).toHaveLength(1);
      expect(partly[0]?.copyIds).not.toContain(live?.copyId);
      yield* copied(partly);
      expect((yield* rows).map(({ copyId }) => copyId)).toEqual([live?.copyId]);
      yield* leaseOver;
      yield* copied(yield* read);

      // The step settles while a copy runs: its record is due at once under a new id, which that copy does not settle.
      const last = crypto.randomUUID();
      yield* claimTogether(jobId, [priced], last);
      const [before] = yield* rows;
      const [effect] = yield* effectOf(priced);
      yield* execute((store) =>
        store.settle(jobId, priced, last, effect?.version ?? 0, {
          effectId: SymmyEffectIdSchema.make(priced),
          owner: 'commerce.pricing',
          status: 'accepted_change',
        }),
      ).pipe(Effect.map((applied) => expect(applied).toBe(true)));
      const [settled, ...rest] = yield* rows;
      expect(rest).toEqual([]);
      expect(settled?.copyId).not.toBe(before?.copyId);
      expect(settled?.retryAt.getTime()).toBeLessThan(before?.retryAt.getTime() ?? 0);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'keeps two integrations of one company apart, and names a product by its digest and its Catalog id',
    () =>
      Effect.gen(function* verifyPrincipals() {
        const item = productItem(0);
        const digest = `symmy-product:${'d'.repeat(64)}`;
        const { admin, admit, announce, other, run, scope, tenantId } = yield* makeFixture([
          { ...item, source: { ...item.source, sourceRecordId: digest } },
        ]);
        const legalEntityId = crypto.randomUUID();
        const [first, second] = [scope, other].map((caller) => ({ ...caller, legalEntityId }));
        assert.isOk(first);
        assert.isOk(second);
        const { jobId } = yield* admit('first', 0, 1);
        yield* admin.update(symmyImportJobs).set({ legalEntityId }).where(eq(symmyImportJobs.jobId, jobId));
        yield* admin.update(symmyJobRoutes).set({ legalEntityId }).where(eq(symmyJobRoutes.tenantId, tenantId));
        yield* admin
          .update(symmyJobEffects)
          .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
          .where(eq(symmyJobEffects.jobId, jobId));
        const read = (caller: OperationalScope) =>
          run((store) => store.recover(), caller).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
          );
        const record = (caller: OperationalScope, ...copies: RecordSymmyCopiesPayload['copies']) =>
          run((store) => recordNow(store, copies), caller);
        const dueAgain = admin
          .update(symmyShopCopies)
          .set({ retryAt: sql`now() - interval '1 second'` })
          .where(and(eq(symmyShopCopies.tenantId, tenantId), inArray(symmyShopCopies.state, ['due', 'failed'])));

        // The digest is the code; the other integration sees nothing of it and settles nothing of it.
        const [changed] = productsDue(yield* read(first));
        expect(changed).toMatchObject({ catalogProductId: null, codes: [digest], kind: 'CHANGED' });
        expect(productsDue(yield* read(second))).toEqual([]);
        const catalogProductId = ProductUuidSchema.make(crypto.randomUUID());
        const copyIds = changed?.copyIds ?? [];
        yield* record(second, { catalogProductId, codes: [digest], copyIds, outcome: 'COPIED' });
        expect(productsDue(yield* read(first))).toHaveLength(1);

        // Once Catalog was read the product is one record by its id, whatever its codes are. Its write is kept before it is
        // sent and settles nothing; a run that ends without a word leaves it, and the next one is told to send it again.
        const attempt = {
          digest: 'a'.repeat(64),
          id: 'request-1',
          observedAt: { [crypto.randomUUID()]: '2026-01-01T00:00:00.000Z' },
        };
        const send = (caller: OperationalScope, id: string, digestOf = attempt.digest) =>
          record(caller, {
            attempt: { digest: digestOf, id, observedAt: id === attempt.id ? attempt.observedAt : {} },
            catalogProductId,
            codes: [],
            copyIds: [],
            outcome: 'SENT',
          }).pipe(Effect.map(onlySent));
        expect(yield* send(first, 'request-1')).toMatchObject({ attempt, catalogProductId });
        expect(productsDue(yield* read(first))).toMatchObject([{ catalogProductId: null, copyIds }]);
        expect((yield* read(first)).prices).toMatchObject({ differing: 0, failed: 0 });
        yield* record(first, { catalogProductId, codes: [], copyIds, outcome: 'FAILED', variants: 1 });
        expect(productsDue(yield* read(first))).toEqual([]);
        expect(yield* send(first, 'request-2')).toMatchObject({ attempt, catalogProductId });
        // The other integration's write of the same product is its own.
        expect((yield* send(second, 'request-3')).attempt.id).toBe('request-3');
        yield* record(first, { catalogProductId, codes: [], copyIds: [], outcome: 'DUE', variants: 1 });
        const currentAt = ['2026-01-01T00:00:00.000Z'] as const;
        const productRef = {
          moduleId: 'commerce.catalog',
          resourceId: catalogProductId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        } as const;
        const priceChange = { _tag: 'PRODUCT', currentAt, prices: 1, productRef, tenantId } as const;
        expect(yield* announce({ ...priceChange, sellingLegalEntityId: legalEntityId }, first)).toBe(2);
        // The product failed and waits already, so the check adds nothing: that record and the price change are what is due.
        const standing = yield* admin
          .select({ copyId: symmyShopCopies.copyId, state: symmyShopCopies.state })
          .from(symmyShopCopies)
          .where(
            and(
              eq(symmyShopCopies.tenantId, tenantId),
              eq(symmyShopCopies.principalId, first.principalId),
              inArray(symmyShopCopies.state, ['due', 'failed']),
            ),
          );
        expect(standing.map(({ state }) => state).toSorted()).toEqual(['due', 'failed']);
        const dueIds = standing.map(({ copyId }) => copyId).toSorted();
        yield* dueAgain;
        const [waiting, ...more] = productsDue(yield* read(first));
        expect(more).toEqual([]);
        assert.isDefined(waiting);
        expect(waiting).toMatchObject({ catalogProductId, kind: 'CHANGED' });
        expect(waiting.copyIds.toSorted()).toEqual(dueIds);
        const [foreign] = productsDue(yield* read(second));
        expect(foreign).toMatchObject({ catalogProductId, kind: 'CHANGED' });
        yield* record(second, { codes: [], copyIds: foreign?.copyIds ?? [], outcome: 'COPIED' });
        expect(productsDue(yield* read(second))).toEqual([]);
        // Two runs send the product at once. The answer of the write that was replaced settles nothing: neither the newer
        // write, nor what differs since, nor what is due.
        const older = yield* send(first, 'request-4');
        expect(older.attempt).toEqual(attempt);
        const newer = yield* send(first, 'request-5', 'b'.repeat(64));
        expect(newer.attempt.id).toBe('request-5');
        const answer = { catalogProductId, codes: [], copyIds: waiting.copyIds, endsWrite: true as const };
        yield* record(first, { ...answer, outcome: 'COPIED', sentIds: [older.sentId] });
        yield* dueAgain;
        const [unsettled, ...besides] = productsDue(yield* read(first));
        expect(besides).toEqual([]);
        expect(unsettled).toMatchObject({ catalogProductId, kind: 'CHANGED' });
        expect(unsettled?.copyIds.toSorted()).toEqual(dueIds);
        const repeated = yield* send(first, 'request-6', 'b'.repeat(64));
        expect(repeated.attempt.id).toBe('request-5');
        // The same content sent again is a write of its own too: only the last one that was kept is answered.
        yield* record(first, { ...answer, outcome: 'COPIED', sentIds: [newer.sentId] });
        const [untouched, ...others] = productsDue(yield* read(first));
        expect(others).toEqual([]);
        expect(untouched).toMatchObject({ catalogProductId, kind: 'CHANGED' });
        expect(untouched?.copyIds.toSorted()).toEqual(dueIds);
        // A late word of a write still waiting changes nothing either: not what a newer run failed with, nor its success.
        const waits = { catalogProductId, codes: [], copyIds: [], outcome: 'FAILED' as const, sentIds: [older.sentId] };
        const records = admin
          .select({ copyId: symmyShopCopies.copyId })
          .from(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.state, 'failed')));
        const failed = { catalogProductId, codes: [], copyIds: answer.copyIds, sentIds: [repeated.sentId] as const };
        yield* record(first, { ...failed, outcome: 'FAILED', variants: 1 });
        const newest = yield* records;
        expect(newest).toHaveLength(1);
        yield* record(first, { ...waits, sentIds: [older.sentId] });
        expect(yield* records).toEqual(newest);
        // It still waits, so the same request goes out again.
        const again = yield* send(first, 'request-6', 'b'.repeat(64));
        expect(again.attempt.id).toBe('request-5');
        yield* dueAgain;
        const [last] = productsDue(yield* read(first));
        assert.isOk(last);
        yield* record(first, { ...answer, copyIds: last.copyIds, outcome: 'COPIED', sentIds: [again.sentId] });
        yield* record(first, { ...waits, sentIds: [repeated.sentId] });
        expect(yield* records).toEqual([]);
        yield* dueAgain;
        expect(productsDue(yield* read(first))).toEqual([]);
        // The shop answered it, so the same content is a new request, also after another one in between.
        expect((yield* send(first, 'request-7', 'b'.repeat(64))).attempt.id).toBe('request-7');
        const [one, two] = yield* Effect.all([send(first, 'request-8'), send(first, 'request-9')], { concurrency: 2 });
        expect(one.attempt.id).toBe(two.attempt.id);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'gives no write to a run that read the owners before another run sent the product, answered or not',
    () =>
      Effect.gen(function* verifyStaleReservation() {
        const { admin, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
        const caller = { ...scope, legalEntityId: crypto.randomUUID() };
        const catalogProductId = ProductUuidSchema.make(crypto.randomUUID());
        const product = { catalogProductId, codes: [], copyIds: [] };
        const readNow = run((store) => store.recover(), caller).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
          Effect.map(({ readAt }) => readAt),
        );
        const send = (id: string, digest: string, readAt: number) => {
          const write = { ...product, attempt: { digest, id, observedAt: {} }, outcome: 'SENT' as const };
          return run((store) => store.recordCopies({ copies: [write], readAt }), caller);
        };
        const [old, current] = ['a'.repeat(64), 'b'.repeat(64)];
        const stale = yield* readNow;
        const newer = onlySent(yield* send('newer', current, yield* readNow));
        expect(newer.attempt.id).toBe('newer');
        // The delayed run gets nothing to send, and the write that waits stays the one to repeat.
        expect(yield* send('delayed', old, stale)).toEqual([]);
        const again = onlySent(yield* send('again', current, yield* readNow));
        expect(again.attempt.id).toBe('newer');
        // Nor once the shop has answered it, and what the delayed run says without a write does not count either.
        const { sentId } = again;
        const answered = {
          ...product,
          endsWrite: true as const,
          outcome: 'COPIED' as const,
          sentIds: [sentId] as const,
        };
        yield* run((store) => store.recordCopies({ copies: [answered], readAt: stale }), caller);
        expect(yield* send('delayed', old, stale)).toEqual([]);
        const unreadable = { ...product, outcome: 'FAILED' as const, reason: 'UNREADABLE', variants: 1 };
        yield* run((store) => store.recordCopies({ copies: [unreadable], readAt: stale }), caller);
        const states = yield* admin
          .select({ state: symmyShopCopies.state })
          .from(symmyShopCopies)
          .where(eq(symmyShopCopies.tenantId, tenantId));
        expect(states).toEqual([{ state: 'answered' }]);
        // An answered write is forgotten after a day, and no run is let in with a read that old, before or after that.
        const age = (days: number) =>
          admin
            .update(symmyShopCopies)
            .set({
              createdAt: sql`now() - ${days}::integer * interval '1 day'`,
              retryAt: sql`now() - ${days - 1}::integer * interval '1 day'`,
            })
            .where(eq(symmyShopCopies.tenantId, tenantId));
        const twoDaysAgo = stale - 2 * 86_400_000_000;
        yield* age(1);
        expect(yield* send('expired', old, twoDaysAgo).pipe(Effect.flip)).toBeInstanceOf(SymmyJobStoreError);
        yield* age(2);
        const other = { ...product, catalogProductId: ProductUuidSchema.make(crypto.randomUUID()) };
        const sweep = { ...other, attempt: { digest: current, id: 'other', observedAt: {} }, outcome: 'SENT' as const };
        yield* run((store) => recordNow(store, [sweep]), caller);
        const rows = admin
          .select({ catalogProductId: symmyShopCopies.catalogProductId, state: symmyShopCopies.state })
          .from(symmyShopCopies)
          .where(eq(symmyShopCopies.tenantId, tenantId));
        const swept = [{ catalogProductId: other.catalogProductId, state: 'sent' }];
        expect(yield* rows).toEqual(swept);
        expect(yield* send('expired', old, twoDaysAgo).pipe(Effect.flip)).toBeInstanceOf(SymmyJobStoreError);
        expect(yield* rows).toEqual(swept);
        // A run that reads the owners after that sends what it found.
        expect(onlySent(yield* send('back', old, yield* readNow)).attempt.id).toBe('back');
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('keeps a product due by its write alone, after a crash or when another run took its due record', () =>
    Effect.gen(function* verifyWriteRetries() {
      const { admin, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      const catalogProductId = ProductUuidSchema.make(crypto.randomUUID());
      const record = (...copies: RecordSymmyCopiesPayload['copies']) =>
        run((store) => recordNow(store, copies), caller);
      const read = run((store) => store.recover(), caller).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
        Effect.map(productsDue),
      );
      const send = record({
        attempt: { digest: 'a'.repeat(64), id: 'first', observedAt: {} },
        catalogProductId,
        codes: [],
        copyIds: [],
        outcome: 'SENT',
      }).pipe(Effect.map(onlySent));
      const later = admin
        .update(symmyShopCopies)
        .set({ retryAt: sql`now() - interval '1 second'` })
        .where(and(eq(symmyShopCopies.tenantId, tenantId), ne(symmyShopCopies.state, 'differs')));
      // Two runs read one due record. The first found the product unusable and took the record with it.
      yield* admin.insert(symmyShopCopies).values({
        codes: ['P-0'],
        legalEntityId: caller.legalEntityId,
        principalId: scope.principalId,
        tenantId,
      });
      const [due] = yield* read;
      assert.isDefined(due);
      const said = { catalogProductId, codes: ['P-0'], copyIds: due.copyIds };
      yield* record({ ...said, outcome: 'DIFFERS', reason: 'MISSING_VARIANT_SKU', variants: 1 });
      expect(yield* read).toEqual([]);
      // The second one keeps its write and stops: after a while the write asks for the product, and is the one to send.
      yield* send;
      expect(yield* read).toEqual([]);
      yield* later;
      expect(yield* read).toEqual([{ catalogProductId, codes: [], copyIds: [], kind: 'UNCHANGED' }]);
      // This time it fails in passing: the product is due by a record of its own, without the code of the one that is gone.
      const { attempt, sentId } = yield* send;
      expect(attempt.id).toBe('first');
      yield* record({ ...said, outcome: 'FAILED', reason: 'NOT_WRITTEN', sentIds: [sentId], variants: 1 });
      expect(yield* read).toEqual([]);
      yield* later;
      const [failed, ...others] = yield* read;
      expect(others).toEqual([]);
      expect(failed).toMatchObject({ catalogProductId, codes: [], copyIds: [expect.any(String)] });
      // The write that succeeds ends all of it.
      const last = yield* send;
      yield* record({
        catalogProductId,
        codes: [],
        copyIds: failed?.copyIds ?? [],
        endsWrite: true,
        outcome: 'COPIED',
        sentIds: [last.sentId],
      });
      const states = yield* admin
        .select({ state: symmyShopCopies.state })
        .from(symmyShopCopies)
        .where(eq(symmyShopCopies.tenantId, tenantId));
      expect(states).toEqual([{ state: 'answered' }]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('gives what is only checked and what only a write asks for a turn each, however many wait of one', () =>
    Effect.gen(function* verifyTurns() {
      const { admin, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      // 1,300 writes nobody can repeat now, half of them due longer than any check and half of them shorter, and 600
      // checks. No write ever goes: whatever a turn does with one, it is due again before the next turn.
      const insert = (from: number, to: number, columns: ReturnType<typeof sql>, age: ReturnType<typeof sql>) =>
        admin.execute(sql`insert into symmy_integration.shop_copies
            (tenant_id, legal_entity_id, principal_id, catalog_product_id, retry_at,
              state, check_only, attempt_id, attempt_digest, attempt_observed_at)
          select ${tenantId}::uuid, ${caller.legalEntityId}::uuid, ${scope.principalId}::uuid,
            ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, now() - ${age} - n * interval '1 second',
            ${columns}
          from generate_series(${from}::integer, ${to}::integer) n`);
      const write = sql`'sent', false, 'request-' || n, repeat('a', 64), '{}'::jsonb`;
      yield* insert(1, 650, write, sql`interval '5 hours'`);
      yield* insert(651, 1300, write, sql`interval '0 hours'`);
      yield* insert(1301, 1900, sql`'due', true, null, null, null::jsonb`, sql`interval '2 hours'`);
      const turn = Effect.gen(function* checkTurn() {
        const { due } = yield* run((store) => store.recover(), caller).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
        );
        const checks = due.filter(({ kind }) => kind === 'UNCHANGED');
        expect(checks.length).toBeLessThanOrEqual(125);
        // As many as one run of the Shell checks.
        const taken = checks.slice(0, 100);
        const checked = taken.filter(({ copyIds }) => copyIds.length > 0);
        if (checked.length > 0) {
          yield* run((store) => recordNow(store, copiedOf(checked)), caller);
        }
        return { checked: checked.length, repeated: taken.length - checked.length };
      });
      const turns = yield* Effect.replicateEffect(turn, 7);
      expect(turns.every(({ checked, repeated }) => checked >= 75 && repeated >= 25)).toBe(true);
      // The oldest checks go first, and the newest beside them: all are done, and then the writes have every turn.
      expect(yield* Effect.replicateEffect(turn, 2)).toContainEqual({ checked: 0, repeated: 25 });
      const left = yield* admin
        .select({ state: symmyShopCopies.state })
        .from(symmyShopCopies)
        .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.state, 'due')));
      expect(left).toEqual([]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('lets two runs keep writes while each forgets old ones the other is about to keep', () =>
    Effect.gen(function* verifyForgettingOrder() {
      const { admin, openRun, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      const [firstHeld, secondHeld, oldest, later] = [1, 2, 11, 510].map(productOf);
      assert.isDefined(firstHeld);
      assert.isDefined(secondHeld);
      assert.isDefined(oldest);
      assert.isDefined(later);
      const runBeside = yield* openRun;
      const keep = (products: readonly (typeof ProductUuidSchema.Type)[], id: string, session = run) =>
        session((store) => recordNow(store, writesOf(products, id)), caller).pipe(Effect.map(sentAs));
      yield* keep([firstHeld, secondHeld], 'held');
      // Answered long ago: more than one call forgets. The oldest is in the first run's share, the 500th in the second's.
      yield* admin.execute(sql`insert into symmy_integration.shop_copies
          (tenant_id, legal_entity_id, principal_id, catalog_product_id, state, created_at, retry_at)
        select ${tenantId}::uuid, ${caller.legalEntityId}::uuid, ${scope.principalId}::uuid,
          ('00000000-0000-4000-8000-' || lpad((n + 10)::text, 12, '0'))::uuid, 'answered',
          now() - interval '3 days', now() - interval '2 days' + n * interval '1 second'
        from generate_series(1, 800) n`);
      // The runs end with the test, not with the holder: a failure first gives up the holder's locks, then stops them.
      const testScope = yield* Effect.scope;
      // Both runs come to a stop at a write a third session holds, with whatever they locked before it. Each then keeps
      // a write that lies in the share the other one forgets.
      const runs = yield* admin.transaction((holder) =>
        Effect.gen(function* holdBoth() {
          yield* holder.execute(sql`select 1 from symmy_integration.shop_copies where tenant_id = ${tenantId}::uuid
            and catalog_product_id in (${firstHeld}::uuid, ${secondHeld}::uuid) for update`);
          const first = yield* keep([firstHeld, later], 'first').pipe(Effect.forkIn(testScope));
          yield* blockedSessions(holder, 1);
          const second = yield* keep([secondHeld, oldest], 'second', runBeside).pipe(Effect.forkIn(testScope));
          yield* blockedSessions(holder, 2);
          return [first, second] as const;
        }),
      );
      const [first, second] = yield* Effect.all(runs.map(Fiber.join), { concurrency: 2 });
      expect(first?.get(later)).toBe('first-1');
      expect(second?.get(oldest)).toBe('second-1');
      const sent = yield* admin
        .select({ catalogProductId: symmyShopCopies.catalogProductId })
        .from(symmyShopCopies)
        .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.state, 'sent')))
        .orderBy(symmyShopCopies.catalogProductId);
      expect(sent.map(({ catalogProductId }) => catalogProductId)).toEqual([firstHeld, secondHeld, oldest, later]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'keeps one write of a product however it is named: by a code too long for a record id, or by one of two products',
    () =>
      Effect.gen(function* verifyNames() {
        const { admin, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
        const caller = { ...scope, legalEntityId: crypto.randomUUID() };
        const record = (...copies: RecordSymmyCopiesPayload['copies']) =>
          run((store) => recordNow(store, copies), caller);
        const long = 'x'.repeat(300);
        const [longOne, left, right] = [1, 2, 3].map(() => ProductUuidSchema.make(crypto.randomUUID()));
        assert.isDefined(longOne);
        assert.isDefined(left);
        assert.isDefined(right);
        yield* admin.insert(symmyShopCopies).values(
          [[long], ['SHARED']].map((codes) => ({
            codes,
            legalEntityId: caller.legalEntityId,
            principalId: scope.principalId,
            tenantId,
          })),
        );
        const sendAll = (id: string) => record(...writesOf([longOne, left, right], id)).pipe(Effect.map(sentAs));
        const parked = yield* sendAll('first');
        expect(parked.size).toBe(3);
        expect(new Set(parked.values()).size).toBe(3);
        // Nobody answered, the process restarts: every product gets its own write back, no new one.
        expect(yield* sendAll('second')).toEqual(parked);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('asks for one copy of every product in place of what erased jobs no longer name', () =>
    Effect.gen(function* verifyErased() {
      const { admin, admit, run, scope, tenantId } = yield* makeFixture([0, 1, 2].map(productItem));
      const caller = { ...scope, legalEntityId: crypto.randomUUID() };
      const otherCompany = { ...scope, legalEntityId: crypto.randomUUID() };
      const known = ProductUuidSchema.make(crypto.randomUUID());
      const missing = {
        codes: ['P-0'],
        copyIds: [],
        outcome: 'DIFFERS' as const,
        reason: 'NOT_IN_CATALOG',
        variants: 0,
      };
      const jobs = yield* Effect.forEach(['one', 'two', 'three'], (key) => admit(key, 0, 1), { concurrency: 1 });
      const [one, two, kept] = jobs.map(({ jobId }) => jobId);
      yield* admin
        .update(symmyImportJobs)
        .set({ legalEntityId: caller.legalEntityId })
        .where(eq(symmyImportJobs.tenantId, tenantId));
      yield* admin
        .update(symmyJobEffects)
        .set({ outcome: outcomeSql('accepted_change'), state: 'settled' })
        .where(eq(symmyJobEffects.tenantId, tenantId));
      yield* run(
        (store) =>
          recordNow(store, [
            { codes: [], copyIds: [], outcome: 'LISTED' },
            missing,
            { catalogProductId: known, codes: ['P-0'], copyIds: [], outcome: 'FAILED', variants: 1 },
          ]),
        caller,
      );
      yield* run((store) => recordNow(store, [missing]), otherCompany);
      const knownRecords = admin
        .select({
          codes: symmyShopCopies.codes,
          copyId: symmyShopCopies.copyId,
          state: symmyShopCopies.state,
        })
        .from(symmyShopCopies)
        .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.catalogProductId, known)))
        .orderBy(desc(symmyShopCopies.state));
      yield* admin.insert(symmyShopCopies).values({
        catalogProductId: known,
        legalEntityId: caller.legalEntityId,
        principalId: scope.principalId,
        retryAt: sql`now() + interval '1 hour'`,
        tenantId,
      });
      // The failed record names the code, the change of the price does not.
      const [before, priced] = yield* knownRecords;
      assert.isDefined(before);
      assert.isDefined(priced);
      expect([before.state, priced.state]).toEqual(['failed', 'due']);
      yield* admin
        .update(symmyImportJobs)
        .set({
          executionPlan: sql`symmy_integration.erase_symmy_plan_payload(${symmyImportJobs.executionPlan})`,
          fixtureId: 'ERASED',
        })
        .where(inArray(symmyImportJobs.jobId, [one ?? '', two ?? '']));
      const withCodes = admin
        .select({ codes: symmyShopCopies.codes, legalEntityId: symmyShopCopies.legalEntityId })
        .from(symmyShopCopies)
        .where(and(eq(symmyShopCopies.tenantId, tenantId), isNotNull(symmyShopCopies.codes)));
      // The company of the import forgets the code. What another company was told of its own product stays.
      const elsewhere = { codes: ['P-0'], legalEntityId: otherCompany.legalEntityId };
      expect(yield* withCodes).toEqual([elsewhere]);
      // A run that read the product before, together with a change of its price, finds one of the two records under a new
      // id: it replaces neither and does not bring the code back.
      const delayed = {
        catalogProductId: known,
        codes: ['P-0'],
        copyIds: [before.copyId, priced.copyId].map((id) => SymmyShopCopyIdSchema.make(id)),
      };
      yield* run(
        (store) => recordNow(store, [{ ...delayed, outcome: 'DIFFERS', reason: 'NOT_IN_CATALOG', variants: 0 }]),
        caller,
      );
      expect(yield* withCodes).toEqual([elsewhere]);
      const [after, stillPriced] = yield* knownRecords;
      expect(stillPriced).toEqual(priced);
      expect(after).toMatchObject({ codes: null, state: 'failed' });
      expect(after?.copyId).not.toBe(before.copyId);
      const { due } = yield* run((store) => store.recover(), caller).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
      );
      expect(due.filter(({ kind }) => kind === 'EVERY_PRODUCT')).toMatchObject([{ copyIds: [expect.any(String)] }]);
      expect(
        due
          .filter(({ kind }) => kind === 'CHANGED')
          .flatMap(({ codes }) => codes)
          .toSorted(),
      ).toEqual(['P-0', 'P-1', 'P-2']);
      const left = yield* admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
      expect(new Set(left.flatMap(({ jobId }) => jobId ?? []))).toEqual(new Set([kept]));
      // Another job is erased while that copy lists the products, maybe past its own: the list does not settle it.
      const listing = due.find(({ kind }) => kind === 'EVERY_PRODUCT')?.copyIds ?? [];
      yield* admin
        .update(symmyImportJobs)
        .set({
          executionPlan: sql`symmy_integration.erase_symmy_plan_payload(${symmyImportJobs.executionPlan})`,
          fixtureId: 'ERASED',
        })
        .where(eq(symmyImportJobs.jobId, kept ?? ''));
      yield* run((store) => recordNow(store, [{ codes: [], copyIds: listing, outcome: 'LISTED' }]), caller);
      const once = yield* run((store) => store.recover(), caller).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
      );
      expect(once.due).toMatchObject([{ copyIds: [expect.any(String)], kind: 'EVERY_PRODUCT' }]);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'answers the sales terms of a variant only to the company and integration whose import stated them',
    () =>
      Effect.gen(function* verifyCompanyTerms() {
        const { admin, admit, other, run, scope, tenantId } = yield* makeFixture([productItem(0)]);
        yield* Effect.addFinalizer(() =>
          admin
            .delete(symmyVariantSalesTerms)
            .where(eq(symmyVariantSalesTerms.tenantId, tenantId))
            .pipe(
              Effect.andThen(
                admin.delete(symmyVariantCompanyTerms).where(eq(symmyVariantCompanyTerms.tenantId, tenantId)),
              ),
              Effect.orDie,
            ),
        );
        const variantId = crypto.randomUUID();
        const legalEntityId = crypto.randomUUID();
        const termsOf = (caller: OperationalScope) => run((store) => store.readVariantSalesTerms([variantId]), caller);
        const callers = [scope, other].map((caller) => ({ ...caller, legalEntityId }));
        const stated = [{ orderMultiple: '2' }, { minimumQuantity: '5' }] as const;
        // As the release before writes them: one row a variant, whoever states it, merged with what is there.
        for (const [index, terms] of stated.entries()) {
          const { jobId } = yield* admit(`terms-${String(index)}`, 0, 1, index === 0 ? scope : other);
          yield* admin.update(symmyImportJobs).set({ legalEntityId }).where(eq(symmyImportJobs.jobId, jobId));
          yield* admin
            .insert(symmyVariantSalesTerms)
            .values({ jobId, tenantId, terms, variantId })
            .onConflictDoUpdate({
              set: { jobId, terms: sql`${symmyVariantSalesTerms.terms} || excluded.terms` },
              target: [symmyVariantSalesTerms.tenantId, symmyVariantSalesTerms.variantId],
            });
        }
        const keptBy = Effect.forEach(callers, (caller) => termsOf(caller).pipe(Effect.map(termsIn)), {
          concurrency: 1,
        });
        expect(yield* keptBy).toEqual(stated.map((terms) => [terms]));

        // What the migration finds: of terms two integrations may have stated nobody can tell whose each is.
        const backfill = yield* backfillOf('20261231160249_symmy-company-terms', 'What is kept already names only');
        const forget = admin.delete(symmyVariantCompanyTerms).where(eq(symmyVariantCompanyTerms.tenantId, tenantId));
        yield* forget;
        yield* admin.execute(sql.raw(backfill));
        expect(yield* keptBy).toEqual([[], []]);
        yield* admin
          .update(symmyImportJobs)
          .set({ principalId: scope.principalId })
          .where(eq(symmyImportJobs.tenantId, tenantId));
        yield* admin.execute(sql.raw(backfill));
        expect(yield* keptBy).toEqual([[{ minimumQuantity: '5', orderMultiple: '2' }], []]);
        expect(yield* termsOf({ ...scope, legalEntityId: crypto.randomUUID() })).toEqual([]);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect(
    'keeps accepted stock from its admission until Inventory answered and the shop took it, however old it is',
    () =>
      Effect.gen(function* verifyStockCopies() {
        const { admin, run, scope, tenantId } = yield* makeFixture([planItem('product-0')]);
        const [legalEntityId, secondCompany] = [crypto.randomUUID(), crypto.randomUUID()];
        const caller = { ...scope, legalEntityId };
        const [admissionId, effectId, routeId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const requestHash = 'c'.repeat(64);
        const actionKey = 'commerce.inventory.import-source-assertion';
        yield* admin.execute(sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
          values (${tenantId}::uuid, ${tenantId}, 'Stock copies', 'active', 'cs')`);
        yield* admin.execute(sql`insert into core.principals (tenant_id, principal_id, kind, status, display_name)
          values (${tenantId}::uuid, ${scope.principalId}::uuid, 'integration', 'active', 'Stock copies')`);
        const cleanUp = admin
          .execute(sql`delete from symmy_integration.sync_admission_attempts where tenant_id = ${tenantId}::uuid`)
          .pipe(
            Effect.andThen(
              admin.execute(sql`delete from symmy_integration.shop_copies where tenant_id = ${tenantId}::uuid`),
            ),
            Effect.andThen(admin.execute(sql`delete from core.action_invocations where tenant_id = ${tenantId}::uuid`)),
            // The stock route names no company, so Core keeps a gate for it that names the principal.
            Effect.andThen(
              admin.execute(sql`delete from core.source_execution_gates where tenant_id = ${tenantId}::uuid`),
            ),
            Effect.andThen(admin.execute(sql`delete from core.principals where tenant_id = ${tenantId}::uuid`)),
            Effect.andThen(admin.execute(sql`delete from core.tenants where tenant_id = ${tenantId}::uuid`)),
            Effect.orDie,
          );
        yield* Effect.addFinalizer(() => cleanUp);
        yield* admin
          .update(symmyJobRoutes)
          .set({ legalEntityId })
          .where(and(eq(symmyJobRoutes.tenantId, tenantId), eq(symmyJobRoutes.principalId, scope.principalId)));
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['stock'],
          // As every enabled stock route: Inventory is the tenant's, so it names no company.
          legalEntityId: null,
          mappingVersion: 'v1',
          principalId: scope.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'v1',
          tenantId,
        });
        yield* addProductRoutes(admin, scope, secondCompany);
        const effect = {
          authContextRef: scope.authContextRef,
          executorPrincipalId: scope.principalId,
          intent: { payload: { items: [{ itemExternalKey: { externalValue: 'SKU-1' } }] } },
          ref: { effectId, operation: { entrypointKey: actionKey } },
          requestHash,
        };
        yield* admin.insert(symmySyncAdmissions).values({
          admissionId,
          admittedAt: sql`now() - interval '3 hours'`,
          executionPlan: sql`${JSON.stringify({ items: [{ effects: [effect] }] })}::jsonb`,
          idempotencyDigest: 'd'.repeat(64),
          intentDigest: 'a'.repeat(64),
          legalEntityId: null,
          mappingVersion: 'v1',
          principalId: scope.principalId,
          routeId,
          routeKey: 'inventoryStockBatch',
          routeRevision: 'v1',
          tenantId,
        });
        const attempt = admin.insert(symmySyncAdmissionAttempts).values({
          admissionId,
          invocationId: sql`gen_random_uuid()`,
          tenantId,
        });
        const allRows = admin.select().from(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
        const rows = admin
          .select()
          .from(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.legalEntityId, legalEntityId)));
        const companies = allRows.pipe(Effect.map((all) => all.map((row) => row.legalEntityId).toSorted()));
        const readAs = (as: OperationalScope) =>
          run((store) => store.recover(), as).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(SymmyCopyRecoveryResponseSchema)),
            Effect.map(productsDue),
          );
        const record = (...copies: RecordSymmyCopiesPayload['copies']) =>
          run((store) => recordNow(store, copies), caller);
        const dueAgain = admin
          .update(symmyShopCopies)
          .set({ retryAt: sql`now() - interval '1 second'` })
          .where(eq(symmyShopCopies.tenantId, tenantId));

        // What the migration finds: an old import, only because it was sent again lately.
        const backfill = yield* backfillOf(
          '20261231155520_symmy-stock-copies',
          'What the replaced process may still hold',
        );
        const invocationId = crypto.randomUUID();
        yield* admin.execute(sql.raw(backfill));
        expect(yield* allRows).toEqual([]);
        yield* admin.execute(sql`insert into core.action_invocations
          (action_invocation_id, tenant_id, principal_id, action_key, status, request_hash, auth_context_ref, idempotency_key)
          values (${invocationId}::uuid, ${tenantId}::uuid, ${scope.principalId}::uuid, 'integration.symmy.admit', 'running',
            ${'e'.repeat(64)}, ${scope.authContextRef}, ${invocationId})`);
        yield* admin.insert(symmySyncAdmissionAttempts).values({ admissionId, invocationId, tenantId });
        yield* admin.delete(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
        yield* admin.execute(sql.raw(backfill));
        expect(yield* companies).toEqual([legalEntityId, secondCompany].toSorted());
        yield* admin.delete(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));

        // Recorded with the admission, as old as the admission, before Inventory was asked: once for each company whose
        // shop this integration fills, however many routes it has there, and for nobody else.
        yield* attempt;
        expect(yield* companies).toEqual([legalEntityId, secondCompany].toSorted());
        const [asked, ...others] = yield* rows;
        expect(others).toEqual([]);
        expect(asked).toMatchObject({
          admissionId,
          askedEffectId: effectId,
          codes: ['SKU-1'],
          prices: 0,
          state: 'due',
        });
        assert.isOk(asked);
        const age = (asked.askedAt?.getTime() ?? 0) - asked.createdAt.getTime();
        expect(age).toBeGreaterThan(10_000_000);
        // Nothing to copy yet: it is put off, not settled, and another company sees none of it.
        const waiting = { codes: [], copyIds: [asked.copyId], kind: 'UNFINISHED' };
        expect(yield* readAs(caller)).toMatchObject([waiting]);
        expect(yield* readAs({ ...caller, legalEntityId: crypto.randomUUID() })).toEqual([]);
        const [elsewhere] = yield* readAs({ ...caller, legalEntityId: secondCompany });
        expect(elsewhere).toMatchObject({ kind: 'UNFINISHED' });
        expect(elsewhere).not.toMatchObject(waiting);
        yield* admin.execute(sql`insert into core.action_invocations
          (action_invocation_id, tenant_id, principal_id, action_key, status, request_hash, auth_context_ref, idempotency_key)
          values (gen_random_uuid(), ${tenantId}::uuid, ${scope.principalId}::uuid, ${actionKey}, 'running', ${requestHash},
            ${scope.authContextRef}, ${effectId})`);
        const [running] = yield* readAs(caller);
        expect(running).toMatchObject(waiting);
        yield* record({ codes: [], copyIds: running?.copyIds ?? [], outcome: 'UNFINISHED' });
        expect(yield* readAs(caller)).toEqual([]);
        yield* dueAgain;

        // Inventory answered. The copy fails: the stock stays due and keeps its age.
        yield* admin.execute(
          sql`update core.action_invocations set status = 'succeeded' where idempotency_key = ${effectId}`,
        );
        const [stock] = yield* readAs(caller);
        expect(stock).toMatchObject({ codes: ['SKU-1'], copyIds: [asked.copyId], kind: 'STOCK' });
        // The import is sent again while a copy runs: that copy settles nothing of it.
        yield* attempt;
        yield* record({ codes: ['SKU-1'], copyIds: stock?.copyIds ?? [], outcome: 'COPIED' });
        const [again] = yield* readAs(caller);
        expect(again).toMatchObject({ codes: ['SKU-1'], kind: 'STOCK' });
        expect(again?.copyIds).not.toEqual(stock?.copyIds);
        yield* record({ codes: [], copyIds: again?.copyIds ?? [], outcome: 'KEPT' });
        const kept = yield* rows;
        expect(kept).toHaveLength(1);
        expect(kept[0]).toMatchObject({ createdAt: asked.createdAt, state: 'due', tries: 1 });
        expect(yield* readAs(caller)).toEqual([]);
        yield* dueAgain;
        const [last] = yield* readAs(caller);
        expect(last).toMatchObject({ codes: ['SKU-1'], kind: 'STOCK' });
        yield* record({ codes: ['SKU-1'], copyIds: last?.copyIds ?? [], outcome: 'COPIED' });
        expect(yield* rows).toEqual([]);
        // One company's shop took it; the other's still waits for it.
        expect(yield* companies).toEqual([secondCompany]);

        // The shop refuses the stock until its source changes: it stays, but nothing asks for it again and it is no failure.
        const productId = ProductUuidSchema.make(crypto.randomUUID());
        const counts = run((store) => store.recover(), caller).pipe(Effect.map(({ prices }) => prices));
        yield* attempt;
        const [refused] = yield* readAs(caller);
        assert.isOk(refused);
        const { readAt: readBeforeHeld } = yield* run((store) => store.recover(), caller);
        yield* record({ codes: [], copyIds: refused.copyIds, outcome: 'HELD', reason: 'NO_PRICE' });
        yield* admin.update(symmyShopCopies).set({ tries: 3 }).where(eq(symmyShopCopies.legalEntityId, legalEntityId));
        expect(yield* readAs(caller)).toEqual([]);
        expect(yield* counts).toMatchObject({ differing: 0, stockDue: 0, stockFailed: 0, stockHeld: 1 });
        // Inventory never answered that import within the longest wait. Sent again, it asks anew: its stock waits for the
        // answer as any other and is then copied, and nothing is left of the refusal.
        const answerAs = (status: string) =>
          admin.execute(sql`update core.action_invocations set status = ${status} where idempotency_key = ${effectId}`);
        yield* admin.execute(sql`update symmy_integration.shop_copies set asked_at = now() - interval '2 days'
          where tenant_id = ${tenantId}::uuid and legal_entity_id = ${legalEntityId}::uuid`);
        yield* answerAs('running');
        yield* attempt;
        expect(yield* rows).toMatchObject([{ askedEffectId: effectId, reason: null, state: 'due', tries: 0 }]);
        expect(yield* readAs(caller)).toMatchObject([{ kind: 'UNFINISHED' }]);
        yield* answerAs('succeeded');
        const [replayed] = yield* readAs(caller);
        assert.isOk(replayed);
        expect(replayed).toMatchObject({ codes: ['SKU-1'], kind: 'STOCK' });
        yield* record({ codes: [], copyIds: replayed.copyIds, outcome: 'HELD', reason: 'NO_PRICE' });
        // A later count of the item is tried, and one record of the item is enough when it is refused too.
        yield* admin.execute(sql`insert into symmy_integration.shop_copies
          (tenant_id, principal_id, legal_entity_id, codes, admission_id, asked_effect_id, asked_at)
          select ${tenantId}::uuid, ${scope.principalId}::uuid, ${legalEntityId}::uuid, array['SKU-1'], ${admissionId}::uuid,
            gen_random_uuid(), now() - interval '2 days'`);
        const [newer] = yield* readAs(caller);
        assert.isOk(newer);
        expect(newer).toMatchObject({ codes: ['SKU-1'], kind: 'STOCK' });
        yield* record({ codes: [], copyIds: newer.copyIds, outcome: 'HELD', reason: 'NO_PRICE' });
        expect((yield* rows).map(({ copyId }) => copyId)).toEqual(newer.copyIds);
        // A report of the product, and a write that brought no stock, leave it.
        const write = { attempt: { digest: 'f'.repeat(64), id: 'run', observedAt: {} }, catalogProductId: productId };
        const sendProduct = run(
          (store) => recordNow(store, [{ ...write, codes: [], copyIds: [], outcome: 'SENT' }]),
          caller,
        );
        const answered = ({ sentId }: SymmySentCopy, stockCodes: readonly string[] = []) => ({
          catalogProductId: productId,
          codes: ['SKU-1'],
          copyIds: [],
          outcome: 'COPIED' as const,
          sentIds: [sentId] as const,
          stockCodes,
        });
        const [standing] = yield* sendProduct;
        assert.isOk(standing);
        yield* record({ ...answered(standing), outcome: 'DIFFERS', reason: 'NO_PRICE', variants: 1 });
        const [next] = yield* sendProduct;
        assert.isOk(next);
        yield* record(answered(next));
        expect(yield* counts).toMatchObject({ differing: 0, stockHeld: 1 });
        // Neither does a write of a run that read Inventory before the stock was held: it can have brought an older count.
        yield* run(
          (store) => store.recordCopies({ copies: [answered(next, ['SKU-1'])], readAt: readBeforeHeld }),
          caller,
        );
        expect(yield* counts).toMatchObject({ stockHeld: 1 });
        yield* record(answered(next, ['SKU-1']));
        expect(yield* rows.pipe(Effect.map((left) => left.filter(({ state }) => state !== 'sent')))).toEqual([]);
        yield* admin
          .delete(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.legalEntityId, legalEntityId)));
        // More products are to be checked than one answer named before: a run checks a hundred.
        yield* admin.execute(sql`insert into symmy_integration.shop_copies
          (tenant_id, principal_id, legal_entity_id, catalog_product_id, check_only)
          select ${tenantId}::uuid, ${scope.principalId}::uuid, ${legalEntityId}::uuid, gen_random_uuid(), true
          from generate_series(1, 250)`);
        expect(yield* readAs(caller)).toHaveLength(100);
        yield* admin
          .delete(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.legalEntityId, legalEntityId)));

        // A backlog of old stock that is due since yesterday: what was asked now still comes up in the next read.
        yield* admin.execute(sql`insert into symmy_integration.shop_copies
          (tenant_id, principal_id, legal_entity_id, codes, admission_id, asked_effect_id, asked_at, retry_at, tries)
          select ${tenantId}::uuid, ${scope.principalId}::uuid, ${legalEntityId}::uuid, array['OLD-' || n], ${admissionId}::uuid,
            gen_random_uuid(), now() - interval '1 day' - n * interval '1 minute',
            now() - interval '1 day' - n * interval '1 minute', 1
          from generate_series(1, 300) n`);
        yield* attempt;
        const behind = yield* readAs(caller);
        expect(behind.some(({ codes, kind }) => kind === 'STOCK' && codes[0] === 'SKU-1')).toBe(true);
        expect(behind.filter(({ codes }) => codes[0]?.startsWith('OLD-') === true)).toHaveLength(99);
        yield* admin
          .delete(symmyShopCopies)
          .where(and(eq(symmyShopCopies.tenantId, tenantId), eq(symmyShopCopies.legalEntityId, legalEntityId)));

        // The import is erased: its codes go from every record, also from what failed or differs, and a copy of every
        // product takes the place of what only they named. An import that another record is of keeps its own.
        const catalogProductId = ProductUuidSchema.make(crypto.randomUUID());
        yield* attempt;
        yield* record(
          { codes: ['SKU-1'], copyIds: [], outcome: 'DIFFERS', reason: 'NOT_IN_CATALOG', variants: 0 },
          { catalogProductId, codes: ['SKU-1', 'SKU-2'], copyIds: [], outcome: 'FAILED', variants: 1 },
          { codes: [], copyIds: [], outcome: 'LISTED' },
        );
        const readBefore = (yield* readAs(caller)).find(({ kind }) => kind === 'STOCK');
        assert.isOk(readBefore);
        yield* admin
          .update(symmySyncAdmissions)
          .set({ executionPlan: sql`'{"items":[]}'::jsonb`, retentionReceipt: sql`'{"purgedAt":"2026-12-31"}'::jsonb` })
          .where(eq(symmySyncAdmissions.admissionId, admissionId));
        const named = yield* allRows;
        expect(named.flatMap(({ codes }) => codes ?? [])).toEqual(['SKU-2']);
        expect(named.find((row) => row.catalogProductId === catalogProductId)).toMatchObject({ state: 'failed' });
        for (const company of [legalEntityId, secondCompany]) {
          const left = yield* run((store) => store.recover(), { ...caller, legalEntityId: company });
          expect(asksForAll(left)).toMatchObject([{ copyIds: [expect.any(String)] }]);
        }
        // A copy that read the stock before brings no erased code back, and neither does the import sent again.
        yield* record({
          codes: readBefore.codes,
          copyIds: readBefore.copyIds,
          outcome: 'DIFFERS',
          reason: 'NOT_IN_CATALOG',
          variants: 0,
        });
        yield* attempt;
        expect((yield* allRows).flatMap(({ codes }) => codes ?? [])).toEqual(['SKU-2']);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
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
