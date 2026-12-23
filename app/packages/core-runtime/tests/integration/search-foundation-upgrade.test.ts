import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { fileURLToPath } from 'node:url';
import { Context, Effect, FileSystem, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
} from '../../src/search/lexical/morphology/cs-lexicon.ts';
import { czechMorphologyDictionaryLayer } from '../../src/search/lexical/morphology/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { CoreSearchProjectionStore } from '../../src/search/projection-store.ts';
import type { CoreSearchProjectionRegistration } from '../../src/search/projection.ts';
import {
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredStore,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredPageRequestInput } from '../../src/search/structured/contracts.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * The upgrade of a populated database by the search foundation storage migration: the Core chain up
 * to its immediate predecessor is applied to an empty database of this run's own, structured rows of
 * the previous layout are written as its runtime left them, and then the rest of the chain is
 * applied. The units cover every combination the upgrade judges independently: a structured active
 * generation with a structured stage, a generic active generation with a structured stage, a
 * structured active generation with a generic stage, generic active and staged generations next to a
 * retired structured generation, and a unit that never had a structured generation. Afterwards the
 * production projection and structured stores, as the shared runtime, cannot release the old
 * generation, and the normal rebuild produces a verified generation that serves its entry.
 */
const databasePrefix = 'ontos_test_search_foundation_upgrade_';
const FOUNDATION_STORAGE = '_search-foundation-storage';
const MIGRATION_JOURNAL = { migrationsSchema: 'drizzle', migrationsTable: '__drizzle_migrations_core' } as const;
const MIGRATION_FOLDER = /^\d{14}_/u;

const tenant = '00000000-0000-4000-8000-000000000301';
const digest = 'f'.repeat(64);
const profile = 'a'.repeat(64);
const compositionRevision = 'b'.repeat(64);
const GENERIC_ACTIVE = 'live';
const OWNER_PROJECTION = 'owner';
const DEFAULT_SLICE = 'default';
const CATALOG = 'catalog';
const UNAVAILABLE = 'CoreSearchProjectionUnavailable';

/** The physical identity of one projection unit, as the rows of every search table carry it. */
interface Unit {
  readonly module: string;
  readonly projection: string;
  readonly resourceType: string;
  readonly slice: string;
  readonly writer: string;
}
const catalogUnit = (resourceType: string): Unit => ({
  module: CATALOG,
  projection: OWNER_PROJECTION,
  resourceType,
  slice: DEFAULT_SLICE,
  writer: CATALOG,
});
/** The unit the production stores rebuild after the upgrade: a registered structured projection. */
const products: Unit = {
  module: 'test.catalog',
  projection: 'test.products',
  resourceType: 'test.catalog.product',
  slice: 'store-one/cs',
  writer: 'test.discovery',
};
const categories = catalogUnit('catalog.category');
const collections = catalogUnit('catalog.collection');
const brands = catalogUnit('catalog.brand');
const pages: Unit = {
  module: 'content',
  projection: OWNER_PROJECTION,
  resourceType: 'content.page',
  slice: DEFAULT_SLICE,
  writer: 'content',
};
const productsLive = '20000000-0000-4000-8000-000000000011';
const productsNext = '20000000-0000-4000-8000-000000000012';
const productsRebuilt = '20000000-0000-4000-8000-000000000013';

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

/** The runtime logins the Core chain grants to and names in its policies. */
const RUNTIME_LOGINS = `do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'ontos_runtime') then
      create role ontos_runtime login nosuperuser nobypassrls;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'party_registry_runtime') then
      create role party_registry_runtime login nosuperuser nobypassrls;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'party_registry_worker') then
      create role party_registry_worker login nosuperuser nobypassrls;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'assortment_runtime') then
      create role assortment_runtime login nosuperuser nobypassrls;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'assortment_worker') then
      create role assortment_worker login nosuperuser nobypassrls;
    end if;
  end $$`;

/**
 * Exactly the runtime-role bootstrap's grants to the shared runtime in `core`
 * (`scripts/postgres/runtime-role-bootstrap.mts`): the blanket table and sequence grants, then the
 * `core` table exceptions of `SHARED_RUNTIME_TABLE_GRANT_EXCEPTIONS` and the bootstrap's own
 * read-only ledgers and routine revocation, restored over the blanket grants.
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

/** A database of this run's own, with the Core chain applied up to the foundation storage migration. */
const predecessorDatabase = Effect.gen(function* predecessorDatabaseEffect() {
  const identities = yield* loadDatabaseIdentityConnections();
  const crypto = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const database = `${databasePrefix}${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const sourceAdmin = yield* makeTestPgClient(identities.admin.connectionString);
  yield* sourceAdmin.unsafe(RUNTIME_LOGINS);
  yield* sourceAdmin.unsafe(`create database "${database}"`);
  yield* Effect.addFinalizer(() =>
    database.startsWith(databasePrefix)
      ? sourceAdmin.unsafe(`drop database if exists "${database}" with (force)`).pipe(Effect.orDie)
      : Effect.die('Unsafe isolated database cleanup target'),
  );
  const admin = yield* makeTestPgClient(replacedDatabase(identities.admin.connectionString, database));
  const migrations = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const source = fileURLToPath(new URL('../../drizzle/', import.meta.url));
  const folders = (yield* fs.readDirectory(source)).filter((name) => MIGRATION_FOLDER.test(name)).toSorted();
  const foundation = folders.findIndex((name) => name.endsWith(FOUNDATION_STORAGE));
  expect(foundation).toBeGreaterThan(0);
  const predecessor = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-search-foundation-upgrade-' });
  yield* Effect.forEach(
    folders.slice(0, foundation),
    (folder) => fs.copy(`${source}${folder}`, `${predecessor}/${folder}`),
    { discard: true },
  );
  // The migrator reads its folder synchronously; a failure to read it is a defect of the suite.
  yield* Effect.suspend(() => migrate(migrations, { ...MIGRATION_JOURNAL, migrationsFolder: predecessor }));
  const upgrade = Effect.suspend(() => migrate(migrations, { ...MIGRATION_JOURNAL, migrationsFolder: source }));
  const runtimeUrl = replacedDatabase(identities.runtime.shared_runtime.connectionString, database);
  return { admin, runtimeUrl, upgrade };
});

/** The rebuild row of one unit: its active generation, its stage (none when null) and its floors. */
interface RebuildInput {
  readonly active: string;
  readonly activeRevision: number;
  readonly invalidation: number;
  readonly latestVersion: number;
  readonly rebuildVersion: number;
  readonly staged: string | null;
}
const rebuildRow = (admin: PgClient.PgClient, unit: Unit, input: RebuildInput) =>
  admin.unsafe(
    `insert into core.search_projection_rebuilds (tenant_id, source_module_key, source_resource_type,
       writer_module_key, projection_key, slice_key, active_generation_key, coverage_verified,
       latest_projection_version, active_revision, invalidation_revision, covered_invalidation_revision,
       staging_json, rebuild_version, fingerprint)
     values ($1, $2, $3, $4, $5, $6, $7, true, $8::bigint, $9::bigint, $10::bigint, $10::bigint,
       case when $11::text is null then null else jsonb_build_object('generationKey', $11::text) end, $12::bigint, $13)`,
    [
      tenant,
      unit.module,
      unit.resourceType,
      unit.writer,
      unit.projection,
      unit.slice,
      input.active,
      input.latestVersion,
      input.activeRevision,
      input.invalidation,
      input.staged,
      input.rebuildVersion,
      digest,
    ],
  );

/** Inserts one scope of the previous layout and answers its id. */
const previousScope = (admin: PgClient.PgClient, unit: Unit, generation: string) =>
  admin
    .unsafe<{ scopeId: string }>(
      `insert into core.search_structured_scopes
         (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key,
          generation_key, profile_fingerprint, profile_json)
       values ($1, $2, $3, $4, $5, $6, $7, $8, '{}'::jsonb)
       returning scope_id::text as "scopeId"`,
      [tenant, unit.module, unit.resourceType, unit.writer, unit.projection, unit.slice, generation, profile],
    )
    .pipe(Effect.map(([row]) => row?.scopeId ?? ''));

/** Inserts one index row and answers its id; `scopeId` null for an unstructured generation. */
const indexRow = (
  admin: PgClient.PgClient,
  unit: Unit,
  generation: string,
  resourceId: string,
  scopeId: string | null,
) =>
  admin
    .unsafe<{ id: string }>(
      `insert into core.search_index_entries (tenant_id, source_module_key, source_resource_type, source_resource_id,
         writer_module_key, projection_key, slice_key, generation_key, structured_scope_id, title, body_text)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, 'Title', '')
       returning search_index_entry_id::text as id`,
      [
        tenant,
        unit.module,
        unit.resourceType,
        resourceId,
        unit.writer,
        unit.projection,
        unit.slice,
        generation,
        scopeId,
      ],
    )
    .pipe(Effect.map(([row]) => row?.id ?? ''));

/** One structured entry of the previous layout with a member, a code, a dictionary key and a typo term. */
const previousEntry = Effect.fn('SearchFoundationUpgradeTest.previousEntry')(function* previousEntry(
  admin: PgClient.PgClient,
  scopeId: string,
  entryId: string,
  resourceId: string,
) {
  yield* admin.unsafe(
    `insert into core.search_structured_entries (entry_id, tenant_id, scope_id, resource_id, title_sort, title_key,
       lex_short, lex_full, role_spans, has_member_text, product_value_ids, product_metrics, typo_term_ids,
       structured_fingerprint)
     values ($1::uuid, $2, $3::bigint, $4, 'Title', 'title', 'title'::tsvector, 'title'::tsvector, '{}', true, '{1}',
       '{}', '{1}', 'previous')`,
    [entryId, tenant, scopeId, resourceId],
  );
  yield* admin.unsafe(
    `insert into core.search_structured_members (entry_id, ordinal, tenant_id, scope_id, member_key, lexemes,
       role_spans, value_ids, num_ids, num_values, metrics)
     values ($1::uuid, 0, $2, $3::bigint, 'member', 'member'::tsvector, '{}', '{1}', '{}', '{}', '{}')`,
    [entryId, tenant, scopeId],
  );
  yield* admin.unsafe(
    `insert into core.search_structured_codes (entry_id, tenant_id, scope_id, code_kind, code_value, state,
       member_ordinal, target)
     values ($1::uuid, $2, $3::bigint, 'sku', 'SKU-1', 'current', 0, 'member')`,
    [entryId, tenant, scopeId],
  );
  yield* admin.unsafe(
    `insert into core.search_structured_keys (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key,
       member_level)
     values ($1, $2::bigint, 1, 2, 'colour', 'red', '', true)
     on conflict do nothing`,
    [tenant, scopeId],
  );
  yield* admin.unsafe(
    `insert into core.search_structured_typo_terms (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys)
     values ($1, $2::bigint, 1, 'titles', 1, '{1,2,3}')
     on conflict do nothing`,
    [tenant, scopeId],
  );
});

/** A structured generation of the previous layout holding one entry of `resourceId`. */
const previousGeneration = Effect.fn('SearchFoundationUpgradeTest.previousGeneration')(function* previousGeneration(
  admin: PgClient.PgClient,
  unit: Unit,
  generation: string,
  resourceId: string,
) {
  const scopeId = yield* previousScope(admin, unit, generation);
  yield* previousEntry(admin, scopeId, yield* indexRow(admin, unit, generation, resourceId, scopeId), resourceId);
});

interface RebuildRow {
  readonly activeGeneration: string;
  readonly activeRevision: string;
  readonly coverageVerified: boolean;
  readonly covered: string;
  readonly invalidation: string;
  readonly latestVersion: string;
  readonly rebuildVersion: string;
  readonly resourceType: string;
  readonly stagedGeneration: string | null;
}

const rebuildRows = (admin: PgClient.PgClient) =>
  admin.unsafe<RebuildRow>(
    `select source_resource_type as "resourceType", active_generation_key as "activeGeneration",
            coverage_verified as "coverageVerified", staging_json ->> 'generationKey' as "stagedGeneration",
            rebuild_version::text as "rebuildVersion", latest_projection_version::text as "latestVersion",
            active_revision::text as "activeRevision", invalidation_revision::text as invalidation,
            covered_invalidation_revision::text as covered
       from core.search_projection_rebuilds where tenant_id = $1 order by source_resource_type collate "C"`,
    [tenant],
  );

const indexRows = (admin: PgClient.PgClient) =>
  admin.unsafe<{ generation: string; resourceId: string; resourceType: string }>(
    `select source_resource_type as "resourceType", generation_key as generation, source_resource_id as "resourceId"
       from core.search_index_entries where tenant_id = $1
      order by source_resource_type collate "C", generation_key collate "C", source_resource_id collate "C"`,
    [tenant],
  );

/* The production stores of the products unit, as the shared runtime of the upgraded database ------- */

const identityInput = {
  analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
  analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
  dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
  dictionaryVersion: CS_LEXICON_DATA_V1.dataVersion,
};
const structuredProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [{ key: 'title', typo: true, weightClass: 'A' }],
});
const productsTopic = 'test.catalog.changed.v1';
const productsWorker = 'test.discovery.project-products';

const productionStores = Effect.fn('SearchFoundationUpgradeTest.productionStores')(function* productionStores(
  runtimeUrl: string,
) {
  const runtime = yield* makeTestPgClient(runtimeUrl);
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)({
    actualLanguage: 'cs',
    consumer: 'commerce-search',
    storefrontId: 'store-one',
    tenantId: tenant,
  });
  const registration: CoreSearchProjectionRegistration = {
    projectionKey: products.projection,
    sources: [{ moduleId: products.module, resourceType: products.resourceType }],
    structured: { lexicalScope: () => lexicalScope, profile: () => structuredProfile },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: products.module, topic: productsTopic, workerKey: productsWorker }],
    writerModuleKey: products.writer,
  };
  const morphology = yield* Layer.build(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]));
  const stores = Layer.merge(
    makeCoreSearchProjectionStoreLive([registration]),
    makeCoreSearchStructuredStoreLive([registration]),
  );
  const services = yield* Layer.build(
    stores.pipe(
      Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, { executor }), Layer.succeedContext(morphology))),
    ),
  );
  const unit = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema)({
    moduleId: products.module,
    projection: { projectionKey: products.projection, sliceKey: products.slice, writerModuleKey: products.writer },
    resourceType: products.resourceType,
    tenantId: tenant,
  });
  const context = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision,
    consumerModuleKey: products.writer,
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: products.module,
    tenantId: tenant,
    tenantSequenceNo: 1n,
    topic: productsTopic,
    workerKey: productsWorker,
  });
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '40000000-0000-4000-8000-000000000009',
      authContextRef: 'better-auth-session:search-foundation-upgrade-test',
      authMethod: 'session',
      principalId: '40000000-0000-4000-8000-000000000008',
      tenantId: tenant,
    })),
    correlationId: 'search-foundation-upgrade-test',
  };
  return {
    context,
    projectionStore: Context.get(services, CoreSearchProjectionStore),
    scope,
    structuredStore: Context.get(services, CoreSearchStructuredStore),
    unit,
  };
});

/** The tag an effect failed with; a success fails the test. */
const failure = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map(({ _tag }) => _tag));

const storageLayer = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);

it.layer(storageLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the search foundation storage upgrade',
  (suite) => {
    suite.effect(
      'takes every structured generation of the previous layout out of service and keeps every floor and unrelated row',
      () =>
        Effect.scoped(
          Effect.gen(function* upgrade() {
            const { admin, runtimeUrl, upgrade: applyUpgrade } = yield* predecessorDatabase;
            yield* admin.unsafe(
              `insert into core.tenants (tenant_id, slug, name, status, default_locale)
               values ($1, 'foundation-upgrade', 'Upgrade', 'active', 'cs')`,
              [tenant],
            );
            // Products: a structured active generation and a structured stage. Categories: a generic
            // active generation with a structured stage. Collections: a structured active generation
            // with a generic stage. Brands: generic active and staged generations and a retired
            // structured one. Pages: no structured generation.
            const floors = { activeRevision: 2, invalidation: 4, latestVersion: 12, rebuildVersion: 3 };
            yield* rebuildRow(admin, products, {
              active: productsLive,
              activeRevision: 3,
              invalidation: 5,
              latestVersion: 42,
              rebuildVersion: 7,
              staged: productsNext,
            });
            yield* rebuildRow(admin, categories, { ...floors, active: GENERIC_ACTIVE, staged: 'categories-next' });
            yield* rebuildRow(admin, collections, {
              ...floors,
              active: 'collections-live',
              staged: 'collections-next',
            });
            yield* rebuildRow(admin, brands, { ...floors, active: GENERIC_ACTIVE, staged: 'brands-next' });
            yield* rebuildRow(admin, pages, { ...floors, active: GENERIC_ACTIVE, staged: 'pages-next' });
            yield* admin.unsafe(
              `insert into core.search_projection_invalidations (tenant_id, source_module_key, source_resource_type,
                 writer_module_key, projection_key, slice_key, change_key, revision)
               values ($1, $2, $3, $4, $5, $6, 'change-5', 5)`,
              [tenant, products.module, products.resourceType, products.writer, products.projection, products.slice],
            );
            yield* previousGeneration(admin, products, productsLive, 'p-1');
            yield* previousGeneration(admin, products, productsNext, 'p-1');
            yield* indexRow(admin, categories, GENERIC_ACTIVE, 'c-1', null);
            yield* previousGeneration(admin, categories, 'categories-next', 'c-1');
            yield* previousGeneration(admin, collections, 'collections-live', 'k-1');
            yield* indexRow(admin, collections, 'collections-next', 'k-1', null);
            yield* previousGeneration(admin, brands, 'brands-old', 'b-1');
            yield* indexRow(admin, brands, GENERIC_ACTIVE, 'b-1', null);
            yield* indexRow(admin, brands, 'brands-next', 'b-1', null);
            yield* indexRow(admin, pages, GENERIC_ACTIVE, 'g-1', null);
            yield* indexRow(admin, pages, 'pages-next', 'g-1', null);
            const before = yield* rebuildRows(admin);
            const untouched = (resourceType: string) => before.filter((row) => row.resourceType === resourceType);

            yield* applyUpgrade;

            const structuredRows = yield* admin.unsafe<{ rows: number }>(
              `select ((select count(*) from core.search_structured_scopes)
                       + (select count(*) from core.search_structured_entries)
                       + (select count(*) from core.search_structured_members)
                       + (select count(*) from core.search_structured_codes)
                       + (select count(*) from core.search_structured_keys)
                       + (select count(*) from core.search_structured_typo_terms))::integer as rows`,
            );
            expect(structuredRows).toEqual([{ rows: 0 }]);
            // Only the index rows of structured generations are gone.
            expect(yield* indexRows(admin)).toEqual([
              { generation: 'brands-next', resourceId: 'b-1', resourceType: brands.resourceType },
              { generation: GENERIC_ACTIVE, resourceId: 'b-1', resourceType: brands.resourceType },
              { generation: GENERIC_ACTIVE, resourceId: 'c-1', resourceType: categories.resourceType },
              { generation: 'collections-next', resourceId: 'k-1', resourceType: collections.resourceType },
              { generation: GENERIC_ACTIVE, resourceId: 'g-1', resourceType: pages.resourceType },
              { generation: 'pages-next', resourceId: 'g-1', resourceType: pages.resourceType },
            ]);
            // Brands and pages: untouched, the generic stage of brands included. Categories: the
            // generic active generation stays verified; only the structured stage is discarded.
            // Collections: the read fence closes and the generic stage is kept. Products: out of
            // service and its structured stage discarded. Every floor is kept.
            const [categoriesBefore] = untouched(categories.resourceType);
            const [collectionsBefore] = untouched(collections.resourceType);
            const [productsBefore] = untouched(products.resourceType);
            const generic = { ...categoriesBefore, stagedGeneration: null };
            const fenced = { ...collectionsBefore, coverageVerified: false };
            expect(yield* rebuildRows(admin)).toEqual([
              ...untouched(brands.resourceType),
              generic,
              fenced,
              ...untouched(pages.resourceType),
              { ...productsBefore, coverageVerified: false, stagedGeneration: null },
            ]);
            expect(fenced.stagedGeneration).toBe('collections-next');
            expect(untouched(brands.resourceType)[0]).toEqual(
              expect.objectContaining({ coverageVerified: true, stagedGeneration: 'brands-next' }),
            );
            expect(productsBefore).toEqual(
              expect.objectContaining({
                activeGeneration: productsLive,
                activeRevision: '3',
                covered: '5',
                invalidation: '5',
                latestVersion: '42',
                rebuildVersion: '7',
              }),
            );
            expect(
              yield* admin.unsafe<{ changeKey: string; revision: string }>(
                `select change_key as "changeKey", revision::text as revision
                   from core.search_projection_invalidations where tenant_id = $1`,
                [tenant],
              ),
            ).toEqual([{ changeKey: 'change-5', revision: '5' }]);
            expect(
              yield* admin.unsafe<{ forced: boolean; name: string }>(
                `select c.relname as name, c.relforcerowsecurity as forced
                   from pg_catalog.pg_class as c join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
                  where n.nspname = 'core'
                    and c.relname in ('search_index_entries', 'search_projection_rebuilds', 'search_structured_scopes')
                  order by c.relname`,
              ),
            ).toEqual([
              { forced: true, name: 'search_index_entries' },
              { forced: true, name: 'search_projection_rebuilds' },
              { forced: true, name: 'search_structured_scopes' },
            ]);

            // The production stores as the shared runtime under an active Application Composition.
            yield* Effect.forEach(SHARED_RUNTIME_CORE_GRANTS, (statement) => admin.unsafe(statement), {
              discard: true,
            });
            yield* admin.unsafe(
              `insert into core.application_composition_authority
                 (authority_key, revision, phase, valid_until, subscriptions_json)
               values ('active', $1, 'active', clock_timestamp() + interval '1 hour', '[]'::jsonb)`,
              [compositionRevision],
            );
            const { context, projectionStore, scope, structuredStore, unit } = yield* productionStores(runtimeUrl);
            const request: CoreSearchStructuredPageRequestInput = {
              binding: 'configuration-1',
              counts: [],
              filters: [],
              include: { matchedMembers: 5, total: true },
              order: { kind: 'name' },
              pageSize: 20,
              profileFingerprint: coreSearchStructuredProfileFingerprint(structuredProfile),
              unit,
            };
            const fence = { expectedActiveRevision: '3', expectedInvalidationRevision: '5' };
            const coverage = { basis: 'owner-current' };

            // The old generation is not served and cannot be released: its checkpoint is refused and
            // the read fence stays closed.
            expect(yield* failure(structuredStore.queryPage(request, scope))).toBe(UNAVAILABLE);
            yield* Effect.flip(projectionStore.checkpoint({ ...unit, ...fence, coverage }, context));
            expect((yield* rebuildRows(admin)).at(-1)).toEqual(
              expect.objectContaining({ activeGeneration: productsLive, coverageVerified: false }),
            );
            expect(yield* failure(structuredStore.queryPage(request, scope))).toBe(UNAVAILABLE);

            // The normal sealed rebuild above every kept floor produces a verified generation that
            // serves the owner's entry.
            const rebuildVersion = '43';
            yield* projectionStore.rebuildGeneration(
              { ...unit, ...fence, generationKey: productsRebuilt, kind: 'begin', rebuildVersion },
              context,
            );
            const staged = yield* projectionStore.rebuildGeneration(
              {
                ...unit,
                documents: [
                  {
                    archived: false,
                    facets: [],
                    metadata: [],
                    projectionVersion: rebuildVersion,
                    ref: {
                      moduleId: products.module,
                      resourceId: 'p-1',
                      resourceType: products.resourceType,
                      tenantId: tenant,
                    },
                    searchableText: [],
                    sourceRevision: 'rev-1',
                    structured: {
                      codes: [],
                      facets: [],
                      fields: [{ role: 'title', text: 'Phone' }],
                      members: [],
                      metrics: [],
                    },
                    title: 'Phone',
                  },
                ],
                generationKey: productsRebuilt,
                kind: 'stage',
                page: 0,
              },
              context,
            );
            yield* projectionStore.rebuildGeneration(
              {
                ...unit,
                ...fence,
                coverage,
                expectedDigest: staged.digest,
                expectedDocumentCount: staged.documentCount,
                generationKey: productsRebuilt,
                kind: 'activate',
              },
              context,
            );
            expect((yield* rebuildRows(admin)).at(-1)).toEqual(
              expect.objectContaining({ activeGeneration: productsRebuilt, coverageVerified: true }),
            );
            const page = yield* structuredStore.queryPage(request, scope);
            expect(page.hits.map(({ document }) => document.ref.resourceId)).toEqual(['p-1']);
          }),
        ),
    );
  },
);
