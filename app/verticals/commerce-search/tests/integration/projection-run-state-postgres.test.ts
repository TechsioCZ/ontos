import type { SqlError } from 'effect/sql/SqlError';
import { NativeReadTestOwnerRegistration, makeNativeReadTestContext } from '@app/core-runtime/testing/native-reads';
import { NodeCrypto } from '@effect/platform-node';
import { searchProjectionStatusRead } from '../../src/api/search-projection-status.read.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  CoreSearchStructuredStore,
  TrustedPrincipalContextSchema,
  coreSearchGenerationPageFingerprint,
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
  findPostgresFailure,
  loadDatabaseConnectionPair,
  makeCoreSearchProjectionStoreLive,
  resolveCoreSearchStructuredProfile,
  scopedRoutineInvokerFromTransaction,
  DATABASE_POOLS,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration, ScopedRoutineInvoker } from '@app/core-runtime';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { CoreSearchCatchUpStore } from '@app/core-runtime/search/catch-up/contracts';
import { makeCoreSearchCatchUpLive } from '@app/core-runtime/search/catch-up/live';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchStructuredProfileSchema,
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeCoreSearchStructuredStoreLive } from '@app/core-runtime/search/structured/live';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { BusinessDefaultsCatalog } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import { buildGroupUnits } from '../../src/projection/groups/build.ts';
import type { GroupBuildPorts } from '../../src/projection/groups/build.ts';
import { catchUpGroupUnits } from '../../src/projection/groups/catch-up.ts';
import type { GroupCatchUpPorts } from '../../src/projection/groups/catch-up.ts';
import {
  groupRegistration,
  groupUnavailable,
  GroupUnitIdSchema,
  groupUnitState,
} from '../../src/projection/groups/units.ts';
import { ContentPageChoiceSchema } from '../../src/projection/groups/page-choice.ts';
import type { DesiredGroupUnit, GroupUnitState } from '../../src/projection/groups/units.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import {
  acknowledgeProjectionRequests,
  claimRunnerLease,
  enqueueProjectionRequest,
  makeRunState,
  noteRunnerWake,
  readProjectionRequests,
  readReconcileLanes,
  readReconcileSchedule,
  releaseRunnerLease,
  requestLaneRebuild,
  rotateProjectionRequests,
  writeReconcilePass,
} from '../../src/projection/run/run-state.ts';
import { catalogOf, changesAnswer, inventoryOf } from '../support/group-unit-fakes.ts';
import { standInDatabaseClock, withStandInDatabaseClock } from '../support/trusted-clock.ts';

const withReactivity = Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make);

const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const owner = 'runner-first';
const successor = 'runner-second';
const liveLease = 60_000;
const expired = '2000-01-01T00:00:00Z';
const profile = 'sample-profile';
const role = 'a.123456789abc';
const otherRole = 'a.abcdef123456';
const emptyBinding = '{}';
const knownLayout = '{"metricLayout":{"metrics":[],"metricBindings":{}}}';
const sealedPair = { activeRevision: '9007199254740993', invalidationRevision: '2' };
const issuedInterval = { validFrom: '2026-01-01T00:00:00.123456Z', validUntil: '2099-01-01T00:00:00.654321Z' };
const publicationWithoutDeadline = { ...issuedInterval, releaseDeadline: null };
const earlyDeadline = '2098-01-01T00:00:00.111111Z';
const replacementPair = { activeRevision: '9007199254740995', invalidationRevision: '9007199254740997' };
const changedPublication = {
  releaseDeadline: '2097-01-01T00:00:00.000000Z',
  validFrom: '2027-01-01T00:00:00.000000Z',
  validUntil: '2098-06-01T00:00:00.000000Z',
};
const definitionA = '10000000-0000-4000-8000-000000000001';
const definitionB = '10000000-0000-4000-8000-000000000002';
const bind = (definition: string) => `{"${role}":"${definition}"}`;
const applied = [{ applied: true }];
const receipt = (epoch: string) => [{ recovery_epoch: epoch }];
const queued = (kind: 'RECONCILE' | 'RECOVER') => ({
  request: { kind, languageTag: 'cs', marketId: 'sample-market', storefrontAppId: 'sample-store' },
  requestId: crypto.randomUUID(),
});
/** The serving lane and Category pointer of one slice, as the storefront would read them. */
const slicePointers = (admin: PgClient.PgClient, tenant: string, slice: string) =>
  admin<{ category: string | null; lane: string | null }>`select category_unit_id::text as category,
    serving_lane_id::text as lane
    from commerce_search.discovery_slices where tenant_id = ${tenant} and slice_id = ${slice}`;
const scope = <A, E, R>(client: PgClient.PgClient, tenant: string, seller: string, use: Effect.Effect<A, E, R>) =>
  client.withTransaction(
    client`select set_config('ontos.tenant_id', ${tenant}, true),
    set_config('ontos.legal_entity_id', ${seller}, true)`.pipe(Effect.andThen(use)),
  );
const fixture = Effect.gen(function* projectionFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* connect(connections.admin.connectionString);
  const first = yield* connect(connections.runtime.connectionString);
  const second = yield* connect(connections.runtime.connectionString);
  const [identity] = yield* first<{ role: string }>`select current_user as role`;
  expect(identity?.role).toBe('ontos_runtime');
  const tenant = crypto.randomUUID();
  const seed = Effect.fn('CommerceSearch.seedProjection')(function* seedProjection(
    seller: string,
    fingerprint = profile,
    market = 'sample-market',
  ) {
    const slice = crypto.randomUUID();
    const lane = crypto.randomUUID();
    const run = crypto.randomUUID();
    yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
      values (${tenant}, ${seller}, ${slice}, 'sample-store', ${market}, 'cs', 'B2C', 'GUEST', 'PLANNED', ${knownLayout}::jsonb)`;
    yield* admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenant}, ${slice}, ${lane}, ${fingerprint}, 'REQUESTED', '{}'::jsonb)`;
    return { lane, run, seller, slice };
  });
  const runner = (client: PgClient.PgClient, seller: string, runnerId: string, duration = liveLease) =>
    scope(
      client,
      tenant,
      seller,
      client`select * from commerce_search.commerce_search_acquire_runner_lease(
      ${tenant}, ${seller}, ${runnerId}, ${duration})`,
    );
  const claim = (
    client: PgClient.PgClient,
    seller: string,
    lane: string,
    run: string,
    runnerId: string,
    duration = liveLease,
    generationKey = crypto.randomUUID(),
  ) =>
    scope(
      client,
      tenant,
      seller,
      client<{ runId: string }>`select * from commerce_search.commerce_search_claim_slice_run(
      ${tenant}, ${seller}, ${lane}, ${run}, ${generationKey}, 1::bigint, ${runnerId}, ${duration})`,
    );
  const recover = (
    client: PgClient.PgClient,
    seller: string,
    runnerId: string,
    request: string,
    sessionSeller = seller,
  ) =>
    scope(
      client,
      tenant,
      sessionSeller,
      client`select * from commerce_search.commerce_search_recover_seller(
      ${tenant}, ${seller}, ${runnerId}, ${request})`,
    );
  const page = (seller: string, run: string, runnerId: string, fingerprint = 'page-proof') =>
    scope(
      first,
      tenant,
      seller,
      first`select * from commerce_search.commerce_search_record_run_page(${tenant}, ${seller}, ${run},
      0, null::jsonb, ${fingerprint}, 1, ${runnerId})`,
    );
  const finish = (seller: string, run: string, runnerId: string) =>
    scope(
      first,
      tenant,
      seller,
      first`select * from commerce_search.commerce_search_finish_run(${tenant}, ${seller}, ${run}, ${runnerId}, 'ACTIVATED')`,
    );
  const laneOperations = (client: PgClient.PgClient, seller: string) => {
    const run = <A, E, R>(statement: Effect.Effect<A, E, R>) => scope(client, tenant, seller, statement);
    return {
      enroll: (slice: string) =>
        run(client<{ sliceId: string }>`select * from commerce_search.commerce_search_upsert_slice_plan(
        ${tenant}, ${seller}, ${slice}, 'sample-store', 'sample-market', 'cs', ${knownLayout}::jsonb, null::uuid)`),
      promote: (lane: string, binding: string | null, fingerprint = profile) =>
        run(client`select * from commerce_search.commerce_search_promote_lane(
        ${tenant}, ${seller}, ${lane}, ${binding}::jsonb, 0, ${fingerprint}, '[]'::jsonb)`),
      request: (slice: string, lane: string, binding: string | null) =>
        run(client`select * from commerce_search.commerce_search_request_lane(
        ${tenant}, ${seller}, ${slice}, ${lane}, ${profile}, ${binding}::jsonb)`),
      retire: (slice: string) =>
        run(client`select * from commerce_search.commerce_search_retire_slice(${tenant}, ${seller}, ${slice})`),
      seal: (
        lane: string,
        binding: string | null,
        runnerId: string,
        revision: number,
        basis: string,
        pair: { readonly activeRevision: string | null; readonly invalidationRevision: string | null } = sealedPair,
        publication: typeof issuedInterval & { readonly releaseDeadline: string | null } = publicationWithoutDeadline,
      ) => {
        const stamp = 'proof';
        return run(client`select * from commerce_search.commerce_search_seal_lane(${tenant}, ${seller}, ${lane},
          jsonb_build_object('proof', ${basis}::text), ${crypto.randomUUID()}, ${stamp}, ${stamp}, ${stamp}, ${stamp},
          ${publication.validFrom}::timestamptz, ${publication.validUntil}::timestamptz,
          ${stamp}, ${runnerId}, ${revision}::bigint, ${binding}::jsonb,
          ${pair.activeRevision}::bigint, ${pair.invalidationRevision}::bigint, ${publication.releaseDeadline}::timestamptz)`);
      },
    };
  };
  const readSlice = (seller: string, slice: string) =>
    scope(
      first,
      tenant,
      seller,
      first`select state, serving_lane_id as lane, version_counter::text as version
      from commerce_search.discovery_slices where slice_id = ${slice}`,
    );
  const readLanes = (seller: string, slice: string) =>
    scope(
      first,
      tenant,
      seller,
      first`select lane_id as lane, attribute_role_bindings as binding, state, catalog_basis as basis,
      core_active_revision::text as "activeRevision", core_invalidation_revision::text as "invalidationRevision",
      to_char(valid_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "validFrom",
      to_char(valid_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "validUntil",
      to_char(release_deadline at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "releaseDeadline",
      seal_revision::text as revision from commerce_search.slice_lanes where slice_id = ${slice} order by lane_id`,
    );
  return {
    admin,
    claim,
    connections,
    finish,
    first,
    laneOperations,
    page,
    readLanes,
    readSlice,
    recover,
    runner,
    second,
    seed,
    tenant,
  };
});

it.live('arbitrates competing leases, recovers expiry and isolates all projection rows by seller', () =>
  Effect.gen(function* proof() {
    const { admin, claim, finish, first, laneOperations, page, readLanes, readSlice, runner, second, seed, tenant } =
      yield* fixture;
    const a = yield* seed(crypto.randomUUID());
    const b = yield* seed(crypto.randomUUID());
    expect(yield* runner(first, a.seller, owner)).toEqual([{ applied: true }]);
    const takeover = successor;
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired} where tenant_id = ${tenant} and selling_legal_entity_id = ${a.seller}`;
    expect(yield* runner(second, a.seller, takeover)).toEqual([{ applied: true }]);
    expect(yield* runner(second, b.seller, takeover)).toEqual([{ applied: true }]);
    expect(yield* claim(first, a.seller, a.lane, a.run, takeover)).toEqual([{ runId: a.run }]);
    expect(yield* claim(second, b.seller, b.lane, b.run, takeover)).toEqual([{ runId: b.run }]);
    expect(yield* page(a.seller, a.run, takeover)).toEqual([{ applied: true }]);
    expect(yield* page(b.seller, b.run, takeover)).toEqual([{ applied: true }]);

    const otherTenant = crypto.randomUUID();
    yield* Effect.forEach(
      [
        { column: 'slice_id', keys: [a.slice, b.slice], table: 'discovery_slices' },
        { column: 'selling_legal_entity_id', keys: [a.seller, b.seller], table: 'projection_runners' },
        { column: 'lane_id', keys: [a.lane, b.lane], table: 'slice_lanes' },
        { column: 'run_id', keys: [a.run, b.run], table: 'slice_runs' },
        { column: 'run_id', keys: [a.run, b.run], table: 'slice_run_pages' },
      ],
      ({ column, keys, table }) =>
        Effect.gen(function* verifyVisibleFixtures() {
          const visible = (tenantId: string, seller: string) =>
            scope(
              first,
              tenantId,
              seller,
              first.unsafe<{ id: string }>(
                `select ${column} as id from commerce_search.${table} where ${column} in ($1, $2)`,
                keys,
              ),
            );
          expect(yield* visible(tenant, a.seller)).toEqual([{ id: keys[0] }]);
          expect(yield* visible(tenant, '')).toEqual([]);
          expect(yield* visible(otherTenant, a.seller)).toEqual([]);
        }),
      { discard: true },
    );
    expect(
      yield* scope(
        first,
        tenant,
        a.seller,
        first`select * from commerce_search.commerce_search_next_slice_version(
      ${tenant}, ${a.seller}, ${b.slice})`,
      ),
    ).toEqual([]);
    const crossSeller = (statement: ReturnType<typeof first.unsafe>) => scope(first, tenant, a.seller, statement);
    expect(yield* claim(first, a.seller, b.lane, crypto.randomUUID(), takeover)).toEqual([]);
    expect(
      yield* crossSeller(first`select * from commerce_search.commerce_search_record_run_page(
      ${tenant}, ${a.seller}, ${b.run}, 1, null::jsonb, 'cross-seller', 1, ${takeover})`),
    ).toEqual([]);
    expect(
      yield* crossSeller(first`select * from commerce_search.commerce_search_finish_run(
      ${tenant}, ${a.seller}, ${b.run}, ${takeover}, 'ACTIVATED')`),
    ).toEqual([]);
    expect(
      yield* crossSeller(first`select * from commerce_search.commerce_search_retire_slice(
      ${tenant}, ${a.seller}, ${b.slice})`),
    ).toEqual([]);
    expect(
      yield* admin`select status, lease_owner as owner from commerce_search.slice_runs
      where tenant_id = ${tenant} and lane_id = ${b.lane}`,
    ).toEqual([{ owner: takeover, status: 'RUNNING' }]);
    expect(
      yield* admin`select page_index as page from commerce_search.slice_run_pages
      where tenant_id = ${tenant} and run_id = ${b.run}`,
    ).toEqual([{ page: 0 }]);
    expect(
      yield* admin`select state, serving_lane_id as lane from commerce_search.discovery_slices
      where tenant_id = ${tenant} and slice_id = ${b.slice}`,
    ).toEqual([{ lane: null, state: 'PLANNED' }]);
    const caller = laneOperations(first, a.seller);
    const target = laneOperations(second, b.seller);
    const binding = '{}';
    const fresh = crypto.randomUUID();
    // Give the caller a matching live runner and leave the target independently eligible for every operation.
    expect(yield* runner(first, a.seller, takeover)).toEqual(applied);
    const before = yield* readLanes(b.seller, b.slice);
    expect(yield* caller.request(b.slice, fresh, bind(definitionB))).toEqual([]);
    expect(yield* caller.seal(b.lane, binding, takeover, 0, 'foreign')).toEqual([]);
    expect(yield* readLanes(b.seller, b.slice)).toEqual(before);
    expect(yield* target.seal(b.lane, binding, takeover, 0, 'verified')).toEqual(applied);
    const verified = yield* readLanes(b.seller, b.slice);
    const unpromoted = yield* readSlice(b.seller, b.slice);
    expect(yield* caller.promote(b.lane, binding)).toEqual([]);
    expect(yield* readLanes(b.seller, b.slice)).toEqual(verified);
    expect(yield* readSlice(b.seller, b.slice)).toEqual(unpromoted);
    expect(yield* target.promote(b.lane, binding)).toEqual(applied);
    expect(yield* finish(b.seller, b.run, takeover)).toEqual(applied);
    const serving = yield* readLanes(b.seller, b.slice);
    expect(serving).toEqual(verified.map((row) => ({ ...row, state: 'SERVING' })));
    const reseal = (operations: typeof target) =>
      operations.seal(b.lane, binding, takeover, 1, 'replacement', replacementPair, changedPublication);
    const storedPublication = scope(
      second,
      tenant,
      b.seller,
      second`select row_to_json(l)::text as publication from commerce_search.slice_lanes l
      where l.slice_id = ${b.slice} and l.lane_id = ${b.lane}`,
    );
    const beforeReseal = yield* storedPublication;
    expect(beforeReseal).toHaveLength(1);
    expect(yield* reseal(caller)).toEqual([]);
    expect(yield* storedPublication).toEqual(beforeReseal);
    expect(yield* reseal(target)).toEqual(applied);
    expect(yield* readLanes(b.seller, b.slice)).toEqual(
      serving.map((row) => ({
        ...row,
        ...replacementPair,
        ...changedPublication,
        basis: { proof: 'replacement' },
        revision: '2',
      })),
    );
    const wrongContext = yield* Effect.flip(
      scope(
        first,
        tenant,
        a.seller,
        first`select * from commerce_search.commerce_search_next_slice_version(${tenant}, ${b.seller}, ${b.slice})`,
      ),
    );
    expect(Option.getOrNull(findPostgresFailure(wrongContext))?.code).toBe('42501');
    const forbiddenUpdate = yield* Effect.flip(
      scope(
        first,
        tenant,
        a.seller,
        first`update commerce_search.discovery_slices set version_counter = 999 where slice_id = ${b.slice}`,
      ),
    );
    expect(Option.getOrNull(findPostgresFailure(forbiddenUpdate))?.code).toBe('42501');
    expect(
      yield* scope(
        second,
        tenant,
        b.seller,
        second`select version_counter::text as version
      from commerce_search.discovery_slices where slice_id = ${b.slice}`,
      ),
    ).toEqual([{ version: '0' }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

const waitForBlock = (admin: PgClient.PgClient, pid: number, attempts = 500): Effect.Effect<void, SqlError | string> =>
  admin<{ blocked: boolean }>`select cardinality(pg_blocking_pids(${pid}::integer)) > 0 as blocked`.pipe(
    Effect.flatMap(([row]) => {
      if (row?.blocked === true) {
        return Effect.void;
      }
      if (attempts === 0) {
        return Effect.fail('projection operation did not block');
      }
      return waitForBlock(admin, pid, attempts - 1);
    }),
  );

const whileLocked = <A, E, R>(
  admin: PgClient.PgClient,
  pid: number,
  lock: Effect.Effect<unknown, E, R>,
  operation: Effect.Effect<A, E, R>,
  hold: Effect.Effect<unknown, E, R> = Effect.void,
) =>
  Effect.gen(function* projectionLockWait() {
    const fiber = yield* admin.withTransaction(
      Effect.gen(function* holdProjectionLock() {
        yield* lock;
        const pending = yield* Effect.forkScoped(operation);
        yield* waitForBlock(admin, pid);
        yield* hold;
        return pending;
      }),
    );
    return yield* Fiber.join(fiber);
  });

it.live('checks page and finish lease expiry after acquiring the run lock', () =>
  Effect.gen(function* proof() {
    const { admin, claim, finish, first, page, runner, second, seed, tenant } = yield* fixture;
    const [runtime] = yield* first<{ pid: number }>`select pg_backend_pid() as pid`;
    const check = (operation: typeof page) =>
      Effect.gen(function* checkOperation() {
        const { lane, run, seller } = yield* seed(crypto.randomUUID());
        expect(yield* runner(first, seller, owner)).toEqual(applied);
        expect(yield* claim(first, seller, lane, run, owner, 2000)).toEqual([{ runId: run }]);
        const lock = admin`select 1 from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run} for update`;
        const hold = Effect.gen(function* crossRecordedExpiry() {
          const clock = admin<{ live: boolean }>`select clock_timestamp() < lease_expires_at as live
            from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`;
          expect(yield* clock).toEqual([{ live: true }]);
          yield* admin`select pg_sleep(greatest(0, extract(epoch from lease_expires_at - clock_timestamp())) + 0.01)
            from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`;
          expect(yield* clock).toEqual([{ live: false }]);
        });
        expect(yield* whileLocked(admin, runtime?.pid ?? 0, lock, operation(seller, run, owner), hold)).toEqual([]);
        expect(
          yield* admin`select status from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`,
        ).toEqual([{ status: 'RUNNING' }]);
        expect(
          yield* admin`select page_index from commerce_search.slice_run_pages where tenant_id = ${tenant} and run_id = ${run}`,
        ).toEqual([]);
        expect(yield* claim(second, seller, lane, crypto.randomUUID(), successor)).toEqual([{ runId: run }]);
        expect(yield* operation(seller, run, successor)).toEqual([{ applied: true }]);
      });
    yield* check(page);
    yield* check(finish);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('grants full runner and slice lease durations after waiting for their locks', () =>
  Effect.gen(function* claimAfterLock() {
    const { admin, claim, first, runner, seed, tenant } = yield* fixture;
    const { lane, run, seller, slice } = yield* seed(crypto.randomUUID());
    const [backend] = yield* first<{ pid: number }>`select pg_backend_pid() as pid`;
    const duration = 500;
    const hold = admin`select pg_sleep(0.65)`;
    expect(yield* runner(first, seller, owner)).toEqual([{ applied: true }]);
    const runnerLock = admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(
      yield* whileLocked(admin, backend?.pid ?? 0, runnerLock, runner(first, seller, successor, duration), hold),
    ).toEqual([{ applied: true }]);
    expect(
      yield* admin`select lease_expires_at > clock_timestamp() as live
      from commerce_search.projection_runners where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`,
    ).toEqual([{ live: true }]);
    const sliceLock = admin`select 1 from commerce_search.discovery_slices
      where tenant_id = ${tenant} and slice_id = ${slice} for update`;
    expect(
      yield* whileLocked(admin, backend?.pid ?? 0, sliceLock, claim(first, seller, lane, run, owner, duration), hold),
    ).toEqual([{ runId: run }]);
    expect(
      yield* admin`select lease_expires_at > clock_timestamp() as live
      from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`,
    ).toEqual([{ live: true }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('starts a fresh run with a full lease when the conflicting run finishes during the wait', () =>
  Effect.gen(function* claimAfterRunFinishes() {
    const { admin, claim, finish, first, page, runner, second, seed, tenant } = yield* fixture;
    const { lane, run, seller } = yield* seed(crypto.randomUUID());
    const fresh = crypto.randomUUID();
    const duration = 1000;
    const [backend] = yield* second<{ pid: number }>`select pg_backend_pid() as pid`;
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* claim(first, seller, lane, run, owner)).toEqual([{ runId: run }]);
    const [pending, release] = yield* first.withTransaction(
      Effect.gen(function* finishWithoutReleasingRunLock() {
        expect(yield* finish(seller, run, owner)).toEqual(applied);
        const fiber = yield* Effect.forkScoped(claim(second, seller, lane, fresh, successor, duration));
        yield* waitForBlock(admin, backend?.pid ?? 0);
        yield* admin`select pg_sleep((${duration}::integer + 100)::double precision / 1000)`;
        const stamp = yield* admin<{ instant: string }>`select clock_timestamp()::text as instant`;
        return [fiber, stamp[0]?.instant] as const;
      }),
    );
    expect(yield* Fiber.join(pending)).toEqual([{ runId: fresh }]);
    expect(yield* page(seller, fresh, successor)).toEqual(applied);
    expect(
      yield* admin`select status from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`,
    ).toEqual([{ status: 'ACTIVATED' }]);
    expect(
      yield* admin`select status, lease_owner as owner,
        lease_expires_at >= ${release}::timestamptz + ${duration}::integer * interval '1 millisecond' as "fullLease"
      from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${fresh}`,
    ).toEqual([{ fullLease: true, owner: successor, status: 'RUNNING' }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('rejects SQL NULL lane bindings without treating them as empty maps', () =>
  Effect.gen(function* verifyNullableBinding() {
    const { admin, claim, first, laneOperations, readLanes, readSlice, runner, seed, tenant } = yield* fixture;
    const { lane, run, seller, slice } = yield* seed(crypto.randomUUID());
    const ops = laneOperations(first, seller);
    const missing = yield* Effect.flip(ops.request(slice, crypto.randomUUID(), null));
    expect(Option.getOrNull(findPostgresFailure(missing))?.code).toBe('23502');
    const malformed = yield* Effect.flip(ops.request(slice, crypto.randomUUID(), '{"invalid":"value"}'));
    expect(Option.getOrNull(findPostgresFailure(malformed))).toEqual({
      code: '23514',
      constraint: 'commerce_search_slice_lanes_attribute_role_bindings_ck',
    });
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* claim(first, seller, lane, run, owner)).toEqual([{ runId: run }]);
    const requested = yield* readLanes(seller, slice);
    expect(requested).toEqual([expect.objectContaining({ activeRevision: null, invalidationRevision: null })]);
    const sealWith = (activeRevision: string | null) =>
      ops.seal(lane, emptyBinding, owner, 0, 'missing-core', {
        activeRevision,
        invalidationRevision: null,
      });
    yield* Effect.forEach([null, '1'], (activeRevision) =>
      Effect.gen(function* rejectIncompleteSeal() {
        expect(yield* sealWith(activeRevision)).toEqual([]);
        expect(yield* readLanes(seller, slice)).toEqual(requested);
      }),
    );
    expect(yield* ops.seal(lane, null, owner, 0, 'null-binding')).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual(requested);
    expect(yield* ops.seal(lane, emptyBinding, owner, 0, 'empty-binding')).toEqual(applied);
    const verified = yield* readLanes(seller, slice);
    const clearRevision = (activeRevision: string | null) =>
      Effect.flip(admin`update commerce_search.slice_lanes
      set core_active_revision = ${activeRevision}::bigint, core_invalidation_revision = null
      where tenant_id = ${tenant} and lane_id = ${lane}`);
    expect(Option.getOrNull(findPostgresFailure(yield* clearRevision(sealedPair.activeRevision)))?.code).toBe('23514');
    const planned = yield* readSlice(seller, slice);
    const configurationHead = admin`select active_generation from commerce_search.configuration_heads
      where tenant_id = ${tenant}`;
    expect(yield* configurationHead).toEqual([]);
    expect(yield* ops.promote(lane, null)).toEqual([]);
    expect(yield* configurationHead).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual(verified);
    expect(yield* readSlice(seller, slice)).toEqual(planned);
    expect(yield* ops.promote(lane, emptyBinding)).toEqual(applied);
    expect(Option.getOrNull(findPostgresFailure(yield* clearRevision(null)))?.code).toBe('23514');
    expect(yield* readLanes(seller, slice)).toEqual([expect.objectContaining({ ...sealedPair, state: 'SERVING' })]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('requires the full definition binding to seal and replace a serving lane', () =>
  Effect.gen(function* verifyBindingReplacement() {
    const { claim, first, laneOperations, readLanes, readSlice, runner } = yield* fixture;
    const seller = crypto.randomUUID();
    const slice = crypto.randomUUID();
    const laneA = crypto.randomUUID();
    const laneB = crypto.randomUUID();
    const a = `{"${role}":"${definitionA}","${otherRole}":"${definitionB}"}`;
    const reversed = `{"${otherRole}":"${definitionB}","${role}":"${definitionA}"}`;
    const duplicate = crypto.randomUUID();
    const b = bind(definitionB);
    const ops = laneOperations(first, seller);
    expect(yield* ops.enroll(slice)).toEqual([{ sliceId: slice }]);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* ops.request(slice, laneA, a)).toEqual(applied);
    expect(yield* ops.request(slice, duplicate, reversed)).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual([
      expect.objectContaining({ binding: { [otherRole]: definitionB, [role]: definitionA }, lane: laneA }),
    ]);
    expect(yield* claim(first, seller, laneA, laneA, owner)).toEqual([{ runId: laneA }]);
    expect(yield* ops.seal(laneA, a, owner, 0, 'first')).toEqual(applied);
    expect(yield* ops.promote(laneA, a)).toEqual(applied);
    expect(yield* ops.request(slice, laneB, b)).toEqual(applied);
    expect(yield* readLanes(seller, slice)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          binding: { [otherRole]: definitionB, [role]: definitionA },
          lane: laneA,
          state: 'SERVING',
        }),
        expect.objectContaining({ binding: { [role]: definitionB }, lane: laneB, state: 'REQUESTED' }),
      ]),
    );
    expect(yield* claim(first, seller, laneB, laneB, owner)).toEqual([{ runId: laneB }]);
    expect(yield* ops.seal(laneB, a, owner, 0, 'wrong')).toEqual([]);
    expect(yield* ops.seal(laneB, b, owner, 0, 'replacement')).toEqual(applied);
    expect(yield* ops.promote(laneB, a)).toEqual([]);
    expect(yield* readSlice(seller, slice)).toEqual([{ lane: laneA, state: 'ACTIVE', version: '0' }]);
    expect(yield* ops.promote(laneB, b)).toEqual(applied);
    expect(yield* readSlice(seller, slice)).toEqual([{ lane: laneB, state: 'ACTIVE', version: '0' }]);
    expect(yield* readLanes(seller, slice)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lane: laneA, state: 'RETIRED' }),
        expect.objectContaining({ lane: laneB, state: 'SERVING' }),
      ]),
    );
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('keeps the serving lane through stale seller promotions, then claims a clean replacement exactly once', () =>
  Effect.gen(function* sellerLaneFreshness() {
    const { admin, claim, finish, first, laneOperations, readLanes, readSlice, runner, seed, tenant } = yield* fixture;
    const { lane: serving, run, seller, slice } = yield* seed(crypto.randomUUID());
    const ops = laneOperations(first, seller);
    const candidate = crypto.randomUUID();
    const replacement = crypto.randomUUID();
    const binding = bind(definitionA);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* claim(first, seller, serving, run, owner)).toEqual([{ runId: run }]);
    expect(yield* ops.seal(serving, emptyBinding, owner, 0, 'original')).toEqual(applied);
    expect(yield* finish(seller, run, owner)).toEqual(applied);
    expect(yield* ops.promote(serving, emptyBinding)).toEqual(applied);
    const active = yield* readSlice(seller, slice);

    expect(yield* ops.request(slice, candidate, binding)).toEqual(applied);
    expect(yield* claim(first, seller, candidate, candidate, owner)).toEqual([{ runId: candidate }]);
    expect(yield* ops.seal(candidate, binding, owner, 0, 'candidate')).toEqual(applied);
    expect(yield* finish(seller, candidate, owner)).toEqual(applied);
    expect(yield* ops.request(slice, replacement, binding)).toEqual([]);
    const refuse = Effect.gen(function* refuseStalePromotion() {
      const before = yield* readLanes(seller, slice);
      expect(yield* ops.promote(candidate, binding)).toEqual([]);
      expect(yield* readLanes(seller, slice)).toEqual(before);
      expect(yield* readSlice(seller, slice)).toEqual(active);
    });
    yield* admin`update commerce_search.slice_lanes set valid_from = clock_timestamp() + interval '1 day',
      valid_until = clock_timestamp() + interval '2 days' where tenant_id = ${tenant} and lane_id = ${candidate}`;
    yield* refuse;
    yield* admin`update commerce_search.slice_lanes set valid_from = clock_timestamp() - interval '1 day',
      valid_until = clock_timestamp(), release_deadline = clock_timestamp() + interval '1 day'
      where tenant_id = ${tenant} and lane_id = ${candidate}`;
    yield* refuse;

    // The seal is current when promotion starts. Its release edge commits after the statement has blocked.
    yield* admin`update commerce_search.slice_lanes set valid_until = clock_timestamp() + interval '2 days'
      where tenant_id = ${tenant} and lane_id = ${candidate}`;
    const [runtime] = yield* first<{ pid: number }>`select pg_backend_pid() as pid`;
    const lock = admin`select 1 from commerce_search.slice_lanes
      where tenant_id = ${tenant} and lane_id = ${candidate} for update`;
    const expire = admin`update commerce_search.slice_lanes set release_deadline = clock_timestamp()
      where tenant_id = ${tenant} and lane_id = ${candidate}`;
    expect(yield* whileLocked(admin, runtime?.pid ?? 0, lock, ops.promote(candidate, binding), expire)).toEqual([]);
    yield* refuse;
    expect(yield* ops.request(slice, candidate, binding)).toEqual([]);
    expect(yield* ops.request(slice, replacement, binding)).toEqual(applied);
    expect(yield* ops.request(slice, crypto.randomUUID(), binding)).toEqual([]);
    expect(yield* readSlice(seller, slice)).toEqual(active);
    expect(yield* readLanes(seller, slice)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lane: serving, state: 'SERVING' }),
        expect.objectContaining({ lane: candidate, state: 'RETIRED' }),
        expect.objectContaining({
          activeRevision: null,
          basis: null,
          lane: replacement,
          releaseDeadline: null,
          revision: '0',
          state: 'REQUESTED',
        }),
      ]),
    );
    expect(yield* claim(first, seller, replacement, replacement, owner)).toEqual([{ runId: replacement }]);
    expect(yield* ops.seal(replacement, binding, owner, 0, 'replacement')).toEqual(applied);
    expect(yield* ops.promote(replacement, binding)).toEqual(applied);
    expect(yield* readSlice(seller, slice)).toEqual([{ lane: replacement, state: 'ACTIVE', version: '0' }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('denies a former runner and a stale revision independently when resealing a serving lane', () =>
  Effect.gen(function* verifySealOwnership() {
    const { admin, claim, finish, first, laneOperations, readLanes, readSlice, runner, second, seed, tenant } =
      yield* fixture;
    const { lane, run, seller, slice } = yield* seed(crypto.randomUUID());
    const ops = laneOperations(first, seller);
    const binding = '{}';
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* claim(first, seller, lane, run, owner)).toEqual([{ runId: run }]);
    const publication = { ...issuedInterval, releaseDeadline: earlyDeadline };
    expect(yield* ops.seal(lane, binding, owner, 0, 'original', sealedPair, publication)).toEqual(applied);
    const original = { ...sealedPair, ...publication, basis: { proof: 'original' }, binding: {}, lane, revision: '1' };
    expect(yield* readLanes(seller, slice)).toEqual([{ ...original, state: 'VERIFIED' }]);
    expect(yield* ops.promote(lane, binding)).toEqual(applied);
    expect(yield* finish(seller, run, owner)).toEqual(applied);
    expect(yield* readLanes(seller, slice)).toEqual([{ ...original, state: 'SERVING' }]);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* runner(second, seller, successor)).toEqual(applied);
    expect(yield* ops.seal(lane, binding, successor, 1, 'successor', replacementPair)).toEqual(applied);
    expect(yield* readLanes(seller, slice)).toEqual([
      {
        ...original,
        ...replacementPair,
        basis: { proof: 'successor' },
        releaseDeadline: null,
        revision: '2',
        state: 'SERVING',
      },
    ]);
    expect(yield* ops.seal(lane, binding, successor, 2, 'restored-edge', sealedPair, publication)).toEqual(applied);
    const lanes = [{ ...original, basis: { proof: 'restored-edge' }, revision: '3', state: 'SERVING' }];
    const active = [{ lane, state: 'ACTIVE', version: '0' }];
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* ops.seal(lane, binding, owner, 3, 'former-owner', replacementPair, changedPublication)).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* readSlice(seller, slice)).toEqual(active);
    expect(yield* ops.seal(lane, binding, successor, 2, 'stale-revision', replacementPair, changedPublication)).toEqual(
      [],
    );
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* readSlice(seller, slice)).toEqual(active);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

const installCoreAuthority = Effect.fn('CommerceSearchTest.installCoreAuthority')(function* installCoreAuthority(
  admin: PgClient.PgClient,
) {
  const revision = 'a'.repeat(64);
  yield* admin`select pg_advisory_lock(hashtextextended('ontos.search-test-authority', 0))`;
  yield* admin`create temporary table lane_test_saved_authority as
    select * from core.application_composition_authority where authority_key = 'active'`;
  yield* Effect.addFinalizer(() =>
    admin
      .withTransaction(
        Effect.gen(function* restoreAuthority() {
          yield* admin`delete from core.application_composition_authority where authority_key = 'active'`;
          yield* admin`insert into core.application_composition_authority select * from lane_test_saved_authority`;
        }),
      )
      .pipe(
        Effect.andThen(admin`select pg_advisory_unlock(hashtextextended('ontos.search-test-authority', 0))`),
        Effect.orDie,
      ),
  );
  yield* admin`insert into core.application_composition_authority
    (authority_key, revision, phase, valid_until, subscriptions_json)
    values ('active', ${revision}, 'active', clock_timestamp() + interval '1 hour', '[]'::jsonb)
    on conflict (authority_key) do update set revision = excluded.revision, phase = excluded.phase,
      valid_until = excluded.valid_until, subscriptions_json = excluded.subscriptions_json`;
  return revision;
});

it.live('withholds a fenced Core page between Core commit and the seller seal CAS', () =>
  Effect.gen(function* verifyPublicationWindow() {
    const {
      admin,
      claim,
      connections,
      first,
      laneOperations,
      page: recordPage,
      readLanes,
      readSlice,
      recover,
      runner,
      second,
      seed,
      tenant,
    } = yield* fixture;
    const structuredProfile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
      analyzer: { kind: 'none' },
      exactTitle: true,
      formatVersion: 2,
      language: 'cs',
      metrics: [],
      roles: [{ key: 'title', typo: false, weightClass: 'A' }],
    });
    const profileFingerprint = coreSearchStructuredProfileFingerprint(structuredProfile);
    const { lane, run, seller, slice } = yield* seed(crypto.randomUUID(), profileFingerprint);
    const staging = yield* seed(seller, profileFingerprint, 'staging-market');
    const other = yield* seed(crypto.randomUUID(), profileFingerprint);
    const compositionRevision = yield* installCoreAuthority(admin);
    const slug = `lane-test-${tenant}`;
    yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenant}, ${slug}, 'Lane publication test', 'active', 'cs')`;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* cleanCoreFixture() {
        yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenant}`;
        yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenant}`;
        yield* admin`delete from core.search_index_entries where tenant_id = ${tenant}`;
        yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenant}`;
        yield* admin`delete from core.tenants where tenant_id = ${tenant}`;
      }).pipe(Effect.orDie),
    );
    const unit = yield* discoveryProjectionUnit({ laneId: lane, tenantId: tenant });
    const stagingUnit = yield* discoveryProjectionUnit({ laneId: staging.lane, tenantId: tenant });
    const otherUnit = yield* discoveryProjectionUnit({ laneId: other.lane, tenantId: tenant });
    const lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)({
      actualLanguage: 'cs',
      consumer: 'commerce-search',
      storefrontId: 'sample-store',
      tenantId: tenant,
    });
    const registrations: readonly CoreSearchProjectionRegistration[] = [
      {
        projectionKey: unit.projection.projectionKey,
        sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
        structured: { lexicalScope: () => lexicalScope, profile: () => structuredProfile },
        validateCoverage: () => Effect.void,
        workers: [discoveryProjectionWorker],
        writerModuleKey: unit.projection.writerModuleKey,
      },
    ];
    const worker = attestOutboxWorkerHandlerContext({
      attemptNumber: 1,
      claimId: lane,
      compositionRevision,
      consumerModuleKey: unit.projection.writerModuleKey,
      deliveryId: lane,
      domainEventId: lane,
      legalEntityScope: 'required',
      messageId: lane,
      ...discoveryProjectionWorker,
      tenantId: tenant,
      tenantSequenceNo: 1n,
    });
    const operational = {
      ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authBindingId: crypto.randomUUID(),
        authContextRef: 'better-auth-session:lane-publication',
        authMethod: 'session',
        principalId: crypto.randomUUID(),
        tenantId: tenant,
      })),
      correlationId: lane,
    };
    const writerDb = yield* makeCoreDatabase(connections.runtime, {
      ...DATABASE_POOLS.ownerRequest,
      maxConnections: 1,
    });
    const readerDb = yield* makeCoreDatabase(connections.runtime, {
      ...DATABASE_POOLS.ownerRequest,
      maxConnections: 1,
    });
    const projection = Context.get(
      yield* Layer.build(
        makeCoreSearchProjectionStoreLive(registrations).pipe(Layer.provide(Layer.succeed(CoreDatabase, writerDb))),
      ),
      CoreSearchProjectionStore,
    );
    const structured = Context.get(
      yield* Layer.build(
        makeCoreSearchStructuredStoreLive(registrations).pipe(Layer.provide(Layer.succeed(CoreDatabase, readerDb))),
      ),
      CoreSearchStructuredStore,
    );
    const product = (title: string) =>
      Schema.decodeUnknownEffect(CoreSearchProjectionDocumentSchema)({
        archived: false,
        facets: [],
        metadata: [],
        projectionVersion: '1',
        ref: {
          moduleId: unit.moduleId,
          resourceId: crypto.randomUUID(),
          resourceType: unit.resourceType,
          tenantId: tenant,
        },
        searchableText: [],
        structured: {
          codes: [],
          facets: [],
          fields: [{ role: 'title', text: title }],
          members: [],
          metrics: [],
        },
        title,
      });
    const otherProduct = yield* product('Independent seller product');
    const publishCore = Effect.fn('CommerceSearchTest.publishCore')(function* publishCore(
      rebuildVersion: string,
      expectedActiveRevision: string,
      expectedInvalidationRevision: string,
      targetUnit = unit,
      documents: readonly (typeof otherProduct)[] = [],
    ) {
      const args = {
        ...targetUnit,
        expectedActiveRevision,
        expectedInvalidationRevision,
        generationKey: crypto.randomUUID(),
      };
      const started = yield* projection.rebuildGeneration({ ...args, kind: 'begin', rebuildVersion }, worker);
      const staged =
        documents.length === 0
          ? started
          : yield* projection.rebuildGeneration(
              { ...targetUnit, documents, generationKey: args.generationKey, kind: 'stage', page: 0 },
              worker,
            );
      yield* projection.rebuildGeneration(
        {
          ...args,
          coverage: { current: true },
          expectedDigest: staged.digest,
          expectedDocumentCount: staged.documentCount,
          kind: 'activate',
        },
        worker,
      );
      const committed = yield* projection.readGenerationForWorker(targetUnit, worker);
      expect(committed.activeGenerationKey).toBe(args.generationKey);
      return { activeRevision: committed.activeRevision, invalidationRevision: committed.invalidationRevision };
    });
    const readPage = (target: typeof unit, binding: string) =>
      structured.queryPage(
        {
          binding,
          counts: [],
          filters: [],
          include: { matchedMembers: 0, total: true },
          order: { kind: 'name' },
          pageSize: 3,
          profileFingerprint,
          unit: target,
        },
        operational,
      );
    const read = Effect.gen(function* readServingPage() {
      const [stored] = yield* scope(
        second,
        tenant,
        seller,
        second<{
          activeRevision: string;
          invalidationRevision: string;
        }>`select l.core_active_revision::text as "activeRevision", l.core_invalidation_revision::text as "invalidationRevision"
        from commerce_search.discovery_slices s join commerce_search.slice_lanes l
          on l.tenant_id = s.tenant_id and l.lane_id = s.serving_lane_id
        where s.slice_id = ${slice} and l.state = 'SERVING'`,
      );
      const page = yield* readPage(unit, lane);
      const matches =
        stored?.activeRevision === page.basis.activeRevision &&
        stored.invalidationRevision === page.basis.invalidationRevision;
      return { admitted: matches ? Option.some(page) : Option.none(), page, stored };
    });
    const ops = laneOperations(first, seller);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* claim(first, seller, lane, run, owner)).toEqual([{ runId: run }]);
    const initial = yield* publishCore('1', '0', '0');
    expect(yield* ops.seal(lane, emptyBinding, owner, 0, 'initial-core', initial)).toEqual(applied);
    expect(yield* ops.promote(lane, emptyBinding, profileFingerprint)).toEqual(applied);
    const otherOps = laneOperations(first, other.seller);
    expect(yield* runner(first, other.seller, owner)).toEqual(applied);
    expect(yield* claim(first, other.seller, other.lane, other.run, owner)).toEqual([{ runId: other.run }]);
    const otherCore = yield* publishCore('1', '0', '0', otherUnit, [otherProduct]);
    const otherIds = readPage(otherUnit, other.lane).pipe(
      Effect.map((page) => page.hits.map(({ document }) => document.ref.resourceId)),
    );
    expect(yield* otherOps.seal(other.lane, emptyBinding, owner, 0, 'other-core', otherCore)).toEqual(applied);
    expect(yield* otherOps.promote(other.lane, emptyBinding, profileFingerprint)).toEqual(applied);
    const barrier = yield* Deferred.make<boolean>();
    const committed = yield* Deferred.make<boolean>();
    const writer = yield* Effect.forkScoped(
      Effect.gen(function* publishUnderLease() {
        yield* projection.invalidate({ ...unit, changeKey: 'lane-publication-test' }, worker);
        const invalidated = yield* projection.readGenerationForWorker(unit, worker);
        const pair = yield* publishCore('2', invalidated.activeRevision, invalidated.invalidationRevision);
        yield* Deferred.succeed(committed, true);
        yield* Deferred.await(barrier);
        return yield* ops.seal(lane, emptyBinding, owner, 1, 'committed-core', pair);
      }),
    );
    yield* Effect.raceFirst(Deferred.await(committed), Fiber.join(writer));
    const before = yield* read;
    expect(before.stored).toEqual(initial);
    expect(before.page.hits).toEqual([]);
    expect(before.admitted).toEqual(Option.none());
    expect(before.stored?.activeRevision).not.toBe(before.page.basis.activeRevision);
    expect(before.stored?.invalidationRevision).not.toBe(before.page.basis.invalidationRevision);
    yield* Deferred.succeed(barrier, true);
    expect(yield* Fiber.join(writer)).toEqual(applied);
    const after = yield* read;
    expect(after.page).toEqual(before.page);
    expect(after.admitted).toEqual(Option.some(after.page));
    expect(after.stored).toEqual({
      activeRevision: after.page.basis.activeRevision,
      invalidationRevision: after.page.basis.invalidationRevision,
    });
    const retained = yield* product('Existing product');
    const unseen = yield* product('New product');
    const beginInventory = Effect.fn('CommerceSearchTest.beginInventory')(function* beginInventory(
      rebuildVersion: string,
      expectedDocumentCount: number,
    ) {
      const current = yield* projection.readGenerationForWorker(unit, worker);
      const target = {
        ...unit,
        expectedActiveRevision: current.activeRevision,
        expectedInvalidationRevision: current.invalidationRevision,
        generationKey: crypto.randomUUID(),
      };
      yield* projection.rebuildGeneration({ ...target, expectedDocumentCount, kind: 'begin', rebuildVersion }, worker);
      const stage = (page: number, documents: readonly (typeof retained)[]) =>
        projection.rebuildGeneration(
          { ...unit, documents, generationKey: target.generationKey, kind: 'stage', page },
          worker,
        );
      const activate = (progress: { readonly digest: string; readonly documentCount: number }) =>
        projection.rebuildGeneration(
          {
            ...target,
            coverage: { current: true },
            expectedDigest: progress.digest,
            expectedDocumentCount: progress.documentCount,
            kind: 'activate',
          },
          worker,
        );
      const rows = admin`select source_resource_id as resource from core.search_index_entries where tenant_id = ${tenant} and generation_key = ${target.generationKey} order by title`;
      return { activate, key: target.generationKey, rows, stage };
    });
    const servingIds = read.pipe(Effect.map(({ page }) => page.hits.map(({ document }) => document.ref.resourceId)));
    const baseline = yield* beginInventory('3', 1);
    yield* baseline.activate(yield* baseline.stage(0, [retained]));
    const prior = yield* projection.readGenerationForWorker(unit, worker);
    expect(prior.activeGenerationKey).toBe(baseline.key);
    expect(yield* ops.seal(lane, emptyBinding, owner, 2, 'inventory', prior)).toEqual(applied);
    expect(yield* servingIds).toEqual([retained.ref.resourceId]);
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    const partial = yield* beginInventory('4', 3);
    const firstPage = yield* partial.stage(0, [unseen]);
    expect(yield* Effect.flip(partial.activate(firstPage))).toMatchObject({
      reason: expect.any(String),
    });
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    // The second row collides with page zero after the first row has been written.
    expect(yield* Effect.flip(partial.stage(1, [retained, unseen]))).toMatchObject({
      reason: expect.any(String),
    });
    expect(yield* partial.rows).toEqual([{ resource: unseen.ref.resourceId }]);
    expect(yield* baseline.rows).toEqual([{ resource: retained.ref.resourceId }]);
    expect(yield* servingIds).toEqual([retained.ref.resourceId]);
    expect(Option.isSome((yield* read).admitted)).toBe(true);
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    const complete = yield* partial.stage(1, [retained, yield* product('Stale product')]);
    yield* projection.invalidate({ ...unit, changeKey: 'inventory-changed' }, worker);
    expect(yield* Effect.flip(partial.activate(complete))).toMatchObject({
      reason: expect.any(String),
    });
    expect((yield* projection.readGenerationForWorker(unit, worker)).activeGenerationKey).toBe(baseline.key);
    expect(yield* baseline.rows).toEqual([{ resource: retained.ref.resourceId }]);
    expect(Schema.is(CoreSearchProjectionUnavailable)(yield* Effect.flip(read))).toBe(true);
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    const fresh = yield* beginInventory('5', 2);
    yield* fresh.activate(yield* fresh.stage(0, [retained, unseen]));
    const restored = yield* projection.readGenerationForWorker(unit, worker);
    expect(restored.activeGenerationKey).toBe(fresh.key);
    expect(yield* ops.seal(lane, emptyBinding, owner, 3, 'fresh-inventory', restored)).toEqual(applied);
    expect(Option.isSome((yield* read).admitted)).toBe(true);
    expect(yield* servingIds).toEqual([retained.ref.resourceId, unseen.ref.resourceId]);
    expect(yield* projection.readGenerationForWorker(otherUnit, worker)).toMatchObject(otherCore);
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    const generation = yield* projection.readGenerationForWorker(unit, worker);
    const stagedKey = crypto.randomUUID();
    expect(yield* claim(first, seller, staging.lane, staging.run, owner, liveLease, stagedKey)).toEqual([
      { runId: staging.run },
    ]);
    yield* projection.rebuildGeneration(
      {
        ...stagingUnit,
        expectedActiveRevision: '0',
        expectedDocumentCount: 2,
        expectedInvalidationRevision: '0',
        generationKey: stagedKey,
        kind: 'begin',
        rebuildVersion: '1',
      },
      worker,
    );
    const title = 'Restored staged product';
    const resourceId = crypto.randomUUID();
    const documents = yield* Schema.decodeUnknownEffect(Schema.Array(CoreSearchProjectionDocumentSchema))([
      {
        archived: false,
        facets: [],
        metadata: [],
        projectionVersion: '1',
        ref: { moduleId: stagingUnit.moduleId, resourceId, resourceType: stagingUnit.resourceType, tenantId: tenant },
        searchableText: [],
        structured: { codes: [], facets: [], fields: [{ role: 'title', text: title }], members: [], metrics: [] },
        title,
      },
    ]);
    const stagedPage = yield* projection.rebuildGeneration(
      { ...stagingUnit, documents, generationKey: stagedKey, kind: 'stage', page: 0 },
      worker,
    );
    expect(stagedPage.documentCount).toBe(1);
    const fingerprint = coreSearchGenerationPageFingerprint(documents);
    expect(yield* recordPage(seller, staging.run, owner, fingerprint)).toEqual(applied);
    const storedPage = admin`select r.generation_key as generation, to_jsonb(p) as receipt
      from commerce_search.slice_runs r join commerce_search.slice_run_pages p using (tenant_id, run_id)
      where r.tenant_id = ${tenant} and r.run_id = ${staging.run}`;
    const beforePage = yield* storedPage;
    expect(beforePage).toEqual([
      { generation: stagedKey, receipt: expect.objectContaining({ document_count: 1, fingerprint, page_index: 0 }) },
    ]);
    const storedDocuments = admin`select source_resource_id as resource, title from core.search_index_entries
      where tenant_id = ${tenant} and generation_key = ${stagedKey} order by source_resource_id`;
    const beforeDocuments = yield* storedDocuments;
    expect(beforeDocuments).toEqual([{ resource: resourceId, title }]);
    const stagingGeneration = yield* projection.readGenerationForWorker(stagingUnit, worker);
    expect(yield* ops.seal(staging.lane, emptyBinding, owner, 0, 'staged-core', stagingGeneration)).toEqual(applied);
    const coreBytes = admin`select to_jsonb(r) as basis from core.search_projection_rebuilds r
      where r.tenant_id = ${tenant} order by r.slice_key`;
    const beforeCore = yield* coreBytes;
    const otherGeneration = yield* projection.readGenerationForWorker(otherUnit, worker);
    expect(beforeCore).toEqual(
      expect.arrayContaining([
        {
          basis: expect.objectContaining({
            active_generation_key: stagingGeneration.activeGenerationKey,
            staging_json: expect.objectContaining({ documentCount: 1, generationKey: stagedKey, nextPage: 1 }),
          }),
        },
        { basis: expect.objectContaining({ active_generation_key: generation.activeGenerationKey }) },
        { basis: expect.objectContaining({ active_generation_key: otherGeneration.activeGenerationKey }) },
      ]),
    );
    expect(beforeCore).toHaveLength(3);
    expect(yield* recover(first, seller, owner, crypto.randomUUID())).toEqual(receipt('1'));
    expect(yield* readSlice(seller, slice)).toEqual([{ lane: null, state: 'PLANNED', version: '0' }]);
    expect(yield* readLanes(seller, staging.slice)).toEqual([
      expect.objectContaining({ lane: staging.lane, state: 'RETIRED' }),
    ]);
    expect(yield* readSlice(other.seller, other.slice)).toEqual([{ lane: other.lane, state: 'ACTIVE', version: '0' }]);
    expect(yield* coreBytes).toEqual(beforeCore);
    expect(yield* storedDocuments).toEqual(beforeDocuments);
    expect(yield* storedPage).toEqual(beforePage);
    expect(yield* otherIds).toEqual([otherProduct.ref.resourceId]);
    expect(yield* projection.readGenerationForWorker(otherUnit, worker)).toEqual(otherGeneration);
  }).pipe(
    Effect.provideService(DatabaseIdentityEnrollmentContext, defineDatabaseIdentityEnrollment([])),
    withReactivity,
    withStandInDatabaseClock,
  ),
);

it.live('serializes request and retirement in both orders and re-enrolls without reviving old lanes', () =>
  Effect.gen(function* verifyRetirementOrder() {
    const { admin, claim, first, laneOperations, readLanes, readSlice, runner, second, seed, tenant } = yield* fixture;
    const [backend] = yield* second<{ pid: number }>`select pg_backend_pid() as pid`;
    yield* Effect.forEach(
      [true, false],
      (requestFirst) =>
        Effect.gen(function* verifyRetirement() {
          const { lane, run, seller, slice } = yield* seed(crypto.randomUUID());
          const ops = laneOperations(first, seller);
          const competing = laneOperations(second, seller);
          const binding = '{}';
          const alternate = bind(definitionA);
          const pendingLane = crypto.randomUUID();
          const fresh = crypto.randomUUID();
          expect(yield* runner(first, seller, owner)).toEqual(applied);
          expect(yield* claim(first, seller, lane, run, owner)).toEqual([{ runId: run }]);
          expect(yield* ops.seal(lane, binding, owner, 0, 'old')).toEqual(applied);
          expect(yield* ops.promote(lane, binding)).toEqual(applied);
          expect(
            yield* scope(
              first,
              tenant,
              seller,
              first`select * from commerce_search.commerce_search_next_slice_version(
        ${tenant}, ${seller}, ${slice})`,
            ),
          ).toEqual([{ version: '1' }]);
          const pending = yield* first.withTransaction(
            Effect.gen(function* holdSliceLock() {
              expect(yield* requestFirst ? ops.request(slice, pendingLane, alternate) : ops.retire(slice)).toEqual(
                applied,
              );
              const blocked = yield* Effect.forkScoped(
                requestFirst ? competing.retire(slice) : competing.request(slice, pendingLane, alternate),
              );
              yield* waitForBlock(admin, backend?.pid ?? 0);
              return blocked;
            }),
          );
          expect(yield* Fiber.join(pending)).toEqual(requestFirst ? applied : []);
          expect(yield* readSlice(seller, slice)).toEqual([{ lane: null, state: 'RETIRED', version: '1' }]);
          const retired = yield* readLanes(seller, slice);
          expect(retired).toHaveLength(requestFirst ? 2 : 1);
          expect(retired).toEqual(expect.arrayContaining([expect.objectContaining({ lane, state: 'RETIRED' })]));
          if (requestFirst) {
            expect(retired).toEqual(
              expect.arrayContaining([expect.objectContaining({ lane: pendingLane, state: 'RETIRED' })]),
            );
          }
          expect(yield* ops.enroll(crypto.randomUUID())).toEqual([{ sliceId: slice }]);
          expect(yield* readSlice(seller, slice)).toEqual([{ lane: null, state: 'PLANNED', version: '1' }]);
          expect(yield* ops.promote(lane, binding)).toEqual([]);
          expect(yield* ops.promote(pendingLane, alternate)).toEqual([]);
          expect(yield* ops.request(slice, fresh, binding)).toEqual(applied);
          expect(yield* ops.promote(fresh, binding)).toEqual([]);
          expect(yield* claim(first, seller, fresh, fresh, owner)).toEqual([{ runId: fresh }]);
          expect(yield* ops.seal(fresh, binding, owner, 0, 'fresh')).toEqual(applied);
          expect(yield* ops.promote(fresh, alternate)).toEqual([]);
          expect(yield* ops.promote(fresh, binding)).toEqual(applied);
          expect(yield* readSlice(seller, slice)).toEqual([{ lane: fresh, state: 'ACTIVE', version: '1' }]);
        }),
      { discard: true },
    );
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('serializes first runner claims across commit and rollback of an uncommitted insert', () =>
  Effect.gen(function* firstClaims() {
    const { admin, first, runner, second, tenant } = yield* fixture;
    const [backend] = yield* second<{ pid: number }>`select pg_backend_pid() as pid`;
    yield* Effect.forEach(
      [true, false],
      (commit) =>
        Effect.gen(function* claimWithResolution() {
          const seller = crypto.randomUUID();
          const readRunner = admin`select lease_owner as owner, lease_expires_at > clock_timestamp() as live
        from commerce_search.projection_runners where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
          expect(yield* readRunner).toEqual([]);
          const rollback = 'rollback first claim';
          const claimed = yield* Deferred.make<boolean>();
          const pending = yield* Effect.forkScoped(
            Deferred.await(claimed).pipe(Effect.andThen(runner(second, seller, successor))),
          );
          yield* first
            .withTransaction(
              Effect.gen(function* holdFirstClaim() {
                expect(yield* runner(first, seller, owner)).toEqual([{ applied: true }]);
                yield* Deferred.succeed(claimed, true);
                yield* waitForBlock(admin, backend?.pid ?? 0);
                if (!commit) {
                  return yield* Effect.fail(rollback);
                }
                return true;
              }),
            )
            .pipe(
              Effect.catchIf(
                (failure) => failure === rollback,
                () => Effect.void,
              ),
            );
          expect(yield* Fiber.join(pending)).toEqual(commit ? [] : [{ applied: true }]);
          expect(yield* readRunner).toEqual([{ live: true, owner: commit ? owner : successor }]);
        }),
      { discard: true },
    );
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('keeps one slice per company of a tuple beside its Guest slice, and the Guest slice names no company', () =>
  Effect.gen(function* verifyCompanySlices() {
    const { first, tenant } = yield* fixture;
    const seller = crypto.randomUUID();
    const companyA = crypto.randomUUID();
    const companyB = crypto.randomUUID();
    const enroll = (slice: string, company: string | null) =>
      scope(
        first,
        tenant,
        seller,
        first<{ sliceId: string }>`select * from commerce_search.commerce_search_upsert_slice_plan(
        ${tenant}, ${seller}, ${slice}, 'sample-store', 'sample-market', 'cs', ${knownLayout}::jsonb, ${company}::uuid)`,
      );
    const [guest] = yield* enroll(crypto.randomUUID(), null);
    const [a] = yield* enroll(crypto.randomUUID(), companyA);
    const [b] = yield* enroll(crypto.randomUUID(), companyB);
    // Planning a company again keeps its own slice identity; the Guest slice stays one per tuple.
    const [aAgain] = yield* enroll(crypto.randomUUID(), companyA);
    const [guestAgain] = yield* enroll(crypto.randomUUID(), null);
    expect(new Set([guest?.sliceId, a?.sliceId, b?.sliceId]).size).toBe(3);
    expect(aAgain?.sliceId).toBe(a?.sliceId);
    expect(guestAgain?.sliceId).toBe(guest?.sliceId);
    const stored = yield* scope(
      first,
      tenant,
      seller,
      first<{ channel: string; counterpartyId: string | null; subjectClass: string }>`select channel,
        counterparty_id::text as "counterpartyId", subject_class as "subjectClass"
        from commerce_search.discovery_slices where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}
        order by counterparty_id nulls first`,
    );
    expect(stored).toEqual([
      { channel: 'B2C', counterpartyId: null, subjectClass: 'GUEST' },
      ...[companyA, companyB].toSorted().map((counterpartyId) => ({
        channel: 'B2B',
        counterpartyId,
        subjectClass: 'COUNTERPARTY',
      })),
    ]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('remembers each enrolled tuple of a seller once, without any slice, and only for that seller', () =>
  Effect.gen(function* verifyEnrolledTuples() {
    const { admin, first, tenant } = yield* fixture;
    const seller = crypto.randomUUID();
    const otherSeller = crypto.randomUUID();
    const record = (tupleSeller: string, storefront: string, market: string) =>
      scope(
        first,
        tenant,
        tupleSeller,
        first<{ applied: boolean }>`select * from commerce_search.commerce_search_record_discovery_tuple(
        ${tenant}, ${tupleSeller}, ${storefront}, ${market}, 'cs')`,
      );
    const read = (tupleSeller: string) =>
      scope(
        first,
        tenant,
        tupleSeller,
        first`select * from commerce_search.commerce_search_read_discovery_tuples(${tenant}, ${tupleSeller})`,
      );
    // A seller without a runner row has no queue an ENROLL could have been acknowledged from.
    expect(yield* record(seller, 'b2b-store', 'market-a')).toEqual([]);
    for (const runnerSeller of [seller, otherSeller]) {
      yield* admin`insert into commerce_search.projection_runners
        (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
        values (${tenant}, ${runnerSeller}, '', '-infinity', clock_timestamp())`;
    }
    expect(yield* record(seller, 'b2b-store', 'market-a')).toEqual([{ applied: true }]);
    expect(yield* record(seller, 'b2b-store', 'market-a')).toEqual([{ applied: true }]);
    expect(yield* record(seller, 'a-store', 'market-b')).toEqual([{ applied: true }]);
    expect(yield* read(seller)).toEqual([
      { languageTag: 'cs', marketId: 'market-b', storefrontAppId: 'a-store' },
      { languageTag: 'cs', marketId: 'market-a', storefrontAppId: 'b2b-store' },
    ]);
    expect(yield* read(otherSeller)).toEqual([]);
    expect(
      yield* scope(
        first,
        tenant,
        seller,
        first`select count(*)::int as slices from commerce_search.discovery_slices where selling_legal_entity_id = ${seller}`,
      ),
    ).toEqual([{ slices: 0 }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('preserves opaque Market spellings and rejects invalid stored enrollment shapes', () =>
  Effect.gen(function* verifyEnrollment() {
    const { first, tenant } = yield* fixture;
    const seller = crypto.randomUUID();
    const enroll = (storefront: string, market: string) =>
      scope(
        first,
        tenant,
        seller,
        first<{ sliceId: string }>`select * from commerce_search.commerce_search_upsert_slice_plan(
        ${tenant}, ${seller}, ${crypto.randomUUID()}, ${storefront}, ${market}, 'cs', ${knownLayout}::jsonb, null::uuid)`,
      );
    const [upper] = yield* enroll('sample-store', 'OpaqueMarket');
    const [lower] = yield* enroll('sample-store', 'opaquemarket');
    expect(upper?.sliceId).toBeDefined();
    expect(lower?.sliceId).toBeDefined();
    expect(upper?.sliceId).not.toBe(lower?.sliceId);
    yield* Effect.forEach(
      [
        { constraint: 'storefront', market: 'unused-market', storefront: 'Invalid_Slug' },
        { constraint: 'market', market: ' padded-market ', storefront: 'sample-store' },
        { constraint: 'market', market: 'm'.repeat(301), storefront: 'sample-store' },
      ],
      ({ constraint, market, storefront }) =>
        Effect.gen(function* rejectInvalidEnrollment() {
          const error = yield* Effect.flip(enroll(storefront, market));
          expect(Option.getOrNull(findPostgresFailure(error))).toMatchObject({
            code: '23514',
            constraint: `commerce_search_discovery_slices_${constraint}_ck`,
          });
        }),
      { discard: true },
    );
    expect(
      yield* scope(
        first,
        tenant,
        seller,
        first`select slice_id as "sliceId", market_id as market
      from commerce_search.discovery_slices where selling_legal_entity_id = ${seller} order by market_id collate "C"`,
      ),
    ).toEqual([
      { market: 'OpaqueMarket', sliceId: upper?.sliceId },
      { market: 'opaquemarket', sliceId: lower?.sliceId },
    ]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('claims a run once concurrently and preserves its ID on expired takeover', () =>
  Effect.gen(function* concurrentClaim() {
    const { admin, claim, first, runner, second, seed, tenant } = yield* fixture;
    const { lane, run, seller } = yield* seed(crypto.randomUUID());
    const competingRun = crypto.randomUUID();
    expect(yield* claim(first, seller, lane, run, owner)).toEqual([]);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    const results = yield* Effect.all(
      [claim(first, seller, lane, run, owner), claim(second, seller, lane, competingRun, successor)],
      { concurrency: 2 },
    );
    const winners = results.flat();
    expect(winners).toHaveLength(1);
    yield* admin`update commerce_search.slice_runs set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and lane_id = ${lane}`;
    expect(yield* claim(second, seller, lane, crypto.randomUUID(), successor)).toEqual(winners);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('fences only the scoped seller and replays the original committed receipt', () =>
  Effect.gen(function* recoverSeller() {
    const {
      admin,
      claim,
      finish,
      first,
      laneOperations,
      page,
      readLanes,
      readSlice,
      recover,
      runner,
      second,
      seed,
      tenant,
    } = yield* fixture;
    const a = yield* seed(crypto.randomUUID());
    const verified = yield* seed(a.seller, profile, 'verified-market');
    const requested = yield* seed(a.seller, profile, 'requested-market');
    const unclaimed = yield* seed(a.seller, profile, 'unclaimed-market');
    const b = yield* seed(crypto.randomUUID());
    const aOps = laneOperations(first, a.seller);
    const bOps = laneOperations(first, b.seller);
    const request = crypto.randomUUID();
    const next = crypto.randomUUID();
    const pending = [queued('RECONCILE'), queued('RECOVER')];
    const runnerRow = (seller: string) => admin`select recovery_epoch::text as epoch, requested
      from commerce_search.projection_runners where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    const aRunStatuses = admin`select r.run_id as run, r.status
      from commerce_search.slice_runs r join commerce_search.slice_lanes l using (tenant_id, lane_id)
        join commerce_search.discovery_slices s using (tenant_id, slice_id)
      where s.tenant_id = ${tenant} and s.selling_legal_entity_id = ${a.seller} order by r.run_id`;
    const bRunRows = admin`select to_jsonb(r) as run, to_jsonb(p) as receipt
      from commerce_search.slice_runs r join commerce_search.slice_lanes l using (tenant_id, lane_id)
        join commerce_search.discovery_slices s using (tenant_id, slice_id)
        left join commerce_search.slice_run_pages p using (tenant_id, run_id)
      where s.tenant_id = ${tenant} and s.selling_legal_entity_id = ${b.seller} order by r.run_id, p.page_index`;
    const enrollment = admin`select slice_id, planned_from, version_counter::text as version
      from commerce_search.discovery_slices where tenant_id = ${tenant} and selling_legal_entity_id = ${a.seller}
      order by slice_id`;
    expect(yield* runner(first, a.seller, owner)).toEqual(applied);
    expect(yield* runner(first, b.seller, owner)).toEqual(applied);
    yield* admin`update commerce_search.projection_runners set requested = ${admin.json(pending)}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${a.seller}`;
    yield* Effect.forEach([a, verified, requested, b], ({ lane, run, seller }) =>
      claim(first, seller, lane, run, owner).pipe(Effect.map((result) => expect(result).toEqual([{ runId: run }]))),
    );
    expect(yield* aOps.seal(a.lane, emptyBinding, owner, 0, 'old-serving')).toEqual(applied);
    expect(yield* aOps.promote(a.lane, emptyBinding)).toEqual(applied);
    expect(yield* aOps.seal(verified.lane, emptyBinding, owner, 0, 'old-verified')).toEqual(applied);
    expect(yield* bOps.seal(b.lane, emptyBinding, owner, 0, 'other-serving')).toEqual(applied);
    expect(yield* bOps.promote(b.lane, emptyBinding)).toEqual(applied);
    expect(yield* page(a.seller, requested.run, owner)).toEqual(applied);
    const cursor = { afterProductId: crypto.randomUUID() };
    const fingerprint = 'other-seller-page-proof';
    const documents = 3;
    expect(
      yield* scope(
        first,
        tenant,
        b.seller,
        first`select * from commerce_search.commerce_search_record_run_page(${tenant}, ${b.seller}, ${b.run},
        0, ${first.json(cursor)}, ${fingerprint}, ${documents}, ${owner})`,
      ),
    ).toEqual(applied);
    yield* admin`update commerce_search.slice_runs set owner_cursor = ${admin.json(cursor)},
      pages_staged = 1, documents_staged = ${documents} where tenant_id = ${tenant} and run_id = ${b.run}`;
    yield* admin`update commerce_search.slice_runs set recovery_epoch = 1
      where tenant_id = ${tenant} and run_id = ${requested.run}`;
    const beforeEnrollment = yield* enrollment;
    const beforeA = yield* aRunStatuses;
    const beforeB = yield* bRunRows;
    expect(beforeB).toEqual([
      {
        receipt: expect.objectContaining({
          cursor_after: cursor,
          document_count: documents,
          fingerprint,
          page_index: 0,
        }),
        run: expect.objectContaining({
          documents_staged: documents,
          owner_cursor: cursor,
          pages_staged: 1,
          run_id: b.run,
        }),
      },
    ]);
    const beforeBRunner = yield* runnerRow(b.seller);
    const beforeBLanes = yield* readLanes(b.seller, b.slice);
    const beforeBSlice = yield* readSlice(b.seller, b.slice);
    expect(yield* recover(first, a.seller, successor, request)).toEqual([]);
    const mismatchedScope = yield* Effect.flip(recover(first, a.seller, owner, request, b.seller));
    expect(Option.getOrNull(findPostgresFailure(mismatchedScope))?.code).toBe('42501');
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${a.seller}`;
    expect(yield* recover(first, a.seller, owner, request)).toEqual([]);
    expect(yield* runner(first, a.seller, owner)).toEqual(applied);
    const rolledBack = 'abort recovery transaction';
    expect(
      yield* Effect.flip(
        first.withTransaction(
          Effect.gen(function* abortFence() {
            expect(yield* recover(first, a.seller, owner, request)).toEqual(receipt('1'));
            return yield* Effect.fail(rolledBack);
          }),
        ),
      ),
    ).toBe(rolledBack);
    expect(yield* runnerRow(a.seller)).toEqual([{ epoch: '0', requested: pending }]);
    expect(yield* aRunStatuses).toEqual(beforeA);
    expect(yield* readSlice(a.seller, a.slice)).toEqual([{ lane: a.lane, state: 'ACTIVE', version: '0' }]);
    expect(
      yield* Effect.all([recover(first, a.seller, owner, request), recover(second, a.seller, owner, request)], {
        concurrency: 2,
      }),
    ).toEqual([receipt('1'), receipt('1')]);
    expect(yield* runnerRow(a.seller)).toEqual([
      {
        epoch: '1',
        requested: [...pending, { kind: 'RECOVER_FENCE_RECEIPT', recoveryEpoch: '1', requestId: request }],
      },
    ]);
    expect(yield* enrollment).toEqual(beforeEnrollment);
    expect(yield* aRunStatuses).toEqual(beforeA.map((row) => ({ ...row, status: 'ABANDONED' })));
    yield* Effect.forEach([a, verified, requested], ({ lane, seller, slice }) =>
      Effect.gen(function* unavailable() {
        expect(yield* readSlice(seller, slice)).toEqual([{ lane: null, state: 'PLANNED', version: '0' }]);
        expect(yield* readLanes(seller, slice)).toEqual([expect.objectContaining({ lane, state: 'RETIRED' })]);
      }),
    );
    expect(yield* runnerRow(b.seller)).toEqual(beforeBRunner);
    expect(yield* readSlice(b.seller, b.slice)).toEqual(beforeBSlice);
    expect(yield* readLanes(b.seller, b.slice)).toEqual(beforeBLanes);
    expect(yield* bRunRows).toEqual(beforeB);
    expect(yield* readLanes(a.seller, unclaimed.slice)).toEqual([
      expect.objectContaining({ lane: unclaimed.lane, state: 'REQUESTED' }),
    ]);
    expect(yield* claim(first, a.seller, requested.lane, crypto.randomUUID(), owner)).toEqual([]);
    expect(yield* aOps.seal(requested.lane, emptyBinding, owner, 0, 'old-seal')).toEqual([]);
    expect(yield* aOps.promote(verified.lane, emptyBinding)).toEqual([]);
    expect(
      yield* first.withTransaction(
        first`select set_config('ontos.tenant_id', ${tenant}, true),
      set_config('ontos.legal_entity_id', '', true)`.pipe(
          Effect.andThen(first`select * from
        commerce_search.commerce_search_promote_configuration_lane(${tenant}, ${verified.lane}, ${emptyBinding}::jsonb)`),
        ),
      ),
    ).toEqual([]);
    expect(yield* recover(first, a.seller, owner, next)).toEqual(receipt('2'));
    const fresh = crypto.randomUUID();
    expect(yield* aOps.request(requested.slice, fresh, emptyBinding)).toEqual(applied);
    expect(yield* aOps.request(requested.slice, requested.lane, emptyBinding)).toEqual([]);
    expect(yield* claim(first, a.seller, fresh, fresh, owner)).toEqual([{ runId: fresh }]);
    const freshEpoch = admin`select recovery_epoch::text as epoch from commerce_search.slice_runs
      where tenant_id = ${tenant} and run_id = ${fresh}`;
    expect(yield* freshEpoch).toEqual([{ epoch: '2' }]);
    // Change only provenance: keep the lease, lane, binding and all CAS inputs eligible.
    const setEpoch = (epoch: number) => admin`update commerce_search.slice_runs set recovery_epoch = ${epoch}::bigint
      where tenant_id = ${tenant} and run_id = ${fresh}`;
    const sealFresh = aOps.seal(fresh, emptyBinding, owner, 0, 'fresh-seal');
    yield* setEpoch(1);
    expect(yield* sealFresh).toEqual([]);
    yield* setEpoch(2);
    expect(yield* sealFresh).toEqual(applied);
    yield* setEpoch(1);
    expect(yield* aOps.promote(fresh, emptyBinding)).toEqual([]);
    yield* setEpoch(2);
    expect(yield* aOps.promote(fresh, emptyBinding)).toEqual(applied);
    expect(yield* finish(a.seller, fresh, owner)).toEqual(applied);
    expect(yield* aOps.seal(fresh, emptyBinding, owner, 1, 'fresh-reseal')).toEqual(applied);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${a.seller}`;
    expect(yield* recover(second, a.seller, owner, request)).toEqual([]);
    expect(yield* runner(second, a.seller, owner)).toEqual(applied);
    expect(yield* recover(second, a.seller, owner, request)).toEqual(receipt('1'));
    expect(yield* runnerRow(a.seller)).toEqual([
      {
        epoch: '2',
        requested: [
          ...pending,
          { kind: 'RECOVER_FENCE_RECEIPT', recoveryEpoch: '1', requestId: request },
          { kind: 'RECOVER_FENCE_RECEIPT', recoveryEpoch: '2', requestId: next },
        ],
      },
    ]);
    expect(yield* readSlice(a.seller, requested.slice)).toEqual([{ lane: fresh, state: 'ACTIVE', version: '0' }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/**
 * The runner routines through their typed callers, as the runtime role in a seller-scoped transaction: the
 * same decoding and refusal the runner relies on, not a fake store or the rendered SQL text.
 */
const governedRoutines = Effect.fn('CommerceSearchTest.governedRoutines')(function* governedRoutines(
  connections: Effect.Success<ReturnType<typeof loadDatabaseConnectionPair>>,
  tenant: string,
) {
  const database = yield* makeCoreDatabase(connections.runtime, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 });
  return <A, E>(seller: string, work: (invoker: ScopedRoutineInvoker) => Effect.Effect<A, E>) =>
    database.executor.transaction((transaction) =>
      transaction
        .execute(
          sql`select set_config('ontos.tenant_id', ${tenant}, true), set_config('ontos.legal_entity_id', ${seller}, true)`,
          'objects',
        )
        .pipe(
          Effect.andThen(
            work(
              scopedRoutineInvokerFromTransaction(
                (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
                { legalEntityId: seller, tenantId: tenant },
              ),
            ),
          ),
        ),
    );
});

const leaseLost = { code: 'core_search_projection_unavailable' };
const leasedState = (invoker: ScopedRoutineInvoker, runnerId = owner) => makeRunState(invoker, { runnerId });

it.live('admits requests once, keeps receipts and rewrites the queue only under the live lease', () =>
  Effect.gen(function* queueProof() {
    const { admin, connections, seed, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const { seller } = yield* seed(crypto.randomUUID());
    const other = yield* seed(crypto.randomUUID());
    const [first, second, third] = [queued('RECONCILE'), queued('RECONCILE'), queued('RECOVER')];
    const enqueue = (entry: ReturnType<typeof queued>, target = seller) =>
      governed(target, (invoker) => enqueueProjectionRequest(invoker, entry));
    const read = (runnerId = owner, target = seller) =>
      governed(target, (invoker) => readProjectionRequests(invoker, runnerId));
    const claimAs = (runnerId: string) =>
      governed(seller, (invoker) => claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId }));
    const rewrite = (
      operation: typeof acknowledgeProjectionRequests | typeof rotateProjectionRequests,
      requestIds: readonly string[],
      runnerId = owner,
    ) => governed(seller, (invoker) => operation(invoker, { requestIds, runnerId }));
    const recoverAs = (requestId: string) =>
      governed(seller, (invoker) => makeRunState(invoker, { runnerId: owner }).recoverSeller({ requestId }));

    expect(yield* enqueue(first)).toBe(true);
    expect(yield* enqueue(second)).toBe(true);
    expect(yield* enqueue(first)).toBe(false);
    expect(yield* enqueue(third)).toBe(true);
    expect(yield* enqueue(queued('RECONCILE'), other.seller)).toBe(true);
    // The action-created runner row starts released: no delivery holds its queue yet.
    expect(yield* Effect.flip(read())).toMatchObject(leaseLost);
    expect(yield* claimAs(owner)).toEqual(applied);
    expect(yield* read()).toEqual([first, second, third]);
    yield* rewrite(rotateProjectionRequests, [first.requestId]);
    expect(yield* read()).toEqual([second, third, first]);

    // A recovery receipt is no pending work: acknowledgement keeps it, it replays, and its ID stays known.
    const recovery = crypto.randomUUID();
    expect(yield* recoverAs(recovery)).toBe('1');
    yield* rewrite(acknowledgeProjectionRequests, [second.requestId, recovery]);
    expect(yield* read()).toEqual([third, first]);
    expect(yield* recoverAs(recovery)).toBe('1');
    expect(yield* enqueue({ request: first.request, requestId: recovery })).toBe(false);
    expect(yield* read()).toEqual([third, first]);

    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* Effect.flip(read())).toMatchObject(leaseLost);
    expect(yield* Effect.flip(rewrite(acknowledgeProjectionRequests, [third.requestId]))).toMatchObject(leaseLost);
    expect(yield* Effect.flip(rewrite(rotateProjectionRequests, [third.requestId]))).toMatchObject(leaseLost);
    // A competing seller's scope reaches neither this queue nor this lease.
    expect(yield* Effect.flip(read(owner, other.seller))).toMatchObject(leaseLost);
    expect(yield* claimAs(successor)).toEqual(applied);
    expect(yield* Effect.flip(read(owner))).toMatchObject(leaseLost);
    expect(yield* read(successor)).toEqual([third, first]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('hands a released lease only to a newer runner key and an expired lease to any key', () =>
  Effect.gen(function* releaseProof() {
    const { admin, connections, seed, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const { seller } = yield* seed(crypto.randomUUID());
    const [older, middle, newer] = ['0000000000000000001:a', '0000000000000000002:b', '0000000000000000003:c'];
    const claimAs = (runnerId: string) =>
      governed(seller, (invoker) => claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId }));
    const release = (runnerId: string) =>
      governed(seller, (invoker) => releaseRunnerLease(invoker, runnerId)).pipe(Effect.map(Option.getOrNull));

    expect(yield* claimAs(middle)).toEqual(applied);
    expect(yield* claimAs(newer)).toEqual([]);
    expect(yield* release(newer)).toBeNull();
    expect(yield* governed(seller, (invoker) => enqueueProjectionRequest(invoker, queued('RECONCILE')))).toBe(true);
    expect(yield* release(middle)).toEqual({ dueAtMs: null, pending: true });
    expect(yield* claimAs(older)).toEqual([]);
    expect(yield* claimAs(middle)).toEqual(applied);
    expect(yield* release(middle)).toEqual({ dueAtMs: null, pending: true });
    expect(yield* claimAs(newer)).toEqual(applied);
    expect(yield* claimAs(middle)).toEqual([]);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* claimAs(older)).toEqual(applied);
    expect(yield* release(newer)).toBeNull();
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('keeps a notice accepted during an overdue pass due until a pass that observed it checkpoints', () =>
  Effect.gen(function* noticeProof() {
    const { admin, connections, seed, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const { seller } = yield* seed(crypto.randomUUID());
    const other = yield* seed(crypto.randomUUID());
    const overdue = 978_307_200_000;
    const later = 4_102_444_800_000;
    const schedule = () => governed(seller, (invoker) => readReconcileSchedule(invoker, owner));
    const write = (observedNoticeGeneration: string, dueAtMs: number, marker: string) =>
      governed(seller, (invoker) =>
        writeReconcilePass(invoker, { dueAtMs, observedNoticeGeneration, pass: { marker }, runnerId: owner }),
      );
    const notice = (target = seller) => governed(target, noteRunnerWake).pipe(Effect.map(Option.getOrNull));

    expect(yield* notice(other.seller)).toBeNull();
    expect(
      yield* governed(seller, (invoker) => claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId: owner })),
    ).toEqual(applied);
    const initial = yield* schedule();
    expect(initial).toMatchObject({ dueAtMs: null, noticeGeneration: '0' });
    expect(Option.isNone(initial.pass)).toBe(true);
    expect(yield* write('0', overdue, 'first')).toEqual({ dueAtMs: overdue, noticeGeneration: '0' });

    // The pass reads an already overdue schedule, then a notice commits while it checks its lanes.
    const observed = yield* schedule();
    expect(observed).toMatchObject({ dueAtMs: overdue, noticeGeneration: '0' });
    expect(yield* notice()).toBe(overdue);
    expect(yield* write(observed.noticeGeneration, later, 'checked')).toEqual({
      dueAtMs: overdue,
      noticeGeneration: '1',
    });
    const next = yield* schedule();
    expect(next).toMatchObject({ dueAtMs: overdue, noticeGeneration: '1' });
    expect(Option.getOrNull(next.pass)).toEqual({ marker: 'checked', noticeGeneration: '0' });
    expect(yield* write(next.noticeGeneration, later, 'rechecked')).toEqual({ dueAtMs: later, noticeGeneration: '1' });
    const latched = yield* notice();
    expect(latched).not.toBeNull();
    expect(latched ?? later).toBeLessThan(later);
    expect((yield* schedule()).noticeGeneration).toBe('2');

    expect(yield* Effect.flip(write('3', later, 'forged'))).toMatchObject(leaseLost);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* Effect.flip(write('2', later, 'expired'))).toMatchObject(leaseLost);
    expect(yield* Effect.flip(schedule())).toMatchObject(leaseLost);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

const sealedReconcileLane = Effect.fn('CommerceSearchTest.sealedReconcileLane')(function* sealedReconcileLane(
  governed: Effect.Success<ReturnType<typeof governedRoutines>>,
  tenant: string,
  { lane, run, seller }: { readonly lane: string; readonly run: string; readonly seller: string },
  releaseDeadlineMs: number,
) {
  const catalogBasis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
    incarnation: crypto.randomUUID(),
    inventoryEpoch: '1',
    locale: 'cs',
    schemaVersion: '1',
    sourceEpoch: '1',
    tenantId: tenant,
  });
  const state = leasedState;
  expect(
    yield* governed(seller, (invoker) => claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId: owner })),
  ).toEqual(applied);
  expect(
    yield* governed(seller, (invoker) =>
      state(invoker).claimSliceRun({
        generationKey: crypto.randomUUID(),
        laneId: lane,
        leaseDurationMs: liveLease,
        rebuildVersion: '1',
        runId: run,
        runnerId: owner,
      }),
    ),
  ).toEqual([{ runId: run }]);
  expect(
    yield* governed(seller, (invoker) =>
      state(invoker).sealLane({
        analyzerIdentity: 'analyzer',
        attributeRoleBindings: {},
        catalogBasis,
        classificationBasis: 'classification',
        coreActiveRevision: '1',
        coreInvalidationRevision: '0',
        coverageDigest: `v1-${'a'.repeat(64)}`,
        coverageSetId: crypto.randomUUID(),
        expectedSealRevision: '0',
        laneId: lane,
        policyEpoch: 'policy',
        releaseDeadline: DateTime.makeUnsafe(releaseDeadlineMs),
        runnerId: owner,
        sliceBasisKey: `v1:${'a'.repeat(64)}`,
        validFrom: issuedInterval.validFrom,
        validUntil: issuedInterval.validUntil,
      }),
    ),
  ).toEqual(applied);
  expect(
    yield* governed(seller, (invoker) =>
      state(invoker).promoteLane({
        attributeRoleBindings: {},
        expectedConfigurationGeneration: 0,
        expectedProfileFingerprint: profile,
        groupUnits: [],
        laneId: lane,
      }),
    ),
  ).toEqual(applied);
});

it.live('acknowledges a lane rebuild only for the exact request appended or pending under the live fence', () =>
  Effect.gen(function* rebuildProof() {
    const { admin, connections, seed, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const target = yield* seed(crypto.randomUUID());
    const { lane, seller } = target;
    const releaseDeadlineMs = 4_070_908_800_000;
    yield* sealedReconcileLane(governed, tenant, target, releaseDeadlineMs);
    const lanes = yield* governed(seller, readReconcileLanes);
    expect(lanes.map(({ laneId }) => laneId)).toEqual([lane]);
    const [serving] = lanes;
    expect(Option.getOrNull(serving?.releaseDeadlineMs ?? Option.none())).toBe(String(releaseDeadlineMs));
    const evidenceKey = serving?.evidenceKey ?? '';
    expect(evidenceKey).toBe('1:1:0');
    const rebuild = (evidence: string, runnerId = owner) =>
      governed(seller, (invoker) => requestLaneRebuild(invoker, { evidenceKey: evidence, laneId: lane, runnerId }));
    const read = (runnerId = owner) => governed(seller, (invoker) => readProjectionRequests(invoker, runnerId));
    const rebuildRequest = {
      kind: 'REBUILD',
      languageTag: 'cs',
      marketId: 'sample-market',
      storefrontAppId: 'sample-store',
    };

    expect(yield* rebuild(evidenceKey)).toBe(true);
    const appended = yield* read();
    expect(appended.map(({ request }) => request)).toEqual([rebuildRequest]);
    expect(yield* rebuild(evidenceKey)).toBe(true);
    expect(yield* read()).toEqual(appended);
    expect(yield* rebuild('2:1:0')).toBe(false);
    expect(yield* read()).toEqual(appended);
    expect(yield* Effect.flip(rebuild(evidenceKey, successor))).toMatchObject(leaseLost);
    expect(yield* read()).toEqual(appended);

    // Once acknowledged, a lapsed fence with an empty queue neither appends nor reports success.
    yield* governed(seller, (invoker) =>
      acknowledgeProjectionRequests(invoker, {
        requestIds: appended.map(({ requestId }) => requestId),
        runnerId: owner,
      }),
    );
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* Effect.flip(rebuild(evidenceKey))).toMatchObject(leaseLost);
    expect(
      yield* governed(seller, (invoker) =>
        claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId: successor }),
      ),
    ).toEqual(applied);
    expect(yield* read(successor)).toEqual([]);
    expect(yield* rebuild(evidenceKey, successor)).toBe(true);
    expect(yield* read(successor)).toEqual(appended);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('replays write-ahead records exactly and refuses a wrong expected value or section fence', () =>
  Effect.gen(function* recordProof() {
    const { admin, connections, seed, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const { lane, run, seller } = yield* seed(crypto.randomUUID());
    const state = leasedState;
    expect(
      yield* governed(seller, (invoker) => claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId: owner })),
    ).toEqual(applied);
    expect(
      yield* governed(seller, (invoker) =>
        state(invoker).claimSliceRun({
          generationKey: crypto.randomUUID(),
          laneId: lane,
          leaseDurationMs: liveLease,
          rebuildVersion: '1',
          runId: run,
          runnerId: owner,
        }),
      ),
    ).toEqual([{ runId: run }]);
    type Section = Parameters<ReturnType<typeof makeRunState>['writeRunRecord']>[0]['section'];
    const write = (
      section: Section,
      expected: Readonly<Record<string, number>> | null,
      value: Readonly<Record<string, number>>,
      runnerId = owner,
    ) =>
      governed(seller, (invoker) => state(invoker, runnerId).writeRunRecord({ expected, runId: run, section, value }));
    const records = () =>
      governed(seller, (invoker) => state(invoker).readRunRecord({ runId: run })).pipe(
        Effect.map((row) => Option.getOrNull(row)?.records),
      );
    const base = { page: 1 };
    const advanced = { page: 2 };

    expect(yield* write('base', null, base)).toBe(true);
    expect(yield* write('base', null, base)).toBe(true);
    expect(yield* write('base', null, advanced)).toBe(false);
    expect(yield* write('base', { page: 3 }, advanced)).toBe(false);
    expect(yield* write('base', base, advanced)).toBe(true);
    expect(yield* write('serving', null, { served: 1 })).toBe(false);
    expect(yield* write('retirement', null, { retired: 1 })).toBe(true);
    expect(yield* write('base', advanced, { page: 3 }, successor)).toBe(false);
    expect(yield* records()).toEqual({ base: advanced, retirement: { retired: 1 } });

    expect(
      yield* governed(seller, (invoker) =>
        state(invoker).finishRun({ runId: run, runnerId: owner, status: 'ACTIVATED' }),
      ),
    ).toEqual(applied);
    expect(yield* write('serving', null, { served: 1 })).toBe(true);
    expect(yield* write('base', advanced, { page: 3 })).toBe(false);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* write('retirement', { retired: 1 }, { retired: 2 })).toBe(false);
    expect(yield* records()).toEqual({ base: advanced, retirement: { retired: 1 }, serving: { served: 1 } });
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/*
 * D26 design section 4: a slice's group pointer only ever names a unit that serves, and moves only with its checks. A
 * lane promotes only once the units the active configuration asks of its slice serve, and points the slice at them;
 * the runner's attach, under the configuration generation it computed the wanted units from, fills, moves or clears a
 * pointer; a unit retires only once nothing asks for it, no live slice points at it and no pending configuration
 * holds it.
 */
it.live('promotes a lane only with serving group units, moves a pointer in attach only under its generation', () =>
  Effect.gen(function* groupPointerProof() {
    const { admin, claim, connections, first, laneOperations, runner, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const seller = crypto.randomUUID();
    const slice = crypto.randomUUID();
    const lane = crypto.randomUUID();
    const ops = laneOperations(first, seller);
    expect(yield* ops.enroll(slice)).toEqual([{ sliceId: slice }]);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* ops.request(slice, lane, emptyBinding)).toEqual(applied);
    expect(yield* claim(first, seller, lane, lane, owner)).toEqual([{ runId: lane }]);
    expect(yield* ops.seal(lane, emptyBinding, owner, 0, 'groups')).toEqual(applied);

    const desired = Effect.fnUntraced(function* desired(typo: boolean) {
      const groupProfile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
        analyzer: { kind: 'none' },
        exactTitle: true,
        formatVersion: 2,
        language: 'cs',
        metrics: [],
        roles: [{ key: 'c', typo, weightClass: 'A' }],
      });
      return {
        analyzerIdentity: 'none',
        group: 'CATEGORIES',
        languageTag: 'cs',
        pageChoice: Option.none(),
        profile: groupProfile,
        profileFingerprint: coreSearchStructuredProfileFingerprint(groupProfile),
        storefrontAppId: 'sample-store',
      } satisfies DesiredGroupUnit;
    });
    const current = yield* desired(false);
    const successorProfile = yield* desired(true);
    const [currentUnit, successorUnit] = [crypto.randomUUID(), crypto.randomUUID()];
    const units = <A, E>(work: (state: GroupUnitState) => Effect.Effect<A, E>, runnerId = owner) =>
      governed(seller, (invoker) => work(groupUnitState(invoker, runnerId)));
    const serve = (unitId: string) =>
      units((state) =>
        state.serveUnit(
          unitId,
          {
            coreActiveRevision: '1',
            coreInvalidationRevision: '1',
            coveredAtMs: DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-17T12:00:00.000Z')),
            coveredPosition: '0',
            nextEdgeMs: Option.none(),
          },
          Option.none(),
          0,
        ),
      );
    const promote = (groupUnits: readonly DesiredGroupUnit[]) =>
      governed(seller, (invoker) =>
        leasedState(invoker).promoteLane({
          attributeRoleBindings: {},
          expectedConfigurationGeneration: 0,
          expectedProfileFingerprint: profile,
          groupUnits,
          laneId: lane,
        }),
      );
    const pointer = () => slicePointers(admin, tenant, slice);

    // The lane waits while the unit it needs is only requested; then it serves together with its pointer.
    expect(yield* units((state) => state.requestUnit(current, currentUnit))).toBe(true);
    expect(yield* promote([current])).toEqual([]);
    expect(yield* pointer()).toEqual([{ category: null, lane: null }]);
    yield* serve(currentUnit);
    expect(yield* promote([current])).toEqual(applied);
    expect(yield* pointer()).toEqual([{ category: currentUnit, lane }]);

    // A new group profile with no new lane and no activation (a release changed it): attach keeps the serving unit
    // while the successor builds, then moves the pointer to it once it serves, and the old unit retires (C12 point 5).
    expect(yield* units((state) => state.requestUnit(successorProfile, successorUnit))).toBe(true);
    expect(yield* units((state) => state.attachUnits([successorProfile], 0))).toEqual([]);
    expect(yield* pointer()).toEqual([{ category: currentUnit, lane }]);
    expect(yield* units((state) => state.retireUnits([successorProfile]))).toEqual([]);
    yield* serve(successorUnit);
    // Wanted units computed under another configuration generation change nothing (C12 point 4).
    expect(yield* units((state) => state.attachUnits([successorProfile], 1))).toEqual([]);
    expect(yield* pointer()).toEqual([{ category: currentUnit, lane }]);
    expect(yield* units((state) => state.attachUnits([successorProfile], 0))).toEqual([slice]);
    expect(yield* pointer()).toEqual([{ category: successorUnit, lane }]);
    expect(yield* units((state) => state.retireUnits([successorProfile]))).toEqual([currentUnit]);

    // A unit a pending configuration holds survives retirement until its hold passes.
    yield* admin`update commerce_search.discovery_group_units set held_until = clock_timestamp() + interval '1 hour'
      where tenant_id = ${tenant} and unit_id = ${successorUnit}`;
    // Only the live runner moves pointers; a group no longer asked for loses its pointer; the held unit stays.
    expect(yield* units((state) => state.attachUnits([], 0), successor)).toEqual([]);
    expect(yield* units((state) => state.retireUnits([]), successor)).toEqual([]);
    expect(yield* pointer()).toEqual([{ category: successorUnit, lane }]);
    expect(yield* units((state) => state.attachUnits([], 0))).toEqual([slice]);
    expect(yield* pointer()).toEqual([{ category: null, lane }]);
    expect(yield* units((state) => state.retireUnits([]))).toEqual([]);
    yield* admin`update commerce_search.discovery_group_units set held_until = clock_timestamp() - interval '1 second'
      where tenant_id = ${tenant} and unit_id = ${successorUnit}`;
    expect(yield* units((state) => state.retireUnits([]))).toEqual([successorUnit]);

    // Attach fills an empty pointer, and a pointer never outlives its unit's serving (finding 4).
    const [retiredUnit, lastUnit] = [crypto.randomUUID(), crypto.randomUUID()];
    expect(yield* units((state) => state.requestUnit(current, retiredUnit))).toBe(true);
    expect(yield* units((state) => state.attachUnits([current], 0))).toEqual([]);
    yield* serve(retiredUnit);
    expect(yield* units((state) => state.attachUnits([current], 0))).toEqual([slice]);
    expect(yield* pointer()).toEqual([{ category: retiredUnit, lane }]);
    yield* admin`update commerce_search.discovery_group_units set state = 'RETIRED', build = null
      where tenant_id = ${tenant} and unit_id = ${retiredUnit}`;
    expect(yield* units((state) => state.attachUnits([current], 0))).toEqual([slice]);
    expect(yield* pointer()).toEqual([{ category: null, lane }]);
    // Nor its slice: a retired slice keeps no pointer, so a revived one starts without.
    expect(yield* units((state) => state.requestUnit(current, lastUnit))).toBe(true);
    yield* serve(lastUnit);
    expect(yield* units((state) => state.attachUnits([current], 0))).toEqual([slice]);
    expect(yield* pointer()).toEqual([{ category: lastUnit, lane }]);
    expect(yield* ops.retire(slice)).toEqual(applied);
    expect(yield* pointer()).toEqual([{ category: null, lane: null }]);
    expect(yield* units((state) => state.retireUnits([]))).toEqual([lastUnit]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/*
 * D26 B4: a Content unit belongs to one storefront page choice. Two units of one storefront, language and profile for
 * two registrations live side by side; a slice is pointed only at the unit of the registration its owner basis names,
 * moves with it, and a slice whose registration is not recorded has no Content unit and no recorded basis.
 */
it.live('points a slice only at the Content unit of the registration its basis names, and moves with it', () =>
  Effect.gen(function* contentPageChoiceProof() {
    const { admin, claim, connections, first, laneOperations, runner, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const seller = crypto.randomUUID();
    const slice = crypto.randomUUID();
    const lane = crypto.randomUUID();
    const ops = laneOperations(first, seller);
    expect(yield* ops.enroll(slice)).toEqual([{ sliceId: slice }]);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* ops.request(slice, lane, emptyBinding)).toEqual(applied);
    expect(yield* claim(first, seller, lane, lane, owner)).toEqual([{ runId: lane }]);
    expect(yield* ops.seal(lane, emptyBinding, owner, 0, 'content')).toEqual(applied);
    const units = <A, E>(work: (state: GroupUnitState) => Effect.Effect<A, E>) =>
      governed(seller, (invoker) => work(groupUnitState(invoker, owner)));
    const stored = () => governed(seller, (invoker) => leasedState(invoker).readSlices());
    const basisKey = `v1:${'b'.repeat(64)}`;
    const [registered, again] = [crypto.randomUUID(), crypto.randomUUID()];
    // A plan of the basis key alone: the planner reads it as no recorded basis, so the next owner answer records both.
    yield* admin`update commerce_search.discovery_slices
      set planned_from = planned_from || jsonb_build_object('basisKey', ${basisKey}::text)
      where tenant_id = ${tenant} and slice_id = ${slice}`;
    expect((yield* stored()).map((row) => row.basisKey)).toEqual([null]);
    const record = (registration: string) =>
      admin`update commerce_search.discovery_slices
        set planned_from = planned_from || jsonb_build_object('storefrontApplicationId', ${registration}::text)
        where tenant_id = ${tenant} and slice_id = ${slice}`;
    const groupProfile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
      analyzer: { kind: 'none' },
      exactTitle: true,
      formatVersion: 2,
      language: 'cs',
      metrics: [],
      roles: [{ key: 't', typo: true, weightClass: 'A' }],
    });
    const contentUnit = (registration: string): DesiredGroupUnit => ({
      analyzerIdentity: 'none',
      group: 'CONTENT',
      languageTag: 'cs',
      pageChoice: Option.some(
        Schema.decodeUnknownSync(ContentPageChoiceSchema)({ channel: 'B2C', storefrontApplicationId: registration }),
      ),
      profile: groupProfile,
      profileFingerprint: coreSearchStableDigest([
        coreSearchStructuredProfileFingerprint(groupProfile),
        'B2C',
        registration,
      ]),
      storefrontAppId: 'sample-store',
    });
    const serve = (unitId: string) =>
      units((state) =>
        state.serveUnit(
          unitId,
          {
            coreActiveRevision: '1',
            coreInvalidationRevision: '1',
            coveredAtMs: DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-20T12:00:00.000Z')),
            coveredPosition: '0',
            nextEdgeMs: Option.none(),
          },
          Option.none(),
          0,
        ),
      );
    const contentPointer = () =>
      admin<{ content: string | null }>`select content_unit_id::text as content
        from commerce_search.discovery_slices where tenant_id = ${tenant} and slice_id = ${slice}`;
    const [firstUnit, secondUnit] = [crypto.randomUUID(), crypto.randomUUID()];
    // A Content unit always names its page choice: one without it is never requested.
    expect(
      yield* units((state) => state.requestUnit({ ...contentUnit(registered), pageChoice: Option.none() }, firstUnit)),
    ).toBe(false);
    expect(yield* units((state) => state.requestUnit(contentUnit(registered), firstUnit))).toBe(true);
    expect(yield* units((state) => state.requestUnit(contentUnit(again), secondUnit))).toBe(true);
    expect(
      yield* admin<{
        channel: string;
        registration: string;
      }>`select channel, storefront_application_id::text as registration
        from commerce_search.discovery_group_units where tenant_id = ${tenant} and unit_id = ${firstUnit}`,
    ).toEqual([{ channel: 'B2C', registration: registered }]);
    yield* serve(firstUnit);
    yield* serve(secondUnit);
    const both = [contentUnit(registered), contentUnit(again)];
    const malformed = { ...contentUnit(again), pageChoice: Option.none() };
    expect(
      yield* governed(seller, (invoker) =>
        leasedState(invoker).promoteLane({
          attributeRoleBindings: {},
          expectedConfigurationGeneration: 0,
          expectedProfileFingerprint: profile,
          groupUnits: [malformed],
          laneId: lane,
        }),
      ),
    ).toEqual([]);
    // The lane promotes without a Content pointer while the slice names no registration: its group is not ready.
    expect(
      yield* governed(seller, (invoker) =>
        leasedState(invoker).promoteLane({
          attributeRoleBindings: {},
          expectedConfigurationGeneration: 0,
          expectedProfileFingerprint: profile,
          groupUnits: [],
          laneId: lane,
        }),
      ),
    ).toEqual(applied);
    expect(yield* units((state) => state.attachUnits(both, 0))).toEqual([]);
    expect(yield* contentPointer()).toEqual([{ content: null }]);
    // Once the basis names a registration, the slice is pointed at the unit of exactly that one.
    yield* record(registered);
    expect((yield* stored()).map((row) => row.basisKey)).toEqual([basisKey]);
    expect(yield* units((state) => state.attachUnits(both, 0))).toEqual([slice]);
    expect(yield* contentPointer()).toEqual([{ content: firstUnit }]);
    expect(yield* units((state) => state.attachUnits([malformed], 0))).toEqual([]);
    expect(yield* units((state) => state.retireUnits([malformed]))).toEqual([]);
    expect(yield* contentPointer()).toEqual([{ content: firstUnit }]);
    // Even a matching fingerprint cannot retain or select a unit of a different registration.
    yield* record(again);
    const forged = { ...contentUnit(again), profileFingerprint: contentUnit(registered).profileFingerprint };
    expect(yield* units((state) => state.attachUnits([forged], 0))).toEqual([slice]);
    expect(yield* contentPointer()).toEqual([{ content: null }]);
    // Registered again: the pointer moves to the new registration's unit and the earlier one retires.
    yield* record(again);
    expect(yield* units((state) => state.attachUnits([contentUnit(again)], 0))).toEqual([slice]);
    expect(yield* contentPointer()).toEqual([{ content: secondUnit }]);
    expect(yield* units((state) => state.retireUnits([contentUnit(again)]))).toEqual([firstUnit]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/*
 * C12 review points 2 and 6. The first deploy: a slice that served before the gates keeps its lane, with no pointer,
 * while its unit builds, and gets the pointer once the unit serves. Its sealed successor waits for the unit; a seal
 * that passes during the wait is never promoted, even once the unit serves: the runner's next request retires it, and
 * the fresh lane promotes with its pointer.
 */
it.live('keeps a slice that served before the gates, and rebuilds a successor whose seal passed while it waited', () =>
  Effect.gen(function* firstDeployProof() {
    const { admin, claim, connections, first, laneOperations, runner, tenant } = yield* fixture;
    const governed = yield* governedRoutines(connections, tenant);
    const seller = crypto.randomUUID();
    const slice = crypto.randomUUID();
    const ops = laneOperations(first, seller);
    expect(yield* ops.enroll(slice)).toEqual([{ sliceId: slice }]);
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    const groupProfile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
      analyzer: { kind: 'none' },
      exactTitle: true,
      formatVersion: 2,
      language: 'cs',
      metrics: [],
      roles: [{ key: 'c', typo: false, weightClass: 'A' }],
    });
    const wanted: DesiredGroupUnit = {
      analyzerIdentity: 'none',
      group: 'CATEGORIES',
      languageTag: 'cs',
      pageChoice: Option.none(),
      profile: groupProfile,
      profileFingerprint: coreSearchStructuredProfileFingerprint(groupProfile),
      storefrontAppId: 'sample-store',
    };
    const unitId = crypto.randomUUID();
    const units = <A, E>(work: (state: GroupUnitState) => Effect.Effect<A, E>) =>
      governed(seller, (invoker) => work(groupUnitState(invoker, owner)));
    const promote = (lane: string, attributeRoleBindings: Readonly<Record<string, string>>) =>
      governed(seller, (invoker) =>
        leasedState(invoker).promoteLane({
          attributeRoleBindings,
          expectedConfigurationGeneration: 0,
          expectedProfileFingerprint: profile,
          groupUnits: [wanted],
          laneId: lane,
        }),
      );
    const serving = () => slicePointers(admin, tenant, slice);
    const laneState = (lane: string) =>
      admin<{ state: string }>`select state from commerce_search.slice_lanes
        where tenant_id = ${tenant} and lane_id = ${lane}`;
    const sealed = Effect.fnUntraced(function* sealed(lane: string, binding: string) {
      expect(yield* ops.request(slice, lane, binding)).toEqual(applied);
      expect(yield* claim(first, seller, lane, lane, owner)).toEqual([{ runId: lane }]);
      expect(yield* ops.seal(lane, binding, owner, 0, lane)).toEqual(applied);
    });

    // Before the gates a lane promoted with no group unit asked for: the slice serves with no pointer.
    const before = crypto.randomUUID();
    yield* sealed(before, emptyBinding);
    expect(yield* ops.promote(before, emptyBinding)).toEqual(applied);
    expect(yield* serving()).toEqual([{ category: null, lane: before }]);
    // After the deploy the unit is requested: the slice keeps serving its lane while the unit builds.
    expect(yield* units((state) => state.requestUnit(wanted, unitId))).toBe(true);
    expect(yield* units((state) => state.attachUnits([wanted], 0))).toEqual([]);
    expect(yield* serving()).toEqual([{ category: null, lane: before }]);

    // A sealed successor waits for the unit; the slice keeps serving the lane it has.
    const waiting = crypto.randomUUID();
    yield* sealed(waiting, bind(definitionA));
    expect(yield* promote(waiting, { [role]: definitionA })).toEqual([]);
    expect(yield* laneState(waiting)).toEqual([{ state: 'VERIFIED' }]);
    expect(yield* serving()).toEqual([{ category: null, lane: before }]);

    // The seal passes during the wait; the unit then serves and the serving slice gets its pointer.
    yield* admin`update commerce_search.slice_lanes set valid_until = clock_timestamp()
      where tenant_id = ${tenant} and lane_id = ${waiting}`;
    yield* units((state) =>
      state.serveUnit(
        unitId,
        {
          coreActiveRevision: '1',
          coreInvalidationRevision: '1',
          coveredAtMs: DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-17T12:00:00.000Z')),
          coveredPosition: '0',
          nextEdgeMs: Option.none(),
        },
        Option.none(),
        0,
      ),
    );
    expect(yield* units((state) => state.attachUnits([wanted], 0))).toEqual([slice]);
    expect(yield* serving()).toEqual([{ category: unitId, lane: before }]);
    // The expired lane is never promoted, although its unit serves.
    expect(yield* promote(waiting, { [role]: definitionA })).toEqual([]);
    expect(yield* serving()).toEqual([{ category: unitId, lane: before }]);

    // The runner's next claim requests the lane again: the stale one retires, the fresh one promotes with its pointer.
    const fresh = crypto.randomUUID();
    yield* sealed(fresh, bind(definitionA));
    expect(yield* laneState(waiting)).toEqual([{ state: 'RETIRED' }]);
    expect(yield* promote(fresh, { [role]: definitionA })).toEqual(applied);
    expect(yield* serving()).toEqual([{ category: unitId, lane: fresh }]);
    expect(yield* laneState(before)).toEqual([{ state: 'RETIRED' }]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/*
 * D26 review finding 1, against PostgreSQL Core and the seller's PostgreSQL unit rows: Core accepts a covered change
 * only above the unit's rebuild version, a delete only above the live row's version, and a change key only once, so
 * group versions are the unit's own line, not owner positions. One Category unit of one seller, built and caught up by
 * the runner's own build and catch-up over Core's projection and catch-up stores, under a live runner lease; Catalog
 * answers as scripted. A keyed change leaves the active generation and the rebuild version as they were and never
 * marks the unit to rebuild.
 */
const groupCoreHarness = Effect.fn('CommerceSearchTest.groupCoreHarness')(function* groupCoreHarness() {
  const { admin, connections, first, laneOperations, runner, tenant } = yield* fixture;
  const compositionRevision = yield* installCoreAuthority(admin);
  const slug = `group-test-${tenant}`;
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenant}, ${slug}, 'Group version test', 'active', 'cs')`;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanCoreFixture() {
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenant}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenant}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenant}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenant}`;
      yield* admin`delete from core.tenants where tenant_id = ${tenant}`;
    }).pipe(Effect.orDie),
  );
  // The seller's runner holds its lease; the unit rows are written only through the leased runner routines.
  const seller = crypto.randomUUID();
  expect(yield* laneOperations(first, seller).enroll(crypto.randomUUID())).toHaveLength(1);
  expect(yield* runner(first, seller, owner)).toEqual(applied);
  const governed = yield* governedRoutines(connections, tenant);
  const units = <A, E>(work: (state: GroupUnitState) => Effect.Effect<A, E>) =>
    governed(seller, (invoker) => work(groupUnitState(invoker, owner)));

  // The Tenant is new and never saves a configuration: its Category unit is that of the current business defaults.
  const currentDefaults = BusinessDefaultsCatalog.documents.get(BusinessDefaultsCatalog.currentVersion);
  if (currentDefaults === undefined) {
    return yield* Effect.die('The defaults catalog names no current document');
  }
  const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(currentDefaults.options);
  const groupProfile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'CATEGORIES',
    language: 'cs',
    metrics: [],
    options,
  });
  const desired: DesiredGroupUnit = {
    analyzerIdentity: 'none',
    group: 'CATEGORIES',
    languageTag: 'cs',
    pageChoice: Option.none(),
    profile: groupProfile,
    profileFingerprint: coreSearchStructuredProfileFingerprint(groupProfile),
    storefrontAppId: 'sample-store',
  };
  const unitId = yield* Schema.decodeUnknownEffect(GroupUnitIdSchema)(crypto.randomUUID());
  expect(yield* units((state) => state.requestUnit(desired, unitId))).toBe(true);
  const { registration, unit } = yield* groupRegistration(
    { groupKind: 'CATEGORIES', languageTag: 'cs', profile: groupProfile, storefrontAppId: 'sample-store', unitId },
    tenant,
  );
  const binding = yield* Effect.fromNullishOr(
    Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit)),
  );
  const database = Layer.succeed(
    CoreDatabase,
    yield* makeCoreDatabase(connections.runtime, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 }),
  );
  const built = yield* Layer.build(
    Layer.mergeAll(
      makeCoreSearchProjectionStoreLive([registration]),
      makeCoreSearchCatchUpLive([registration]),
      makeCoreSearchStructuredStoreLive([registration]),
    ).pipe(
      Layer.provide(database),
      Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, defineDatabaseIdentityEnrollment([]))),
    ),
  );
  const projection = Context.get(built, CoreSearchProjectionStore);
  const catchUpStore = Context.get(built, CoreSearchCatchUpStore);
  const structured = Context.get(built, CoreSearchStructuredStore);
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: unitId,
    compositionRevision,
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: unitId,
    domainEventId: unitId,
    legalEntityScope: 'required',
    messageId: unitId,
    ...discoveryProjectionWorker,
    tenantId: tenant,
    tenantSequenceNo: 1n,
  });
  const operational = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-session:group-versions',
      authMethod: 'session',
      principalId: crypto.randomUUID(),
      tenantId: tenant,
    })),
    correlationId: unitId,
  };

  const inventory = inventoryOf(3);
  const keys = [...inventory.keys()];
  const answers: unknown[] = [];
  const catalog = catalogOf(inventory, answers);
  const ports: GroupBuildPorts & GroupCatchUpPorts = {
    context: worker,
    leased: (work) =>
      governed(seller, (invoker) => work({ owners: catalog.owners, state: groupUnitState(invoker, owner) })).pipe(
        Effect.mapError((cause) => groupUnavailable('The leased seller transaction failed', cause)),
      ),
    newId: Effect.sync(() => crypto.randomUUID()),
    storeFor: () => Effect.succeed({ binding, catchUp: catchUpStore, projection, unit }),
  };
  // Every Catalog answer is read at a later instant than the one before: the edges it covers end there.
  let reads = 0;
  const nextInstant = () => {
    reads += 1;
    return `2026-12-17T11:${String(reads).padStart(2, '0')}:00.000000Z`;
  };
  /** One rebuild turn of the unit, starting from Catalog `epoch`. */
  const build = (epoch: string) => {
    answers.push(changesAnswer({ edgesAt: nextInstant(), sourceEpoch: epoch }));
    return buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [desired], generation: 0 });
  };
  /** One catch-up turn: Catalog answers `categoryIds` up to `epoch`, at a later instant. */
  const catchUp = (
    categoryIds: readonly string[],
    epoch: string,
    fields: NonNullable<Parameters<typeof changesAnswer>[0]> = {},
  ) => {
    answers.push(
      changesAnswer({
        categoryIds: [...categoryIds],
        edgesAt: nextInstant(),
        sourceEpoch: epoch,
        watermark: epoch,
        ...fields,
      }),
    );
    return catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
  };
  const generation = () => projection.readGenerationForWorker(unit, worker);
  const unitRow = () =>
    units((state) => state.readUnits()).pipe(
      Effect.flatMap((rows) => Effect.fromNullishOr(rows.find((row) => row.unitId === unitId))),
    );
  /** The Core index row of one Category in the unit's generation `generationKey`. */
  const entry = (resourceId: string, generationKey: string) =>
    admin<{ deleted: boolean; version: string }>`select deleted, projection_version::text as version
      from core.search_index_entries where tenant_id = ${tenant} and slice_key = ${unitId}
      and generation_key = ${generationKey} and source_resource_id = ${resourceId}`;
  const total = (query: string) =>
    structured
      .queryPage(
        {
          binding: 'configuration-1',
          counts: [],
          filters: [],
          include: { matchedMembers: 0, total: true },
          lexical: {
            query,
            request: {
              policy: {
                morphology: { kind: 'disabled' },
                prefix: false,
                synonyms: false,
                typo: { kind: 'disabled' },
              },
              rules: [],
              scope: {
                actualLanguage: 'cs',
                consumer: 'commerce-search',
                storefrontId: 'sample-store',
                tenantId: tenant,
              },
              slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
            },
          },
          order: {
            adjustments: [],
            classWeights: { A: 1000, B: 300, C: 100, D: 10 },
            kind: 'relevance',
            priorities: CORE_SEARCH_TIER_MECHANISMS,
          },
          pageSize: 5,
          profileFingerprint: binding.fingerprint,
          unit,
        },
        operational,
      )
      .pipe(Effect.map((page) => page.total));
  type Generation = Effect.Success<ReturnType<typeof generation>>;
  /**
   * The catch-up just run applied exactly one covered change in Core, and only that: Core's invalidation revision moved
   * by one and wrote a version above the rebuild version, while the active generation and the rebuild version stayed;
   * the unit row was never marked to rebuild and covers `position` at Core's new fence.
   */
  const keyedChange = Effect.fnUntraced(function* keyedChange(before: Generation, position: string) {
    const after = yield* generation();
    expect({
      activeGenerationKey: after.activeGenerationKey,
      invalidationRevision: BigInt(after.invalidationRevision),
      rebuildVersion: after.rebuildVersion,
    }).toEqual({
      activeGenerationKey: before.activeGenerationKey,
      invalidationRevision: BigInt(before.invalidationRevision) + 1n,
      rebuildVersion: before.rebuildVersion,
    });
    expect(BigInt(after.latestProjectionVersion)).toBeGreaterThan(BigInt(after.rebuildVersion));
    expect(yield* unitRow()).toMatchObject({
      build: Option.none(),
      coreActiveRevision: Option.some(after.activeRevision),
      coreInvalidationRevision: Option.some(after.invalidationRevision),
      coveredPosition: Option.some(position),
      state: 'SERVING',
    });
    return after;
  });
  /** The unit serves a newly activated generation from `position`, above every version the unit held before. */
  const rebuilt = Effect.fnUntraced(function* rebuilt(before: Generation, position: string) {
    const after = yield* generation();
    expect(after.activeGenerationKey).not.toBe(before.activeGenerationKey);
    expect(BigInt(after.rebuildVersion)).toBeGreaterThan(BigInt(before.latestProjectionVersion));
    expect(yield* unitRow()).toMatchObject({ build: Option.none(), coveredPosition: Option.some(position) });
    return after;
  });
  /** The first build of the unit from Catalog epoch 7: three Categories serve. */
  const firstBuild = Effect.fnUntraced(function* firstBuild() {
    const before = yield* generation();
    yield* build('7');
    const served = yield* rebuilt(before, '7');
    expect(yield* unitRow()).toMatchObject({ state: 'SERVING' });
    expect(yield* total('kategorie')).toBe(3);
    return served;
  });
  return {
    build,
    catchUp,
    entry,
    firstBuild,
    generation,
    inventory,
    keyedChange,
    keys,
    rebuilt,
    total,
    unitRow,
    units,
  };
});

it.live('applies Category effective edges at an unchanged Catalog epoch as keyed changes in Core', () =>
  Effect.gen(function* groupEdgeProof() {
    const group = yield* groupCoreHarness();
    const [chairs = '', tables = ''] = group.keys;
    const served = yield* group.firstBuild();

    // A grant takes effect with no Catalog epoch since the build, then a second one at the same epoch.
    group.inventory.set(chairs, { label: 'Židle', labelRevision: 2 });
    yield* group.catchUp([chairs], '7');
    const firstEdge = yield* group.keyedChange(served, '7');
    group.inventory.set(tables, { label: 'Stoly', labelRevision: 2 });
    yield* group.catchUp([tables], '7');
    yield* group.keyedChange(firstEdge, '7');
    expect([yield* group.total('zidle'), yield* group.total('stoly'), yield* group.total('kategorie')]).toEqual([
      1, 1, 1,
    ]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('applies the first change after a rebuild activates as a keyed change in Core', () =>
  Effect.gen(function* groupAfterRebuildProof() {
    const group = yield* groupCoreHarness();
    const [chairs = '', tables = ''] = group.keys;
    const served = yield* group.firstBuild();

    // The first change right after the first activation.
    group.inventory.set(chairs, { label: 'Židle', labelRevision: 2 });
    yield* group.catchUp([chairs], '8');
    const changed = yield* group.keyedChange(served, '8');

    // Catalog restarts its history: the unit rebuilds from empty at the epoch it covers, then serves again.
    yield* group.catchUp([], '8', { restart: true });
    expect((yield* group.unitRow()).build).toEqual(Option.some({}));
    yield* group.build('8');
    const restarted = yield* group.rebuilt(changed, '8');

    // The first one-epoch change after that activation is a keyed change, not another rebuild.
    group.inventory.set(tables, { label: 'Stoly', labelRevision: 2 });
    yield* group.catchUp([tables], '9');
    yield* group.keyedChange(restarted, '9');
    expect([yield* group.total('zidle'), yield* group.total('stoly')]).toEqual([1, 1]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('applies the first change after a RECOVER rebuild as a keyed change in Core', () =>
  Effect.gen(function* groupAfterRecoverProof() {
    const group = yield* groupCoreHarness();
    const [chairs = '', tables = ''] = group.keys;
    const served = yield* group.firstBuild();
    group.inventory.set(chairs, { label: 'Židle', labelRevision: 2 });
    yield* group.catchUp([chairs], '8');
    const changed = yield* group.keyedChange(served, '8');

    // RECOVER marks every live unit to rebuild through the runner routine; the unit rebuilds at the epoch it covers.
    const [unitId] = yield* group.units((state) => state.rebuildUnits());
    expect(unitId).toBe((yield* group.unitRow()).unitId);
    yield* group.build('8');
    const recovered = yield* group.rebuilt(changed, '8');

    group.inventory.set(tables, { label: 'Stoly', labelRevision: 2 });
    yield* group.catchUp([tables], '9');
    yield* group.keyedChange(recovered, '9');
    expect([yield* group.total('zidle'), yield* group.total('stoly')]).toEqual([1, 1]);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

it.live('withdraws a hidden Category by a keyed delete in Core, never by a rebuild', () =>
  Effect.gen(function* groupWithdrawalProof() {
    const group = yield* groupCoreHarness();
    const [, second = '', third = ''] = group.keys;
    const served = yield* group.firstBuild();

    // The grant that made the third Category public expires with no Catalog epoch: a keyed delete, a tombstone.
    group.inventory.delete(third);
    yield* group.catchUp([third], '7');
    const lapsed = yield* group.keyedChange(served, '7');
    const [tombstone] = yield* group.entry(third, lapsed.activeGenerationKey);
    expect(tombstone?.deleted).toBe(true);
    expect(BigInt(tombstone?.version ?? '0')).toBeGreaterThan(BigInt(served.rebuildVersion));

    // A Catalog write hides the second one at the next epoch: a keyed delete as well.
    group.inventory.delete(second);
    yield* group.catchUp([second], '8');
    const hidden = yield* group.keyedChange(lapsed, '8');
    expect(yield* group.entry(second, hidden.activeGenerationKey)).toMatchObject([{ deleted: true }]);
    expect(yield* group.total('kategorie')).toBe(1);
  }).pipe(withReactivity, withStandInDatabaseClock),
);

/** The stall columns of one run with the parts of the run a stall write must never move. */
const storedStall = (admin: PgClient.PgClient, tenant: string, run: string) =>
  admin<{
    attempts: number | null;
    code: string | null;
    cursor: unknown;
    lease: string;
    leaseOwner: string;
    owner: string | null;
    stalled: boolean;
  }>`select stall_attempts as attempts, stall_code as code, stall_owner as owner, stalled_at is not null as stalled,
    owner_cursor as cursor, lease_owner as "leaseOwner", md5(lease_owner || lease_expires_at::text) as lease
    from commerce_search.slice_runs where tenant_id = ${tenant} and run_id = ${run}`;
const noStall = { attempts: null, code: null, owner: null, stalled: false };

it.live(
  'records a run stall only for the live lease owner over the count it read, and clears it on progress and end',
  () =>
    Effect.gen(function* stallProof() {
      const { admin, connections, seed, tenant } = yield* fixture;
      const governed = yield* governedRoutines(connections, tenant);
      const { lane, run, seller } = yield* seed(crypto.randomUUID());
      const claimRun = (runnerId: string) =>
        governed(seller, (invoker) =>
          claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId }).pipe(
            Effect.andThen(
              leasedState(invoker, runnerId).claimSliceRun({
                generationKey: crypto.randomUUID(),
                laneId: lane,
                leaseDurationMs: liveLease,
                rebuildVersion: '1',
                runId: run,
                runnerId,
              }),
            ),
          ),
        );
      expect(yield* claimRun(owner)).toEqual([{ runId: run }]);
      const stall = (runnerId: string, expected: Option.Option<number>) =>
        governed(seller, (invoker) =>
          leasedState(invoker, runnerId).recordRunStall({
            code: 'UNAVAILABLE',
            expected,
            owner: Option.some('catalog'),
            runId: run,
          }),
        );
      const readStall = () => governed(seller, (invoker) => leasedState(invoker).readRunStall({ runId: run }));
      yield* governed(seller, (invoker) =>
        leasedState(invoker).writeRunRecord({ expected: null, runId: run, section: 'base', value: { page: 1 } }),
      );
      const [before] = yield* storedStall(admin, tenant, run);
      expect(before).toMatchObject({ ...noStall, cursor: { base: { page: 1 } }, leaseOwner: owner });

      // Only the live lease owner writes, and only over the count it read; the records and the lease stay as they were.
      expect(yield* stall(successor, Option.none())).toBe(false);
      expect(yield* stall(owner, Option.none())).toBe(true);
      expect(yield* stall(owner, Option.none())).toBe(false);
      expect(yield* stall(owner, Option.some(1))).toBe(true);
      expect(yield* readStall()).toEqual(Option.some(2));
      expect((yield* storedStall(admin, tenant, run))[0]).toEqual({
        ...before,
        attempts: 2,
        code: 'UNAVAILABLE',
        owner: 'catalog',
        stalled: true,
      });

      // A newer runner takes the run over after both leases expired: the stale runner can no longer write over its state.
      yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
      yield* admin`update commerce_search.slice_runs set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and run_id = ${run}`;
      expect(yield* stall(owner, Option.some(2))).toBe(false);
      expect(yield* claimRun(successor)).toEqual([{ runId: run }]);
      expect(yield* stall(owner, Option.some(2))).toBe(false);
      expect(yield* stall(successor, Option.some(2))).toBe(true);
      expect(yield* readStall()).toEqual(Option.some(3));

      // A staged page is progress: it clears the stall, and the next failure counts from one again.
      expect(
        yield* governed(seller, (invoker) =>
          leasedState(invoker, successor).recordRunPage({
            cursorAfter: null,
            documentCount: 1,
            fingerprint: 'stall-progress',
            pageIndex: 0,
            runId: run,
            runnerId: successor,
          }),
        ),
      ).toEqual(applied);
      expect(yield* readStall()).toEqual(Option.none());
      expect((yield* storedStall(admin, tenant, run))[0]).toMatchObject(noStall);
      expect(yield* stall(successor, Option.none())).toBe(true);
      expect(yield* readStall()).toEqual(Option.some(1));

      // The end of the run clears it for good: no ended run keeps a stall, and none can be recorded on it.
      expect(
        yield* governed(seller, (invoker) =>
          leasedState(invoker, successor).finishRun({ runId: run, runnerId: successor, status: 'ACTIVATED' }),
        ),
      ).toEqual(applied);
      expect((yield* storedStall(admin, tenant, run))[0]).toMatchObject(noStall);
      expect(yield* stall(successor, Option.none())).toBe(false);
      const violation = yield* Effect.flip(
        admin`update commerce_search.slice_runs set stall_attempts = 1, stall_code = 'UNKNOWN', stalled_at = now()
        where tenant_id = ${tenant} and run_id = ${run}`,
      );
      // The stall check refuses a stall on a run that is not RUNNING.
      expect(Option.getOrNull(findPostgresFailure(violation))?.code).toBe('23514');
    }).pipe(withReactivity, withStandInDatabaseClock),
);

/** One staff member's projection status read through the native read runtime, as the API serves it. */
const staffStatus = Effect.fnUntraced(function* staffStatus(
  native: Effect.Success<ReturnType<typeof makeNativeReadTestContext>>,
) {
  return yield* native.runtime
    .runRead({
      input: {},
      principal: native.principal,
      registration: searchProjectionStatusRead,
      transport: { correlationId: 'projection-status-stall' },
    })
    .pipe(Effect.provideContext(yield* Layer.build(native.layer)));
}, Effect.scoped);

const stallStatus = Effect.gen(function* stallStatus() {
  const { admin, connections, seed, tenant } = yield* fixture;
  const native = yield* makeNativeReadTestContext({
    access: 'allowed',
    contextPermissions: [],
    moduleId: 'commerce.search',
    ownerFixtureRetention: 'retain-complete-context',
  }).pipe(Effect.provideService(NativeReadTestOwnerRegistration, commerceSearchRegistration));
  const stalledRun = (tenantId: string, seller: string, lane: string, run: string) =>
    governedRoutines(connections, tenantId).pipe(
      Effect.flatMap((governed) =>
        governed(seller, (invoker) =>
          claimRunnerLease(invoker, { leaseDurationMs: liveLease, runnerId: owner }).pipe(
            Effect.andThen(
              leasedState(invoker).claimSliceRun({
                generationKey: crypto.randomUUID(),
                laneId: lane,
                leaseDurationMs: liveLease,
                rebuildVersion: '1',
                runId: run,
                runnerId: owner,
              }),
            ),
            Effect.andThen(
              leasedState(invoker).recordRunStall({
                code: 'TIMEOUT',
                expected: Option.none(),
                owner: Option.some('assortment'),
                runId: run,
              }),
            ),
          ),
        ),
      ),
    );
  // Tenant A's stalled run.
  const other = yield* seed(crypto.randomUUID());
  expect(yield* stalledRun(tenant, other.seller, other.lane, other.run)).toBe(true);
  // Tenant B's staff, at its own seller, with a stalled run of its own.
  const tenantB = native.principal.tenantId;
  const sellerB = native.principal.legalEntityId ?? '';
  const [slice, lane, run] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
      values (${tenantB}, ${sellerB}, ${slice}, 'sample-store', 'sample-market', 'cs', 'B2C', 'GUEST', 'PLANNED', ${knownLayout}::jsonb)`;
  yield* admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenantB}, ${slice}, ${lane}, ${profile}, 'REQUESTED', '{}'::jsonb)`;
  expect(yield* stalledRun(tenantB, sellerB, lane, run)).toBe(true);

  const status = yield* staffStatus(native);
  expect(status.slices.map(({ sliceId }) => sliceId)).toEqual([slice]);
  expect(status.slices[0]?.runs).toEqual([
    {
      failure: {
        code: 'TIMEOUT',
        failedAttempts: 1,
        lastAttemptAt: expect.anything(),
        owner: 'assortment',
        pagesStaged: 0,
      },
      laneId: lane,
      runId: run,
      startedAt: expect.anything(),
      status: 'RUNNING',
    },
  ]);
  expect(status.slices.flatMap(({ runs }) => runs.map(({ runId }) => runId))).not.toContain(other.run);

  const denied = yield* makeNativeReadTestContext({
    access: 'denied',
    contextPermissions: [],
    moduleId: 'commerce.search',
    ownerFixtureRetention: 'retain-complete-context',
  }).pipe(Effect.provideService(NativeReadTestOwnerRegistration, commerceSearchRegistration));
  expect(yield* Effect.flip(staffStatus(denied))).toMatchObject({ code: 'read_permission_denied' });
}).pipe(Effect.scoped, withReactivity);

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'shows a run stall to the staff of its own Tenant and seller only, and to nobody without the read right',
    () => stallStatus,
  );
});
