import { findPostgresFailure, loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Deferred, Effect, Fiber, Option, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const owner = 'runner-first';
const successor = 'runner-second';
const liveLease = 60_000;
const expired = '2000-01-01T00:00:00Z';
const profile = 'sample-profile';
const role = 'a.123456789abc';
const definitionA = '10000000-0000-4000-8000-000000000001';
const definitionB = '10000000-0000-4000-8000-000000000002';
const bind = (definition: string) => `{"${role}":"${definition}"}`;
const applied = [{ applied: true }];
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
  const seed = Effect.fn('CommerceSearch.seedProjection')(function* seedProjection(seller: string) {
    const slice = crypto.randomUUID();
    const lane = crypto.randomUUID();
    const run = crypto.randomUUID();
    yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
      values (${tenant}, ${seller}, ${slice}, 'sample-store', 'sample-market', 'cs', 'B2C', 'GUEST', 'PLANNED', '{}'::jsonb)`;
    yield* admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenant}, ${slice}, ${lane}, 'sample-profile', 'REQUESTED', '{}'::jsonb)`;
    return { lane, run, seller, slice };
  });
  const runner = (client: PgClient.PgClient, seller: string, runnerId: string, duration = liveLease) =>
    scope(
      client,
      tenant,
      seller,
      client`select * from commerce_search.commerce_search_claim_runner_lease(
      ${tenant}, ${seller}, ${runnerId}, ${duration})`,
    );
  const claim = (
    client: PgClient.PgClient,
    seller: string,
    lane: string,
    run: string,
    runnerId: string,
    duration = liveLease,
  ) =>
    scope(
      client,
      tenant,
      seller,
      client<{ runId: string }>`select * from commerce_search.commerce_search_claim_slice_run(
      ${tenant}, ${seller}, ${lane}, ${run}, ${crypto.randomUUID()}, 1::bigint, ${runnerId}, ${duration})`,
    );
  const page = (seller: string, run: string, runnerId: string) =>
    scope(
      first,
      tenant,
      seller,
      first`select * from commerce_search.commerce_search_record_run_page(${tenant}, ${seller}, ${run},
      0, null::jsonb, 'page-proof', 1, ${runnerId})`,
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
        ${tenant}, ${seller}, ${slice}, 'sample-store', 'sample-market', 'cs', '{}'::jsonb)`),
      promote: (lane: string, binding: string) =>
        run(client`select * from commerce_search.commerce_search_promote_lane(
        ${tenant}, ${seller}, ${lane}, ${binding}::jsonb)`),
      request: (slice: string, lane: string, binding: string) =>
        run(client`select * from commerce_search.commerce_search_request_lane(
        ${tenant}, ${seller}, ${slice}, ${lane}, ${profile}, ${binding}::jsonb)`),
      retire: (slice: string) =>
        run(client`select * from commerce_search.commerce_search_retire_slice(${tenant}, ${seller}, ${slice})`),
      seal: (lane: string, binding: string, runnerId: string, revision: number, basis: string) => {
        const stamp = 'proof';
        return run(client`select * from commerce_search.commerce_search_seal_lane(${tenant}, ${seller}, ${lane},
          jsonb_build_object('proof', ${basis}::text), ${crypto.randomUUID()}, ${stamp}, ${stamp}, ${stamp}, ${stamp},
          '2026-01-01'::timestamptz, '2099-01-01'::timestamptz, ${stamp}, ${runnerId}, ${revision}::bigint, ${binding}::jsonb)`);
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
      seal_revision::text as revision from commerce_search.slice_lanes where slice_id = ${slice} order by lane_id`,
    );
  return { admin, claim, finish, first, laneOperations, page, readLanes, readSlice, runner, second, seed, tenant };
});

it.live('arbitrates competing leases, recovers expiry and isolates all projection rows by seller', () =>
  Effect.gen(function* proof() {
    const { admin, claim, first, laneOperations, page, readLanes, readSlice, runner, second, seed, tenant } =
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
  }).pipe(Effect.provide(Reactivity.layer)),
);

const waitForBlock = (admin: PgClient.PgClient, pid: number, attempts = 500): Effect.Effect<void, unknown> =>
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
    const { admin, claim, finish, first, page, second, seed, tenant } = yield* fixture;
    const [runtime] = yield* first<{ pid: number }>`select pg_backend_pid() as pid`;
    const check = (operation: typeof page) =>
      Effect.gen(function* checkOperation() {
        const { lane, run, seller } = yield* seed(crypto.randomUUID());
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
  }).pipe(Effect.provide(Reactivity.layer)),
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
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('requires the full definition binding to seal and replace a serving lane', () =>
  Effect.gen(function* verifyBindingReplacement() {
    const { admin, first, laneOperations, readLanes, readSlice, runner, tenant } = yield* fixture;
    const seller = crypto.randomUUID();
    const slice = crypto.randomUUID();
    const laneA = crypto.randomUUID();
    const laneB = crypto.randomUUID();
    const a = bind(definitionA);
    const b = bind(definitionB);
    const ops = laneOperations(first, seller);
    expect(yield* ops.enroll(slice)).toEqual([{ sliceId: slice }]);
    const malformed = yield* Effect.flip(admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenant}, ${slice}, ${crypto.randomUUID()}, ${profile}, 'REQUESTED', '[]'::jsonb)`);
    expect(Option.getOrNull(findPostgresFailure(malformed))?.code).toBe('23514');
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* ops.request(slice, laneA, a)).toEqual(applied);
    expect(yield* ops.seal(laneA, a, owner, 0, 'first')).toEqual(applied);
    expect(yield* ops.promote(laneA, a)).toEqual(applied);
    expect(yield* ops.request(slice, laneB, b)).toEqual(applied);
    expect(yield* readLanes(seller, slice)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ binding: { [role]: definitionA }, lane: laneA, state: 'SERVING' }),
        expect.objectContaining({ binding: { [role]: definitionB }, lane: laneB, state: 'REQUESTED' }),
      ]),
    );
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
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('denies a former runner and a stale revision independently when resealing a serving lane', () =>
  Effect.gen(function* verifySealOwnership() {
    const { admin, first, laneOperations, readLanes, readSlice, runner, second, seed, tenant } = yield* fixture;
    const { lane, seller, slice } = yield* seed(crypto.randomUUID());
    const ops = laneOperations(first, seller);
    const binding = '{}';
    expect(yield* runner(first, seller, owner)).toEqual(applied);
    expect(yield* ops.seal(lane, binding, owner, 0, 'original')).toEqual(applied);
    expect(yield* ops.promote(lane, binding)).toEqual(applied);
    yield* admin`update commerce_search.projection_runners set lease_expires_at = ${expired}
      where tenant_id = ${tenant} and selling_legal_entity_id = ${seller}`;
    expect(yield* runner(second, seller, successor)).toEqual(applied);
    expect(yield* ops.seal(lane, binding, successor, 1, 'successor')).toEqual(applied);
    const lanes = [{ basis: { proof: 'successor' }, binding: {}, lane, revision: '2', state: 'SERVING' }];
    const active = [{ lane, state: 'ACTIVE', version: '0' }];
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* ops.seal(lane, binding, owner, 2, 'former-owner')).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* readSlice(seller, slice)).toEqual(active);
    expect(yield* ops.seal(lane, binding, successor, 1, 'stale-revision')).toEqual([]);
    expect(yield* readLanes(seller, slice)).toEqual(lanes);
    expect(yield* readSlice(seller, slice)).toEqual(active);
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('serializes request and retirement in both orders and re-enrolls without reviving old lanes', () =>
  Effect.gen(function* verifyRetirementOrder() {
    const { admin, first, laneOperations, readLanes, readSlice, runner, second, seed, tenant } = yield* fixture;
    const [backend] = yield* second<{ pid: number }>`select pg_backend_pid() as pid`;
    yield* Effect.forEach(
      [true, false],
      (requestFirst) =>
        Effect.gen(function* verifyRetirement() {
          const { lane, seller, slice } = yield* seed(crypto.randomUUID());
          const ops = laneOperations(first, seller);
          const competing = laneOperations(second, seller);
          const binding = '{}';
          const alternate = bind(definitionA);
          const pendingLane = crypto.randomUUID();
          const fresh = crypto.randomUUID();
          expect(yield* runner(first, seller, owner)).toEqual(applied);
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
          expect(yield* ops.seal(fresh, binding, owner, 0, 'fresh')).toEqual(applied);
          expect(yield* ops.promote(fresh, alternate)).toEqual([]);
          expect(yield* ops.promote(fresh, binding)).toEqual(applied);
          expect(yield* readSlice(seller, slice)).toEqual([{ lane: fresh, state: 'ACTIVE', version: '1' }]);
        }),
      { discard: true },
    );
  }).pipe(Effect.provide(Reactivity.layer)),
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
  }).pipe(Effect.provide(Reactivity.layer)),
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
        ${tenant}, ${seller}, ${crypto.randomUUID()}, ${storefront}, ${market}, 'cs', '{}'::jsonb)`,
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
  }).pipe(Effect.provide(Reactivity.layer)),
);
