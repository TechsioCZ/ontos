import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make as makeDrizzle } from 'drizzle-orm/effect-postgres';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Array as Arr, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { CzechMorphologyDictionaryLive } from '../../src/search/lexical/morphology/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { CoreSearchProjectionStore } from '../../src/search/projection-store.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import { CoreSearchStructuredStore } from '../../src/search/structured/contracts.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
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
  SEARCH_WORST_CASE_LATE_SENTINEL,
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
} from '../support/search-worst-case-fixture.ts';
import type { SearchWorstCaseProduct } from '../support/search-worst-case-fixture.ts';

/*
 * The page and details statements of Core Search on real PostgreSQL (F05): what they plan to and
 * what they cost, logged, for the three reads a storefront sends most — a product listing, a full
 * search of two words and a suggestion — on a scope of a few thousand documents.
 *
 * This is the measurement half of the pair: `search-plan-gates.test.ts` bounds the work of the same
 * statements on the shared worst-case fixture; this file prints the plan, the wall time and the
 * buffer counts of every statement and asserts only what must stay true for the read to be
 * index-backed:
 * - the details statement reads the page's entries and members by their scope keys, never by
 *   scanning a relation;
 * - a sparse full search reaches its candidates through the full-vector GIN index.
 * No timing figure is an assertion: a timing number is a property of the machine that ran it, so it
 * is logged for the record (`explain (analyze, buffers, format json)`, `TIMING ON`), never compared.
 *
 * CI is this file's first run: it needs PostgreSQL, which the lane machine does not run.
 */

const databasePrefix = 'ontos_test_search_page_plans_';
const ADMITTED_REVISION = 'a'.repeat(64);
const SLICE_GENERATION = 'd2600000-0000-4000-8000-0000000000f5';
/** Products of the measured scope: a few thousand, as a busy storefront slice. */
const LIGHT_PRODUCTS = 3000;
/** Light Products per staged page of the generation. */
const LIGHT_STAGE_PAGE = 250;
const MEMBERS = 'search_structured_members';
const OCCURRENCES = 'search_structured_occurrences';
const ENTRIES_ORDER_UK = 'core_search_structured_entries_scope_entry_uk';
const MEMBERS_SCOPE_IDX = 'core_search_structured_members_scope_idx';
const LEX_GIN = 'core_search_structured_entries_lex_gin';

const corpus = searchWorstCaseCorpus({ heavyProducts: 0, lightProducts: LIGHT_PRODUCTS });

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
  readonly runtime: PgClient.PgClient;
}
class PlanStorage extends Context.Service<PlanStorage, PlanStorageService>()(
  '@app/core-runtime/tests/integration/search-page-plan-measurements.test/PlanStorage',
) {}

const makePlanStorage = Effect.gen(function* planStorage() {
  const identities = yield* loadDatabaseIdentityConnections();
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
  const admin = yield* makeTestPgClient(replacedDatabase(identities.admin.connectionString, database));
  const migrations = yield* makeTestDatabaseFromClient(admin, coreRelations);
  // The migrator reads the folder synchronously; a failure to read it is a defect of the suite.
  yield* Effect.suspend(() =>
    migrate(migrations, {
      migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations_core',
    }),
  );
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
    runtime: yield* makeTestPgClient(replacedDatabase(identities.runtime.shared_runtime.connectionString, database)),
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

const projectionDocument = (product: SearchWorstCaseProduct) => ({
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

const stagePages = Arr.chunksOf(corpus.products, LIGHT_STAGE_PAGE);

/** Builds, stages and activates the slice generation through the projection store as the shared runtime. */
const seedSlice = Effect.gen(function* seedPublicSlice() {
  const { runtime } = yield* PlanStorage;
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const morphology = yield* Layer.build(CzechMorphologyDictionaryLive);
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
    stagePages,
    (products, page) =>
      store.rebuildGeneration(
        {
          ...searchGateSliceUnit,
          documents: products.map(projectionDocument),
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
  return corpus.products.length;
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

/** The plan node fields this file reads: shape, index, rows, time and buffers. */
interface PlanNode {
  readonly 'Actual Loops'?: number;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Total Time'?: number;
  readonly 'Index Name'?: string;
  readonly 'Node Type': string;
  readonly Plans?: readonly PlanNode[];
  readonly 'Relation Name'?: string;
  readonly 'Shared Hit Blocks'?: number;
  readonly 'Shared Read Blocks'?: number;
}

const PlanNodeSchema: Schema.Codec<PlanNode> = Schema.Struct({
  'Actual Loops': Schema.optionalKey(Schema.Number),
  'Actual Rows': Schema.optionalKey(Schema.Number),
  'Actual Total Time': Schema.optionalKey(Schema.Number),
  'Index Name': Schema.optionalKey(Schema.String),
  'Node Type': Schema.String,
  Plans: Schema.optionalKey(Schema.Array(Schema.suspend(() => PlanNodeSchema))),
  'Relation Name': Schema.optionalKey(Schema.String),
  'Shared Hit Blocks': Schema.optionalKey(Schema.Number),
  'Shared Read Blocks': Schema.optionalKey(Schema.Number),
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

/** One statement's plan, executed with ANALYZE and BUFFERS in a read-only snapshot as the runtime role. */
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
        return yield* runtime.unsafe(`explain (analyze, buffers, format json) ${statement.sql}`, statement.params);
      }),
    );
    const [row] = yield* decodeExplainRows(rows);
    if (row === undefined) {
      return yield* Effect.die('EXPLAIN answered no plan');
    }
    return row['QUERY PLAN'][0];
  });

const nodesOf = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** The indexes a plan reads through, once each, in plan order. */
const indexesOf = (root: PlanNode): readonly string[] => [
  ...new Set(nodesOf(root).flatMap((node) => (node['Index Name'] === undefined ? [] : [node['Index Name']]))),
];

/** The relations a plan reads by a sequential scan, once each. */
const seqScansOf = (root: PlanNode): readonly string[] => [
  ...new Set(
    nodesOf(root)
      .filter((node) => node['Node Type'] === 'Seq Scan' || node['Node Type'] === 'Parallel Seq Scan')
      .flatMap((node) => (node['Relation Name'] === undefined ? [] : [node['Relation Name']])),
  ),
];

const round = (value: number | undefined): string => (value === undefined ? '-' : value.toFixed(2));

/** A finding the suite relies on; a missing one is a defect of the measurement, never a silent skip. */
const required = <A>(value: A | undefined, reason: string): Effect.Effect<A> =>
  value === undefined ? Effect.die(reason) : Effect.succeed(value);

/* The measured reads ----------------------------------------------------------------------------- */

interface MeasuredCase {
  readonly name: string;
  /** The request the store runs; a suggestion has a short page and no total. */
  readonly request: () => CoreSearchStructuredPageRequestInput;
}

/**
 * One product listing (name order, two facet counts and the total), one full search of two words
 * and one suggestion: the three reads a storefront sends most. The last one is sparse — a single
 * Product carries the word — so the candidate scan of the page statement is index-backed.
 */
const CASES: readonly MeasuredCase[] = [
  {
    name: 'listing: name order, brand and category counts, total, 50 matched members',
    request: () =>
      storefrontListing({
        counts: [
          { facet: 'brand', kind: 'terms', limit: 20 },
          { facet: 'category', kind: 'terms', limit: 50 },
        ],
      }),
  },
  {
    name: 'full search of two words: "pohovka komfort" in relevance order',
    request: () => storefrontFullSearch('pohovka komfort'),
  },
  {
    name: 'suggestion of a title prefix: "komf", 8 rows, no total',
    request: () => storefrontSuggestions('komf'),
  },
  {
    name: 'sparse full search: the one Product a rare title word names',
    request: () => storefrontFullSearch(SEARCH_WORST_CASE_LATE_SENTINEL),
  },
];

/** What a captured statement is: the page (hits, total, counts) or the details of its page rows. */
const PAGE = 'page';
const DETAILS = 'details';
type StatementKind = typeof PAGE | typeof DETAILS;
const kindOf = (sql: string): StatementKind | undefined => {
  if (sql.includes(' as hits')) {
    return PAGE;
  }
  return sql.includes(' as details') ? DETAILS : undefined;
};

/** Runs one request through the real store once and captures every statement it sent. */
const runCase = (measured: MeasuredCase) =>
  Effect.gen(function* runMeasuredCase() {
    const { runtime } = yield* PlanStorage;
    const captured: CapturedStatement[] = [];
    const executor = yield* capturingDatabase(runtime, captured);
    const morphology = yield* Layer.build(CzechMorphologyDictionaryLive);
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchStructuredStoreLive([searchGateSliceRegistration]).pipe(
          Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, { executor }), Layer.succeedContext(morphology))),
        ),
      ),
      CoreSearchStructuredStore,
    );
    const page: CoreSearchStructuredPage = yield* store.queryPage(measured.request(), searchGateScope);
    return { captured, page };
  });

/** Logs one statement's plan and timing, and returns the plan for the assertions. */
const report = (measured: MeasuredCase, kind: StatementKind, statement: CapturedStatement) =>
  Effect.gen(function* reportStatement() {
    const explained = yield* explain(statement);
    const node = explained.Plan;
    yield* Effect.logInfo(
      [
        `[page-plans] ${measured.name}`,
        `${kind} statement: ${String(statement.sql.length)} bytes, ${String(statement.params.length)} params`,
        `planning ${round(explained['Planning Time'])} ms, execution ${round(explained['Execution Time'])} ms`,
        `blocks hit ${String(nodesOf(node).reduce((sum, child) => sum + (child['Shared Hit Blocks'] ?? 0), 0))}, read ${String(
          nodesOf(node).reduce((sum, child) => sum + (child['Shared Read Blocks'] ?? 0), 0),
        )}`,
        `root ${node['Node Type']} (${String(node['Actual Rows'] ?? 0)} rows, ${round(node['Actual Total Time'])} ms)`,
        `indexes [${indexesOf(node).join(', ')}]`,
        `sequential scans [${seqScansOf(node).join(', ')}]`,
      ].join(' | '),
    );
    return node;
  });

const planStorageLayer = Layer.effect(PlanStorage, makePlanStorage).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

it.layer(planStorageLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'Core Search page and details statements measure on real PostgreSQL',
  (suite) => {
    suite.effect(
      'plans and times the page and details statements of a listing, a two-word search, a suggestion and a sparse search',
      () =>
        Effect.gen(function* pagePlanMeasurements() {
          const { admin } = yield* PlanStorage;
          expect(yield* seedSlice).toBe(corpus.products.length);
          yield* admin.unsafe('vacuum (analyze)');

          for (const measured of CASES) {
            const { captured, page } = yield* runCase(measured);
            // The read answered from the fixture: a listing page is full, the sparse search finds one hit.
            expect(page.hits.length).toBeGreaterThan(0);
            const statements = captured.flatMap((statement) => {
              const kind = kindOf(statement.sql);
              return kind === undefined ? [] : [{ kind, statement }];
            });
            const pageStatement = yield* required(
              statements.find(({ kind }) => kind === PAGE),
              `The ${measured.name} read sent its page statement`,
            );
            const detailsStatement = statements.find(({ kind }) => kind === DETAILS);
            const pagePlan = yield* report(measured, PAGE, pageStatement.statement);
            // The details statement reads the page's own rows; it is logged when it runs.
            const detailsPlan =
              detailsStatement === undefined ? undefined : yield* report(measured, DETAILS, detailsStatement.statement);

            // The page entry and member lookups of a details read go through their scope keys.
            if (detailsPlan !== undefined) {
              expect(indexesOf(detailsPlan)).toContain(ENTRIES_ORDER_UK);
              expect(indexesOf(detailsPlan)).toContain(MEMBERS_SCOPE_IDX);
              expect(seqScansOf(detailsPlan)).not.toContain(MEMBERS);
              expect(seqScansOf(detailsPlan)).not.toContain(OCCURRENCES);
            }
            // A sparse full search reaches its single candidate through the full-vector GIN index.
            if (measured.name.startsWith('sparse')) {
              expect(indexesOf(pagePlan)).toContain(LEX_GIN);
            }
          }
          // The scope holds the few thousand documents the measurements speak about.
          const [entries] = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ rows: Schema.Number })))(
            yield* admin.unsafe('select count(*)::integer as rows from core.search_structured_entries'),
          );
          expect(entries?.rows).toBe(LIGHT_PRODUCTS);
        }),
      // Seeding a few thousand documents, analyzing them and explaining every statement of 4 reads.
      600_000,
    );
  },
);
