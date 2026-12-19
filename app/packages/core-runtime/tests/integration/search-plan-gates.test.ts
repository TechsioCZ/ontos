import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make as makeDrizzle } from 'drizzle-orm/effect-postgres';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Array as Arr, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
} from '../../src/search/foundation/contracts.ts';
import { ontosSearchCorpusDeployment, ONTOS_SEARCH_ROLES } from '../../src/search/foundation/staff-corpus.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import { czechMorphologyDictionaryLayer } from '../../src/search/lexical/morphology/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { CoreSearchProjectionStore } from '../../src/search/projection-store.ts';
import { CoreSearchStructuredScopeIdSchema, CoreSearchStructuredStore } from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import {
  makeCoreSearchStructuredStoreLive,
  makePostgresCoreSearchStaffCorpus,
} from '../../src/search/structured/live.ts';
import { makeCoreSearchStaffWriter } from '../../src/search/structured/persistence-write.ts';
import { registerTestGatewayScopeGrant } from '../../src/testing/gateway-scope-grant.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import {
  SearchExplainRowsSchema,
  searchPlanSubPlans,
  searchPlanViolations,
  searchPlanWork,
} from '../support/search-gates/plan-bounds.ts';
import type { SearchPlanBudget, SearchPlanNode } from '../support/search-gates/plan-bounds.ts';
import {
  SEARCH_GATE_TENANT_ID,
  searchGateScope,
  searchGateSliceRegistration,
  searchGateSliceUnit,
  searchGateSliceWorker,
  staffFullSearch,
  staffSuggestions,
  storefrontCodeSearch,
  storefrontFullSearch,
  storefrontListing,
  storefrontSuggestions,
} from '../support/search-gates/requests.ts';
import {
  SEARCH_WORST_CASE_ANTI_CORRELATED,
  SEARCH_WORST_CASE_CATEGORY_DEPTH,
  SEARCH_WORST_CASE_LATE_SENTINEL,
  SEARCH_WORST_CASE_METRICS,
  SEARCH_WORST_CASE_STAFF_PROBE,
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
  searchWorstCaseRegistrationFingerprint,
  searchWorstCaseStaffVisibility,
} from '../support/search-worst-case-fixture.ts';
import type {
  SearchWorstCaseProduct,
  SearchWorstCaseStaffEntry,
  SearchWorstCaseStaffUnit,
} from '../support/search-worst-case-fixture.ts';

/*
 * Plan gates of Core Search (P-8, F-1, F-7 T1) on real PostgreSQL as the shared runtime role, on the
 * shared worst-case fixture (G-BOUND, G-PLAN: about 5,000 Products, five of them at 1,000 Variants
 * and 4,000 codes, a 128-deep category tree, long multi-locale member texts) indexed as one public
 * Czech slice, and the staff corpus of every indexed MicroVertical with realistic record
 * restrictions. The whole Core migration chain is applied to a database of this run's own, the
 * shared runtime holds exactly the runtime-role bootstrap's grants, and VACUUM ANALYZE runs once
 * after seeding so the planner and the visibility map see the fixture as it is.
 *
 * For every governed read (storefront listing, full search and suggestions; staff full search and
 * suggestions) the real Core store runs the request once; every statement it sends is captured with
 * its parameters, and each statement that reads the structured index is replayed as
 * EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) in the same kind of snapshot, under the same
 * scope, as the runtime role. ANALYZE supplies row counts, loops, heap fetches and spill evidence;
 * no timing figure is a criterion. Every statement must
 * - read no large relation (at least LARGE_RELATION_ROWS rows) by a sequential scan,
 * - spill nothing to disk,
 * - fetch at most one page of heap rows from index-only scans (the visibility map is current),
 * - visit member rows only for entries that are not uniform for the request (F-1: members are read
 *   for an entry only when a requested key varies over its paths, a member-level code or member
 *   text decides it, or the entry is a page row whose members and evidence are read),
 * - read evidence (occurrences) for page rows only,
 * - visit every other structured relation at most a bounded number of times over the population.
 * The exact Core plans are not pinned: a bound breaks only when work grows with what the request
 * should not touch.
 */

const databasePrefix = 'ontos_test_search_plan_gates_';
/** A relation of at least this many rows is never read by a sequential scan. */
const LARGE_RELATION_ROWS = 10_000;
/** How often the details of the page rows may visit their own rows. */
const DETAIL_PASSES = 3;
/** Rows of the page and its anchor; index-only scans may fetch at most these from the heap. */
const PAGE_ROWS = 25;
const ADMITTED_REVISION = 'a'.repeat(64);
const STRUCTURED = 'search_structured_';
const MEMBERS = 'search_structured_members';
const OCCURRENCES = 'search_structured_occurrences';
const CODES = 'search_structured_codes';
const ENTRIES = 'search_structured_entries';
const INDEX_ENTRIES = 'search_index_entries';
const SLICE_GENERATION = 'd2600000-0000-4000-8000-0000000000c1';
const LIGHT_STAGE_PAGE = 250;
const PARTY = 'party.registry';
/** The Assortment request login is not enrolled for a gateway grant here; the owner registers no indexed unit. */
const UNWRITTEN_WRITERS: ReadonlySet<string> = new Set(['commerce.assortment']);

const corpus = searchWorstCaseCorpus();
const heavy = corpus.products.filter(({ kind }) => kind !== 'light');
const antiCorrelated = heavy.filter(({ kind }) => kind === 'anti-correlated');
const indexedUnits = corpus.staff.units.filter(({ adoption }) => adoption.kind === 'indexed');
const legalEntityIds = [
  ...new Set(corpus.staff.units.flatMap(({ entries }) => entries.map((entry) => entry.legalEntityId))),
];
const categoryIdAt = (index: number): string => corpus.categories[index]?.id ?? '';
/** The end of the 128-deep chain: only anti-correlated heavy Products carry it. */
const deepCategory = categoryIdAt(SEARCH_WORST_CASE_CATEGORY_DEPTH - 1);
/** The first shallow category: one light Product in eight and every anti-correlated heavy Product. */
const shallowCategory = categoryIdAt(SEARCH_WORST_CASE_CATEGORY_DEPTH + 3 * 23);

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

/**
 * Exactly the runtime-role bootstrap's grants to the shared runtime in `core`
 * (`scripts/postgres/runtime-role-bootstrap.mts`), as `search-foundation-storage.test.ts` applies them.
 */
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
  readonly party: PgClient.PgClient;
  readonly runtime: PgClient.PgClient;
}
class PlanStorage extends Context.Service<PlanStorage, PlanStorageService>()(
  '@app/core-runtime/tests/integration/search-plan-gates.test/PlanStorage',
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
      if not exists (select 1 from pg_roles where rolname = 'party_registry_runtime') then
        create role party_registry_runtime login nosuperuser nobypassrls;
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
  const entities = legalEntityIds
    .map(
      (id, index) =>
        `('${id}', '${SEARCH_GATE_TENANT_ID}', 'Gate ${String(index)} s.r.o.', 'CZ', '3000000${String(index)}', 'active')`,
    )
    .join(', ');
  yield* Effect.forEach(
    [
      ...SHARED_RUNTIME_CORE_GRANTS,
      // The Party Registry request login writes its staff unit under its own gateway grant, and reads the
      // established scope back through the trusted scope functions, as `TRUST_ROUTINES` grants every
      // gateway-grant role.
      'grant usage on schema core to party_registry_runtime',
      `insert into trust.gateway_audience_roles (audience, role_name)
         values ('party-registry', 'party_registry_runtime') on conflict do nothing`,
      'grant usage on schema trust to party_registry_runtime',
      'grant execute on function trust.establish_gateway_scope(text) to party_registry_runtime',
      'grant execute on function trust.current_tenant_id(), trust.current_legal_entity_id() to party_registry_runtime',
      `insert into core.tenants (tenant_id, slug, name, status, default_locale)
         values ('${SEARCH_GATE_TENANT_ID}', 'plan-gates', 'Plan gates', 'active', 'cs')`,
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values ${entities}`,
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${searchGateScope.principalId}', '${SEARCH_GATE_TENANT_ID}', 'human', 'Gate operator', 'active')`,
      `insert into core.application_composition_authority
         (authority_key, revision, phase, valid_until, subscriptions_json)
         values ('active', '${ADMITTED_REVISION}', 'active', clock_timestamp() + interval '1 day', '[]'::jsonb)`,
    ],
    (statement) => admin.unsafe(statement),
    { concurrency: 1, discard: true },
  );
  return {
    admin,
    party: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.party_registry_request.connectionString, database),
    ),
    runtime: yield* makeTestPgClient(replacedDatabase(identities.runtime.shared_runtime.connectionString, database)),
  } satisfies PlanStorageService;
});

/* Seeding the public slice ----------------------------------------------------------------------- */

const workerContext = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'plan-gates-claim',
  compositionRevision: ADMITTED_REVISION,
  consumerModuleKey: searchGateSliceUnit.projection.writerModuleKey,
  deliveryId: 'plan-gates-delivery',
  domainEventId: 'plan-gates-event',
  legalEntityScope: 'forbidden',
  messageId: 'plan-gates-message',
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

/** Stage pages of the generation: every heavy Product alone, light Products in bounded pages. */
const stagePages: readonly (readonly SearchWorstCaseProduct[])[] = [
  ...heavy.map((product) => [product]),
  ...Arr.chunksOf(
    corpus.products.filter(({ kind }) => kind === 'light'),
    LIGHT_STAGE_PAGE,
  ),
];

/** Builds, stages and activates the slice generation through the projection store as the shared runtime. */
const seedSlice = Effect.gen(function* seedPublicSlice() {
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
    return yield* Effect.die('The worst-case slice stages at least one page');
  }
  const documents = last.documentCount;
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
  return documents;
});

/* Seeding the staff corpus ----------------------------------------------------------------------- */

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const staffSource = (fact: string) => ({ fact, grants: { display: true, match: true }, revision: '1' });

/** The upsert of one fixture entry: the neutral roles, its identifiers as exact codes, its visibility columns. */
const staffUpsert = (
  unit: SearchWorstCaseStaffUnit,
  entry: SearchWorstCaseStaffEntry,
): CoreSearchStaffEntryWriteInput => ({
  columns: {
    legalEntityId: entry.legalEntityId,
    listAccess: entry.visibility,
    unit: { moduleId: unit.moduleId, resourceType: unit.resourceType, writerModuleKey: unit.writerModuleKey },
  },
  kind: 'upsert',
  resourceId: entry.resourceId,
  structured: {
    codes: entry.identifiers.map((value) => ({
      kind: 'identifier',
      source: staffSource('identifier'),
      state: 'current' as const,
      target: entry.resourceId,
      value,
    })),
    facets: [],
    fields: [
      { role: ONTOS_SEARCH_ROLES.title, source: staffSource('title'), text: entry.title },
      { role: ONTOS_SEARCH_ROLES.secondary, source: staffSource('secondary'), text: entry.secondary },
      { role: ONTOS_SEARCH_ROLES.body, source: staffSource('body'), text: entry.body },
    ],
    members: [],
    metrics: [],
  },
  title: entry.title,
  version: '1',
});

/** The tenant's OntOS Search corpus scope with one serving unit row per indexed fixture unit. */
const provisionStaffCorpus = Effect.gen(function* provisionStaff() {
  const { admin } = yield* PlanStorage;
  const { binding, corpus: corpusUnit, generationKey } = yield* ontosSearchCorpusDeployment(SEARCH_GATE_TENANT_ID);
  const [scope] = yield* admin.unsafe<{ scopeId: string }>(
    `insert into core.search_structured_scopes
       (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key,
        generation_key, profile_fingerprint, profile_json, corpus_kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'staff')
     returning scope_id::text as "scopeId"`,
    [
      SEARCH_GATE_TENANT_ID,
      corpusUnit.moduleId,
      corpusUnit.resourceType,
      corpusUnit.projection.writerModuleKey,
      corpusUnit.projection.projectionKey,
      corpusUnit.projection.sliceKey,
      generationKey,
      binding.fingerprint,
      yield* encodeJson(binding.profile),
    ],
  );
  const scopeId = yield* Schema.decodeEffect(CoreSearchStructuredScopeIdSchema)(scope?.scopeId ?? '');
  yield* Effect.forEach(
    indexedUnits,
    (unit) =>
      admin.unsafe(
        `insert into core.search_structured_units
           (tenant_id, scope_id, source_module_key, source_resource_type, writer_module_key, serving_epoch,
            building_epoch, profile_fingerprint, generation_key, registration_fingerprint, legal_entity_scope)
         values ($1, $2::bigint, $3, $4, $5, 1, null, $6, $7, $8, 'required')`,
        [
          SEARCH_GATE_TENANT_ID,
          scopeId,
          unit.moduleId,
          unit.resourceType,
          unit.writerModuleKey,
          binding.fingerprint,
          generationKey,
          searchWorstCaseRegistrationFingerprint(unit.key),
        ],
      ),
    { concurrency: 1, discard: true },
  );
  return { binding, scopeId };
});

/** Writes every entry of `unit` through the live staff writer on one owner business transaction. */
const writeStaffUnit = (
  client: PgClient.PgClient,
  scope: OperationalScope,
  deployment: Effect.Success<typeof provisionStaffCorpus>,
  unit: SearchWorstCaseStaffUnit,
) =>
  Effect.gen(function* writeUnit() {
    const database = yield* makeTestDatabaseFromClient(client, coreRelations);
    const upserts = unit.entries.map((entry) => staffUpsert(unit, entry));
    const ownerTransaction = Effect.fn('SearchPlanGates.ownerTransaction')(function* ownerTransaction(
      transaction: Parameters<Parameters<typeof database.transaction>[0]>[0],
    ) {
      const executor = yield* installOperationalScope(transaction, scope);
      const writer = yield* makeCoreSearchStaffWriter({
        binding: deployment.binding,
        executor,
        registrationFingerprints: new Map([[unit.key, searchWorstCaseRegistrationFingerprint(unit.key)]]),
        scopeId: deployment.scopeId,
        writerModuleKey: unit.writerModuleKey,
      });
      yield* Effect.forEach(upserts, (upsert) => writer.write(upsert, scope), { concurrency: 1, discard: true });
    });
    yield* database.transaction(ownerTransaction);
  });

const seedStaff = Effect.gen(function* seedStaffCorpus() {
  const { admin, party, runtime } = yield* PlanStorage;
  const deployment = yield* provisionStaffCorpus;
  const grant = yield* registerTestGatewayScopeGrant(admin, {
    audience: 'party-registry',
    principalId: searchGateScope.principalId,
    tenantId: SEARCH_GATE_TENANT_ID,
  });
  const partyScope = trustVerifiedGatewayPrincipalContext(searchGateScope, ADMITTED_REVISION, {
    assertion: grant.assertion,
    audience: 'party-registry',
  });
  yield* Effect.forEach(
    indexedUnits.filter(({ writerModuleKey }) => !UNWRITTEN_WRITERS.has(writerModuleKey)),
    (unit) =>
      unit.writerModuleKey === PARTY
        ? writeStaffUnit(party, partyScope, deployment, unit)
        : writeStaffUnit(runtime, searchGateScope, deployment, unit),
    { concurrency: 1, discard: true },
  );
  return deployment;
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

const decodeExplainRows = Schema.decodeUnknownEffect(SearchExplainRowsSchema);

/** Statements that read the structured index or the slice's hit documents. */
const readsIndex = ({ sql }: CapturedStatement): boolean => {
  const head = sql.trimStart().slice(0, 4).toLowerCase();
  return (head === 'sele' || head === 'with') && (sql.includes(STRUCTURED) || sql.includes(INDEX_ENTRIES));
};

/** The plan of one captured statement, executed under EXPLAIN ANALYZE in a read-only snapshot as the runtime role. */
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
          `explain (analyze, buffers, timing off, summary off, format json) ${statement.sql}`,
          statement.params,
        );
      }),
    );
    const [row] = yield* decodeExplainRows(rows);
    if (row === undefined) {
      return yield* Effect.die('EXPLAIN answered no plan');
    }
    return row['QUERY PLAN'][0].Plan;
  });

/* Budgets ---------------------------------------------------------------------------------------- */

/** One case: the request and what makes an entry non-uniform for it. */
interface PlanCase {
  /** Products that may be candidates; every entry of the scope when absent. */
  readonly candidates?: readonly string[];
  readonly corpus: 'slice' | 'staff';
  /** Summary keys (`kind:key`) the request names; an entry varying in one of them takes member paths. */
  readonly keys: readonly string[];
  /** Products whose member text or member-level codes decide the request. */
  readonly memberDecided: readonly string[];
  readonly name: string;
  readonly request: (fingerprint: string) => CoreSearchStructuredPageRequestInput;
}

const terms = (facet: string) => `terms:${facet}`;
const metric = (key: string) => `metric:${key}`;
const resourcesOf = (products: readonly SearchWorstCaseProduct[]) => products.map(({ resourceId }) => resourceId);
const [firstHeavy] = heavy;
const firstHeavySku = 'WC00-0500';

const sliceCases: readonly PlanCase[] = [
  {
    corpus: 'slice',
    keys: [terms('brand'), terms('category')],
    memberDecided: [],
    name: 'storefront listing filtered by a product-level category, with prospective counts',
    request: () =>
      storefrontListing({
        counts: [
          { facet: 'brand', kind: 'terms', limit: 20 },
          { facet: 'category', kind: 'terms', limit: 50 },
        ],
        filters: [{ facet: 'category', kind: 'terms', values: [shallowCategory] }],
      }),
  },
  {
    candidates: resourcesOf(antiCorrelated),
    corpus: 'slice',
    keys: [terms('colour'), terms('size'), metric(SEARCH_WORST_CASE_METRICS.price)],
    memberDecided: [],
    name: 'storefront listing of anti-correlated member values ordered by the matching members price',
    request: () =>
      storefrontListing({
        counts: [
          { facet: 'colour', kind: 'terms', limit: 50 },
          { facet: 'size', kind: 'terms', limit: 50 },
        ],
        filters: [
          { facet: 'category', kind: 'terms', values: [deepCategory] },
          { facet: 'colour', kind: 'terms', values: [SEARCH_WORST_CASE_ANTI_CORRELATED.colour] },
          { facet: 'size', kind: 'terms', values: [SEARCH_WORST_CASE_ANTI_CORRELATED.size] },
        ],
        order: { direction: 'asc', kind: 'metric', members: 'matching', metric: SEARCH_WORST_CASE_METRICS.price },
      }),
  },
  {
    corpus: 'slice',
    keys: [terms('brand')],
    memberDecided: [],
    name: 'storefront full search of a title word with a brand count',
    request: () => storefrontFullSearch('komfort', { counts: [{ facet: 'brand', kind: 'terms', limit: 20 }] }),
  },
  {
    corpus: 'slice',
    keys: [],
    memberDecided: [],
    name: 'storefront full search of the late sparse title word',
    request: () => storefrontFullSearch(SEARCH_WORST_CASE_LATE_SENTINEL),
  },
  {
    corpus: 'slice',
    keys: [],
    memberDecided: resourcesOf(heavy),
    name: 'storefront full search of a word only long member descriptions carry',
    request: () => storefrontFullSearch('taburetem'),
  },
  {
    corpus: 'slice',
    keys: [],
    memberDecided: firstHeavy === undefined ? [] : [firstHeavy.resourceId],
    name: 'storefront exact code search of a member SKU of a heavy Product',
    request: () => storefrontCodeSearch(firstHeavySku),
  },
  {
    corpus: 'slice',
    keys: [],
    memberDecided: [],
    name: 'storefront suggestions of a title prefix',
    request: () => storefrontSuggestions('komf'),
  },
];

const staffCases: readonly PlanCase[] = [
  {
    corpus: 'staff',
    keys: [],
    memberDecided: [],
    name: 'staff full search of a title word under a restricted sales caller',
    request: (fingerprint) => staffFullSearch('záznam', fingerprint),
  },
  {
    corpus: 'staff',
    keys: [],
    memberDecided: [],
    name: 'staff full search of the hidden-strong probe under a restricted sales caller',
    request: (fingerprint) => staffFullSearch(SEARCH_WORST_CASE_STAFF_PROBE, fingerprint),
  },
  {
    corpus: 'staff',
    keys: [],
    memberDecided: [],
    name: 'staff suggestions of a title prefix under a restricted sales caller',
    request: (fingerprint) => staffSuggestions('zázn', fingerprint),
  },
];

const RelationColumnsSchema = Schema.Array(
  Schema.Struct({ hasEntry: Schema.Boolean, hasScope: Schema.Boolean, relation: Schema.String }),
);
const CountRowsSchema = Schema.Array(Schema.Struct({ rows: Schema.Number }));

/** The structured relations with the columns that place a row in a scope or an entry. */
const structuredRelations = Effect.gen(function* relations() {
  const { admin } = yield* PlanStorage;
  return yield* Schema.decodeUnknownEffect(RelationColumnsSchema)(
    yield* admin.unsafe(
      `select c.table_name as relation,
              bool_or(c.column_name = 'entry_id') as "hasEntry",
              bool_or(c.column_name in ('scope_id', 'structured_scope_id')) as "hasScope"
         from information_schema.columns c
        where c.table_schema = 'core' and (c.table_name like 'search_structured_%' or c.table_name = '${INDEX_ENTRIES}')
        group by c.table_name order by c.table_name`,
    ),
  );
});

const countOf = (sql: string, params: readonly unknown[]) =>
  Effect.gen(function* countRows() {
    const { admin } = yield* PlanStorage;
    const [row] = yield* Schema.decodeUnknownEffect(CountRowsSchema)(yield* admin.unsafe(sql, params));
    return row?.rows ?? 0;
  });

const scopeColumn = (relation: string) => (relation === INDEX_ENTRIES ? 'structured_scope_id' : 'scope_id');

/** Rows of every structured relation in the scope, and of the page entries. */
const rowsPerRelation = (scopeId: string, entryIds: readonly string[]) =>
  Effect.gen(function* rowsOfRelations() {
    const relations = yield* structuredRelations;
    const population = new Map<string, number>();
    const page = new Map<string, number>();
    for (const { hasEntry, hasScope, relation } of relations) {
      if (hasScope) {
        population.set(
          relation,
          yield* countOf(
            `select count(*)::integer as rows from core.${relation} where ${scopeColumn(relation)} = $1::bigint`,
            [scopeId],
          ),
        );
      }
      const entryColumn = relation === INDEX_ENTRIES ? 'search_index_entry_id' : 'entry_id';
      if (hasEntry || relation === INDEX_ENTRIES) {
        page.set(
          relation,
          yield* countOf(
            `select count(*)::integer as rows from core.${relation} where ${entryColumn}::text = any($1::text[])`,
            [entryIds],
          ),
        );
      }
    }
    return { page, population };
  });

/** Member rows of the entries the request may evaluate member by member (F-1). */
const memberBudget = (scopeId: string, planCase: PlanCase) =>
  countOf(
    `select coalesce(sum(e.member_count), 0)::integer as rows
       from core.search_structured_entries e
      where e.scope_id = $1::bigint
        and (e.resource_id = any($2::text[])
          or (($3::text[] is null or e.resource_id = any($3::text[]))
            and exists (select 1 from core.search_structured_value_summaries y
                         where y.entry_id = e.entry_id and y.state = 'varying'
                           and y.summary_kind || ':' || y.summary_key = any($4::text[]))))`,
    [scopeId, planCase.memberDecided, planCase.candidates ?? null, planCase.keys],
  );

const probedCodes = (scopeId: string, request: CoreSearchStructuredPageRequestInput) =>
  countOf(
    `select count(*)::integer as rows from core.search_structured_codes where scope_id = $1::bigint and code_value = any($2::text[])`,
    [scopeId, request.codes?.probes ?? []],
  );

const largeRelations = Effect.gen(function* large() {
  const { admin } = yield* PlanStorage;
  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ relation: Schema.String })))(
    yield* admin.unsafe(
      `select c.relname as relation from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'core' and c.relkind in ('r', 'p') and c.reltuples >= $1`,
      [LARGE_RELATION_ROWS],
    ),
  );
  return new Set(rows.map(({ relation }) => relation));
});

/** How many times a statement may visit the population of a relation: once per evaluation pass. */
const passesOf = (request: CoreSearchStructuredPageRequestInput): number =>
  2 + request.counts.length + (request.lexical === undefined ? 0 : 1) + (request.codes === undefined ? 0 : 1);

/** What a captured statement reads: the page (hits, total, counts), the details of the page rows, or anything else. */
const StatementKindSchema = Schema.Literals(['details', 'other', 'page']);
type StatementKind = typeof StatementKindSchema.Type;
const [DETAILS, OTHER, PAGE] = StatementKindSchema.literals;
const kindOf = (sql: string): StatementKind => {
  if (sql.includes(' as hits')) {
    return PAGE;
  }
  return sql.includes(' as details') ? DETAILS : OTHER;
};

interface CaseBounds {
  readonly codes: number;
  readonly large: ReadonlySet<string>;
  readonly members: number;
  readonly page: ReadonlyMap<string, number>;
  readonly passes: number;
  readonly population: ReadonlyMap<string, number>;
}

/** The budget of one statement of a case. */
const budgetOf = (kind: StatementKind, bounds: CaseBounds): SearchPlanBudget => {
  const rows = new Map<string, number>();
  for (const [relation, population] of bounds.population) {
    rows.set(relation, bounds.passes * Math.max(population, 1));
  }
  if (kind === DETAILS) {
    for (const [relation, pageRows] of bounds.page) {
      rows.set(relation, DETAIL_PASSES * Math.max(pageRows, 1));
    }
    rows.set(CODES, DETAIL_PASSES * ((bounds.page.get(CODES) ?? 0) + bounds.codes));
  } else {
    rows.set(MEMBERS, bounds.passes * bounds.members);
    rows.set(OCCURRENCES, 0);
    rows.set(CODES, bounds.passes * bounds.codes);
  }
  return { heapFetches: PAGE_ROWS, largeRelations: bounds.large, rows };
};

/* Running one case ------------------------------------------------------------------------------- */

interface Deployments {
  readonly slice: { readonly scopeId: string };
  readonly staff: Effect.Success<typeof seedStaff>;
}

const salesRep = corpus.staff.callers.find(({ key }) => key === 'sales-rep-north');
const staffAuthorization: CoreSearchStaffAuthorization =
  salesRep === undefined ? { units: [] } : searchWorstCaseStaffVisibility(corpus.staff, salesRep).authorization;

/** Runs the request through the real store once and captures every statement it sent. */
const runCase = (planCase: PlanCase, deployments: Deployments, authorization = staffAuthorization) =>
  Effect.gen(function* runPlanCase() {
    const { runtime } = yield* PlanStorage;
    const captured: CapturedStatement[] = [];
    const executor = yield* capturingDatabase(runtime, captured);
    if (planCase.corpus === 'staff') {
      const staffDeployment = yield* ontosSearchCorpusDeployment(SEARCH_GATE_TENANT_ID);
      const request = planCase.request(staffDeployment.binding.fingerprint);
      const page: CoreSearchStructuredPage = yield* makePostgresCoreSearchStaffCorpus(
        { executor },
        staffDeployment,
      ).queryPage(request, authorization, searchGateScope);
      return { captured, page, request, scopeId: deployments.staff.scopeId };
    }
    const morphology = yield* Layer.build(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]));
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchStructuredStoreLive([searchGateSliceRegistration]).pipe(
          Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, { executor }), Layer.succeedContext(morphology))),
        ),
      ),
      CoreSearchStructuredStore,
    );
    const request = planCase.request('');
    const page = yield* store.queryPage(request, searchGateScope);
    return { captured, page, request, scopeId: deployments.slice.scopeId };
  });

/** Every bound one captured statement breaks, named by its kind and position in the read. */
const judgeStatement = (statement: CapturedStatement, index: number, bounds: CaseBounds) =>
  explain(statement).pipe(
    Effect.map((plan: SearchPlanNode) => {
      const kind = kindOf(statement.sql);
      const named = (violation: string) => `${kind} statement ${String(index)}: ${violation}`;
      return searchPlanViolations(searchPlanWork(plan), budgetOf(kind, bounds), plan).map(named);
    }),
  );

/** Every bound the statements of one case break, each named by its statement kind and position. */
const judgeCase = (planCase: PlanCase, deployments: Deployments, large: ReadonlySet<string>) =>
  Effect.gen(function* judgePlanCase() {
    const { captured, page, request, scopeId } = yield* runCase(planCase, deployments);
    const entryIds = page.hits.map(({ key }) => key.rowId);
    const { page: pageRows, population } = yield* rowsPerRelation(scopeId, entryIds);
    const bounds: CaseBounds = {
      codes: yield* probedCodes(scopeId, request),
      large,
      members: yield* memberBudget(scopeId, planCase),
      page: pageRows,
      passes: passesOf(request),
      population,
    };
    const statements = captured.filter(readsIndex);
    const judged = yield* Effect.forEach(statements, (statement, index) => judgeStatement(statement, index, bounds), {
      concurrency: 1,
    });
    return { page, statements: statements.length, violations: judged.flat() };
  });

/* The suite -------------------------------------------------------------------------------------- */

const planStorageLayer = Layer.effect(PlanStorage, makePlanStorage).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

/** The slice scope the activated generation was staged into. */
const sliceScope = Effect.gen(function* sliceScopeId() {
  const { admin } = yield* PlanStorage;
  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ scopeId: CoreSearchStructuredScopeIdSchema })),
  )(
    yield* admin.unsafe(
      `select scope_id::text as "scopeId" from core.search_structured_scopes
        where tenant_id = $1 and generation_key = $2 and corpus_kind = 'public'`,
      [SEARCH_GATE_TENANT_ID, SLICE_GENERATION],
    ),
  );
  if (row === undefined) {
    return yield* Effect.die('The activated slice generation has its scope');
  }
  return { scopeId: row.scopeId };
});

/* The plan shape of the staff page --------------------------------------------------------------- */

const administrator = corpus.staff.callers.find(({ key }) => key === 'administrator');
/**
 * Every indexed unit, every other one hiding its title and the weight classes B and C: the caller view of
 * the stored vectors and the scoring of the visible text of hidden fields are part of the statement.
 */
const wideAuthorization: CoreSearchStaffAuthorization = {
  units: (administrator === undefined
    ? []
    : searchWorstCaseStaffVisibility(corpus.staff, administrator).authorization.units
  ).map((unit, index) => (index % 2 === 0 ? unit : { ...unit, hiddenTitle: true, hiddenWeightClasses: ['B', 'C'] })),
};
const narrowAuthorization: CoreSearchStaffAuthorization = { units: wideAuthorization.units.slice(0, 1) };
/** A whole staff title, as OntOS callers search one. */
const longTitle = indexedUnits[1]?.entries[7]?.title ?? '';

/** The correlated subqueries PostgreSQL plans for the page statement of one staff read. */
const staffPageSubPlans = (query: string, authorization: CoreSearchStaffAuthorization, deployments: Deployments) =>
  Effect.gen(function* pageSubPlans() {
    const { runtime } = yield* PlanStorage;
    const planCase: PlanCase = {
      corpus: 'staff',
      keys: [],
      memberDecided: [],
      name: query,
      request: (fingerprint) => staffFullSearch(query, fingerprint),
    };
    const { captured } = yield* runCase(planCase, deployments, authorization);
    const page = captured.find(({ sql }) => kindOf(sql) === PAGE);
    if (page === undefined) {
      return yield* Effect.die('The staff read sent its page statement');
    }
    const rows = yield* runtime.unsafe(`explain (format json) ${page.sql}`, page.params);
    const [row] = yield* decodeExplainRows(rows);
    if (row === undefined) {
      return yield* Effect.die('EXPLAIN answered no plan');
    }
    return searchPlanSubPlans(row['QUERY PLAN'][0].Plan);
  });

it.layer(planStorageLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'Core Search plan gates on the worst-case fixture',
  (suite) => {
    suite.effect(
      'every governed read stays within its plan, row-work, heap-fetch and spill bounds',
      () =>
        Effect.gen(function* planGates() {
          const { admin } = yield* PlanStorage;
          expect(yield* seedSlice).toBe(corpus.products.length);
          const staff = yield* seedStaff;
          yield* admin.unsafe('vacuum (analyze)');
          const deployments: Deployments = { slice: yield* sliceScope, staff };
          const large = yield* largeRelations;
          // The fixture makes the member and evidence tables large: the gate is meaningful only then.
          expect([MEMBERS, OCCURRENCES].every((relation) => large.has(relation))).toBe(true);
          expect(large.has(ENTRIES)).toBe(false);
          const results = yield* Effect.forEach(
            [...sliceCases, ...staffCases],
            (planCase) =>
              judgeCase(planCase, deployments, large).pipe(
                Effect.map((result) => ({ name: planCase.name, ...result })),
              ),
            { concurrency: 1 },
          );
          // Every read reached the index, and the coherent listing found nothing: colour and size
          // occur on every anti-correlated Product but never on one member of it.
          expect(results.map(({ name, statements }) => [name, statements > 0])).toEqual(
            results.map(({ name }) => [name, true]),
          );
          const totals = new Map(results.map(({ name, page }) => [name, page.total]));
          expect(totals.get(sliceCases[1]?.name ?? '')).toBe(0);
          expect(totals.get(sliceCases[3]?.name ?? '')).toBe(1);
          expect(results.map(({ name, violations }) => ({ name, violations }))).toEqual(
            results.map(({ name }) => ({ name, violations: [] })),
          );
          // The staff page statement plans as many correlated subqueries for a long title under every
          // unit as for one word under one unit. Each is planned on every call; one per query part,
          // slot, level or caller variant made planning and memory dominate every staff search.
          const subPlans = yield* Effect.forEach(
            [
              ['one word, one unit', 'záznam', narrowAuthorization],
              ['one word, every unit', 'záznam', wideAuthorization],
              ['a long title, one unit', longTitle, narrowAuthorization],
              ['a long title, every unit', longTitle, wideAuthorization],
            ] as const,
            ([name, query, authorization]) =>
              staffPageSubPlans(query, authorization, deployments).pipe(Effect.map((count) => [name, count] as const)),
            { concurrency: 1 },
          );
          const oneWord = subPlans[0]?.[1];
          expect(longTitle.split(' ').length).toBeGreaterThan(5);
          expect(subPlans).toEqual(subPlans.map(([name]) => [name, oneWord]));
        }),
      // Seeding the worst-case fixture, analyzing it and explaining every read is the whole gate.
      600_000,
    );
  },
);
