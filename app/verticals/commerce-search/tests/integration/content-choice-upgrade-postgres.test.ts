import { findPostgresFailure } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Deferred, Effect, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { GroupUnitRowSchema, contentReadScopeOf, pageChoiceOfRow } from '../../src/projection/groups/units.ts';
import { wantedGroupPointers } from '../../src/query/group-readers.ts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const setup = Effect.fn('ContentChoiceUpgrade.setup')(function* setup() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'performance-1599-released-search-gates',
  });
  yield* isolated.migrateCoreSchema();
  const reactivity = yield* Reactivity.make;
  const connect = (url: string) =>
    PgClient.make({ maxConnections: 1, url: Redacted.make(url) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
  const admin = yield* connect(isolated.connections.admin.connectionString);
  const runtime = yield* connect(isolated.connections.runtime.connectionString);
  const files = readMigrationFiles({ migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname });
  const cut = files.findIndex(({ name }) => name === '20261220062657_content_page_choice');
  if (cut < 1) {
    return yield* Effect.die('Missing Content choice upgrade boundary');
  }
  const apply = (batch: typeof files) =>
    admin.withTransaction(
      Effect.forEach(
        batch.flatMap(({ sql }) => sql).filter((statement) => statement.trim().length > 0),
        (statement) => admin.unsafe(statement),
        { discard: true },
      ),
    );
  yield* apply(files.slice(0, cut));
  return { addChoice: apply(files.slice(cut, cut + 1)), admin, fence: apply(files.slice(cut + 1)), runtime };
});
const applied = [{ applied: true }];
const scope = <A, E, R>(client: PgClient.PgClient, tenant: string, seller: string, work: Effect.Effect<A, E, R>) =>
  client.withTransaction(
    client`select set_config('ontos.tenant_id',${tenant},true), set_config('ontos.legal_entity_id',${seller},true)`.pipe(
      Effect.andThen(work),
    ),
  );

const profile = Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [{ key: 't', typo: true, weightClass: 'A' }],
});
const fingerprint = coreSearchStructuredProfileFingerprint(profile);
const groupScope = { languageTag: 'cs', profileFingerprint: fingerprint, storefrontAppId: 'sample-store' };
const category = { ...groupScope, group: 'CATEGORIES' } as const;
const legacy = { ...groupScope, group: 'CONTENT' } as const;
const storefront = (market: string) => {
  const registration = crypto.randomUUID();
  return {
    choice: {
      ...legacy,
      channel: 'B2C',
      profileFingerprint: coreSearchStableDigest([fingerprint, 'B2C', registration]),
      storefrontApplicationId: registration,
    },
    lane: crypto.randomUUID(),
    market,
    slice: crypto.randomUUID(),
    unit: crypto.randomUUID(),
  };
};

const inventoryRow = (slice: string, kind: string, id: string, digest: string) => ({
  group_kind: kind,
  profile_fingerprint: digest,
  slice_id: slice,
  unit_id: id,
  unit_state: 'SERVING',
});

it.live(
  'upgrades shared Content without serving unscoped pages or losing Categories, then retires only after release',
  () =>
    Effect.gen(function* upgradeContent() {
      const { addChoice, admin, fence, runtime: db } = yield* setup();
      expect(yield* db`select current_user as role`).toEqual([{ role: 'ontos_runtime' }]);
      const tenant = crypto.randomUUID();
      const seller = crypto.randomUUID();
      const run = <A, E, R>(work: Effect.Effect<A, E, R>) => scope(db, tenant, seller, work);
      const a = storefront('market-a');
      const b = storefront('market-b');
      const old = crypto.randomUUID();
      const categories = crypto.randomUUID();
      const basis = { basisKey: `v1:${'b'.repeat(64)}`, metricLayout: { metricBindings: {}, metrics: [] } };
      const plan = (store: ReturnType<typeof storefront>, registered: boolean) =>
        run(
          db`select * from commerce_search.commerce_search_upsert_slice_plan(${tenant},${seller},${store.slice},'sample-store',${store.market},'cs',${JSON.stringify(registered ? { ...basis, storefrontApplicationId: store.choice.storefrontApplicationId } : basis)}::jsonb,null::uuid)`,
        );
      const serve = (id: string, owner: string) =>
        run(
          db`select * from commerce_search.commerce_search_serve_group_unit(${tenant},${seller},${owner},${id},1,1,7,now(),null,null,0)`,
        );
      const pointers = () =>
        run(
          db`select slice_id as slice, serving_lane_id as lane,category_unit_id as category,content_unit_id as content from commerce_search.discovery_slices where tenant_id=${tenant} and selling_legal_entity_id=${seller} and state='ACTIVE' order by market_id`,
        );
      const expected = (first: string | null, second: string | null) => [
        { category: categories, content: first, lane: a.lane, slice: a.slice },
        { category: categories, content: second, lane: b.lane, slice: b.slice },
      ];
      for (const store of [a, b]) {
        expect(yield* plan(store, false)).toEqual([{ sliceId: store.slice }]);
      }
      expect(
        yield* run(
          db`select * from commerce_search.commerce_search_acquire_runner_lease(${tenant},${seller},'old-runner',60000)`,
        ),
      ).toEqual(applied);
      for (const [id, kind] of [
        [categories, category.group],
        [old, legacy.group],
      ] as const) {
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_request_group_unit(${tenant},${seller},'old-runner',${id},'sample-store','cs',${kind},${fingerprint},${JSON.stringify(profile)}::jsonb,'none')`,
          ),
        ).toEqual(applied);
        expect(yield* serve(id, 'old-runner')).toEqual(applied);
      }
      for (const { lane, slice } of [a, b]) {
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_request_lane(${tenant},${seller},${slice},${lane},'sample-profile','{}'::jsonb)`,
          ),
        ).toEqual(applied);
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_claim_slice_run(${tenant},${seller},${lane},${lane},${crypto.randomUUID()},1,'old-runner',60000)`,
          ),
        ).toEqual([{ runId: lane }]);
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_seal_lane(${tenant},${seller},${lane},'{"proof":"content"}'::jsonb,${crypto.randomUUID()},'proof','proof','proof','proof',now()-interval '1 day',now()+interval '1 day','proof','old-runner',0,'{}'::jsonb,1,1,null)`,
          ),
        ).toEqual(applied);
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_promote_lane(${tenant},${seller},${lane},'{}'::jsonb,0,'sample-profile',${JSON.stringify([category, legacy])}::jsonb)`,
          ),
        ).toEqual(applied);
      }
      expect(yield* pointers()).toEqual(expected(old, old));
      // Both slices still reference the old unit, before configuration adds its independent hold.
      expect(
        yield* run(
          db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'old-runner','[]'::jsonb)`,
        ),
      ).toEqual([]);
      expect(
        yield* scope(
          db,
          tenant,
          '',
          db`select * from commerce_search.commerce_search_request_configuration_group_unit(${tenant},${a.slice},${crypto.randomUUID()},'CONTENT',${fingerprint},${JSON.stringify(profile)}::jsonb,'none')`,
        ),
      ).toEqual([{ unitId: old }]);
      yield* run(
        db`select * from commerce_search.commerce_search_rebuild_group_units(${tenant},${seller},'old-runner')`,
      );
      // Keep the prepared result type stable across the upgrade while asserting every returned column.
      const inventory = () =>
        scope(
          db,
          tenant,
          '',
          db<{
            entry: unknown;
          }>`select row_to_json(g) as entry from commerce_search.commerce_search_configuration_group_units(${tenant}) as g order by g.slice_id, g.group_kind`,
        ).pipe(Effect.map((rows) => rows.map(({ entry }) => entry)));
      const stores = [a, b].toSorted((left, right) => left.slice.localeCompare(right.slice));
      expect(yield* inventory()).toEqual(
        stores.flatMap(({ slice }) => [
          inventoryRow(slice, category.group, categories, fingerprint),
          inventoryRow(slice, legacy.group, old, fingerprint),
        ]),
      );
      yield* addChoice;
      const read = db<{
        unit: unknown;
      }>`select unit from commerce_search.commerce_search_read_group_units(${tenant},${seller})`;
      for (const [t, s] of [
        [crypto.randomUUID(), seller],
        [tenant, crypto.randomUUID()],
      ] as const) {
        const error = yield* Effect.flip(scope(db, t, s, read));
        expect(Option.getOrNull(findPostgresFailure(error))?.code).toBe('42501');
      }
      const unit = Effect.fn('ContentChoiceUpgrade.unit')(function* unit(id: string) {
        const rows = yield* run(read);
        const found = rows
          .map((row) => Schema.decodeUnknownSync(GroupUnitRowSchema)(row.unit))
          .find((row) => row.unitId === id);
        if (found === undefined) {
          return yield* Effect.die(`Missing group unit ${id}`);
        }
        return found;
      });
      const prior = yield* unit(old);
      yield* fence;
      expect(
        yield* run(
          db`select to_regprocedure('commerce_search.commerce_search_request_group_unit(uuid,uuid,text,uuid,text,text,text,text,jsonb,text)') is null as removed`,
        ),
      ).toEqual([{ removed: true }]);
      expect(yield* pointers()).toEqual(expected(old, old));
      const claim = db`select * from commerce_search.commerce_search_acquire_runner_lease(${tenant},${seller},'runner',60000)`;
      expect(yield* run(claim)).toEqual([]);
      yield* admin`update commerce_search.projection_runners set lease_expires_at=clock_timestamp()-interval '1 second' where tenant_id=${tenant} and selling_legal_entity_id=${seller} and lease_owner='old-runner'`;
      expect(yield* run(claim)).toEqual(applied);
      // The final guards hide the legacy row from runners without destroying its persisted coverage.
      expect((yield* run(read)).map((row) => Schema.decodeUnknownSync(GroupUnitRowSchema)(row.unit).unitId)).toEqual([
        categories,
      ]);
      expect(
        yield* admin`select state, covered_position::text as position from commerce_search.discovery_group_units where tenant_id=${tenant} and unit_id=${old}`,
      ).toEqual([{ position: '7', state: 'SERVING' }]);
      const releaseHold = admin`update commerce_search.discovery_group_units set held_until=now()-interval '1 second' where tenant_id=${tenant} and unit_id=${old} and held_until>now()`;
      const renewHold = admin`update commerce_search.discovery_group_units set held_until=now()+interval '1 hour' where tenant_id=${tenant} and unit_id=${old}`;
      yield* releaseHold;
      expect(
        yield* run(
          db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'runner','[]'::jsonb)`,
        ),
      ).toEqual([]);
      const preserved = yield* unit(categories);
      expect(prior).toMatchObject({
        coveredPosition: Option.some('7'),
        profileFingerprint: fingerprint,
        state: 'SERVING',
      });
      expect(pageChoiceOfRow(prior)).toEqual(Option.none());
      yield* Effect.flip(contentReadScopeOf(prior));
      const pointer = (row: typeof prior) => ({ ...row, pageChoice: pageChoiceOfRow(row) });
      for (const store of [a, b]) {
        expect(
          wantedGroupPointers({ CATEGORIES: pointer(preserved), CONTENT: pointer(prior) }, [
            { ...category, pageChoice: Option.none() },
            { ...store.choice, pageChoice: contentPageChoice('B2C', store.choice.storefrontApplicationId) },
          ]),
        ).toEqual({ CATEGORIES: pointer(preserved) });
        expect(yield* plan(store, true)).toEqual([{ sliceId: store.slice }]);
      }
      const wanted = JSON.stringify([category, a.choice, b.choice]);
      const retire = () =>
        run(
          db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'runner',${wanted}::jsonb)`,
        );
      // Registration changed, but neither live pointer has moved. No hold protects the legacy unit.
      expect(yield* pointers()).toEqual(expected(old, old));
      const directUnit = db`select state, held_until <= clock_timestamp() as expired, channel, storefront_application_id as registration from commerce_search.discovery_group_units where unit_id=${old}`;
      const directSlices = db`select planned_from->>'storefrontApplicationId' as registration from commerce_search.discovery_slices where content_unit_id=${old} order by market_id`;
      expect(yield* run(directUnit)).toEqual([{ channel: null, expired: true, registration: null, state: 'SERVING' }]);
      expect(yield* run(directSlices)).toEqual(
        [a, b].map((store) => ({ registration: store.choice.storefrontApplicationId })),
      );
      for (const [t, entity] of [
        [tenant, seller],
        [crypto.randomUUID(), seller],
        [tenant, crypto.randomUUID()],
      ] as const) {
        if (t !== tenant || entity !== seller) {
          expect(yield* scope(db, t, entity, directUnit)).toEqual([]);
          expect(yield* scope(db, t, entity, directSlices)).toEqual([]);
        }
        // SELECT is row-filtered; direct writes must fail even in the owning scope.
        for (const write of [
          db`update commerce_search.discovery_group_units set state='RETIRED' where unit_id=${old}`,
          db`update commerce_search.discovery_slices set content_unit_id=null where content_unit_id=${old}`,
        ]) {
          const error = yield* Effect.flip(scope(db, t, entity, write));
          expect(Option.getOrNull(findPostgresFailure(error))?.code).toBe('42501');
        }
      }
      expect(yield* retire()).toEqual([]);
      const attach = (owner: string) =>
        run(
          db`select * from commerce_search.commerce_search_attach_group_units(${tenant},${seller},${owner},${wanted}::jsonb,0)`,
        );
      const legacyBuild = admin`select build, state, covered_position::text as position from commerce_search.discovery_group_units where tenant_id=${tenant} and unit_id=${old}`;
      const intact = [{ build: {}, position: '7', state: 'SERVING' }];
      expect(yield* attach('runner')).toEqual([]);
      expect(yield* pointers()).toEqual(expected(old, old));
      expect(yield* legacyBuild).toEqual(intact);
      for (const store of [a, b]) {
        const requestUnit = (owner: string) =>
          run(
            db`select * from commerce_search.commerce_search_request_group_unit(${tenant},${seller},${owner},${store.unit},'sample-store','cs','CONTENT',${store.choice.profileFingerprint},${JSON.stringify(profile)}::jsonb,'none','B2C',${store.choice.storefrontApplicationId})`,
          );
        expect(yield* requestUnit('old-runner')).toEqual([]);
        expect(yield* requestUnit('runner')).toEqual(applied);
        const before = expected(store === a ? old : a.unit, old);
        expect(yield* serve(store.unit, 'old-runner')).toEqual([]);
        expect(yield* attach('runner')).toEqual([]);
        expect(yield* pointers()).toEqual(before);
        expect(yield* serve(store.unit, 'runner')).toEqual(applied);
        expect(yield* attach('old-runner')).toEqual([]);
        expect(yield* pointers()).toEqual(before);
        expect(yield* retire()).toEqual([]);
        expect(yield* legacyBuild).toEqual(intact);
        if (store === b) {
          yield* renewHold;
        }
        expect(yield* contentReadScopeOf(yield* unit(store.unit))).toEqual({
          channel: 'B2C',
          storefrontAppId: 'sample-store',
          storefrontApplicationId: store.choice.storefrontApplicationId,
        });
        expect(yield* attach('runner')).toEqual([{ sliceId: store.slice }]);
        expect(yield* pointers()).toEqual(expected(a.unit, store === a ? old : b.unit));
        expect(yield* retire()).toEqual([]);
      }
      expect(yield* inventory()).toEqual(
        stores.flatMap(({ choice, slice, unit: id }) => {
          const registration = { channel: choice.channel, storefront_application_id: choice.storefrontApplicationId };
          return [
            { ...inventoryRow(slice, category.group, categories, fingerprint), ...registration },
            { ...inventoryRow(slice, choice.group, id, choice.profileFingerprint), ...registration },
          ];
        }),
      );
      // Advance only the hold's deadline. The runner must perform the actual retirement.
      yield* releaseHold;
      const request = db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'runner',${wanted}::jsonb)`;
      for (const [t, entity] of [
        [crypto.randomUUID(), seller],
        [tenant, crypto.randomUUID()],
      ] as const) {
        const error = yield* Effect.flip(scope(db, t, entity, request));
        expect(Option.getOrNull(findPostgresFailure(error))?.code).toBe('42501');
      }
      expect(
        yield* run(
          db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'old-runner',${wanted}::jsonb)`,
        ),
      ).toEqual([]);
      for (const invalid of [
        [category, legacy],
        [a.choice, { ...legacy, channel: 'B2C', storefrontApplicationId: 'invalid' }],
      ]) {
        expect(
          yield* run(
            db`select * from commerce_search.commerce_search_retire_group_units(${tenant},${seller},'runner',${JSON.stringify(invalid)}::jsonb)`,
          ),
        ).toEqual([]);
      }
      // A renewal committed while retirement waits on the unit must win.
      const pid = yield* db<{ pid: number }>`select pg_backend_pid() as pid`.pipe(
        Effect.flatMap(([row]) => (row === undefined ? Effect.die('Missing runner backend') : Effect.succeed(row.pid))),
      );
      const waitForLock = (polls: number): Effect.Effect<unknown, unknown> =>
        admin<{ blocked: boolean }>`select pg_backend_pid() = any(pg_blocking_pids(${pid}::integer)) as blocked`.pipe(
          Effect.flatMap(([row]) => {
            if (row?.blocked === true) {
              return Effect.void;
            }
            return polls > 1 ? waitForLock(polls - 1) : Effect.fail('Expected retirement to wait for hold renewal');
          }),
        );
      const start = yield* Deferred.make<boolean>();
      const waiting = yield* Effect.forkScoped(Deferred.await(start).pipe(Effect.andThen(retire())));
      yield* admin.withTransaction(
        renewHold.pipe(Effect.andThen(Deferred.succeed(start, true)), Effect.andThen(waitForLock(1000))),
      );
      expect(yield* Fiber.join(waiting)).toEqual([]);
      yield* releaseHold;
      expect(yield* retire()).toEqual([{ unitId: old }]);
      expect(yield* retire()).toEqual([]);
      expect(yield* pointers()).toEqual(expected(a.unit, b.unit));
    }).pipe(Effect.provide(services)),
);
