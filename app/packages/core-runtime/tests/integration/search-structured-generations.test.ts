import { createRequire } from 'node:module';

import { Effect, Result, Schema } from 'effect';
import { AuthorizationError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import {
  FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  testDatabaseIdentityConnection,
} from '../support/database-identities.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';

import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import type { CoreSearchGenerationState } from '../../src/search/projection.ts';
import { makeInMemoryCoreSearchProjectionStore } from '../../src/search/projection.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { structuredEqualityProbe } from '../../src/search/structured/build.ts';
import { structuredScopePrefix } from '../../src/search/structured/model.ts';
import { renderTsQuery } from '../../src/search/structured/tsquery.ts';
import {
  generationOne,
  generationOps,
  generationThree,
  generationTwo,
  structuredFixture,
  structuredTestLayer,
} from '../support/structured-fixtures.ts';
import type { StructuredFixture } from '../support/structured-fixtures.ts';

const invalid = 'CoreSearchProjectionInvalid';
const unavailable = 'CoreSearchProjectionUnavailable';
const versionTwo = '2';
const title = 'Phone';
const id = 'one';
const changeKey = 'catalog-change';
const failed = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map(({ _tag }) => _tag));
type Stores = StructuredFixture['postgres'];
const both = <A, E>(fixture: StructuredFixture, run: (store: Stores) => Effect.Effect<A, E>) =>
  Effect.gen(function* compareStores() {
    const actual = yield* run(fixture.postgres);
    expect(actual).toEqual(yield* run(fixture.memory));
    return actual;
  });
const checkpointFence = ({
  activeGenerationKey,
  activeRevision,
  coverageVerified,
  coveredInvalidationRevision,
  invalidationRevision,
}: CoreSearchGenerationState) => ({
  activeGenerationKey,
  activeRevision,
  coverageVerified,
  coveredInvalidationRevision,
  invalidationRevision,
});
const query = ({ requestOf, scope }: StructuredFixture, { structuredStore }: Stores) =>
  structuredStore.queryPage(requestOf(), scope);
const hitIds = (fixture: StructuredFixture, store: Stores) =>
  query(fixture, store).pipe(Effect.map(({ hits }) => hits.map(({ document }) => document.ref.resourceId)));
const seed = (fixture: StructuredFixture, resourceId: string, distractors = 0) =>
  Effect.gen(function* stageTenant() {
    const ops = generationOps(fixture, fixture.postgres.projectionStore, generationOne);
    yield* ops.begin('1');
    const staged = yield* ops.stage([
      fixture.product(resourceId, title),
      ...Array.from({ length: distractors }, (_, index) => fixture.product(`distractor-${index}`, 'Seat')),
    ]);
    yield* ops.activate(staged);
  });

const checkFences = (fixture: StructuredFixture) =>
  Effect.gen(function* exerciseFences() {
    const { context, product, switchStorefront, unit } = fixture;
    const initial = ({ projectionStore }: Stores) => generationOps(fixture, projectionStore, generationOne);
    const document = product(id, title);
    const readFailure = (store: Stores) => failed(query(fixture, store));
    yield* both(fixture, (store) => initial(store).begin('1'));
    const staged = yield* both(fixture, (store) => initial(store).stage([document]));
    expect(yield* both(fixture, readFailure)).toBe(unavailable);
    yield* both(fixture, (store) => initial(store).activate(staged));
    yield* both(fixture, (store) => initial(store).activate(staged));
    switchStorefront(true);
    expect(yield* both(fixture, (store) => failed(initial(store).activate(staged)))).toBe(invalid);
    switchStorefront(false);
    expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([id]);
    yield* both(fixture, ({ projectionStore }) => projectionStore.invalidate({ ...unit, changeKey }, context));
    expect(yield* both(fixture, readFailure)).toBe(unavailable);

    const upsert = ({ projectionStore }: Stores, next: typeof document, key: string) =>
      projectionStore.applyChange(
        { changeKey: key, mutation: { document: next, kind: 'upsert', projection: unit.projection } },
        context,
      );
    expect(yield* both(fixture, (store) => failed(initial(store).checkpoint()))).toBe(invalid);
    const deleteChange = {
      changeKey,
      mutation: { kind: 'delete', projection: unit.projection, projectionVersion: versionTwo, ref: document.ref },
    } as const;
    const applyDelete = ({ projectionStore }: Stores) => projectionStore.applyChange(deleteChange, context);
    const deleted = yield* both(fixture, applyDelete);
    expect(yield* both(fixture, (store) => failed(upsert(store, product(id, title, {}, versionTwo), changeKey)))).toBe(
      invalid,
    );
    expect(yield* both(fixture, applyDelete)).toEqual(deleted);
    expect(yield* both(fixture, readFailure)).toBe(unavailable);
    yield* both(fixture, ({ projectionStore }) =>
      generationOps(fixture, projectionStore, generationOne, { active: versionTwo, invalidation: '1' })
        .checkpoint()
        .pipe(Effect.map(checkpointFence)),
    );
    expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([]);
    yield* both(fixture, ({ projectionStore }) => projectionStore.readGenerationForWorker(unit, context));
  });

const checkStaleCommands = (fixture: StructuredFixture) =>
  Effect.gen(function* staleCommands() {
    const { context, product, unit } = fixture;
    const active = ({ projectionStore }: Stores) => generationOps(fixture, projectionStore, generationOne);
    yield* both(fixture, (store) => active(store).begin('1'));
    const ready = yield* both(fixture, (store) => active(store).stage([product(id, title)]));
    yield* both(fixture, (store) => active(store).activate(ready));

    const pending = ({ projectionStore }: Stores, fence: { active: string; invalidation: string }) =>
      generationOps(fixture, projectionStore, generationTwo, fence);
    expect(
      yield* both(fixture, (store) => failed(pending(store, { active: '0', invalidation: '0' }).begin(versionTwo))),
    ).toBe(invalid);
    const invalidate = ({ projectionStore }: Stores, key: string) =>
      projectionStore.invalidate({ ...unit, changeKey: key }, context);
    yield* both(fixture, (store) => invalidate(store, changeKey));
    expect(
      yield* both(fixture, (store) => failed(pending(store, { active: '1', invalidation: '0' }).begin(versionTwo))),
    ).toBe(invalid);
    const current = (store: Stores) => pending(store, { active: '1', invalidation: '1' });
    yield* both(fixture, (store) => current(store).begin(versionTwo));
    const staged = yield* both(fixture, (store) => current(store).stage([product(id, title, {}, versionTwo)]));
    yield* both(fixture, (store) => invalidate(store, 'newer-change'));
    expect(
      yield* both(fixture, ({ projectionStore }) =>
        failed(
          projectionStore.rebuildGeneration(
            {
              ...unit,
              documents: [product('next-page', title, {}, versionTwo)],
              generationKey: generationTwo,
              kind: 'stage',
              page: 1,
            },
            context,
          ),
        ),
      ),
    ).toBe(invalid);
    expect(yield* both(fixture, (store) => failed(current(store).activate(staged)))).toBe(invalid);
  });

const checkNul = (fixture: StructuredFixture) =>
  Effect.gen(function* rejectNul() {
    const { context, product, unit } = fixture;
    yield* both(fixture, ({ projectionStore }) =>
      Effect.gen(function* activateReadableGeneration() {
        const ops = generationOps(fixture, projectionStore, generationOne);
        yield* ops.begin('1');
        const staged = yield* ops.stage([product(id, title)]);
        return yield* ops.activate(staged);
      }),
    );
    expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([id]);
    const document = product(`${id}\u0000`, title, {}, versionTwo);
    expect(
      yield* both(fixture, ({ projectionStore }) =>
        failed(
          projectionStore.applyChange(
            { changeKey, mutation: { document, kind: 'upsert', projection: unit.projection } },
            context,
          ),
        ),
      ),
    ).toBe(invalid);
    expect(yield* both(fixture, (store) => failed(query(fixture, store)))).toBe(unavailable);
  });

const activeId = 'active';
const populate = (fixture: StructuredFixture, { projectionStore }: Stores) =>
  Effect.gen(function* populateGenerations() {
    const fence = { active: '1', invalidation: '0' };
    const first = generationOps(fixture, projectionStore, generationOne);
    yield* first.begin('1');
    const staged = yield* first.stage([fixture.product(id, title)]);
    yield* first.activate(staged);
    const abandoned = generationOps(fixture, projectionStore, generationTwo, fence);
    yield* abandoned.begin(versionTwo);
    yield* abandoned.stage([fixture.product('abandoned', 'Seat')]);
    const third = generationOps(fixture, projectionStore, generationThree, fence);
    yield* third.begin('3');
    const ready = yield* third.stage([fixture.product(activeId, 'Couch')]);
    return yield* third.activate(ready);
  });
const batch = 2;
const retire = (fixture: StructuredFixture) =>
  both(fixture, ({ structuredStore }) =>
    structuredStore.retireGenerations({ maxRows: batch, unit: fixture.unit }, fixture.context),
  );
const drain = (
  fixture: StructuredFixture,
  remaining: number,
): Effect.Effect<number, Effect.Error<ReturnType<typeof retire>> | Effect.Error<ReturnType<typeof query>>> =>
  Effect.gen(function* retireBatch() {
    expect(remaining).toBeGreaterThan(0);
    const { deletedRows, done } = yield* retire(fixture);
    expect(deletedRows).toBeLessThanOrEqual(batch);
    expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([activeId]);
    return done ? deletedRows : deletedRows + (yield* drain(fixture, remaining - 1));
  });

/** Every physical row a public generation retirement may delete, by table, of one tenant. */
const PHYSICAL_TABLES = [
  'search_index_entries',
  'search_structured_scopes',
  'search_structured_entries',
  'search_structured_members',
  'search_structured_codes',
  'search_structured_occurrences',
  'search_structured_text_segments',
  'search_structured_value_summaries',
  'search_structured_value_segments',
  'search_structured_keyed_sets',
  'search_structured_keyed_set_segments',
  'search_structured_member_postings',
  'search_structured_typo_terms',
  'search_structured_keys',
] as const;
const tableCount = (table: (typeof PHYSICAL_TABLES)[number]): string =>
  `(select count(*) from core.${table} where tenant_id = $1)`;
const physicalRowsQuery = `select (${PHYSICAL_TABLES.map(tableCount).join(' + ')})::integer as rows`;
const physicalRows = ({ admin, unit }: StructuredFixture) =>
  admin
    .unsafe<{ rows: number }>(physicalRowsQuery, [unit.tenantId])
    .pipe(Effect.map(([row]) => row?.rows ?? expect.fail('one count row')));
/** The rows of the superseded first generation's scope that still reference it, and whether the scope row is left. */
const firstGenerationLeft = ({ admin, unit }: StructuredFixture) =>
  admin
    .unsafe<{ referencing: number; scopes: number }>(
      `select count(*)::integer as scopes,
              coalesce(sum((select count(*) from core.search_structured_entries e where e.scope_id = s.scope_id)
                + (select count(*) from core.search_structured_value_summaries v where v.scope_id = s.scope_id)
                + (select count(*) from core.search_structured_keyed_sets k where k.scope_id = s.scope_id)
                + (select count(*) from core.search_structured_keyed_set_segments g where g.scope_id = s.scope_id)), 0)::integer
                as referencing
         from core.search_structured_scopes s where s.tenant_id = $1 and s.generation_key = $2`,
      [unit.tenantId, generationOne],
    )
    .pipe(Effect.map(([row]) => row ?? expect.fail('one count row')));
/**
 * Retires with a budget of one row per batch until done: each batch deletes exactly the physical
 * rows it reports, and the scope row of a generation stays while any row still references it.
 */
const drainOneByOne = (
  fixture: StructuredFixture,
  remaining: number,
): Effect.Effect<number, Effect.Error<ReturnType<typeof retire>> | Effect.Error<ReturnType<typeof physicalRows>>> =>
  Effect.gen(function* retireOneRow() {
    expect(remaining).toBeGreaterThan(0);
    const before = yield* physicalRows(fixture);
    const { deletedRows, done } = yield* fixture.postgres.structuredStore.retireGenerations(
      { maxRows: 1, unit: fixture.unit },
      fixture.context,
    );
    expect(deletedRows).toBeLessThanOrEqual(1);
    expect(before - (yield* physicalRows(fixture))).toBe(deletedRows);
    const left = yield* firstGenerationLeft(fixture);
    expect(left.referencing === 0 || left.scopes === 1).toBe(true);
    return done ? deletedRows : deletedRows + (yield* drainOneByOne(fixture, remaining - 1));
  });

/*
 * Retirement in bounded batches of four physical rows, memory against PostgreSQL batch by batch:
 * the rows each batch deletes, whether it is done, and from which batch on the retired generation
 * key may be begun again. The oracle charges exactly the rows the SQL writer lays out.
 */
const retireBatch = 4;
type RetireError = Effect.Error<ReturnType<Stores['structuredStore']['retireGenerations']>>;
const supersede = (fixture: StructuredFixture, documents: Documents) =>
  both(fixture, ({ projectionStore }) =>
    Effect.gen(function* supersedeGeneration() {
      const first = generationOps(fixture, projectionStore, generationOne);
      yield* first.begin('1');
      yield* first.activate(yield* first.stage(documents));
      const next = generationOps(fixture, projectionStore, generationTwo, { active: '1', invalidation: '0' });
      yield* next.begin(versionTwo);
      return yield* next.activate(yield* next.stage([fixture.product(activeId, 'Couch')]));
    }),
  );
/** Whether the retired key may be begun again: `begun`, or the tag of the refusal. */
const reuseOf = (fixture: StructuredFixture, { projectionStore }: Stores) =>
  Effect.result(
    generationOps(fixture, projectionStore, generationOne, { active: versionTwo, invalidation: '0' }).begin('3'),
  ).pipe(Effect.map((result) => (Result.isSuccess(result) ? 'begun' : result.failure._tag)));
const retireInBatches = (fixture: StructuredFixture, remaining: number): Effect.Effect<number, RetireError> =>
  Effect.gen(function* retireOneBatch() {
    expect(remaining).toBeGreaterThan(0);
    const { deletedRows, done } = yield* both(fixture, ({ structuredStore }) =>
      structuredStore.retireGenerations({ maxRows: retireBatch, unit: fixture.unit }, fixture.context),
    );
    expect(deletedRows).toBeLessThanOrEqual(retireBatch);
    // The key is new again exactly when its last row is gone, in both stores.
    expect(yield* both(fixture, (store) => reuseOf(fixture, store))).toBe(done ? 'begun' : unavailable);
    return done ? 1 : 1 + (yield* retireInBatches(fixture, remaining - 1));
  });
type Documents = readonly ReturnType<StructuredFixture['product']>[];
const sourcedTitle = { fact: 'box-title', grants: { display: true, match: true }, revision: '1' } as const;
const uniformMember = (key: string) =>
  ({
    facets: [
      { facet: 'color', values: [{ kind: 'term', value: 'red' }] },
      { facet: 'length', values: [{ kind: 'number', unit: 'cm', value: '10' }] },
    ],
    fields: [{ role: 'variant-label', text: 'red shelf' }],
    key,
    metrics: [{ key: 'price', value: { kind: 'known', value: '100' } }],
  }) as const;

const candidateCall = 'select entry_id from core.search_structured_candidates($1::uuid, $2::bigint, $3::tsquery)';
const tenantSetting = "select set_config('ontos.tenant_id', $1::text, true)";
const roleQuery = 'select current_user';
const runtimeRole = 'ontos_runtime';
const candidateQuery = (scopeId: string) =>
  renderTsQuery(structuredEqualityProbe('phone'), structuredScopePrefix(scopeId));
const checkRuntimeIsolation = (
  own: StructuredFixture,
  ownScope: string,
  foreign: StructuredFixture,
  foreignScope: string,
) =>
  own.runtime.withTransaction(
    Effect.gen(function* runtimeIsolation() {
      const [role] = yield* own.runtime.unsafe<{ current_user: string }>(roleQuery);
      expect(role?.current_user).toBe(runtimeRole);
      yield* own.runtime.unsafe(tenantSetting, [own.unit.tenantId]);
      const visible = yield* own.runtime.unsafe<{ scope_id: string }>(
        'select scope_id::text from core.search_structured_scopes',
      );
      expect(visible).toEqual([{ scope_id: ownScope }]);
      expect(
        yield* own.runtime.unsafe(candidateCall, [own.unit.tenantId, ownScope, candidateQuery(ownScope)]),
      ).toHaveLength(1);
      expect(
        yield* own.runtime.unsafe(candidateCall, [own.unit.tenantId, foreignScope, candidateQuery(foreignScope)]),
      ).toEqual([]);
      const denied = yield* Effect.flip(
        own.runtime.withTransaction(
          own.runtime.unsafe(candidateCall, [foreign.unit.tenantId, foreignScope, candidateQuery(foreignScope)]),
        ),
      );
      expect(Schema.is(AuthorizationError)(denied.reason)).toBe(true);
    }),
  );
const { Client } = createRequire(import.meta.url)('pg');

// @effect/sql-pg drops NoticeResponse messages, so the nested plan needs a dedicated connection.
const openPlanSession = (client: typeof Client.prototype) =>
  Effect.acquireRelease(
    Effect.promise(() => client.connect()),
    () => Effect.promise(() => client.end()),
  ).pipe(
    Effect.map(() => {
      const notices: string[] = [];
      client.on('notice', ({ message }: { readonly message?: string }) => {
        if (message !== undefined) {
          notices.push(message);
        }
      });
      const queryPlan = (statement: string, values: readonly string[] = []) =>
        Effect.promise<{ readonly rows: readonly unknown[] }>(() => client.query(statement, values));
      return { notices, query: queryPlan };
    }),
  );

const checkGin = ({ admin, unit }: StructuredFixture, scopeId: string) =>
  Effect.gen(function* ginPlan() {
    const [scopeTable] = yield* admin.unsafe<{ enabled: boolean; forced: boolean }>(
      `select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class
       where oid = 'core.search_structured_scopes'::regclass`,
    );
    expect(scopeTable).toEqual({ enabled: true, forced: true });
    const operators = yield* admin.unsafe<{ proleakproof: boolean; proname: string }>(
      `select proname, proleakproof from pg_proc where oid in
       ('pg_catalog.ts_match_vq(tsvector,tsquery)'::regprocedure,
        'pg_catalog.arrayoverlap(anyarray,anyarray)'::regprocedure) order by proname`,
    );
    expect(operators).toEqual([
      { proleakproof: false, proname: 'arrayoverlap' },
      { proleakproof: false, proname: 'ts_match_vq' },
    ]);
    yield* admin.unsafe('vacuum analyze core.search_structured_entries');
    const identities = yield* loadDatabaseIdentityConnections({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT });
    const connection = identities.admin;
    const { notices, query: execute } = yield* openPlanSession(
      new Client({ connectionString: connection.connectionString }),
    );
    yield* execute("load 'auto_explain'");
    yield* execute('begin');
    yield* execute("set local auto_explain.log_level = 'notice'");
    yield* execute('set local auto_explain.log_nested_statements = on');
    yield* execute('set local auto_explain.log_min_duration = 0');
    yield* execute('set local client_min_messages = notice');
    yield* execute("select set_config('role', $1::text, true)", [
      testDatabaseIdentityConnection(identities, 'shared_runtime').user,
    ]);
    expect((yield* execute(roleQuery)).rows).toEqual([{ current_user: runtimeRole }]);
    yield* execute(tenantSetting, [unit.tenantId]);
    expect((yield* execute(candidateCall, [unit.tenantId, scopeId, candidateQuery(scopeId)])).rows).toHaveLength(1);
    expect(notices.find((notice) => notice.includes('where e.tenant_id = $1'))).toContain(
      'Bitmap Index Scan on core_search_structured_entries_lex_gin',
    );
    yield* execute('rollback');
  });

const fixtureEffect = () =>
  structuredFixture({
    makeCoreSearchProjectionStoreLive,
    makeCoreSearchStructuredStoreLive,
    makeInMemoryCoreSearchProjectionStore,
    makeInMemoryCoreSearchStructuredSearch,
    makeTestDatabaseFromClient,
  });

it.layer(structuredTestLayer, { excludeTestServices: true })('structured generation persistence', (suite) => {
  suite.effect('pages a pinned PostgreSQL rebuild in ordinal order and detects overflow and missing entries', () =>
    Effect.gen(function* readRebuildPages() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      const {
        admin,
        context,
        postgres: { projectionStore },
        product,
        unit,
      } = fixture;
      const ops = generationOps(fixture, projectionStore, generationOne);
      yield* ops.begin('1');
      const documents = [
        product('zulu', 'Seat'),
        { ...product('alpha', 'Box'), sourceRevision: 'rev-2' },
        product('middle', title),
      ];
      yield* ops.activate(yield* ops.stage(documents));
      const page = { expectedActiveRevision: '1', expectedInvalidationRevision: '0', limit: 2, offset: 0, unit };
      const read = (offset: number) => projectionStore.readRebuildPageForWorker({ ...page, offset }, context);
      expect(yield* read(0)).toEqual([
        { resourceId: 'zulu', sourceRevision: 'rev-1' },
        { resourceId: 'alpha', sourceRevision: 'rev-2' },
      ]);
      expect(yield* read(2)).toEqual([{ resourceId: 'middle', sourceRevision: 'rev-1' }]);
      expect(yield* read(3)).toEqual([]);
      expect(yield* read(2_147_483_647)).toEqual([]);
      expect(yield* failed(projectionStore.readRebuildPageForWorker(page, { ...context }))).toBe(invalid);
      yield* Effect.flip(projectionStore.readRebuildPageForWorker({ ...page, expectedActiveRevision: '0' }, context));
      yield* Effect.flip(
        projectionStore.readRebuildPageForWorker({ ...page, expectedInvalidationRevision: '1' }, context),
      );
      const before = yield* projectionStore.readGenerationForWorker(unit, context);
      const moved = yield* admin.unsafe(
        `update core.search_structured_entries set entry_ordinal = 3
         where tenant_id = $1 and resource_id = $2 and entry_ordinal = 2 returning resource_id`,
        [unit.tenantId, 'middle'],
      );
      expect(moved).toHaveLength(1);
      expect(yield* projectionStore.readGenerationForWorker(unit, context)).toEqual(before);
      expect(yield* read(3)).toBe('drift');
      expect(yield* read(2)).toBe('drift');
      const deleted = yield* admin.unsafe(
        'delete from core.search_structured_entries where tenant_id = $1 and resource_id = $2 returning resource_id',
        [unit.tenantId, 'middle'],
      );
      expect(deleted).toHaveLength(1);
      expect(yield* projectionStore.readGenerationForWorker(unit, context)).toEqual(before);
      expect(yield* read(2)).toBe('drift');
    }),
  );
  suite.effect('fences stale rebuild readers before reporting a tombstoned document at an intact ordinal', () =>
    Effect.gen(function* readTombstonedPage() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      const {
        admin,
        context,
        postgres: { projectionStore },
        unit,
      } = fixture;
      yield* seed(fixture, id);
      const page = { expectedActiveRevision: '1', expectedInvalidationRevision: '0', limit: 1, offset: 0, unit };
      const read = (request = page) => projectionStore.readRebuildPageForWorker(request, context);
      expect(yield* read()).toEqual([{ resourceId: id, sourceRevision: 'rev-1' }]);
      const before = yield* projectionStore.readGenerationForWorker(unit, context);
      const tombstoned = yield* admin.unsafe(
        `update core.search_index_entries set deleted = true
         where tenant_id = $1 and source_resource_id = $2 and not deleted returning search_index_entry_id`,
        [unit.tenantId, id],
      );
      expect(tombstoned).toHaveLength(1);
      const intact = yield* admin.unsafe(
        `select 1 from core.search_structured_entries e
         join core.search_structured_scopes s using (tenant_id, scope_id)
         where e.tenant_id = $1 and e.resource_id = $2 and e.entry_ordinal = 0 and s.next_entry_ordinal = 1`,
        [unit.tenantId, id],
      );
      expect(intact).toHaveLength(1);
      expect(yield* projectionStore.readGenerationForWorker(unit, context)).toEqual(before);
      expect(yield* read()).toBe('drift');
      expect(yield* failed(read({ ...page, expectedActiveRevision: '0' }))).toBe(unavailable);
      expect(yield* failed(read({ ...page, expectedInvalidationRevision: '1' }))).toBe(unavailable);
    }),
  );
  suite.effect('matches memory on generation fences and preserves delete replay', () =>
    installSearchTestAuthority().pipe(Effect.andThen(fixtureEffect()), Effect.flatMap(checkFences)),
  );
  suite.effect('rejects stale begin, stage and activate commands in both stores', () =>
    installSearchTestAuthority().pipe(Effect.andThen(fixtureEffect()), Effect.flatMap(checkStaleCommands)),
  );
  suite.effect('rejects a NUL resource ID and closes a previously readable fence in both stores', () =>
    installSearchTestAuthority().pipe(Effect.andThen(fixtureEffect()), Effect.flatMap(checkNul)),
  );
  suite.effect('retires superseded and abandoned rows without losing active hits', () =>
    Effect.gen(function* retireGenerations() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      yield* both(fixture, (store) => populate(fixture, store));
      expect(yield* drain(fixture, 12)).toBeGreaterThan(batch);
      expect(yield* retire(fixture)).toEqual({ deletedRows: 0, done: true });
      const scopes = yield* fixture.admin.unsafe<{ generation_key: string }>(
        'select generation_key from core.search_structured_scopes where tenant_id = $1',
        [fixture.unit.tenantId],
      );
      expect(scopes).toEqual([{ generation_key: generationThree }]);
    }),
  );
  suite.effect('charges every physical row to the retirement budget, value summaries and keyed sets included', () =>
    Effect.gen(function* retirePhysicalRows() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      yield* populate(fixture, fixture.postgres);
      // The superseded first generation holds value summaries (the declared metric of each entry)
      // and, as an attachment fixture, one keyed set with two segments per entry.
      const { admin, unit } = fixture;
      yield* admin.unsafe(
        `insert into core.search_structured_keyed_sets (entry_id, set_key, tenant_id, scope_id, basis, value_count)
         select e.entry_id, 'direct-category', e.tenant_id, e.scope_id, 'catalog-revision-1', 65
           from core.search_structured_entries e join core.search_structured_scopes s
             on s.tenant_id = e.tenant_id and s.scope_id = e.scope_id
          where s.tenant_id = $1 and s.generation_key = $2`,
        [unit.tenantId, generationOne],
      );
      yield* admin.unsafe(
        `insert into core.search_structured_keyed_set_segments (entry_id, set_key, first_slot, tenant_id, scope_id, set_values)
         select k.entry_id, k.set_key, f.first_slot, k.tenant_id, k.scope_id,
                case when f.first_slot = 0 then array_fill('c'::text, array[64]) else array['d'] end
           from core.search_structured_keyed_sets k cross join (values (0), (64)) f(first_slot)
          where k.tenant_id = $1`,
        [unit.tenantId],
      );
      const populated = yield* firstGenerationLeft(fixture);
      expect(populated.scopes).toBe(1);
      const [summaries] = yield* admin.unsafe<{ rows: number }>(
        `select count(*)::integer as rows from core.search_structured_value_summaries v
           join core.search_structured_scopes s on s.tenant_id = v.tenant_id and s.scope_id = v.scope_id
          where s.tenant_id = $1 and s.generation_key = $2`,
        [unit.tenantId, generationOne],
      );
      expect(summaries?.rows).toBeGreaterThan(0);
      const before = yield* physicalRows(fixture);
      const deleted = yield* drainOneByOne(fixture, 200);
      expect(before - (yield* physicalRows(fixture))).toBe(deleted);
      expect(yield* firstGenerationLeft(fixture)).toEqual({ referencing: 0, scopes: 0 });
      expect(yield* hitIds(fixture, fixture.postgres)).toEqual([activeId]);
    }),
  );
  suite.effect('retires a sourced virtual-member entry batch by batch as memory charges it', () =>
    Effect.gen(function* sourcedRetirement() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      const boxed = fixture.product('p-box', 'Box', { fields: [{ role: 'title', source: sourcedTitle, text: 'Box' }] });
      yield* supersede(fixture, [boxed]);
      expect(yield* retireInBatches(fixture, 8)).toBeGreaterThan(1);
      expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([activeId]);
    }),
  );
  suite.effect('retires a segmented entry with per-key summaries batch by batch as memory charges it', () =>
    Effect.gen(function* segmentedRetirement() {
      yield* installSearchTestAuthority();
      const fixture = yield* fixtureEffect();
      // More values than one facet segment holds, and two members with uniform values and price.
      const categories = Array.from(
        { length: 69 },
        (_, index) => ({ kind: 'term', value: `police-${index + 1}` }) as const,
      );
      const shelf = fixture.product('p-shelf', 'Police', {
        facets: [{ facet: 'category', values: [{ kind: 'term', value: 'police-0' }, ...categories] }],
        members: [uniformMember('a'), uniformMember('b')],
      });
      yield* supersede(fixture, [shelf]);
      expect(yield* retireInBatches(fixture, 40)).toBeGreaterThan(1);
      expect(yield* both(fixture, (store) => hitIds(fixture, store))).toEqual([activeId]);
    }),
  );
  suite.effect('isolates runtime tenant rows and uses the candidate GIN index', () =>
    Effect.gen(function* rlsPlan() {
      yield* installSearchTestAuthority();
      const own = yield* fixtureEffect();
      const foreign = yield* fixtureEffect();
      const foreignId = 'foreign';
      yield* seed(own, id, 999);
      yield* seed(foreign, foreignId);
      const page = yield* query(own, own.postgres);
      const foreignPage = yield* query(foreign, foreign.postgres);
      expect(page.hits.map(({ document }) => document.ref.resourceId)).toContain(id);
      expect(yield* hitIds(foreign, foreign.postgres)).toEqual([foreignId]);
      yield* checkRuntimeIsolation(own, page.basis.scopeId, foreign, foreignPage.basis.scopeId);
      yield* checkGin(own, page.basis.scopeId);
    }),
  );
});
