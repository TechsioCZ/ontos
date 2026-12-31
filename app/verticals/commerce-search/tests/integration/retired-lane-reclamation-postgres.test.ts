/**
 * The physical removal of a retired slice's search data on real PostgreSQL (G7 #1703, H4-12 #1707): a company that
 * left (possibly a sole trader, so its index is personal data) and a Guest tuple Customer Context no longer admits must
 * leave no index entry, structured row, run or run page of their lanes behind, while every other company, seller and
 * tenant keeps its rows untouched.
 *
 * Deliberately kept: the lane's Core rebuild row (the fence that refuses a late build, now naming the empty generation
 * as active), the empty generation itself (it holds no row), Core's invalidation rows of the unit (only Core writes
 * them, it never deletes them, and they hold change digests and revisions only; these fixtures write none), and the
 * retired slice and lane rows with the lane's reclamation record.
 *
 * Search's own state (runner lease, slices, lanes, runs and their reclamation) and Core's generations and structured
 * index are the product's; the reclamation runs the production `reclaimRetiredLanes` over the production run state
 * routines and Core stores. Only the lane generations are written directly through Core, as a lane build would.
 *
 * To be merged with `company-recovery-postgres.test.ts` (lane C16), which proves the retired company is refused and
 * re-retired; this file proves its rows are gone.
 */

import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionStore,
  DATABASE_POOLS,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  loadDatabaseConnectionPair,
  makeCoreSearchProjectionStoreLive,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  ScopedRoutineInvoker,
} from '@app/core-runtime';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  CoreSearchStructuredStore,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredStoreService } from '@app/core-runtime/search/structured/contracts';
import { makeCoreSearchStructuredStoreLive } from '@app/core-runtime/search/structured/live';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { Context, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { BusinessDefaultsCatalog } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import type { DiscoveryLaneStores } from '../../src/projection/lane-build/core-store.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import { reclaimRetiredLanes } from '../../src/projection/lane-build/reclaim.ts';
import type { ReclamationTurn } from '../../src/projection/lane-build/reclaim.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { claimRunnerLease, makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const withReactivity = Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make);

const languageTag = 'en';
const marketId = 'wholesale';
const runnerId = 'reclamation-runner';
const leaseDurationMs = 600_000;
const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const storefrontAppId = Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('reclamation-shop');
const productTitle = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
const categoryKey = facetKeyOf({ kind: 'category' });
const sliceBasisKey = `v1:${'b'.repeat(64)}`;

/** The seller turn's lease callback never needs the runner queue: reclamation only uses the routine invoker. */
const unusedStore: RunnerStore = {
  acknowledge: () => Effect.die('unused'),
  claimLease: () => Effect.die('unused'),
  readRequests: () => Effect.die('unused'),
  release: () => Effect.die('unused'),
  rotateEnrollment: () => Effect.die('unused'),
};

/** Where a Core call of one reclamation pass fails, as a crash of the worker at that point would leave it. */
const FaultSchema = Schema.Literals(['none', 'activate', 'retire']);
type Fault = typeof FaultSchema.Type;
const isActivation = Schema.is(Schema.Struct({ kind: Schema.Literal('activate') }));

/** The retirement stores of one turn, whose Core call at `fault` stops the worker the first time it runs. */
const faultyStores = (
  stores: {
    readonly projection: CoreSearchProjectionStoreService;
    readonly structured: CoreSearchStructuredStoreService;
  },
  stop: <A, E>(at: Fault, call: Effect.Effect<A, E>) => Effect.Effect<A, E>,
) => {
  const { projection, structured } = stores;
  return {
    projection: {
      ...projection,
      rebuildGeneration: (
        command: Parameters<typeof projection.rebuildGeneration>[0],
        context: Parameters<typeof projection.rebuildGeneration>[1],
      ) =>
        isActivation(command)
          ? stop('activate', projection.rebuildGeneration(command, context))
          : projection.rebuildGeneration(command, context),
    },
    structured: {
      ...structured,
      retireGenerations: (
        input: Parameters<typeof structured.retireGenerations>[0],
        context: Parameters<typeof structured.retireGenerations>[1],
      ) => stop('retire', structured.retireGenerations(input, context)),
    },
  };
};

const installCoreAuthority = Effect.fn('CommerceSearchTest.installReclamationCoreAuthority')(
  function* installCoreAuthority(admin: PgClient.PgClient) {
    const revision = 'a'.repeat(64);
    yield* admin`select pg_advisory_lock(hashtextextended('ontos.search-test-authority', 0))`;
    yield* admin`create temporary table reclamation_test_saved_authority as
    select * from core.application_composition_authority where authority_key = 'active'`;
    yield* Effect.addFinalizer(() =>
      admin
        .withTransaction(
          Effect.gen(function* restoreAuthority() {
            yield* admin`delete from core.application_composition_authority where authority_key = 'active'`;
            yield* admin`insert into core.application_composition_authority select * from reclamation_test_saved_authority`;
            yield* admin`drop table reclamation_test_saved_authority`;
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
  },
);

const reclamationFixture = Effect.gen(function* reclamationFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* connect(connections.admin.connectionString);
  const tenantId = crypto.randomUUID();
  const seller = crypto.randomUUID();
  const otherSeller = crypto.randomUUID();
  const compositionRevision = yield* installCoreAuthority(admin);
  const slug = `reclamation-test-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}, ${slug}, 'Search reclamation test', 'active', ${languageTag})`;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanCoreFixture() {
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenantId}`;
      yield* admin`delete from core.tenants where tenant_id = ${tenantId}`;
    }).pipe(Effect.orDie),
  );

  // The Tenant is new and never saves a configuration: its lanes are those of the current business defaults.
  const currentDefaults = BusinessDefaultsCatalog.documents.get(BusinessDefaultsCatalog.currentVersion);
  if (currentDefaults === undefined) {
    return yield* Effect.die('The defaults catalog names no current document');
  }
  const { options } = currentDefaults;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  const lexicalScope = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const facetDictionaryBinding = facetMappingBinding(yield* facetOptionsOf(options));
  const coreDatabase = () =>
    makeCoreDatabase(connections.runtime, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 });
  const writerDb = yield* coreDatabase();
  const runtimeDb = yield* coreDatabase();
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: seller,
    compositionRevision,
    consumerModuleKey: discoveryGenerationReadRegistration.writerModuleKey,
    deliveryId: seller,
    domainEventId: seller,
    legalEntityScope: 'required',
    messageId: seller,
    ...discoveryProjectionWorker,
    tenantId,
    tenantSequenceNo: 1n,
  });

  /** One seller-scoped transaction of the runner routines as the runtime role. */
  const governed = <A, E, R>(legalEntityId: string, work: (invoker: ScopedRoutineInvoker) => Effect.Effect<A, E, R>) =>
    runtimeDb.executor.transaction((transaction) =>
      transaction
        .execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          'objects',
        )
        .pipe(
          Effect.andThen(
            work(
              scopedRoutineInvokerFromTransaction(
                (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
                { legalEntityId, tenantId },
              ),
            ),
          ),
        ),
    );
  const state = <A, E>(legalEntityId: string, work: (run: ReturnType<typeof makeRunState>) => Effect.Effect<A, E>) =>
    governed(legalEntityId, (invoker) => work(makeRunState(invoker, { runnerId })));
  for (const legalEntityId of [seller, otherSeller]) {
    expect(
      yield* governed(legalEntityId, (invoker) => claimRunnerLease(invoker, { leaseDurationMs, runnerId })),
    ).toEqual([{ applied: true }]);
  }

  /** The Core store a lane build writes one lane's generations through. */
  const coreWriter = Effect.fn('CommerceSearchTest.reclamationCoreWriter')(function* coreWriter(laneId: string) {
    const registration: CoreSearchProjectionRegistration = {
      ...discoveryGenerationReadRegistration,
      structured: { ...laneStructured({ laneId, tenantId }, profile, lexicalScope), facetDictionaryBinding },
      validateCoverage: () => Effect.void,
    };
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchProjectionStoreLive([registration]).pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(CoreDatabase, writerDb),
              makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
            ),
          ),
        ),
      ),
      CoreSearchProjectionStore,
    );
    return { store, unit: yield* discoveryProjectionUnit({ laneId, tenantId }) };
  });

  const category = {
    categoryRef: {
      moduleId: 'commerce.catalog',
      resourceId: crypto.randomUUID(),
      resourceType: 'commerce.catalog.product-category',
      tenantId,
    },
    kind: 'category',
  } as const;
  const categoryTerm = facetTermOf(category);
  /** One Catalog Product as the runner indexes it: its title, its Category facet and the facet dictionary entry. */
  const product = (title: string) =>
    Schema.decodeUnknownEffect(CoreSearchProjectionDocumentSchema)({
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref: {
        moduleId: 'commerce.catalog',
        resourceId: crypto.randomUUID(),
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes: [],
        facetDictionary: {
          binding: facetDictionaryBinding,
          entries: [{ facet: categoryKey, payload: coreSearchStableJson(category), term: categoryTerm }],
        },
        facets: [{ facet: categoryKey, values: [{ kind: 'term', value: categoryTerm }] }],
        fields: [{ role: productTitle, text: title }],
        members: [],
        metrics: [],
      },
      title,
    });

  /** One slice of the tuple with its requested lane, planted as the planner and the lane request leave it. */
  const plantSlice = Effect.fn('CommerceSearchTest.plantSlice')(function* plantSlice(
    legalEntityId: string,
    counterpartyId: string | null,
  ) {
    const sliceId = crypto.randomUUID();
    const laneId = crypto.randomUUID();
    const plannedFrom = JSON.stringify({
      basis: 'eligible',
      basisKey: sliceBasisKey,
      metricLayout: { metricBindings: {}, metrics: [] },
    });
    const [channel, subjectClass] = counterpartyId === null ? ['B2C', 'GUEST'] : ['B2B', 'COUNTERPARTY'];
    yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class,
       counterparty_id, state, planned_from)
      values (${tenantId}, ${legalEntityId}, ${sliceId}, ${storefrontAppId}, ${marketId}, ${languageTag}, ${channel},
       ${subjectClass}, ${counterpartyId}, 'PLANNED', ${plannedFrom}::jsonb)`;
    yield* admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenantId}, ${sliceId}, ${laneId}, ${profileFingerprint}, 'REQUESTED', '{}'::jsonb)`;
    return { laneId, legalEntityId, sliceId };
  });
  type Planted = Effect.Success<ReturnType<typeof plantSlice>>;

  /**
   * A lane build of `planted`: claim a run with a version of the slice, begin its generation and stage `titles`;
   * `activate` makes it the unit's active generation, otherwise the build stays staging, as one cut short would.
   */
  const build = Effect.fn('CommerceSearchTest.buildLane')(function* build(
    planted: Planted,
    titles: readonly string[],
    activate: boolean,
  ) {
    const [allocated] = yield* state(planted.legalEntityId, (run) =>
      run.nextSliceVersion({ sliceId: planted.sliceId }),
    );
    const rebuildVersion = allocated?.version ?? '';
    const generationKey = crypto.randomUUID();
    const runId = crypto.randomUUID();
    expect(
      yield* state(planted.legalEntityId, (run) =>
        run.claimSliceRun({
          generationKey,
          laneId: planted.laneId,
          leaseDurationMs,
          rebuildVersion,
          runId,
          runnerId,
        }),
      ),
    ).toEqual([{ runId }]);
    const { store, unit } = yield* coreWriter(planted.laneId);
    const documents = yield* Effect.forEach(titles, product, { concurrency: 1 });
    // The page receipt a build records before staging: its cursor names the Products the lane indexes.
    expect(
      yield* state(planted.legalEntityId, (run) =>
        run.recordRunPage({
          cursorAfter: { indexedResourceIds: documents.map(({ ref }) => ref.resourceId) },
          documentCount: documents.length,
          fingerprint: 'c'.repeat(64),
          pageIndex: 0,
          runId,
          runnerId,
        }),
      ),
    ).toEqual([{ applied: true }]);
    const current = yield* store.readGenerationForWorker(unit, worker);
    const target = {
      ...unit,
      expectedActiveRevision: current.activeRevision,
      expectedInvalidationRevision: current.invalidationRevision,
      generationKey,
    };
    yield* store.rebuildGeneration({ ...target, kind: 'begin', rebuildVersion }, worker);
    const staged = yield* store.rebuildGeneration(
      { ...unit, documents, generationKey, kind: 'stage', page: 0 },
      worker,
    );
    /** Activate the staged generation under Core's fences of now, as a build that passed its checks would. */
    const activateStaged = Effect.gen(function* activateStaged() {
      const fences = yield* store.readGenerationForWorker(unit, worker);
      return yield* store.rebuildGeneration(
        {
          ...unit,
          coverage: { current: true },
          expectedActiveRevision: fences.activeRevision,
          expectedDigest: staged.digest,
          expectedDocumentCount: staged.documentCount,
          expectedInvalidationRevision: fences.invalidationRevision,
          generationKey,
          kind: 'activate',
        },
        worker,
      );
    });
    if (activate) {
      yield* activateStaged;
      // An activated build ends its run, so the lane's next build claims a run of its own.
      expect(
        yield* state(planted.legalEntityId, (run) => run.finishRun({ runId, runnerId, status: 'ACTIVATED' })),
      ).toEqual([{ applied: true }]);
    }
    return { activateStaged, generationKey, rebuildVersion, runId, staged, store, unit };
  });

  /** A company or Guest slice with one generation served and one more build cut short in staging. */
  const servedSlice = Effect.fn('CommerceSearchTest.servedSlice')(function* servedSlice(
    legalEntityId: string,
    counterpartyId: string | null,
    name: string,
  ) {
    const planted = yield* plantSlice(legalEntityId, counterpartyId);
    yield* build(planted, [`Steel shelf for ${name}`, `Oak desk for ${name}`], true);
    const late = yield* build(planted, [`Brass lamp for ${name}`], false);
    return { ...planted, late };
  });

  const childTables = (yield* admin<{ readonly tableName: string }>`
    select c.table_name as "tableName" from information_schema.columns c
    where c.table_schema = 'core' and c.column_name = 'scope_id' and c.table_name like 'search_structured_%'
      and c.table_name <> 'search_structured_scopes'
      and exists (
        select 1 from information_schema.columns t
        where t.table_schema = 'core' and t.table_name = c.table_name and t.column_name = 'tenant_id'
      )
    order by c.table_name`).map(({ tableName }) => tableName);
  expect(childTables).toEqual(expect.arrayContaining(['search_structured_entries', 'search_structured_units']));
  /**
   * Every row that can hold one lane's data: its Core index entries, its structured scopes and every row under them
   * (units included), and Search's runs of the lane with their page receipts.
   */
  const unitRows = Effect.fn('CommerceSearchTest.unitRows')(function* unitRows(laneId: string) {
    const [counts] = yield* admin<{
      readonly entries: number;
      readonly pages: number;
      readonly runs: number;
      readonly scopes: number;
    }>`select
      (select count(*) from core.search_index_entries where tenant_id = ${tenantId} and slice_key = ${laneId})::int as entries,
      (select count(*) from commerce_search.slice_run_pages p where p.tenant_id = ${tenantId} and p.run_id in (
        select r.run_id from commerce_search.slice_runs r where r.tenant_id = ${tenantId} and r.lane_id = ${laneId}))::int as pages,
      (select count(*) from commerce_search.slice_runs where tenant_id = ${tenantId} and lane_id = ${laneId})::int as runs,
      (select count(*) from core.search_structured_scopes where tenant_id = ${tenantId} and slice_key = ${laneId})::int as scopes`;
    const structured = yield* Effect.forEach(
      childTables,
      (table) =>
        admin
          .unsafe<{ readonly rows: number }>(
            `select count(*)::int as rows from core."${table}" x where x.tenant_id = $1 and x.scope_id in (
              select s.scope_id from core.search_structured_scopes s where s.tenant_id = $1 and s.slice_key = $2)`,
            [tenantId, laneId],
          )
          .pipe(Effect.map(([row]) => row?.rows ?? -1)),
      { concurrency: 1 },
    );
    return { ...counts, structured: structured.reduce((sum, rows) => sum + rows, 0) };
  });
  /** Structured rows of the tenant under no scope at all: a removal that left a scope's rows behind. */
  const orphanRows = Effect.forEach(
    childTables,
    (table) =>
      admin
        .unsafe<{ readonly rows: number }>(
          `select count(*)::int as rows from core."${table}" x where x.tenant_id = $1 and x.scope_id not in (
            select s.scope_id from core.search_structured_scopes s where s.tenant_id = $1)`,
          [tenantId],
        )
        .pipe(Effect.map(([row]) => row?.rows ?? -1)),
    { concurrency: 1 },
  ).pipe(Effect.map((counts) => counts.reduce((sum, rows) => sum + rows, 0)));
  /**
   * What a reclaimed lane deliberately keeps: Core's rebuild row of the unit (its fence, naming the active generation),
   * Core's invalidation rows of the unit, and the retired lane and slice rows.
   */
  const keptRows = (laneId: string) =>
    admin<{
      readonly activeGenerationKey: string | null;
      readonly invalidations: number;
      readonly laneState: string | null;
      readonly rebuilds: number;
      readonly sliceState: string | null;
    }>`select
      (select count(*) from core.search_projection_rebuilds where tenant_id = ${tenantId} and slice_key = ${laneId})::int as rebuilds,
      (select max(active_generation_key) from core.search_projection_rebuilds
        where tenant_id = ${tenantId} and slice_key = ${laneId}) as "activeGenerationKey",
      (select count(*) from core.search_projection_invalidations where tenant_id = ${tenantId} and slice_key = ${laneId})::int as invalidations,
      (select l.state from commerce_search.slice_lanes l where l.tenant_id = ${tenantId} and l.lane_id = ${laneId}) as "laneState",
      (select s.state from commerce_search.slice_lanes l join commerce_search.discovery_slices s
        on s.tenant_id = l.tenant_id and s.slice_id = l.slice_id
        where l.tenant_id = ${tenantId} and l.lane_id = ${laneId}) as "sliceState"`.pipe(Effect.map(([row]) => row));
  /** The failed reclamation attempts a lane records, as the projection status reports them. */
  const attemptsOf = (laneId: string) =>
    admin<{ readonly failedAttempts: number; readonly failure: string | null; readonly retrying: boolean }>`
      select reclaim_failed_attempts as "failedAttempts", reclaim_failure as failure,
        reclaim_retry_at is not null and reclaim_retry_at > clock_timestamp() as retrying
      from commerce_search.slice_lanes where tenant_id = ${tenantId} and lane_id = ${laneId}`.pipe(
      Effect.map(([row]) => row),
    );
  const runStatus = (runId: string) =>
    admin<{ readonly status: string }>`
      select status from commerce_search.slice_runs where tenant_id = ${tenantId} and run_id = ${runId}`.pipe(
      Effect.map(([row]) => row?.status ?? null),
    );
  const reclamationOf = (laneId: string) =>
    admin<{
      readonly reclamation: {
        readonly generationKey: string;
        readonly rebuildVersion: string;
        readonly state: string;
      } | null;
    }>`
      select reclamation from commerce_search.slice_lanes where tenant_id = ${tenantId} and lane_id = ${laneId}`.pipe(
      Effect.map(([row]) => row?.reclamation ?? null),
    );

  /**
   * The production reclamation of one seller turn, its Core stores failing once where `fault` says. Answers when the
   * seller's reclamation needs its next turn (none once nothing is left to reclaim), or `stopped`.
   */
  const reclaim = Effect.fn('CommerceSearchTest.reclaim')(function* reclaim(legalEntityId: string, fault: Fault) {
    let failed = false;
    const failOnce = <A, E>(at: Fault, call: Effect.Effect<A, E>) =>
      fault === at && !failed
        ? Effect.sync(() => {
            failed = true;
          }).pipe(Effect.andThen(Effect.die(`The worker stops at ${at}`)))
        : call;
    const stores: DiscoveryLaneStores['Service'] = {
      forRegistration: () => Effect.die('the reclamation opens no lane build store'),
      forRetirement: (registration) =>
        Effect.scoped(
          Layer.build(
            Layer.merge(
              makeCoreSearchProjectionStoreLive([registration]),
              makeCoreSearchStructuredStoreLive([registration]),
            ).pipe(
              Layer.provide(
                Layer.merge(
                  Layer.succeed(CoreDatabase, writerDb),
                  makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
                ),
              ),
            ),
          ),
        ).pipe(
          Effect.map((built) =>
            faultyStores(
              {
                projection: Context.get(built, CoreSearchProjectionStore),
                structured: Context.get(built, CoreSearchStructuredStore),
              },
              failOnce,
            ),
          ),
        ),
    };
    const turn: ReclamationTurn = {
      deadlineMs: Number.MAX_SAFE_INTEGER,
      runnerId,
      withLease: (work) =>
        governed(legalEntityId, (routineInvoker) =>
          work({ legalEntityId, routineInvoker, tenantId }, unusedStore),
        ).pipe(Effect.orDie),
    };
    // A stopped worker is a defect of its turn; the next turn starts over from the stored reclamation.
    return yield* reclaimRetiredLanes({ context: worker, runState: { forScope: makeRunState }, stores }, turn).pipe(
      Effect.catchDefect(() => Effect.succeed('stopped' as const)),
    );
  });

  const retire = (slice: Planted) => state(slice.legalEntityId, (run) => run.retireSlice({ sliceId: slice.sliceId }));
  /** The company enrols again: the planner revives its retired slice and requests a new lane of it. */
  const reenrol = Effect.fn('CommerceSearchTest.reenrol')(function* reenrol(slice: Planted, counterpartyId: string) {
    const revived = yield* state(slice.legalEntityId, (run) =>
      run.upsertSlicePlan({
        counterpartyId,
        languageTag,
        marketId,
        plannedFrom: { basis: 'eligible', basisKey: sliceBasisKey, metricLayout: { metricBindings: {}, metrics: [] } },
        sliceId: crypto.randomUUID(),
        storefrontAppId,
      }),
    );
    expect(revived).toEqual([{ sliceId: slice.sliceId }]);
    const laneId = crypto.randomUUID();
    expect(
      yield* state(slice.legalEntityId, (run) =>
        run.requestLane({ attributeRoleBindings: {}, laneId, profileFingerprint, sliceId: slice.sliceId }),
      ),
    ).toEqual([{ applied: true }]);
    return { ...slice, laneId };
  });
  /** A build's late page receipt and its finish, as a build cut short would still send them. */
  const lateWrites = (slice: Planted, runId: string) =>
    Effect.all({
      activated: state(slice.legalEntityId, (run) => run.finishRun({ runId, runnerId, status: 'ACTIVATED' })),
      page: state(slice.legalEntityId, (run) =>
        run.recordRunPage({
          cursorAfter: { indexedResourceIds: [crypto.randomUUID()] },
          documentCount: 1,
          fingerprint: 'd'.repeat(64),
          pageIndex: 1,
          runId,
          runnerId,
        }),
      ),
    });

  return {
    admin,
    attemptsOf,
    build,
    claimRun: (slice: Planted) =>
      state(slice.legalEntityId, (run) =>
        run.claimSliceRun({
          generationKey: crypto.randomUUID(),
          laneId: slice.laneId,
          leaseDurationMs,
          rebuildVersion: '1',
          runId: crypto.randomUUID(),
          runnerId,
        }),
      ),
    keptRows,
    lateWrites,
    orphanRows,
    otherSeller,
    product,
    reclaim,
    reclamationOf,
    reenrol,
    retire,
    runStatus,
    seller,
    servedSlice,
    state,
    tenantId,
    unitRows,
    worker,
  };
});

const reclaimedRows = { entries: 0, pages: 0, runs: 0, scopes: 0, structured: 0 };

it.live(
  'G7 #1703: a retired company and a retired Guest slice keep no index entry, structured row, run or run page, only the fence, the empty generation and the retired rows; nothing of another company, seller or tenant is touched',
  () =>
    Effect.gen(function* reclaimRetired() {
      const fixture = yield* reclamationFixture;
      const { otherSeller, seller, unitRows } = fixture;
      const x = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'X');
      const y = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'Y');
      const guest = yield* fixture.servedSlice(seller, null, 'Guest');
      const foreign = yield* fixture.servedSlice(otherSeller, crypto.randomUUID(), 'Z');
      const before = {
        foreign: yield* unitRows(foreign.laneId),
        guest: yield* unitRows(guest.laneId),
        x: yield* unitRows(x.laneId),
        y: yield* unitRows(y.laneId),
      };
      for (const rows of Object.values(before)) {
        // Two served documents and one staged by the build cut short, each with its structured rows; two runs, each
        // with the page receipt that names its Products.
        expect(rows).toMatchObject({ entries: 3, pages: 2, runs: 2, scopes: 2 });
        expect(rows.structured).toBeGreaterThan(0);
      }

      // Nothing is retired yet: a turn reads no lane, opens no Core store and asks for no wake.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());

      // X's owner deleted the company, Customer Context no longer admits the Guest tuple, the other seller's company
      // left too. Each slice and its lanes are retired, and the running build of each is abandoned with it.
      for (const slice of [x, guest, foreign]) {
        expect(yield* fixture.retire(slice)).toEqual([{ applied: true }]);
        expect(yield* fixture.runStatus(slice.late.runId)).toBe('ABANDONED');
      }

      // The seller's next turn removes every row of X's and the Guest lane's data, and only those.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      for (const lane of [x, guest]) {
        expect(yield* unitRows(lane.laneId)).toEqual(reclaimedRows);
        const reclamation = yield* fixture.reclamationOf(lane.laneId);
        expect(reclamation).toMatchObject({ state: 'RECLAIMED' });
        // Kept on purpose: the Core fence naming the empty generation, and the retired lane and slice rows.
        expect(yield* fixture.keptRows(lane.laneId)).toEqual({
          activeGenerationKey: reclamation?.generationKey,
          invalidations: 0,
          laneState: 'RETIRED',
          rebuilds: 1,
          sliceState: 'RETIRED',
        });
        expect(yield* fixture.attemptsOf(lane.laneId)).toEqual({ failedAttempts: 0, failure: null, retrying: false });
      }
      expect(yield* fixture.orphanRows).toBe(0);
      expect(yield* unitRows(y.laneId)).toEqual(before.y);
      // Another seller's retired company is that seller's runner's work: this seller's turn never touches it.
      expect(yield* unitRows(foreign.laneId)).toEqual(before.foreign);
      expect(yield* fixture.reclamationOf(foreign.laneId)).toBeNull();

      // A reclaimed lane is done: the next turn reads nothing more of it.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* fixture.reclaim(otherSeller, 'none')).toEqual(Option.none());
      expect(yield* unitRows(foreign.laneId)).toEqual(reclaimedRows);
      expect(yield* unitRows(y.laneId)).toEqual(before.y);
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);

it.live(
  'G7 #1703: a worker stopped before or during the removal is finished by the next turn',
  () =>
    Effect.gen(function* resumeReclamation() {
      const fixture = yield* reclamationFixture;
      const { seller, unitRows } = fixture;
      const x = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'X');
      const y = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'Y');
      const yBefore = yield* unitRows(y.laneId);
      const xBefore = yield* unitRows(x.laneId);
      expect(yield* fixture.retire(x)).toEqual([{ applied: true }]);

      // Stopped before the empty generation activates: the reservation is stored, no row is removed yet.
      expect(yield* fixture.reclaim(seller, 'activate')).toBe('stopped');
      const reserved = yield* fixture.reclamationOf(x.laneId);
      expect(reserved).toMatchObject({ state: 'RESERVED' });
      expect(yield* unitRows(x.laneId)).toEqual(xBefore);

      // Stopped before the first batch: the empty generation serves and is confirmed under the same reservation.
      expect(yield* fixture.reclaim(seller, 'retire')).toBe('stopped');
      expect(yield* fixture.reclamationOf(x.laneId)).toEqual({ ...reserved, state: 'EMPTY_ACTIVE' });

      // The next turn deletes what is left and ends the reclamation, runs and run pages with it.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* fixture.reclamationOf(x.laneId)).toEqual({ ...reserved, state: 'RECLAIMED' });
      expect(yield* unitRows(x.laneId)).toEqual(reclaimedRows);
      expect(yield* fixture.orphanRows).toBe(0);
      expect(yield* unitRows(y.laneId)).toEqual(yBefore);
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);

it.live(
  'G7 #1703: a lane whose stored reclamation does not decode is recorded and backs off while the other lanes are reclaimed',
  () =>
    Effect.gen(function* independentLanes() {
      const fixture = yield* reclamationFixture;
      const { admin, seller, tenantId, unitRows } = fixture;
      const x = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'X');
      const y = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'Y');
      const xBefore = yield* unitRows(x.laneId);
      for (const slice of [x, y]) {
        expect(yield* fixture.retire(slice)).toEqual([{ applied: true }]);
      }
      yield* admin`update commerce_search.slice_lanes set reclamation = '{"state":"RESERVED"}'::jsonb
        where tenant_id = ${tenantId} and lane_id = ${x.laneId}`;

      // X fails alone: Y is reclaimed in the same turn, X is recorded and the turn asks to wake when X's backoff ends.
      const databaseMillis = admin<{
        millis: number;
      }>`select (extract(epoch from clock_timestamp()) * 1000)::float8 as millis`.pipe(
        Effect.flatMap(([row]) =>
          row === undefined ? Effect.die('PostgreSQL returned no clock') : Effect.succeed(row.millis),
        ),
      );
      const startedAt = yield* databaseMillis;
      const wake = yield* fixture.reclaim(seller, 'none');
      const wakeAtMs = wake === 'stopped' ? Option.none() : wake;
      expect(Option.isSome(wakeAtMs)).toBe(true);
      // The first backoff is 30 s, on the database clock.
      expect(Option.getOrElse(wakeAtMs, () => 0)).toBeGreaterThan(startedAt + 25_000);
      expect(Option.getOrElse(wakeAtMs, () => 0)).toBeLessThan((yield* databaseMillis) + 35_000);
      expect(yield* unitRows(y.laneId)).toEqual(reclaimedRows);
      expect(yield* unitRows(x.laneId)).toEqual(xBefore);
      expect(yield* fixture.attemptsOf(x.laneId)).toEqual({
        failedAttempts: 1,
        failure: 'MALFORMED_RECORD',
        retrying: true,
      });

      // While X backs off, a turn does not try it again: its failures stay as recorded.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(wakeAtMs);
      expect(yield* fixture.attemptsOf(x.laneId)).toMatchObject({ failedAttempts: 1, failure: 'MALFORMED_RECORD' });

      // An operator clears the broken record and the backoff ends: the next turn reclaims X and clears its failures.
      yield* admin`update commerce_search.slice_lanes
        set reclamation = null, reclaim_retry_at = clock_timestamp() - interval '1 second'
        where tenant_id = ${tenantId} and lane_id = ${x.laneId}`;
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* unitRows(x.laneId)).toEqual(reclaimedRows);
      expect(yield* fixture.attemptsOf(x.laneId)).toEqual({ failedAttempts: 0, failure: null, retrying: false });
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);

it.live(
  'G7 #1703 H4-12: a lane build of a retired company that was cut short writes nothing back, before or after the removal',
  () =>
    Effect.gen(function* lateBuild() {
      const fixture = yield* reclamationFixture;
      const { admin, seller, tenantId, unitRows, worker } = fixture;
      const x = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'X');
      const { generationKey, rebuildVersion, runId, staged, store, unit } = x.late;
      expect(yield* fixture.retire(x)).toEqual([{ applied: true }]);
      const retired = yield* unitRows(x.laneId);

      // Retiring the slice abandoned the build's run: its next page receipt and its activation are refused.
      expect(yield* fixture.runStatus(runId)).toBe('ABANDONED');
      expect(yield* fixture.lateWrites(x, runId)).toEqual({ activated: [], page: [] });
      // Even a run left RUNNING on a retired slice (as a retirement before the run fence left it) records no page and
      // no activation; only abandoning it is still its owner's to record.
      yield* admin`update commerce_search.slice_runs set status = 'RUNNING'
        where tenant_id = ${tenantId} and run_id = ${runId}`;
      expect(yield* fixture.lateWrites(x, runId)).toEqual({ activated: [], page: [] });
      expect(yield* fixture.state(seller, (run) => run.finishRun({ runId, runnerId, status: 'ABANDONED' }))).toEqual([
        { applied: true },
      ]);
      expect(yield* unitRows(x.laneId)).toEqual(retired);

      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* unitRows(x.laneId)).toEqual(reclaimedRows);
      // Its run is gone with the lane's other runs: a late receipt or finish finds nothing to write to.
      expect(yield* fixture.lateWrites(x, runId)).toEqual({ activated: [], page: [] });

      // Core's own fences refuse the build: the next page of its staging generation, which the empty generation
      // replaced; a fresh begin of its version, below the reserved one; and its activation with its true digest and
      // document count under Core's fences of now.
      const documents = [yield* fixture.product('Brass lamp for X, late')];
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            store.rebuildGeneration({ ...unit, documents, generationKey, kind: 'stage', page: 1 }, worker),
          ),
        ),
      ).toBe(true);
      const current = yield* store.readGenerationForWorker(unit, worker);
      const fenced = {
        ...unit,
        expectedActiveRevision: current.activeRevision,
        expectedInvalidationRevision: current.invalidationRevision,
        generationKey,
      };
      expect(
        Exit.isFailure(
          yield* Effect.exit(store.rebuildGeneration({ ...fenced, kind: 'begin', rebuildVersion }, worker)),
        ),
      ).toBe(true);
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            store.rebuildGeneration(
              {
                ...fenced,
                coverage: { current: true },
                expectedDigest: staged.digest,
                expectedDocumentCount: staged.documentCount,
                kind: 'activate',
              },
              worker,
            ),
          ),
        ),
      ).toBe(true);
      expect((yield* store.readGenerationForWorker(unit, worker)).activeGenerationKey).toBe(
        (yield* fixture.reclamationOf(x.laneId))?.generationKey,
      );
      expect(yield* fixture.claimRun(x)).toEqual([]);
      expect(yield* unitRows(x.laneId)).toEqual(reclaimedRows);
      expect(yield* fixture.orphanRows).toBe(0);
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);

it.live(
  'G7 #1703 H4-12: a build that activates between the retirement and the reservation is removed with the rest',
  () =>
    Effect.gen(function* activatedLate() {
      const fixture = yield* reclamationFixture;
      const { seller, unitRows, worker } = fixture;
      const x = yield* fixture.servedSlice(seller, crypto.randomUUID(), 'X');
      const { activateStaged, generationKey, rebuildVersion, store, unit } = x.late;
      expect(yield* fixture.retire(x)).toEqual([{ applied: true }]);

      // The build cut short had passed its checks before the company left: Core activates its generation after the
      // retirement and before the reclamation reserves the empty one.
      const activation = yield* activateStaged;
      expect(activation).toMatchObject({ documentCount: 1, generationKey, status: 'active' });
      expect((yield* store.readGenerationForWorker(unit, worker)).activeGenerationKey).toBe(generationKey);

      // The reservation is taken at Core's fences of now, above the late version, and removes the late generation too.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      const reclamation = yield* fixture.reclamationOf(x.laneId);
      expect(reclamation).toMatchObject({ state: 'RECLAIMED' });
      expect(BigInt(String(reclamation?.rebuildVersion))).toBeGreaterThan(BigInt(rebuildVersion));
      expect((yield* store.readGenerationForWorker(unit, worker)).activeGenerationKey).toBe(reclamation?.generationKey);
      expect(yield* unitRows(x.laneId)).toEqual(reclaimedRows);
      expect(yield* fixture.orphanRows).toBe(0);
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);

it.live(
  'G7 #1703: a company that enrols again halfway through the removal gets a new lane that keeps all its rows and never serves empty',
  () =>
    Effect.gen(function* reenrolled() {
      const fixture = yield* reclamationFixture;
      const { seller, unitRows, worker } = fixture;
      const company = crypto.randomUUID();
      const x = yield* fixture.servedSlice(seller, company, 'X');
      expect(yield* fixture.retire(x)).toEqual([{ applied: true }]);
      // Halfway: the old lane's empty generation serves, its old generations are not deleted yet.
      expect(yield* fixture.reclaim(seller, 'retire')).toBe('stopped');
      const halfway = yield* fixture.reclamationOf(x.laneId);
      expect(halfway).toMatchObject({ state: 'EMPTY_ACTIVE' });
      const oldRows = yield* unitRows(x.laneId);

      // The company enrols again: the same slice is revived and its new lane builds and activates its own generation.
      const live = yield* fixture.reenrol(x, company);
      const built = yield* fixture.build(live, ['Steel shelf for X again', 'Oak desk for X again'], true);
      const liveRows = yield* unitRows(live.laneId);
      expect(liveRows).toMatchObject({ entries: 2, pages: 1, runs: 1, scopes: 1 });

      // A turn now has nothing to reclaim: the slice is live, so neither its old nor its new lane is touched.
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* unitRows(live.laneId)).toEqual(liveRows);
      const serving = yield* built.store.readGenerationForWorker(built.unit, worker);
      expect(serving.activeGenerationKey).toBe(built.generationKey);
      expect(serving.activeGenerationKey).not.toBe(halfway?.generationKey);
      expect(yield* fixture.reclamationOf(live.laneId)).toBeNull();
      expect(yield* fixture.reclamationOf(x.laneId)).toEqual(halfway);
      expect(yield* unitRows(x.laneId)).toEqual(oldRows);

      // The company leaves again: the next turn finishes the old lane where it stopped and removes the new one.
      expect(yield* fixture.retire(x)).toEqual([{ applied: true }]);
      expect(yield* fixture.reclaim(seller, 'none')).toEqual(Option.none());
      expect(yield* fixture.reclamationOf(x.laneId)).toEqual({ ...halfway, state: 'RECLAIMED' });
      expect(yield* fixture.reclamationOf(live.laneId)).toMatchObject({ state: 'RECLAIMED' });
      for (const laneId of [x.laneId, live.laneId]) {
        expect(yield* unitRows(laneId)).toEqual(reclaimedRows);
      }
      expect(yield* fixture.orphanRows).toBe(0);
    }).pipe(withReactivity, withStandInDatabaseClock),
  240_000,
);
