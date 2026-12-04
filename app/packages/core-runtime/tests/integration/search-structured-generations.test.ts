import { createRequire } from 'node:module';

import { Effect, Schema } from 'effect';
import { AuthorizationError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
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
    const { admin: connection, runtime } = yield* loadDatabaseIdentityConnections();
    const { notices, query: execute } = yield* openPlanSession(
      new Client({ connectionString: connection.connectionString }),
    );
    yield* execute("load 'auto_explain'");
    yield* execute('begin');
    yield* execute("set local auto_explain.log_level = 'notice'");
    yield* execute('set local auto_explain.log_nested_statements = on');
    yield* execute('set local auto_explain.log_min_duration = 0');
    yield* execute('set local client_min_messages = notice');
    yield* execute("select set_config('role', $1::text, true)", [runtime.shared_runtime.user]);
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
