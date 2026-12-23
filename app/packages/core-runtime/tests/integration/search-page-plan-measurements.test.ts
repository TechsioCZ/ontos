import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { createRequire } from 'node:module';

import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { getColumns, getTableName } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make as makeDrizzle } from 'drizzle-orm/effect-postgres';
import { Array as Arr, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import {
  coreRelations,
  searchIndexEntries,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredCodes,
  searchStructuredTextSegments,
  searchStructuredValueSummaries,
  searchStructuredValueSegments,
  searchStructuredOccurrences,
} from '../../src/db/schema.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import { czechMorphologyDictionaryLayer } from '../../src/search/lexical/morphology/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { CoreSearchProjectionStore } from '../../src/search/projection-store.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import { CoreSearchStructuredStore } from '../../src/search/structured/contracts.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { createTemplateDatabase } from '../support/access-scenarios/database.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import {
  SEARCH_GATE_TENANT_ID,
  searchGateScope,
  searchGateSliceRegistration,
  searchGateSliceUnit,
  searchGateSliceWorker,
  storefrontFullSearch,
  storefrontListing,
  storefrontSuggestions,
} from '../support/search-gates/requests.ts';
import {
  SEARCH_WORST_CASE_CATEGORY_DEPTH,
  SEARCH_WORST_CASE_LATE_SENTINEL,
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
} from '../support/search-worst-case-fixture.ts';
import type { SearchWorstCaseCorpus, SearchWorstCaseProduct } from '../support/search-worst-case-fixture.ts';

/*
 * The page and details statements of Core Search on real PostgreSQL (F05): what they plan to and
 * what they cost, logged, for the reads a storefront sends most — a product listing, the same
 * listing filtered by a category with its lifted category count, a full search of two words, a
 * suggestion and a sparse full search — on two corpus sizes, so that the growth of a statement with
 * the population is visible in one run.
 *
 * Every measured statement is logged as ONE line starting with `[core-search-plans]`, in
 * `key=value` form: corpus size, case, statement, page rows, planning and execution ms, shared
 * blocks hit and read (of the whole statement: the root node's inclusive figures), the root node,
 * the sequential scans per relation and the indexes read. The candidate lookup of the sparse read
 * runs inside the definer routine `core.search_structured_candidates` by dynamic EXECUTE, so the
 * outer plan shows a Function Scan only; its own plan is captured with `auto_explain` and logged as
 * statement `page/candidates`.
 *
 * Only properties that stay true are asserted, never a timing or an index name the planner may
 * trade for an equivalent one:
 * - the details statement scans neither the entries, the members nor the evidence relation
 *   sequentially, and its shared blocks per page row do not grow with the population;
 * - a listing counts its population once: one count of `result`, run once, which a filtered
 *   listing's total and its lifted category count share through the `size` relation;
 * - a sparse full search reaches its candidates through the routine, and the full-vector GIN
 *   index serves the routine's statement, checked with sequential scans disabled. Whether the
 *   planner prefers that index is a cost choice that depends on the heap size; it is logged as
 *   `page/candidates`, not asserted.
 */

const databasePrefix = 'ontos_test_search_page_plans_';
const ADMITTED_REVISION = 'a'.repeat(64);
const SLICE_GENERATION = 'd2600000-0000-4000-8000-0000000000f5';
/** Products of the measured scopes: a busy storefront slice, then four times as many. */
const SMALL = 3000;
const LARGE = 12_000;
/** Light Products per staged page of the generation. */
const LIGHT_STAGE_PAGE = 250;
const ENTRIES = 'search_structured_entries';
const MEMBERS = 'search_structured_members';
const OCCURRENCES = 'search_structured_occurrences';
const LEX_GIN = 'core_search_structured_entries_lex_gin';
const CANDIDATES_ROUTINE = 'search_structured_candidates';
const RESULT = 'result';
const RESULT_SIZE = 'size';
/**
 * The details statement reads the page rows only, so its shared blocks per page row may grow with
 * the population by at most this factor (the corpus grows fourfold) plus a few blocks per row for
 * one more index level; a scan of a population-sized relation grows with the population.
 */
const DETAIL_GROWTH = 2;
const DETAIL_SLACK_BLOCKS = 4;
const LOG_PREFIX = '[core-search-plans]';

/** The first shallow category: one light Product in eight carries it. */
const shallowCategory = (corpus: SearchWorstCaseCorpus): string =>
  corpus.categories[SEARCH_WORST_CASE_CATEGORY_DEPTH + 3 * 23]?.id ?? '';

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

/** Exactly the runtime-role bootstrap's grants to the shared runtime in `core`, as the other plan tests apply them. */
const SHARED_RUNTIME_CORE_GRANTS = [
  'grant usage on schema core to ontos_runtime',
  'grant select, insert, update, delete on all tables in schema core to ontos_runtime',
  'grant usage, select on all sequences in schema core to ontos_runtime',
  'revoke all on table core.search_projection_invalidations from public, ontos_runtime',
  'grant select, insert on table core.search_projection_invalidations to ontos_runtime',
  'revoke all on table core.search_representation_sources from public, ontos_runtime',
  'grant select, insert on table core.search_representation_sources to ontos_runtime',
  'grant update (admission, fence, snapshot) on table core.search_representation_sources to ontos_runtime',
  'revoke all on table core.search_representations from public, ontos_runtime',
  'grant select, insert on table core.search_representations to ontos_runtime',
  'grant update (snapshot, status) on table core.search_representations to ontos_runtime',
  'revoke all on table core.source_execution_fences from public, ontos_runtime',
  'revoke all on table core.source_execution_gate_actions from public, ontos_runtime',
  'revoke all on table core.source_execution_gates from public, ontos_runtime',
  'revoke all on table core.application_composition_authority from public, ontos_runtime',
  'grant select on table core.application_composition_authority to ontos_runtime',
  'revoke all on table core.application_composition_durable_work from public, ontos_runtime',
  'grant select on table core.application_composition_durable_work to ontos_runtime',
  'revoke all on table core.outbox_delivery_resolutions from public, ontos_runtime',
  'grant select on table core.outbox_delivery_resolutions to ontos_runtime',
  'revoke all on function core.track_application_composition_durable_work(text, text, text, boolean) from public, ontos_runtime',
] as const;

/* The database ---------------------------------------------------------------------------------- */

interface PlanStorageService {
  readonly admin: PgClient.PgClient;
  /** The admin connection string of this run's database, for the `auto_explain` session. */
  readonly adminConnectionString: string;
  readonly runtime: PgClient.PgClient;
  /** The login of the shared runtime role the `auto_explain` session switches to. */
  readonly runtimeUser: string;
}
class PlanStorage extends Context.Service<PlanStorage, PlanStorageService>()(
  '@app/core-runtime/tests/integration/search-page-plan-measurements.test/PlanStorage',
) {}

/** A database of its own with the whole Core migration chain, dropped when the scope closes. */
const makePlanStorage = Effect.gen(function* planStorage() {
  const identities = yield* loadDatabaseConnectionPair();
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `${databasePrefix}${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const sourceAdmin = yield* makeTestPgClient(identities.admin.connectionString);
  yield* sourceAdmin.unsafe(`do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'ontos_runtime') then
        create role ontos_runtime login nosuperuser nobypassrls;
      end if;
    end $$`);
  yield* sourceAdmin.unsafe(`create database "${database}"`);
  yield* Effect.addFinalizer(() =>
    database.startsWith(databasePrefix)
      ? sourceAdmin.unsafe(`drop database if exists "${database}" with (force)`).pipe(Effect.orDie)
      : Effect.die('Unsafe isolated database cleanup target'),
  );
  const adminConnectionString = replacedDatabase(identities.admin.connectionString, database);
  const admin = yield* makeTestPgClient(adminConnectionString);
  // The reviewed selection applies one lineage of each demo/main twin migration, with the login roles and grants.
  yield* createTemplateDatabase(admin);
  yield* Effect.forEach(
    [
      ...SHARED_RUNTIME_CORE_GRANTS,
      `insert into core.tenants (tenant_id, slug, name, status, default_locale)
         values ('${SEARCH_GATE_TENANT_ID}', 'page-plans', 'Page plans', 'active', 'cs')`,
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${searchGateScope.principalId}', '${SEARCH_GATE_TENANT_ID}', 'human', 'Plan operator', 'active')`,
      `insert into core.application_composition_authority
         (authority_key, revision, phase, valid_until, subscriptions_json)
         values ('active', '${ADMITTED_REVISION}', 'active', clock_timestamp() + interval '1 day', '[]'::jsonb)`,
    ],
    (statement) => admin.unsafe(statement),
    { concurrency: 1, discard: true },
  );
  return {
    admin,
    adminConnectionString,
    runtime: yield* makeTestPgClient(replacedDatabase(identities.runtime.connectionString, database)),
    runtimeUser: identities.runtime.user,
  } satisfies PlanStorageService;
});

/* Seeding the public slice ----------------------------------------------------------------------- */

const workerContext = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'page-plans-claim',
  compositionRevision: ADMITTED_REVISION,
  consumerModuleKey: searchGateSliceUnit.projection.writerModuleKey,
  deliveryId: 'page-plans-delivery',
  domainEventId: 'page-plans-event',
  legalEntityScope: 'forbidden',
  messageId: 'page-plans-message',
  producerModuleKey: searchGateSliceWorker.producerModuleKey,
  tenantId: SEARCH_GATE_TENANT_ID,
  tenantSequenceNo: 1n,
  topic: searchGateSliceWorker.topic,
  workerKey: searchGateSliceWorker.workerKey,
});

const projectionDocument = (corpus: SearchWorstCaseCorpus) => (product: SearchWorstCaseProduct) => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion: '1',
  ref: {
    moduleId: searchGateSliceUnit.moduleId,
    resourceId: product.resourceId,
    resourceType: searchGateSliceUnit.resourceType,
    tenantId: SEARCH_GATE_TENANT_ID,
  },
  searchableText: [],
  sourceRevision: 'rev-1',
  structured: searchWorstCaseDocument(corpus, product, 'cs'),
  title: product.title.cs,
});

/** Builds, stages and activates the slice generation through the projection store as the shared runtime. */
const seedSlice = (corpus: SearchWorstCaseCorpus) =>
  Effect.gen(function* seedPublicSlice() {
    const { runtime } = yield* PlanStorage;
    const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
    const morphology = yield* Layer.build(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]));
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchProjectionStoreLive([searchGateSliceRegistration]).pipe(
          Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, { executor }), Layer.succeedContext(morphology))),
        ),
      ),
      CoreSearchProjectionStore,
    );
    const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
    yield* store.rebuildGeneration(
      { ...searchGateSliceUnit, ...fence, generationKey: SLICE_GENERATION, kind: 'begin', rebuildVersion: '1' },
      workerContext,
    );
    const staged = yield* Effect.forEach(
      Arr.chunksOf(corpus.products, LIGHT_STAGE_PAGE),
      (products, page) =>
        store.rebuildGeneration(
          {
            ...searchGateSliceUnit,
            documents: products.map(projectionDocument(corpus)),
            generationKey: SLICE_GENERATION,
            kind: 'stage',
            page,
          },
          workerContext,
        ),
      { concurrency: 1 },
    );
    const last = staged.at(-1);
    if (last === undefined) {
      return yield* Effect.die('The measured slice stages at least one page');
    }
    yield* store.rebuildGeneration(
      {
        ...searchGateSliceUnit,
        ...fence,
        coverage: { basis: 'owner-current' },
        expectedDigest: last.digest,
        expectedDocumentCount: last.documentCount,
        generationKey: SLICE_GENERATION,
        kind: 'activate',
      },
      workerContext,
    );
    return last.documentCount;
  });

// The public page writer emits these relations in foreign-key order. Grow the same physical
// read set in bulk instead of repeating validation, morphology and per-document projection writes.
const pageTables: readonly PgTable[] = [
  searchIndexEntries,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredCodes,
  searchStructuredTextSegments,
  searchStructuredValueSummaries,
  searchStructuredValueSegments,
  searchStructuredOccurrences,
];

const growSlice = (sentinelId: string) =>
  Effect.gen(function* growPublicSlice() {
    const { admin } = yield* PlanStorage;
    yield* admin.withTransaction(
      Effect.gen(function* copyPages() {
        // Cycle over non-sentinel products in stable order. New identities keep order ties distinct;
        // the sparse search still has exactly one match. Ordinals in a fresh scope start at zero.
        yield* admin.unsafe(
          `create temporary table copies on commit drop as
      with originals as (
        select entry_id, row_number() over (order by resource_id) - 1 as slot
        from core.search_structured_entries where resource_id <> $1
      )
      select entry_id as original, n as ordinal,
        ('d2600000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid as id
      from generate_series($2::integer, $3::integer - 1) n
      join originals on slot = (n - $2) % ($2 - 1)`,
          [sentinelId, SMALL, LARGE],
        );
        yield* admin.unsafe('analyze copies');
        const replacements = new Map([
          ['search_index_entry_id', 'c.id'],
          ['entry_id', 'c.id'],
          ['entry_ordinal', 'c.ordinal'],
          ['source_resource_id', 'c.id::text'],
          ['resource_id', 'c.id::text'],
        ]);
        for (const table of pageTables) {
          const columns = Object.values(getColumns(table))
            .filter((column) => column.generated === undefined)
            .map((column) => column.name);
          const values = columns.map((name) => replacements.get(name) ?? `s.${name}`);
          const name = getTableName(table);
          const key = table === searchIndexEntries ? 'search_index_entry_id' : 'entry_id';
          yield* admin.unsafe(`insert into core.${name} (${columns.join(', ')})
        select ${values.join(', ')} from core.${name} s join copies c on s.${key} = c.original`);
        }
        yield* admin.unsafe('update core.search_structured_scopes set next_entry_ordinal = $1', [LARGE]);
        yield* admin.unsafe(`update core.search_structured_typo_terms t set doc_frequency = f.documents
      from (select term_id, count(*)::integer as documents from core.search_structured_entries,
        lateral unnest(typo_term_ids) term_id group by term_id) f where t.term_id = f.term_id`);
      }),
    );
  });

/* Capture and EXPLAIN ---------------------------------------------------------------------------- */

interface CapturedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** A Core database over the runtime client whose every statement is captured with its parameters. */
const capturingDatabase = (runtime: PgClient.PgClient, captured: CapturedStatement[]) =>
  Effect.gen(function* capturing() {
    const defaults = yield* Layer.build(DefaultServices);
    const logger = EffectLogger.fromDrizzle({
      logQuery: (sql, params) => {
        captured.push({ params, sql });
      },
    });
    return yield* makeDrizzle({ relations: coreRelations }).pipe(
      Effect.provideContext(Context.add(defaults, EffectLogger, logger)),
      Effect.provideService(PgClient.PgClient, runtime),
    );
  });

/** The plan node fields this file reads: shape, index, rows, outputs and buffers. */
interface PlanNode {
  readonly 'Actual Loops'?: number;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Total Time'?: number;
  readonly 'CTE Name'?: string;
  readonly 'Function Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Node Type': string;
  readonly Output?: readonly string[];
  readonly 'Plan Rows'?: number;
  readonly Plans?: readonly PlanNode[];
  readonly 'Relation Name'?: string;
  readonly 'Rows Removed by Filter'?: number;
  readonly 'Rows Removed by Join Filter'?: number;
  readonly 'Shared Hit Blocks'?: number;
  readonly 'Shared Read Blocks'?: number;
  readonly Strategy?: string;
  readonly 'Subplan Name'?: string;
}

const PlanNodeSchema: Schema.Codec<PlanNode> = Schema.Struct({
  'Actual Loops': Schema.optionalKey(Schema.Number),
  'Actual Rows': Schema.optionalKey(Schema.Number),
  'Actual Total Time': Schema.optionalKey(Schema.Number),
  'CTE Name': Schema.optionalKey(Schema.String),
  'Function Name': Schema.optionalKey(Schema.String),
  'Index Name': Schema.optionalKey(Schema.String),
  'Node Type': Schema.String,
  Output: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  'Plan Rows': Schema.optionalKey(Schema.Number),
  Plans: Schema.suspend(() => PlanNodeSchema).pipe(Schema.Array, Schema.optionalKey),
  'Relation Name': Schema.optionalKey(Schema.String),
  'Rows Removed by Filter': Schema.optionalKey(Schema.Number),
  'Rows Removed by Join Filter': Schema.optionalKey(Schema.Number),
  'Shared Hit Blocks': Schema.optionalKey(Schema.Number),
  'Shared Read Blocks': Schema.optionalKey(Schema.Number),
  Strategy: Schema.optionalKey(Schema.String),
  'Subplan Name': Schema.optionalKey(Schema.String),
});
const ExplainRowSchema = Schema.Array(
  Schema.Struct({
    'QUERY PLAN': Schema.Tuple([
      Schema.Struct({
        'Execution Time': Schema.optionalKey(Schema.Number),
        Plan: PlanNodeSchema,
        'Planning Time': Schema.optionalKey(Schema.Number),
      }),
    ]),
  }),
);
const decodeExplainRows = Schema.decodeUnknownEffect(ExplainRowSchema);
/** One `auto_explain` plan in JSON: its root node. */
const decodeNestedPlan = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ Plan: PlanNodeSchema })));

/** What a measured statement cost and how it planned. */
interface Explained {
  readonly executionMs: number | undefined;
  readonly plan: PlanNode;
  /** Absent for a statement `auto_explain` logged: it reports execution only. */
  readonly planningMs: number | null;
}

const LISTING_FILTERED = 'listing-category-filter';
const PAGE = 'page';

/** One statement's plan, executed with ANALYZE, BUFFERS and VERBOSE in a read-only snapshot as the runtime role. */
const explain = (statement: CapturedStatement) =>
  Effect.gen(function* explainStatement() {
    const { runtime } = yield* PlanStorage;
    const rows = yield* runtime.withTransaction(
      Effect.gen(function* explainInSnapshot() {
        yield* runtime.unsafe('set transaction isolation level repeatable read, read only');
        yield* runtime.unsafe(
          "select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', '', true)",
          [SEARCH_GATE_TENANT_ID],
        );
        return yield* runtime.unsafe(
          `explain (analyze, buffers, verbose, timing off, format json) ${statement.sql}`,
          statement.params,
        );
      }),
    );
    const [row] = yield* decodeExplainRows(rows);
    if (row === undefined) {
      return yield* Effect.die('EXPLAIN answered no plan');
    }
    const [explained] = row['QUERY PLAN'];
    return {
      executionMs: explained['Execution Time'],
      plan: explained.Plan,
      planningMs: explained['Planning Time'] ?? null,
    } satisfies Explained;
  });

const { Client } = createRequire(import.meta.url)('pg');

// @effect/sql-pg drops NoticeResponse messages, so the nested plans need a dedicated connection, as
// `search-structured-generations.test.ts` reads the routine's GIN plan.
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
      const queryPlan = (statement: string, values: readonly unknown[] = []) =>
        Effect.promise<{ readonly rows: readonly unknown[] }>(() => client.query(statement, values));
      return { notices, query: queryPlan };
    }),
  );

const nodesOf = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

const AUTO_EXPLAIN_SETTINGS = [
  "set local auto_explain.log_level = 'notice'",
  'set local auto_explain.log_nested_statements = on',
  'set local auto_explain.log_min_duration = 0',
  'set local auto_explain.log_analyze = on',
  'set local auto_explain.log_buffers = on',
  'set local auto_explain.log_timing = off',
  "set local auto_explain.log_format = 'json'",
  'set local client_min_messages = notice',
] as const;
/**
 * With sequential scans disabled, the planner takes an index path whenever one serves the
 * statement, and still scans sequentially when none does.
 */
const INDEX_PATH_SETTINGS = ['set local enable_seqscan = off'] as const;
const DURATION = /^duration: (?<ms>\d+(?:\.\d+)?) ms/u;

/**
 * The plans of the candidate routine's own statement while `statement` runs, through `auto_explain`
 * with nested statements, as the runtime role in a read-only snapshot under the tenant.
 */
const candidatePlans = (statement: CapturedStatement, settings: readonly string[] = []) =>
  Effect.scoped(
    Effect.gen(function* nestedCandidatePlans() {
      const { adminConnectionString, runtimeUser } = yield* PlanStorage;
      const { notices, query } = yield* openPlanSession(new Client({ connectionString: adminConnectionString }));
      yield* query("load 'auto_explain'");
      yield* query('begin isolation level repeatable read read only');
      yield* Effect.forEach(AUTO_EXPLAIN_SETTINGS, (setting) => query(setting), { concurrency: 1, discard: true });
      yield* Effect.forEach(settings, (setting) => query(setting), { concurrency: 1, discard: true });
      yield* query("select set_config('role', $1::text, true)", [runtimeUser]);
      yield* query("select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', '', true)", [
        SEARCH_GATE_TENANT_ID,
      ]);
      yield* query(statement.sql, statement.params);
      yield* query('rollback');
      const nested = yield* Effect.forEach(
        notices.filter((notice) => DURATION.test(notice) && notice.includes('{')),
        (notice) =>
          decodeNestedPlan(notice.slice(notice.indexOf('{'))).pipe(
            Effect.map((logged) => {
              const duration = DURATION.exec(notice)?.groups?.['ms'];
              const explained: Explained = {
                executionMs: duration === undefined ? logged.Plan['Actual Total Time'] : Number(duration),
                plan: logged.Plan,
                planningMs: null,
              };
              return explained;
            }),
          ),
        { concurrency: 1 },
      );
      // Exclude the outer page and setup statements; the routine reads entries directly.
      return nested.filter(({ plan }) => {
        const nodes = nodesOf(plan);
        return (
          nodes.some((node) => node['Relation Name'] === ENTRIES) &&
          !nodes.some((node) => node['Node Type'] === 'Function Scan')
        );
      });
    }),
  );

/** The indexes a plan reads through, once each, in plan order. */
const indexesOf = (root: PlanNode): readonly string[] => [
  ...new Set(nodesOf(root).flatMap((node) => (node['Index Name'] === undefined ? [] : [node['Index Name']]))),
];

/** Sequential scans per relation. */
const seqScansOf = (root: PlanNode): ReadonlyMap<string, number> => {
  const scans = new Map<string, number>();
  for (const node of nodesOf(root)) {
    const relation = node['Relation Name'];
    if ((node['Node Type'] === 'Seq Scan' || node['Node Type'] === 'Parallel Seq Scan') && relation !== undefined) {
      scans.set(relation, (scans.get(relation) ?? 0) + 1);
    }
  }
  return scans;
};

/** Shared blocks of the whole statement: the root node's figures include every node under it. */
const sharedBlocks = (root: PlanNode) => ({
  hit: root['Shared Hit Blocks'] ?? 0,
  read: root['Shared Read Blocks'] ?? 0,
});

/** Counts of the population: a plain aggregate counting a scan of `result` and nothing else. */
const populationCountsOf = (root: PlanNode): readonly PlanNode[] =>
  nodesOf(root).filter(
    (node) =>
      node['Node Type'] === 'Aggregate' &&
      node.Strategy === 'Plain' &&
      node.Plans?.length === 1 &&
      node.Plans[0]?.['Node Type'] === 'CTE Scan' &&
      node.Plans[0]['CTE Name'] === RESULT,
  );

/** Readers of the shared `size` relation. */
const sizeReadersOf = (root: PlanNode): number =>
  nodesOf(root).filter((node) => node['Node Type'] === 'CTE Scan' && node['CTE Name'] === RESULT_SIZE).length;

const round = (value: number | null | undefined): string =>
  value === null || value === undefined ? '-' : value.toFixed(2);
const listed = (values: readonly string[]): string => (values.length === 0 ? 'none' : values.join(','));

/** A finding the suite relies on; a missing one is a defect of the measurement, never a silent skip. */
const required = <A>(value: A | undefined, reason: string): Effect.Effect<A> =>
  value === undefined ? Effect.die(reason) : Effect.succeed(value);

/* The measured reads ----------------------------------------------------------------------------- */

interface MeasuredCase {
  /** A stable short name for the log. */
  readonly key: string;
  /** The request the store runs; a suggestion has a short page and no total. */
  readonly request: (corpus: SearchWorstCaseCorpus) => CoreSearchStructuredPageRequestInput;
}

const LISTING = 'listing';
const SPARSE = 'sparse-search';
const COUNTS = [
  { facet: 'brand', kind: 'terms', limit: 20 },
  { facet: 'category', kind: 'terms', limit: 50 },
] as const;

/**
 * A product listing (name order, brand and category counts, the total, 50 matched members); the
 * same listing filtered by one category, whose category count is then lifted (its own filter is
 * dropped for it) and reads the population size besides the total; a full search of two words that
 * every Product matches; a suggestion; and a sparse full search whose word one Product carries.
 */
const CASES: readonly MeasuredCase[] = [
  { key: LISTING, request: () => storefrontListing({ counts: COUNTS }) },
  {
    key: LISTING_FILTERED,
    request: (corpus) =>
      storefrontListing({
        counts: COUNTS,
        filters: [{ facet: 'category', kind: 'terms', values: [shallowCategory(corpus)] }],
      }),
  },
  { key: 'full-search', request: () => storefrontFullSearch('pohovka komfort') },
  { key: 'suggestion', request: () => storefrontSuggestions('komf') },
  { key: SPARSE, request: () => storefrontFullSearch(SEARCH_WORST_CASE_LATE_SENTINEL) },
];

/** What a captured statement is: the page (hits, total, counts) or the details of its page rows. */
const DETAILS = 'details';
const NESTED_CANDIDATES = 'page/candidates';
type StatementKind = typeof DETAILS | typeof NESTED_CANDIDATES | typeof PAGE;
const kindOf = (sql: string): typeof DETAILS | typeof PAGE | undefined => {
  if (sql.includes(' as hits')) {
    return PAGE;
  }
  return sql.includes(' as details') ? DETAILS : undefined;
};

/** Runs one request through the real store once and captures every statement it sent. */
const runCase = (request: CoreSearchStructuredPageRequestInput) =>
  Effect.gen(function* runMeasuredCase() {
    const { runtime } = yield* PlanStorage;
    const captured: CapturedStatement[] = [];
    const executor = yield* capturingDatabase(runtime, captured);
    const morphology = yield* Layer.build(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]));
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchStructuredStoreLive([searchGateSliceRegistration]).pipe(
          Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, { executor }), Layer.succeedContext(morphology))),
        ),
      ),
      CoreSearchStructuredStore,
    );
    const page: CoreSearchStructuredPage = yield* store.queryPage(request, searchGateScope);
    return { captured, page };
  });

/** One measured statement of one case at one corpus size. */
interface Measurement {
  readonly blocksPerRow: number;
  readonly caseKey: string;
  readonly corpus: number;
  readonly kind: StatementKind;
}

/** PostgreSQL averages rows per loop (rounded), but reports cumulative buffer counts. */
const listingWork = (root: PlanNode): string => {
  const ranked = nodesOf(root)
    .flatMap((node) => {
      const loops = node['Actual Loops'] ?? 0;
      const actual = node['Actual Rows'] ?? 0;
      const rows = actual * loops;
      const filtered = (node['Rows Removed by Filter'] ?? 0) * loops;
      const joined = (node['Rows Removed by Join Filter'] ?? 0) * loops;
      if (loops <= 1 && joined === 0 && filtered === 0) {
        return [];
      }
      const name = node['CTE Name'] ?? node['Relation Name'] ?? node['Index Name'] ?? '';
      const identifier = /^[a-zA-Z_]\w{0,62}$/u.test(name) ? name : '-';
      const fields = [
        node['Node Type'].replaceAll(' ', '_'),
        identifier,
        node['Plan Rows'] ?? '-',
        actual,
        loops,
        rows,
        joined,
        filtered,
        node['Shared Hit Blocks'] ?? '-',
        node['Shared Read Blocks'] ?? '-',
      ];
      return [{ node, text: fields.join(':'), work: rows + joined + filtered }];
    })
    .toSorted((a, b) => b.work - a.work);
  // Keep the busiest rescan and index probe visible even when joins dominate the ranking.
  const selected = new Set(ranked.slice(0, 8));
  const cte = ranked.find(({ node }) => node['Node Type'] === 'CTE Scan' && (node['Actual Loops'] ?? 0) > 1);
  const probe = ranked.find(({ node }) => node['Index Name'] !== undefined && (node['Actual Loops'] ?? 0) > 1);
  if (cte !== undefined) {
    selected.add(cte);
  }
  if (probe !== undefined) {
    selected.add(probe);
  }
  return `work_type_name_est_actual_loops_rows_join_removed_filter_removed_hit_read=${listed([...selected].map(({ text }) => text))}`;
};

/** Logs one line for one statement and returns its measurement. */
const report = (corpus: number, caseKey: string, kind: StatementKind, rows: number, explained: Explained) =>
  Effect.gen(function* reportStatement() {
    const { plan } = explained;
    const blocks = sharedBlocks(plan);
    const scans = [...seqScansOf(plan)].map(([relation, count]) => `${relation}:${String(count)}`);
    const counted =
      kind === PAGE
        ? [
            `population_counts=${String(populationCountsOf(plan).length)}`,
            `size_readers=${String(sizeReadersOf(plan))}`,
          ]
        : [];
    yield* Effect.logInfo(
      [
        LOG_PREFIX,
        `corpus=${String(corpus)}`,
        `case=${caseKey}`,
        `statement=${kind}`,
        `rows=${String(rows)}`,
        `planning_ms=${round(explained.planningMs)}`,
        `execution_ms=${round(explained.executionMs)}`,
        `shared_hit=${String(blocks.hit)}`,
        `shared_read=${String(blocks.read)}`,
        `root=${plan['Node Type'].replaceAll(' ', '_')}`,
        `root_rows=${String(plan['Actual Rows'] ?? 0)}`,
        `seq_scans=${listed(scans)}`,
        `indexes=${listed(indexesOf(plan))}`,
        ...counted,
        ...(kind === PAGE && (caseKey === LISTING || caseKey === LISTING_FILTERED) ? [listingWork(plan)] : []),
      ].join(' '),
    );
    return {
      blocksPerRow: (blocks.hit + blocks.read) / Math.max(rows, 1),
      caseKey,
      corpus,
      kind,
    } satisfies Measurement;
  });

const measureCorpus = (corpus: SearchWorstCaseCorpus, products: number) =>
  Effect.gen(function* measureCorpusSize() {
    const { admin } = yield* PlanStorage;
    const tables = pageTables.map((table) => `core.${getTableName(table)}`).join(', ');
    yield* admin.unsafe(
      `vacuum (analyze) ${tables}, core.search_structured_keys, core.search_structured_typo_terms, core.search_structured_scopes`,
    );
    const [entries] = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ rows: Schema.Number })))(
      yield* admin.unsafe('select count(*)::integer as rows from core.search_structured_entries'),
    );
    expect(entries?.rows).toBe(products);

    const measurements: Measurement[] = [];
    for (const measured of CASES) {
      const { captured, page } = yield* runCase(measured.request(corpus));
      // The read answered from the fixture: every case names at least one Product.
      expect(page.hits.length).toBeGreaterThan(0);
      if (measured.key === LISTING) {
        expect(page.total).toBe(products);
      }
      const rows = page.hits.length;
      const pageStatement = yield* required(
        captured.find(({ sql }) => kindOf(sql) === PAGE),
        `The ${measured.key} read sent its page statement`,
      );
      const pageExplained = yield* explain(pageStatement);
      measurements.push(yield* report(products, measured.key, PAGE, rows, pageExplained));

      // The candidate routine's own statement, invisible in the outer plan.
      const nested = measured.key === SPARSE ? yield* candidatePlans(pageStatement) : [];
      for (const explained of nested) {
        measurements.push(yield* report(products, measured.key, NESTED_CANDIDATES, rows, explained));
      }

      const detailsStatement = captured.find(({ sql }) => kindOf(sql) === DETAILS);
      if (detailsStatement !== undefined) {
        const details = yield* explain(detailsStatement);
        measurements.push(yield* report(products, measured.key, DETAILS, rows, details));
        // The details statement reads the page rows by key, never a population-sized relation.
        const scanned = seqScansOf(details.plan);
        expect([ENTRIES, MEMBERS, OCCURRENCES].filter((relation) => scanned.has(relation))).toEqual([]);
      }

      // A listing counts its population once, and that one count runs once.
      if (measured.key === LISTING || measured.key === LISTING_FILTERED) {
        const counts = populationCountsOf(pageExplained.plan);
        expect(counts.map((node) => node['Actual Loops'])).toEqual([1]);
      }
      // The filtered listing's total and its lifted category count share that one count.
      if (measured.key === LISTING_FILTERED) {
        expect(sizeReadersOf(pageExplained.plan)).toBeGreaterThanOrEqual(2);
      }
      // A sparse full search finds its one Product through the candidate routine, and the
      // full-vector GIN index serves the routine's statement (checked with sequential scans
      // disabled). Whether the planner prefers that index is a cost choice that depends on the
      // heap size; it is logged as page/candidates, not asserted.
      if (measured.key === SPARSE) {
        expect(page.total).toBe(1);
        expect(
          nodesOf(pageExplained.plan).some(
            (node) => node['Node Type'] === 'Function Scan' && node['Function Name'] === CANDIDATES_ROUTINE,
          ),
        ).toBe(true);
        expect(nested.length).toBeGreaterThan(0);
        const served = yield* candidatePlans(pageStatement, INDEX_PATH_SETTINGS);
        expect(served.length).toBeGreaterThan(0);
        expect(served.map(({ plan }) => indexesOf(plan).includes(LEX_GIN))).toEqual(served.map(() => true));
        expect(served.map(({ plan }) => seqScansOf(plan).has(ENTRIES))).toEqual(served.map(() => false));
      }
    }
    return measurements;
  });

/** Shared blocks per page row of the details statement, by case. */
const detailsOf = (measurements: readonly Measurement[] | undefined): ReadonlyMap<string, number> =>
  new Map(
    (measurements ?? [])
      .filter(({ kind }) => kind === DETAILS)
      .map(({ blocksPerRow, caseKey }) => [caseKey, blocksPerRow]),
  );

const baseLayer = Layer.mergeAll(
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
  Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
);

it.layer(baseLayer, { excludeTestServices: true })(
  'Core Search page and details statements measure on real PostgreSQL',
  (suite) => {
    suite.effect(
      'plans and times the page and details statements of five storefront reads on two corpus sizes',
      () =>
        Effect.gen(function* pagePlanMeasurements() {
          const corpus = searchWorstCaseCorpus({ heavyProducts: 0, lightProducts: SMALL });
          const sentinel = yield* required(corpus.products.at(-1), 'Missing sparse product');
          expect(yield* seedSlice(corpus)).toBe(SMALL);
          const small = yield* measureCorpus(corpus, SMALL);
          yield* growSlice(sentinel.resourceId);
          const large = yield* measureCorpus(corpus, LARGE);
          const before = detailsOf(small);
          const after = detailsOf(large);
          // Every case that reads details read them at both sizes.
          expect([...after.keys()]).toEqual([...before.keys()]);
          expect(before.size).toBeGreaterThan(0);
          // The details statement's blocks per page row do not grow with a fourfold population.
          const grown = [...after].filter(
            ([caseKey, perRow]) => perRow > DETAIL_GROWTH * (before.get(caseKey) ?? 0) + DETAIL_SLACK_BLOCKS,
          );
          expect(grown).toEqual([]);
        }).pipe(Effect.provideServiceEffect(PlanStorage, makePlanStorage), Effect.scoped),
      300_000,
    );
  },
);
