import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Context, Effect, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { findPostgresFailure } from '../../src/database/postgres-failure.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { coreSearchDocumentOccurrences, segmentCoreSearchFacetValues } from '../../src/search/foundation/contracts.ts';
import type { CoreSearchStructuredDocument } from '../../src/search/structured/contracts.ts';
import { normalizeLexicalText } from '../../src/search/lexical/text.ts';
import { typoIndexKeys, typoQueryKeys } from '../../src/search/structured/typo.ts';
import { registerTestGatewayScopeGrant } from '../../src/testing/gateway-scope-grant.ts';
import { makeTestDatabaseFromClient, makeTestPgClient, makeTestPgSession } from '../support/database.ts';

/*
 * The storage of the Core structured search foundation (E1): the whole Core migration chain applied
 * to an empty PostgreSQL database of this run's own, the four runtime logins as they exist in a real
 * database (no superuser, no row-security bypass), the shared runtime with exactly the bootstrap
 * table grants in `core`, and the staff routines executable as the migration grants them. Every
 * staff write goes through `core.search_structured_staff_write` as a runtime role, inside its own
 * transaction, the way an owner calls it inside its business transaction.
 */
const databasePrefix = 'ontos_test_search_foundation_';
const PRIVILEGE = '42501';
const INVALID = '22023';
const STATE = '55000';
const FOREIGN_KEY = '23503';
const CHECK = '23514';
/** A staff write or epoch command for a unit Core has not provisioned. */
const NOT_PROVISIONED = 'P7S01';

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const tenantA = uid(1);
const tenantB = uid(2);
const entityA = uid(11);
const entityB = uid(12);
const entityOfTenantB = uid(13);
const principalA = uid(21);
const fingerprintHex = 'a'.repeat(64);
/** The registration fingerprint every fixture unit is provisioned under unless a case names another. */
const registrationHex = 'c'.repeat(64);
/**
 * Fixture epochs are written directly (1, 2, 5, 6); the epoch sequence starts above them, as it
 * would after those epochs had been allocated.
 */
const FIRST_ALLOCATED_EPOCH = 1000;

const PARTY_MODULE = 'party.registry';
const ASSORTMENT_MODULE = 'commerce.assortment';
const SHARED_MODULE = 'catalog';

interface UnitRef {
  readonly module: string;
  readonly resourceType: string;
  readonly writer: string;
}
const partyUnit: UnitRef = { module: PARTY_MODULE, resourceType: 'party.registry.party', writer: PARTY_MODULE };
const assortmentUnit: UnitRef = {
  module: ASSORTMENT_MODULE,
  resourceType: 'commerce.assortment.set',
  writer: ASSORTMENT_MODULE,
};
const sharedUnit: UnitRef = { module: SHARED_MODULE, resourceType: 'catalog.product', writer: SHARED_MODULE };

/** One unit of one scope of one tenant under the registration its writer was deployed with: what a routine call names. */
interface Target {
  readonly registration: string;
  readonly scopeId: string;
  readonly tenantId: string;
  readonly unit: UnitRef;
}

const ROW_SECURITY_TABLES = [
  'search_structured_codes',
  'search_structured_entries',
  'search_structured_keyed_set_segments',
  'search_structured_keyed_sets',
  'search_structured_keys',
  'search_structured_member_postings',
  'search_structured_members',
  'search_structured_occurrences',
  'search_structured_scopes',
  'search_structured_staff_versions',
  'search_structured_text_segments',
  'search_structured_typo_terms',
  'search_structured_units',
  'search_structured_value_segments',
  'search_structured_value_summaries',
] as const;
const FORCED_TABLES: ReadonlySet<string> = new Set(['search_structured_member_postings', 'search_structured_scopes']);
const RUNTIME_LOGINS = [
  'assortment_runtime',
  'assortment_worker',
  'ontos_runtime',
  'party_registry_runtime',
  'party_registry_worker',
];
/**
 * The logins that execute the staff routines (`STRUCTURED_SEARCH_STAFF_ROUTINES` of the identity
 * manifest): the shared runtime, the Party and Assortment request logins and the Party and Assortment
 * workers, which run their units' first builds.
 */
const STAFF_WRITER_LOGINS: ReadonlySet<string> = new Set([
  'assortment_runtime',
  'assortment_worker',
  'ontos_runtime',
  'party_registry_runtime',
  'party_registry_worker',
]);
const STAFF_ROUTINES = [
  'core.search_structured_staff_scope(uuid, text, text, text)',
  'core.search_structured_staff_change_epoch(uuid, bigint, text, text, text, text, text, bigint, bigint)',
  'core.search_structured_staff_keys(uuid, bigint, text, text, text, text, jsonb)',
  'core.search_structured_staff_prepare(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid)',
  'core.search_structured_staff_write(uuid, bigint, text, text, text, text, bigint, text, bigint, uuid, jsonb)',
  'core.search_structured_staff_alias(uuid, bigint, text, text, text, text, text[], text[], text, text, boolean)',
] as const;
/** The routines only the staff routines call, as the table owner. */
const INTERNAL_STAFF_ROUTINES = [
  'core.search_structured_staff_admit(uuid, text)',
  'core.search_structured_staff_judge(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid)',
  'core.search_structured_typo_index_keys(bigint, text)',
] as const;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

/** The SQLSTATE an effect failed with; a success fails the test. */
const sqlState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(Effect.map((failure) => Option.getOrUndefined(findPostgresFailure(failure))?.code));
const sqlConstraint = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((failure) => {
      const found = Option.getOrUndefined(findPostgresFailure(failure));
      return { code: found?.code, constraint: found?.constraint };
    }),
  );

interface StaffStorageService {
  readonly admin: PgClient.PgClient;
  readonly assortment: PgClient.PgClient;
  readonly assortmentWorker: PgClient.PgClient;
  readonly party: PgClient.PgClient;
  readonly runtime: PgClient.PgClient;
  readonly runtimeUrl: string;
  readonly worker: PgClient.PgClient;
}
class StaffStorage extends Context.Service<StaffStorage, StaffStorageService>()(
  '@app/core-runtime/tests/integration/search-foundation-storage.test/StaffStorage',
) {}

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

/** A database of this run's own with the whole Core chain applied, its logins granted and its tenants seeded. */
const makeStaffStorage = Effect.gen(function* staffStorage() {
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
      if not exists (select 1 from pg_roles where rolname = 'party_registry_worker') then
        create role party_registry_worker login nosuperuser nobypassrls;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'assortment_runtime') then
        create role assortment_runtime login nosuperuser nobypassrls;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'assortment_worker') then
        create role assortment_worker login nosuperuser nobypassrls;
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
      // A dedicated login reaches the staff routines through its schema usage; EXECUTE is the migration's.
      'grant usage on schema core to party_registry_runtime, party_registry_worker, assortment_runtime, assortment_worker',
      // Only the Party Registry request login is enrolled; the Assortment request login is not.
      `insert into trust.gateway_audience_roles (audience, role_name)
         values ('party-registry', 'party_registry_runtime')
         on conflict do nothing`,
      'grant usage on schema trust to party_registry_runtime',
      'grant execute on function trust.establish_gateway_scope(text) to party_registry_runtime',
      `insert into core.tenants (tenant_id, slug, name, status, default_locale) values
         ('${tenantA}', 'foundation-a', 'Tenant A', 'active', 'cs'),
         ('${tenantB}', 'foundation-b', 'Tenant B', 'active', 'cs')`,
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values
         ('${entityA}', '${tenantA}', 'A s.r.o.', 'CZ', '10000001', 'active'),
         ('${entityB}', '${tenantA}', 'B s.r.o.', 'CZ', '10000002', 'active'),
         ('${entityOfTenantB}', '${tenantB}', 'C s.r.o.', 'CZ', '10000003', 'active')`,
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${principalA}', '${tenantA}', 'human', 'Operator', 'active')`,
      `select setval('core.search_structured_staff_epoch_seq', ${FIRST_ALLOCATED_EPOCH}, false)`,
    ],
    (statement) => admin.unsafe(statement),
    { concurrency: 1, discard: true },
  );
  const runtimeUrl = replacedDatabase(identities.runtime.shared_runtime.connectionString, database);
  return {
    admin,
    assortment: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.assortment_request.connectionString, database),
    ),
    assortmentWorker: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.assortment_worker.connectionString, database),
    ),
    party: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.party_registry_request.connectionString, database),
    ),
    runtime: yield* makeTestPgClient(runtimeUrl),
    runtimeUrl,
    worker: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.party_registry_worker.connectionString, database),
    ),
  } satisfies StaffStorageService;
});

/* Fixtures ------------------------------------------------------------------------------------- */

/** A fresh scope of its own generation (a random one unless named), so every case starts from empty rows. */
const createScope = Effect.fn('SearchFoundationStorageTest.createScope')(function* createScope(
  tenantId: string,
  corpusKind: 'public' | 'staff',
  generationKey?: string,
) {
  const { admin } = yield* StaffStorage;
  const crypto = yield* SecureRandom.SecureRandom;
  const generation = generationKey ?? (yield* crypto.uuidV4());
  const [row] = yield* admin.unsafe<{ scopeId: string }>(
    `insert into core.search_structured_scopes
       (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key,
        generation_key, profile_fingerprint, profile_json, corpus_kind)
     values ($1, $2, $3, $4, $5, 'default', $6, $7, '{}'::jsonb, $8)
     returning scope_id::text as "scopeId"`,
    [tenantId, SHARED_MODULE, 'catalog.product', SHARED_MODULE, corpusKind, generation, fingerprintHex, corpusKind],
  );
  return row?.scopeId ?? '';
});

/**
 * Registers a unit with the given epochs, company scope (`required` unless named) and registration,
 * in the generation and profile of its scope, as Core's provisioning and earlier rebuilds left it.
 */
const registerUnit = Effect.fn('SearchFoundationStorageTest.registerUnit')(function* registerUnit(
  tenantId: string,
  scopeId: string,
  unit: UnitRef,
  servingEpoch: string,
  buildingEpoch: string | null,
  legalEntityScope: 'forbidden' | 'optional' | 'required' = 'required',
  registration = registrationHex,
) {
  const { admin } = yield* StaffStorage;
  yield* admin.unsafe(
    `insert into core.search_structured_units
       (tenant_id, scope_id, source_module_key, source_resource_type, writer_module_key, serving_epoch, building_epoch,
        profile_fingerprint, generation_key, registration_fingerprint, legal_entity_scope)
     select $1, s.scope_id, $3, $4, $5, $6::bigint, $7::bigint, s.profile_fingerprint, s.generation_key, $8, $9
       from core.search_structured_scopes as s where s.scope_id = $2::bigint`,
    [
      tenantId,
      scopeId,
      unit.module,
      unit.resourceType,
      unit.writer,
      servingEpoch,
      buildingEpoch,
      registration,
      legalEntityScope,
    ],
  );
  return { registration, scopeId, tenantId, unit } satisfies Target;
});

const staffTarget = (tenantId: string, unit: UnitRef, servingEpoch: string, buildingEpoch: string | null) =>
  Effect.gen(function* staffTargetEffect() {
    const scopeId = yield* createScope(tenantId, 'staff');
    return yield* registerUnit(tenantId, scopeId, unit, servingEpoch, buildingEpoch);
  });

interface MemberRow {
  readonly lexemes: null;
  readonly member_key: string;
  readonly metrics: readonly string[];
  readonly num_ids: readonly number[];
  readonly num_values: readonly string[];
  readonly ordinal: number;
  readonly role_spans: readonly number[];
  readonly segmented: boolean;
  readonly value_ids: readonly number[];
  readonly values_segmented: boolean;
}
const memberOf = (ordinal: number, valueIds: readonly number[] = []): MemberRow => ({
  lexemes: null,
  member_key: `member-${ordinal}`,
  metrics: [],
  num_ids: [],
  num_values: [],
  ordinal,
  role_spans: [],
  segmented: false,
  value_ids: valueIds,
  values_segmented: false,
});

interface ValueSegmentRow {
  readonly facet_key: string;
  readonly first_slot: number;
  readonly key_ids: readonly number[];
  readonly member_ordinal: number;
  readonly num_values: readonly string[] | null;
  readonly value_kind: number;
  readonly value_level: number;
}

interface SummaryRow {
  readonly key: string;
  readonly kind: 'metric' | 'number' | 'terms';
  readonly metric: string | null;
  readonly state: 'uniform' | 'varying';
  readonly value_count: number;
}

interface KeyedSetRow {
  readonly basis: string;
  readonly key: string;
  readonly value_count: number;
}

interface KeyedSetSegmentRow {
  readonly first_slot: number;
  readonly key: string;
  readonly values: readonly string[];
}

interface OccurrenceRow {
  readonly code_ordinal: null;
  readonly display_granted: boolean;
  readonly fact: string;
  readonly fact_revision: string;
  readonly field_level: string;
  readonly field_role: string;
  readonly field_slot: number;
  readonly locale: string | null;
  readonly locus: string | null;
  readonly match_granted: boolean;
  readonly member_from: number;
  readonly member_to: number;
  readonly ordinal: number;
  readonly position_from: number;
  readonly position_to: number;
  readonly target_kind: 'field';
}

/** The field occurrences the F0 builder states for `document` under a one-role profile, as the write routine takes them. */
const occurrenceRows = (document: CoreSearchStructuredDocument): readonly OccurrenceRow[] =>
  coreSearchDocumentOccurrences(document, { roles: [{ key: 'title', typo: true, weightClass: 'A' }] }).flatMap(
    (occurrence, ordinal) =>
      occurrence.target.kind === 'field'
        ? [
            {
              code_ordinal: null,
              display_granted: occurrence.grants.display,
              fact: occurrence.fact,
              fact_revision: occurrence.revision,
              field_level: occurrence.target.level,
              field_role: occurrence.target.role,
              field_slot: occurrence.target.value,
              locale: occurrence.locale ?? null,
              locus: occurrence.locus ?? null,
              match_granted: occurrence.grants.match,
              member_from: occurrence.members.from,
              member_to: occurrence.members.to,
              ordinal,
              position_from: occurrence.target.from,
              position_to: occurrence.target.to,
              target_kind: 'field',
            },
          ]
        : [],
  );

interface EntryInput {
  readonly fingerprint: string;
  readonly keyedSets?: readonly KeyedSetRow[];
  readonly keyedSetSegments?: readonly KeyedSetSegmentRow[];
  readonly legalEntityId: string;
  readonly members?: readonly MemberRow[];
  readonly occurrences?: readonly OccurrenceRow[];
  readonly productNumIds?: readonly number[];
  readonly productNumValues?: readonly string[];
  readonly productValueIds?: readonly number[];
  readonly sourceRevision?: string;
  readonly summaries?: readonly SummaryRow[];
  readonly titleKey?: string;
  readonly typoTerms?: readonly string[];
  readonly valueSegments?: readonly ValueSegmentRow[];
  readonly valuesSegmented?: boolean;
}

/** The built entry an owner hands to the write routine (`p_entry`). */
const entryOf = (input: EntryInput) => {
  const members = input.members ?? [memberOf(0)];
  return {
    amount: null,
    assigned: null,
    codes: [],
    entrusted: null,
    has_member_text: false,
    keyed_set_segments: input.keyedSetSegments ?? [],
    keyed_sets: input.keyedSets ?? [],
    legal_entity_id: input.legalEntityId,
    lex_full: "'staff':1",
    lex_short: "'staff':1",
    member_count: members.length,
    members,
    occurrences: input.occurrences ?? [
      {
        code_ordinal: null,
        display_granted: true,
        fact: 'party.name',
        fact_revision: 'f-1',
        field_level: 'product',
        field_role: 'title',
        field_slot: 0,
        locale: null,
        locus: null,
        match_granted: true,
        member_from: 0,
        member_to: members.length - 1,
        ordinal: 0,
        position_from: 0,
        position_to: 0,
        target_kind: 'field',
      },
    ],
    product_metrics: [],
    product_num_ids: input.productNumIds ?? [],
    product_num_values: input.productNumValues ?? [],
    product_value_ids: input.productValueIds ?? [],
    record_key: 'record-1',
    role_spans: [],
    segmented: false,
    segments: [],
    source_revision: input.sourceRevision ?? null,
    structured_fingerprint: input.fingerprint,
    summaries: input.summaries ?? [],
    team_ids: [],
    title_key: input.titleKey ?? 'staff',
    title_sort: input.titleKey ?? 'Staff',
    typo_terms: (input.typoTerms ?? []).map((term) => ({ term })),
    value_segments: input.valueSegments ?? [],
    values_segmented: input.valuesSegmented ?? false,
  };
};

interface WriteInput {
  /** The built entry of an upsert; its `legal_entity_id` is the write's owner unless `legalEntityId` names one. */
  readonly entry?: ReturnType<typeof entryOf>;
  /** The owner a tombstone names, or an upsert's owner instead of its entry's; the tenant (null) when absent. */
  readonly legalEntityId?: string | null;
  readonly rebuildEpoch?: string;
  readonly resourceId: string;
  readonly version: string;
}
interface WriteResult {
  readonly applied: boolean;
  readonly revision: string | null;
}

/** One call of the write routine on `client`, inside whatever transaction the caller opened. */
const writeStaff = Effect.fn('SearchFoundationStorageTest.writeStaff')(function* writeStaff(
  client: PgClient.PgClient,
  target: Target,
  input: WriteInput,
) {
  const owner = input.entry?.legal_entity_id ?? null;
  const [row] = yield* client.unsafe<WriteResult>(
    `select applied, revision::text as revision
       from core.search_structured_staff_write($1::uuid, $2::bigint, $3, $4, $5, $6, $7::bigint, $8, $9::bigint,
         $10::uuid, $11::jsonb)`,
    [
      target.tenantId,
      target.scopeId,
      target.unit.module,
      target.unit.resourceType,
      target.unit.writer,
      target.registration,
      input.rebuildEpoch ?? null,
      input.resourceId,
      input.version,
      input.legalEntityId === undefined ? owner : input.legalEntityId,
      input.entry === undefined ? null : yield* encodeJson(input.entry),
    ],
  );
  return row;
});

/** One call of the write routine with a raw `p_entry` document, to prove what the routine refuses. */
const writeRawStaff = (client: PgClient.PgClient, target: Target, resourceId: string, document: string | null) =>
  client.unsafe<WriteResult>(
    `select applied, revision::text as revision
       from core.search_structured_staff_write($1::uuid, $2::bigint, $3, $4, $5, $6, null, $7, 1, $8::uuid, $9::jsonb)`,
    [
      target.tenantId,
      target.scopeId,
      target.unit.module,
      target.unit.resourceType,
      target.unit.writer,
      target.registration,
      resourceId,
      entityA,
      document,
    ],
  );

interface PrepareInput {
  /** The logical fingerprint of an upsert; absent for a tombstone. */
  readonly fingerprint?: string;
  /** The owner of the resource, for an upsert and a tombstone alike; absent for the tenant. */
  readonly legalEntityId?: string;
  /** The writer's expected index profile; the scope's own when absent. */
  readonly profile?: string | null;
  readonly rebuildEpoch?: string;
  readonly resourceId: string;
  readonly version: string;
}

/** One call of the preparation routine on `client`, inside whatever transaction the caller opened. */
const prepareStaff = (client: PgClient.PgClient, target: Target, input: PrepareInput) =>
  client
    .unsafe<{ takesWrite: boolean }>(
      `select takes_write as "takesWrite"
         from core.search_structured_staff_prepare($1::uuid, $2::bigint, $3, $4, $5, $6, $7, $8::bigint, $9, $10::bigint,
           $11, $12::uuid)`,
      [
        target.tenantId,
        target.scopeId,
        target.unit.module,
        target.unit.resourceType,
        target.unit.writer,
        target.registration,
        input.profile === undefined ? fingerprintHex : input.profile,
        input.rebuildEpoch ?? null,
        input.resourceId,
        input.version,
        input.fingerprint ?? null,
        input.legalEntityId ?? null,
      ],
    )
    .pipe(Effect.map(([row]) => row?.takesWrite));

interface EpochState {
  readonly buildingEpoch: string | null;
  readonly servingEpoch: string;
}
const changeEpoch = (
  client: PgClient.PgClient,
  target: Target,
  command: 'begin' | 'flip',
  epoch: string | null = null,
  expectedEpoch: string | null = null,
) =>
  client
    .unsafe<EpochState>(
      `select serving_epoch::text as "servingEpoch", building_epoch::text as "buildingEpoch"
         from core.search_structured_staff_change_epoch($1::uuid, $2::bigint, $3, $4, $5, $6, $7, $8::bigint,
           $9::bigint)`,
      [
        target.tenantId,
        target.scopeId,
        target.unit.module,
        target.unit.resourceType,
        target.unit.writer,
        target.registration,
        command,
        epoch,
        expectedEpoch,
      ],
    )
    .pipe(Effect.map(([state]) => state));

interface KeyInput {
  readonly facet_key: string;
  readonly kind: number;
  readonly unit_key: string;
  readonly value_key: string;
}
const termKey = (facet: string, value: string): KeyInput => ({
  facet_key: facet,
  kind: 2,
  unit_key: '',
  value_key: value,
});
const staffKeys = Effect.fn('SearchFoundationStorageTest.staffKeys')(function* staffKeys(
  client: PgClient.PgClient,
  target: Target,
  keys: readonly KeyInput[],
) {
  const rows = yield* client.unsafe<{ keyId: number }>(
    `select key_id as "keyId"
       from core.search_structured_staff_keys($1::uuid, $2::bigint, $3, $4, $5, $6, $7::jsonb)
      order by key_ordinal`,
    [
      target.tenantId,
      target.scopeId,
      target.unit.module,
      target.unit.resourceType,
      target.unit.writer,
      target.registration,
      yield* encodeJson(keys),
    ],
  );
  return rows.map(({ keyId }) => keyId);
});

/* Sessions ------------------------------------------------------------------------------------- */

/** A transaction of a session identity in one tenant (and, when given, one legal entity). */
const inSession =
  (client: PgClient.PgClient, tenantId: string, legalEntityId = '') =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* sessionTransaction() {
      yield* client.unsafe(
        "select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', $2, true)",
        [tenantId, legalEntityId],
      );
      return yield* body;
    }).pipe(client.withTransaction);

/** A transaction of the Party Registry request login under an established gateway scope. */
const inGatewayScope =
  (client: PgClient.PgClient, assertion: Redacted.Redacted) =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* gatewayTransaction() {
      yield* client.unsafe('select established_tenant_id from trust.establish_gateway_scope($1)', [
        Redacted.value(assertion),
      ]);
      return yield* body;
    }).pipe(client.withTransaction);

/** Opens a transaction on a single-connection session in the session tenant; the caller commits. */
const beginIn = (session: PgClient.PgClient, tenantId: string) =>
  Effect.gen(function* beginTransaction() {
    yield* session.unsafe('begin');
    yield* session.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
  });
const commit = (session: PgClient.PgClient) => session.unsafe('commit');
const backendPid = (session: PgClient.PgClient) =>
  session.unsafe<{ pid: number }>('select pg_backend_pid() as pid').pipe(Effect.map(([row]) => row?.pid ?? 0));

/** Waits until backend `waiter` is blocked by backend `blocker`. */
const awaitBlocked = (blocker: number, waiter: number) =>
  Effect.gen(function* awaitBlockedEffect() {
    const { admin } = yield* StaffStorage;
    let blocked = false;
    for (let attempt = 0; attempt < 1000 && !blocked; attempt += 1) {
      const [row] = yield* admin.unsafe<{ blocked: boolean }>(
        'select $1::integer = any(pg_blocking_pids($2::integer)) as blocked',
        [blocker, waiter],
      );
      blocked = row?.blocked === true;
    }
    expect(blocked).toBe(true);
  });

const partyGrant = (legalEntityId?: string) =>
  Effect.gen(function* partyGrantEffect() {
    const { admin } = yield* StaffStorage;
    const grant = yield* registerTestGatewayScopeGrant(
      admin,
      legalEntityId === undefined
        ? { audience: 'party-registry', principalId: principalA, tenantId: tenantA }
        : { audience: 'party-registry', legalEntityId, principalId: principalA, tenantId: tenantA },
    );
    return grant.assertion;
  });

/* Reads (as the owner of the tables) ---------------------------------------------------------- */

interface LedgerRow {
  readonly fingerprint: string | null;
  readonly live: boolean;
  readonly unitEpoch: string;
  readonly version: string;
}
const ledgerOf = (scopeId: string, resourceId: string) =>
  Effect.gen(function* ledgerOfEffect() {
    const { admin } = yield* StaffStorage;
    return yield* admin.unsafe<LedgerRow>(
      `select unit_epoch::text as "unitEpoch", version::text as version, live, fingerprint
         from core.search_structured_staff_versions
        where scope_id = $1::bigint and resource_id = $2
        order by unit_epoch`,
      [scopeId, resourceId],
    );
  });

interface OwnerRow {
  readonly legalEntityId: string | null;
  readonly live: boolean;
  readonly unitEpoch: string;
  readonly version: string;
}
/** The owner every epoch's ledger row keeps for a resource, upsert or tombstone. */
const ownersOf = (scopeId: string, resourceId: string) =>
  Effect.gen(function* ownersOfEffect() {
    const { admin } = yield* StaffStorage;
    return yield* admin.unsafe<OwnerRow>(
      `select unit_epoch::text as "unitEpoch", version::text as version, live, legal_entity_id::text as "legalEntityId"
         from core.search_structured_staff_versions
        where scope_id = $1::bigint and resource_id = $2
        order by unit_epoch`,
      [scopeId, resourceId],
    );
  });

/** The scopes `core.search_structured_staff_scope` resolves for the shared writer in one generation of the fixture profile. */
const staffScopes = (client: PgClient.PgClient, generationKey: string | null) =>
  client
    .unsafe<{ scopeId: string }>(
      'select scope_id::text as "scopeId" from core.search_structured_staff_scope($1::uuid, $2, $3, $4)',
      [tenantA, SHARED_MODULE, generationKey, fingerprintHex],
    )
    .pipe(Effect.map((rows) => rows.map(({ scopeId }) => scopeId)));

/** The staff typo keys Core derives for `term` in `scopeId`, in ascending order, as decimal text. */
const derivedTypoKeys = (scopeId: string, term: string) =>
  Effect.gen(function* derivedTypoKeysEffect() {
    const { admin } = yield* StaffStorage;
    const [row] = yield* admin.unsafe<{ keys: readonly string[] }>(
      'select core.search_structured_typo_index_keys($1::bigint, $2)::text[] as keys',
      [scopeId, term],
    );
    return row?.keys;
  });

/** `typoIndexKeys` of the write side of the application, in the same order and representation. */
const applicationTypoKeys = (scopeId: string, term: string): readonly string[] =>
  typoIndexKeys(scopeId, term)
    .toSorted((left, right) => (left < right ? -1 : Number(left > right)))
    .map((key) => key.toString());

interface EntryRow {
  readonly entryId: string;
  readonly legalEntityId: string;
  readonly productNumIds: string;
  readonly productNumValues: string;
  readonly productValueIds: string;
  readonly sourceRevision: string | null;
  readonly typoTermIds: string;
  readonly unitEpoch: string;
  readonly valuesSegmented: boolean;
}
const entriesOf = (scopeId: string, resourceId: string) =>
  Effect.gen(function* entriesOfEffect() {
    const { admin } = yield* StaffStorage;
    return yield* admin.unsafe<EntryRow>(
      `select entry_id::text as "entryId", unit_epoch::text as "unitEpoch", legal_entity_id::text as "legalEntityId",
              source_revision as "sourceRevision", product_value_ids::text as "productValueIds",
              product_num_ids::text as "productNumIds",
              product_num_values::text as "productNumValues", values_segmented as "valuesSegmented",
              typo_term_ids::text as "typoTermIds"
         from core.search_structured_entries
        where scope_id = $1::bigint and resource_id = $2
        order by unit_epoch`,
      [scopeId, resourceId],
    );
  });

/** Every staff row of a tenant, to prove that a refused call changed nothing. */
const tenantRows = (tenantId: string) =>
  Effect.gen(function* tenantRowsEffect() {
    const { admin } = yield* StaffStorage;
    return yield* admin.unsafe<{ snapshot: string }>(
      `select coalesce((select string_agg(concat_ws(':', scope_id, unit_id, unit_epoch, resource_id, version, revision, live,
                                                    fingerprint), ',' order by scope_id, unit_id, unit_epoch, resource_id)
                          from core.search_structured_staff_versions where tenant_id = $1::uuid), '') || '|' ||
              coalesce((select string_agg(concat_ws(':', entry_id, legal_entity_id, structured_fingerprint), ','
                                          order by entry_id)
                          from core.search_structured_entries where tenant_id = $1::uuid), '') as snapshot`,
      [tenantId],
    );
  });

/** An upsert of entity A's entry with the given fingerprint. */
const entry = (fingerprint: string) => entryOf({ fingerprint, legalEntityId: entityA });

/** A version-3 backfill of `resourceId` into building epoch 2. */
const backfillOfThree = (resourceId: string) => ({
  entry: entry('r3'),
  rebuildEpoch: '2',
  resourceId,
  version: '3',
});

/** Version `version` of resource `of-b`, owned by `legalEntityId`. */
const ofB = (version: string, legalEntityId = entityB) => ({
  entry: entryOf({ fingerprint: `b${version}`, legalEntityId }),
  resourceId: 'of-b',
  version,
});

/** A first version of `resourceId` that brings one typo term. */
const termUpsert = (resourceId: string, term: string) => ({
  entry: entryOf({ fingerprint: resourceId, legalEntityId: entityA, typoTerms: [term] }),
  resourceId,
  version: '1',
});

/** Version `version` of `resourceId` owned by `legalEntityId` (the tenant when null). */
const upsertOf = (resourceId: string, version: string, legalEntityId: string | null) => ({
  entry: entry(`${resourceId}-${version}`),
  legalEntityId,
  resourceId,
  version,
});

/** The owner of a resource in each epoch that has a ledger row for it. */
const epochOwnersOf = (scopeId: string, resourceId: string) =>
  ownersOf(scopeId, resourceId).pipe(
    Effect.map((rows) => rows.map(({ legalEntityId, unitEpoch }) => ({ legalEntityId, unitEpoch }))),
  );

/** A resource owned by `legalEntityId` in serving epoch 1 and building epoch 2. */
const ownedBy = (legalEntityId: string | null) => [
  { legalEntityId, unitEpoch: '1' },
  { legalEntityId, unitEpoch: '2' },
];

const idList = (ids: readonly number[]) => `{${ids.join(',')}}`;
const applied = expect.objectContaining({ applied: true });
const notApplied: WriteResult = { applied: false, revision: null };

const storageLayer = Layer.effect(StaffStorage, makeStaffStorage).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

it.layer(storageLayer, { excludeTestServices: true, timeout: '180 seconds' })(
  'the search foundation storage',
  (suite) => {
    suite.effect('applies on an empty database with the ruled row security and routine grants', () =>
      Effect.gen(function* migrationApplies() {
        const { admin } = yield* StaffStorage;
        const relations = yield* admin.unsafe<{ enabled: boolean; forced: boolean; name: string }>(
          `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
             from pg_catalog.pg_class as c join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
            where n.nspname = 'core' and c.relname = any($1::text[])
            order by c.relname`,
          [`{${ROW_SECURITY_TABLES.join(',')}}`],
        );
        expect(relations).toEqual(
          ROW_SECURITY_TABLES.map((name) => ({ enabled: true, forced: FORCED_TABLES.has(name), name })),
        );
        const logins = yield* admin.unsafe<{ bypass: boolean; login: boolean; name: string; superuser: boolean }>(
          `select rolname as name, rolcanlogin as login, rolsuper as superuser, rolbypassrls as bypass
             from pg_catalog.pg_roles where rolname = any($1::text[]) order by rolname`,
          [`{${RUNTIME_LOGINS.join(',')}}`],
        );
        expect(logins).toEqual(RUNTIME_LOGINS.map((name) => ({ bypass: false, login: true, name, superuser: false })));
        // The exact per-login matrix of the manifest: every staff routine for a writer login, none
        // for the Party worker.
        const executable = yield* admin.unsafe<{ allowed: boolean; role: string; routine: string }>(
          `select r.role, f.routine, has_function_privilege(r.role::name, f.routine, 'EXECUTE') as allowed
             from unnest($1::text[]) as r(role) cross join unnest($2::text[]) as f(routine)
            order by r.role collate "C", f.routine collate "C"`,
          [`{${RUNTIME_LOGINS.join(',')}}`, `{"${STAFF_ROUTINES.join('","')}"}`],
        );
        expect(executable).toEqual(
          RUNTIME_LOGINS.flatMap((role) =>
            STAFF_ROUTINES.toSorted().map((routine) => ({ allowed: STAFF_WRITER_LOGINS.has(role), role, routine })),
          ),
        );
        const hardened = yield* admin.unsafe<{ hardened: boolean }>(
          `select bool_and(p.prosecdef and p.proconfig = array['search_path=pg_catalog, pg_temp']::text[]
                           and not has_function_privilege('public', p.oid, 'EXECUTE')) as hardened
             from unnest($1::text[]) as f(routine) join pg_catalog.pg_proc as p on p.oid = f.routine::regprocedure`,
          [`{"${STAFF_ROUTINES.join('","')}"}`],
        );
        expect(hardened).toEqual([{ hardened: true }]);
        const internal = yield* admin.unsafe<{ allowed: boolean }>(
          `select bool_or(has_function_privilege(r.role::name, f.routine, 'EXECUTE')) as allowed
             from unnest($1::text[]) as r(role) cross join unnest($2::text[]) as f(routine)`,
          [`{${RUNTIME_LOGINS.join(',')}}`, `{"${INTERNAL_STAFF_ROUTINES.join('","')}"}`],
        );
        expect(internal).toEqual([{ allowed: false }]);
      }),
    );

    suite.effect('lets each owner write its own unit and refuses foreign tenants, writers and units', () =>
      Effect.gen(function* ownerWrites() {
        const { assortment, assortmentWorker, party, runtime, worker } = yield* StaffStorage;
        const scopeId = yield* createScope(tenantA, 'staff');
        const partyTarget = yield* registerUnit(tenantA, scopeId, partyUnit, '1', null);
        const sharedTarget = yield* registerUnit(tenantA, scopeId, sharedUnit, '1', null);
        // Registered, so a refusal below is the login binding or the missing scope, never a missing unit.
        const assortmentTarget = yield* registerUnit(tenantA, scopeId, assortmentUnit, '1', null);
        const tenantWide = yield* partyGrant();
        const upsert = { entry: entryOf({ fingerprint: 'p1', legalEntityId: entityA }), resourceId: 'p-1' };

        expect(
          yield* writeStaff(party, partyTarget, { ...upsert, version: '1' }).pipe(inGatewayScope(party, tenantWide)),
        ).toEqual(applied);
        expect(yield* entriesOf(scopeId, 'p-1')).toEqual([expect.objectContaining({ unitEpoch: '1' })]);
        expect(
          yield* writeStaff(party, partyTarget, { legalEntityId: entityA, resourceId: 'p-1', version: '2' }).pipe(
            inGatewayScope(party, tenantWide),
          ),
        ).toEqual(applied);
        expect(yield* entriesOf(scopeId, 'p-1')).toEqual([]);
        expect(yield* ledgerOf(scopeId, 'p-1')).toEqual([
          { fingerprint: null, live: false, unitEpoch: '1', version: '2' },
        ]);

        // The Assortment worker writes the Assortment unit tenant-wide under its session scope (its first build).
        expect(
          yield* writeStaff(assortmentWorker, assortmentTarget, { ...upsert, resourceId: 'a-1', version: '1' }).pipe(
            inSession(assortmentWorker, tenantA),
          ),
        ).toEqual(applied);
        expect(yield* entriesOf(scopeId, 'a-1')).toEqual([expect.objectContaining({ unitEpoch: '1' })]);

        const shared = { entry: entryOf({ fingerprint: 'c1', legalEntityId: entityA }), resourceId: 'c-1' };
        expect(
          yield* writeStaff(runtime, sharedTarget, { ...shared, version: '1' }).pipe(inSession(runtime, tenantA)),
        ).toEqual(applied);
        expect(
          yield* writeStaff(runtime, sharedTarget, { legalEntityId: entityA, resourceId: 'c-1', version: '2' }).pipe(
            inSession(runtime, tenantA),
          ),
        ).toEqual(applied);
        expect(yield* entriesOf(scopeId, 'c-1')).toEqual([]);

        const before = yield* tenantRows(tenantA);
        const refusals = [
          // A foreign tenant: the session is tenant B's, the call names tenant A.
          writeStaff(runtime, sharedTarget, { ...shared, version: '3' }).pipe(inSession(runtime, tenantB)),
          // The Party worker writes only the Party unit (its first build), never another owner's.
          writeStaff(worker, assortmentTarget, { ...upsert, resourceId: 'p-2', version: '1' }).pipe(
            inSession(worker, tenantA),
          ),
          // The Assortment worker writes only the Assortment unit, never another owner's.
          writeStaff(assortmentWorker, partyTarget, { ...upsert, version: '3' }).pipe(
            inSession(assortmentWorker, tenantA),
          ),
          // A gateway identity without an established gateway scope.
          writeStaff(party, partyTarget, { ...upsert, version: '3' }).pipe(inSession(party, tenantA)),
          // A gateway identity whose enrollment is missing fails closed: the session setting never admits it.
          writeStaff(assortment, assortmentTarget, { ...upsert, version: '3' }).pipe(inSession(assortment, tenantA)),
          // Writers not bound to the login, each naming a registered unit.
          writeStaff(runtime, partyTarget, { ...upsert, version: '3' }).pipe(inSession(runtime, tenantA)),
          writeStaff(runtime, assortmentTarget, { ...upsert, version: '3' }).pipe(inSession(runtime, tenantA)),
          writeStaff(party, assortmentTarget, { ...upsert, version: '3' }).pipe(inGatewayScope(party, tenantWide)),
          // A unit nobody registered.
          writeStaff(
            runtime,
            { ...sharedTarget, unit: { ...sharedUnit, resourceType: 'catalog.unknown' } },
            {
              ...shared,
              version: '3',
            },
          ).pipe(inSession(runtime, tenantA)),
        ];
        expect(yield* Effect.forEach(refusals, sqlState, { concurrency: 1 })).toEqual([
          ...refusals.slice(0, -1).map(() => PRIVILEGE),
          NOT_PROVISIONED,
        ]);
        expect(yield* tenantRows(tenantA)).toEqual(before);
      }),
    );

    suite.effect(
      'applies a live write to every open epoch, backfills only the building one and flips by compare-and-set',
      () =>
        Effect.gen(function* epochs() {
          const { runtime } = yield* StaffStorage;
          const session = inSession(runtime, tenantA);

          // (a) A live tombstone is stored in both open epochs and survives the flip.
          const both = yield* staffTarget(tenantA, sharedUnit, '1', '2');
          expect(
            yield* writeStaff(runtime, both, { legalEntityId: entityA, resourceId: 'gone', version: '1' }).pipe(
              session,
            ),
          ).toEqual(applied);
          const tombstones = [
            { fingerprint: null, live: false, unitEpoch: '1', version: '1' },
            { fingerprint: null, live: false, unitEpoch: '2', version: '1' },
          ];
          expect(yield* ledgerOf(both.scopeId, 'gone')).toEqual(tombstones);
          expect(yield* entriesOf(both.scopeId, 'gone')).toEqual([]);
          expect(yield* changeEpoch(runtime, both, 'flip', '2', '1').pipe(session)).toEqual({
            buildingEpoch: null,
            servingEpoch: '2',
          });
          expect(yield* ledgerOf(both.scopeId, 'gone')).toEqual(tombstones);
          expect(yield* entriesOf(both.scopeId, 'gone')).toEqual([]);

          // (b) A unit with neither epoch stores nothing and raises nothing.
          const unopened = yield* staffTarget(tenantA, sharedUnit, '0', null);
          expect(
            yield* writeStaff(runtime, unopened, { entry: entry('n'), resourceId: 'never', version: '1' }).pipe(
              session,
            ),
          ).toEqual(notApplied);
          expect(yield* ledgerOf(unopened.scopeId, 'never')).toEqual([]);

          // (c) A backfill never replaces an equal or newer version and names exactly the building epoch.
          const rebuilding = yield* staffTarget(tenantA, sharedUnit, '1', '2');
          yield* writeStaff(runtime, rebuilding, { legalEntityId: entityA, resourceId: 'b', version: '5' }).pipe(
            session,
          );
          expect(
            yield* writeStaff(runtime, rebuilding, {
              entry: entry('b3'),
              rebuildEpoch: '2',
              resourceId: 'b',
              version: '3',
            }).pipe(session),
          ).toEqual(notApplied);
          expect(yield* ledgerOf(rebuilding.scopeId, 'b')).toEqual([
            { fingerprint: null, live: false, unitEpoch: '1', version: '5' },
            { fingerprint: null, live: false, unitEpoch: '2', version: '5' },
          ]);
          expect(
            yield* writeStaff(runtime, rebuilding, {
              entry: entry('c7'),
              rebuildEpoch: '2',
              resourceId: 'c',
              version: '7',
            }).pipe(session),
          ).toEqual(applied);
          expect(
            yield* sqlState(
              writeStaff(runtime, rebuilding, {
                entry: entry('other'),
                rebuildEpoch: '2',
                resourceId: 'c',
                version: '7',
              }).pipe(session),
            ),
          ).toBe(INVALID);
          expect(
            yield* sqlState(
              writeStaff(runtime, rebuilding, {
                entry: entry('c8'),
                rebuildEpoch: '1',
                resourceId: 'c',
                version: '8',
              }).pipe(session),
            ),
          ).toBe(STATE);
          expect(
            yield* sqlState(
              writeStaff(runtime, rebuilding, { rebuildEpoch: '2', resourceId: 'c', version: '8' }).pipe(session),
            ),
          ).toBe(INVALID);
          expect(yield* ledgerOf(rebuilding.scopeId, 'c')).toEqual([
            { fingerprint: 'c7', live: true, unitEpoch: '2', version: '7' },
          ]);

          // (d) begin allocates a fresh epoch from the sequence, never one used before; flip is a
          // compare-and-set.
          const flipping = yield* staffTarget(tenantA, sharedUnit, '1', null);
          const abandoned = (yield* changeEpoch(runtime, flipping, 'begin').pipe(session))?.buildingEpoch ?? '';
          const reopened = (yield* changeEpoch(runtime, flipping, 'begin').pipe(session))?.buildingEpoch ?? '';
          expect(BigInt(abandoned)).toBeGreaterThanOrEqual(BigInt(FIRST_ALLOCATED_EPOCH));
          expect(BigInt(reopened)).toBeGreaterThan(BigInt(abandoned));
          expect(yield* sqlState(changeEpoch(runtime, flipping, 'begin', '4').pipe(session))).toBe(INVALID);
          expect(yield* sqlState(changeEpoch(runtime, flipping, 'flip', abandoned, '1').pipe(session))).toBe(STATE);
          expect(yield* changeEpoch(runtime, flipping, 'flip', reopened, '1').pipe(session)).toEqual({
            buildingEpoch: null,
            servingEpoch: reopened,
          });

          // (e) An exact replay answers applied = false; a lower live version is refused and changes nothing.
          const serving = yield* staffTarget(tenantA, sharedUnit, '1', null);
          const upsert = { entry: entry('e2'), resourceId: 'e', version: '2' };
          expect(yield* writeStaff(runtime, serving, upsert).pipe(session)).toEqual(applied);
          expect(yield* writeStaff(runtime, serving, upsert).pipe(session)).toEqual(notApplied);
          const stored = yield* entriesOf(serving.scopeId, 'e');
          expect(
            yield* sqlState(
              writeStaff(runtime, serving, { entry: entry('e1'), resourceId: 'e', version: '1' }).pipe(session),
            ),
          ).toBe(INVALID);
          expect(yield* ledgerOf(serving.scopeId, 'e')).toEqual([
            { fingerprint: 'e2', live: true, unitEpoch: '1', version: '2' },
          ]);
          expect(yield* entriesOf(serving.scopeId, 'e')).toEqual(stored);

          // A tombstone is bounded by the staff resource id contract, not the name-order byte budget.
          const wide = '\u6F22'.repeat(281);
          const wideTombstone = { legalEntityId: entityA, resourceId: wide, version: '1' };
          expect(yield* writeStaff(runtime, serving, wideTombstone).pipe(session)).toEqual(applied);
          expect(yield* writeStaff(runtime, serving, wideTombstone).pipe(session)).toEqual(notApplied);
          expect(yield* ledgerOf(serving.scopeId, wide)).toEqual([
            { fingerprint: null, live: false, unitEpoch: '1', version: '1' },
          ]);
        }),
    );

    suite.effect('serializes concurrent first writes of one resource and judges the row the winner left', () =>
      Effect.gen(function* firstWriteRace() {
        const { runtimeUrl } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, sharedUnit, '1', '2');
        const first = yield* makeTestPgSession(runtimeUrl);
        const second = yield* makeTestPgSession(runtimeUrl);
        const firstPid = yield* backendPid(first);
        const secondPid = yield* backendPid(second);
        const tombstonesOfFive = [
          { fingerprint: null, live: false, unitEpoch: '1', version: '5' },
          { fingerprint: null, live: false, unitEpoch: '2', version: '5' },
        ];

        // A version-3 backfill that waits for a version-5 live tombstone keeps the tombstone.
        yield* beginIn(first, tenantA);
        expect(
          yield* writeStaff(first, target, { legalEntityId: entityA, resourceId: 'race-1', version: '5' }),
        ).toEqual(applied);
        yield* beginIn(second, tenantA);
        const backfill = yield* Effect.forkChild(writeStaff(second, target, backfillOfThree('race-1')));
        yield* awaitBlocked(firstPid, secondPid);
        yield* commit(first);
        expect(yield* Fiber.join(backfill)).toEqual(notApplied);
        yield* commit(second);
        expect(yield* ledgerOf(target.scopeId, 'race-1')).toEqual(tombstonesOfFive);

        // In the opposite order the live tombstone takes the write in both epochs.
        yield* beginIn(first, tenantA);
        expect(yield* writeStaff(first, target, backfillOfThree('race-2'))).toEqual(applied);
        yield* beginIn(second, tenantA);
        const tombstone = yield* Effect.forkChild(
          writeStaff(second, target, { legalEntityId: entityA, resourceId: 'race-2', version: '5' }),
        );
        yield* awaitBlocked(firstPid, secondPid);
        yield* commit(first);
        expect(yield* Fiber.join(tombstone)).toEqual(applied);
        yield* commit(second);
        expect(yield* ledgerOf(target.scopeId, 'race-2')).toEqual(tombstonesOfFive);
        expect(yield* entriesOf(target.scopeId, 'race-2')).toEqual([]);
      }),
    );

    suite.effect('keeps a legal-entity session inside its legal entity and epoch changes tenant-wide', () =>
      Effect.gen(function* legalEntities() {
        const { party } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, partyUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        const ofEntityA = inGatewayScope(party, yield* partyGrant(entityA));
        expect(yield* writeStaff(party, target, ofB('1')).pipe(tenantWide)).toEqual(applied);
        const before = {
          entries: yield* entriesOf(target.scopeId, 'of-b'),
          ledger: yield* ledgerOf(target.scopeId, 'of-b'),
        };
        const refusals = [
          sqlState(
            writeStaff(party, target, { legalEntityId: entityB, resourceId: 'of-b', version: '2' }).pipe(ofEntityA),
          ),
          sqlState(
            writeStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '2' }).pipe(ofEntityA),
          ),
          sqlState(writeStaff(party, target, ofB('2', entityA)).pipe(ofEntityA)),
          sqlState(changeEpoch(party, target, 'begin').pipe(ofEntityA)),
          sqlState(changeEpoch(party, target, 'flip', '2', '1').pipe(ofEntityA)),
        ];
        expect(yield* Effect.all(refusals)).toEqual(refusals.map(() => PRIVILEGE));
        expect({
          entries: yield* entriesOf(target.scopeId, 'of-b'),
          ledger: yield* ledgerOf(target.scopeId, 'of-b'),
        }).toEqual(before);
        // A first seen tombstone of the session's own company stays allowed.
        expect(
          yield* writeStaff(party, target, { legalEntityId: entityA, resourceId: 'never-live', version: '1' }).pipe(
            ofEntityA,
          ),
        ).toEqual(applied);

        expect(yield* writeStaff(party, target, ofB('2', entityA)).pipe(tenantWide)).toEqual(applied);
        expect(yield* entriesOf(target.scopeId, 'of-b')).toEqual([expect.objectContaining({ legalEntityId: entityA })]);
        expect(
          yield* writeStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '3' }).pipe(
            tenantWide,
          ),
        ).toEqual(applied);
        const building = (yield* changeEpoch(party, target, 'begin').pipe(tenantWide))?.buildingEpoch ?? '';
        expect(yield* changeEpoch(party, target, 'flip', building, '1').pipe(tenantWide)).toEqual({
          buildingEpoch: null,
          servingEpoch: building,
        });
      }),
    );

    suite.effect('lets the shared runtime write public rows only and retire dead epochs', () =>
      Effect.gen(function* runtimeDml() {
        const { admin, party, runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, partyUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        yield* writeStaff(party, target, {
          entry: entryOf({ fingerprint: 's1', legalEntityId: entityA, typoTerms: ['ownerterm'] }),
          resourceId: 'staff',
          version: '1',
        }).pipe(tenantWide);
        yield* staffKeys(party, target, [termKey('category', 'books')]).pipe(tenantWide);
        const [staff] = yield* entriesOf(target.scopeId, 'staff');
        const staffEntryId = staff?.entryId ?? '';
        const returned = (statement: string, parameters: readonly string[]) =>
          runtime.unsafe(statement, parameters).pipe(
            session,
            Effect.map((rows) => rows.length),
          );

        expect(
          yield* Effect.forEach(
            [
              `update core.search_structured_entries set legal_entity_id = '${entityB}' where entry_id = $1::uuid returning entry_id`,
              `update core.search_structured_entries set assigned_kind = 'Principal', assigned_id = '${principalA}' where entry_id = $1::uuid returning entry_id`,
              `update core.search_structured_entries set team_ids = array['${uid(99)}'::uuid] where entry_id = $1::uuid returning entry_id`,
              "update core.search_structured_entries set lex_full = 'x'::tsvector where entry_id = $1::uuid returning entry_id",
              'delete from core.search_structured_entries where entry_id = $1::uuid returning entry_id',
              'delete from core.search_structured_staff_versions where entry_id = $1::uuid returning entry_id',
            ],
            (statement) => returned(statement, [staffEntryId]),
            { concurrency: 1 },
          ),
        ).toEqual([0, 0, 0, 0, 0, 0]);
        // The dictionary of the dedicated owner's staff scope: readable, never written directly.
        const staffDictionary = [
          "update core.search_structured_typo_terms set term = 'renamed' where scope_id = $1::bigint returning term_id",
          'delete from core.search_structured_typo_terms where scope_id = $1::bigint returning term_id',
          "update core.search_structured_keys set value_key = 'renamed' where scope_id = $1::bigint returning key_id",
          'delete from core.search_structured_keys where scope_id = $1::bigint returning key_id',
        ];
        expect(
          yield* Effect.forEach(staffDictionary, (statement) => returned(statement, [target.scopeId]), {
            concurrency: 1,
          }),
        ).toEqual([0, 0, 0, 0]);
        expect(
          yield* returned('select term_id from core.search_structured_typo_terms where scope_id = $1::bigint', [
            target.scopeId,
          ]),
        ).toBe(1);
        const dictionaryInsertions = [
          `insert into core.search_structured_typo_terms (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys)
             values ('${tenantA}', $1::bigint, 2000000000, 'forged', 1, '{}')`,
          `insert into core.search_structured_keys (tenant_id, scope_id, key_id, kind, facet_key)
             values ('${tenantA}', $1::bigint, 2000000000, 2, 'forged')`,
        ];
        expect(
          yield* Effect.forEach(
            dictionaryInsertions,
            (statement) => sqlState(runtime.unsafe(statement, [target.scopeId]).pipe(session)),
            { concurrency: 1 },
          ),
        ).toEqual([PRIVILEGE, PRIVILEGE]);
        expect(
          yield* returned(
            'update core.search_structured_units set serving_epoch = 5, building_epoch = 6 where scope_id = $1::bigint returning unit_id',
            [target.scopeId],
          ),
        ).toBe(0);
        const insertions = [
          `insert into core.search_structured_entries (entry_id, tenant_id, scope_id, resource_id, member_count, title_sort,
             title_key, segmented, lex_short, lex_full, role_spans, has_member_text, product_value_ids,
             product_num_ids, product_num_values, values_segmented, product_metrics, typo_term_ids, structured_fingerprint,
             unit_id, unit_epoch, legal_entity_id, record_key, team_ids)
           select gen_random_uuid(), tenant_id, scope_id, 'forged', 1, 'F', 'f', false, 'f'::tsvector, 'f'::tsvector, '{}',
             false, '{}', '{}', '{}', false, '{}', '{}', 'forged', unit_id, 1, '${entityA}', 'forged', '{}'
             from core.search_structured_units where scope_id = $1::bigint`,
          `insert into core.search_structured_staff_versions
             (tenant_id, scope_id, unit_id, unit_epoch, resource_id, entry_id, version, revision, live, fingerprint)
           select tenant_id, scope_id, unit_id, 1, 'forged', gen_random_uuid(), 1, 1, false, null
             from core.search_structured_units where scope_id = $1::bigint`,
          `insert into core.search_structured_members (entry_id, ordinal, tenant_id, scope_id, segmented, role_spans,
             value_ids, num_ids, num_values, values_segmented, metrics)
           select entry_id, 1, tenant_id, scope_id, false, '{}', '{}', '{}', '{}', false, '{}'
             from core.search_structured_entries where scope_id = $1::bigint`,
          `insert into core.search_structured_codes (entry_id, code_ordinal, tenant_id, scope_id, code_kind, code_value,
             state, target)
           select entry_id, 0, tenant_id, scope_id, 'sku', 'FORGED', 'current', 'product'
             from core.search_structured_entries where scope_id = $1::bigint`,
        ];
        expect(
          yield* Effect.forEach(
            insertions,
            (statement) => sqlState(runtime.unsafe(statement, [target.scopeId]).pipe(session)),
            {
              concurrency: 1,
            },
          ),
        ).toEqual(insertions.map(() => PRIVILEGE));

        // A dead epoch (neither serving nor building) is retired by the runtime; its entry goes with it.
        const rebuilt = (yield* changeEpoch(party, target, 'begin').pipe(tenantWide))?.buildingEpoch ?? '';
        yield* writeStaff(party, target, {
          entry: entryOf({ fingerprint: 's2', legalEntityId: entityA }),
          resourceId: 'staff',
          version: '2',
        }).pipe(tenantWide);
        expect(
          yield* returned(
            'delete from core.search_structured_staff_versions where scope_id = $1::bigint and unit_epoch = 1 returning resource_id',
            [target.scopeId],
          ),
        ).toBe(0);
        yield* changeEpoch(party, target, 'flip', rebuilt, '1').pipe(tenantWide);
        expect(
          yield* returned(
            'delete from core.search_structured_staff_versions where scope_id = $1::bigint and unit_epoch = $2::bigint returning resource_id',
            [target.scopeId, rebuilt],
          ),
        ).toBe(0);
        expect(
          yield* returned(
            'delete from core.search_structured_staff_versions where scope_id = $1::bigint and unit_epoch = 1 returning resource_id',
            [target.scopeId],
          ),
        ).toBe(1);
        expect((yield* entriesOf(target.scopeId, 'staff')).map(({ unitEpoch }) => unitEpoch)).toEqual([rebuilt]);

        // Public rows (no unit) of a public scope are still the runtime's to write.
        const publicScope = yield* createScope(tenantA, 'public');
        const [index] = yield* admin.unsafe<{ id: string }>(
          `insert into core.search_index_entries (tenant_id, source_module_key, source_resource_type, source_resource_id,
             writer_module_key, projection_key, slice_key, generation_key, structured_scope_id, title, body_text)
           select tenant_id, source_module_key, source_resource_type, 'public-1', writer_module_key, projection_key,
             slice_key, generation_key, scope_id, 'Public', ''
             from core.search_structured_scopes where scope_id = $1::bigint
           returning search_index_entry_id::text as id`,
          [publicScope],
        );
        const publicEntryId = index?.id ?? '';
        expect(
          yield* returned(
            `insert into core.search_structured_entries (entry_id, tenant_id, scope_id, resource_id, entry_ordinal,
               member_count, title_sort, title_key, segmented, lex_short, lex_full, role_spans, has_member_text,
               product_value_ids, product_num_ids, product_num_values, values_segmented,
               product_metrics, typo_term_ids, structured_fingerprint)
             values ($1::uuid, '${tenantA}', $2::bigint, 'public-1', 0, 1, 'Public', 'public', false, 'p'::tsvector,
               'p'::tsvector, '{}', false, '{}', '{}', '{}', false, '{}', '{}', 'public')
             returning entry_id`,
            [publicEntryId, publicScope],
          ),
        ).toBe(1);
        expect(
          yield* returned(
            `insert into core.search_structured_members (entry_id, ordinal, tenant_id, scope_id, segmented, role_spans,
               value_ids, num_ids, num_values, values_segmented, metrics)
             values ($1::uuid, 0, '${tenantA}', $2::bigint, false, '{}', '{}', '{}', '{}', false, '{}')
             returning entry_id`,
            [publicEntryId, publicScope],
          ),
        ).toBe(1);
        expect(
          yield* returned(
            "update core.search_structured_entries set title_sort = 'Public 2' where entry_id = $1::uuid returning entry_id",
            [publicEntryId],
          ),
        ).toBe(1);
        expect(
          yield* returned('delete from core.search_structured_entries where entry_id = $1::uuid returning entry_id', [
            publicEntryId,
          ]),
        ).toBe(1);
        // So is the dictionary of a public scope.
        expect(
          yield* Effect.forEach(
            [
              ...dictionaryInsertions.map((statement) => `${statement} returning scope_id`),
              "update core.search_structured_typo_terms set term = 'public-renamed' where scope_id = $1::bigint returning term_id",
              "update core.search_structured_keys set facet_key = 'public-renamed' where scope_id = $1::bigint returning key_id",
              ...staffDictionary.filter((statement) => statement.startsWith('delete')),
            ],
            (statement) => returned(statement, [publicScope]),
            { concurrency: 1 },
          ),
        ).toEqual([1, 1, 1, 1, 1, 1]);
      }),
    );

    suite.effect('never lets public and staff corpora share a scope', () =>
      Effect.gen(function* corpusKinds() {
        const { admin, runtime } = yield* StaffStorage;
        const publicScope = yield* createScope(tenantA, 'public');
        const staffScope = yield* createScope(tenantA, 'staff');
        expect(yield* sqlConstraint(registerUnit(tenantA, publicScope, sharedUnit, '1', null))).toEqual({
          code: FOREIGN_KEY,
          constraint: 'core_search_structured_units_tenant_scope_fk',
        });
        const scopeRows = (scopeId: string) =>
          admin.unsafe<{ snapshot: string }>(
            `select (select count(*) from core.search_structured_entries where scope_id = $1::bigint) || ':' ||
                    (select count(*) from core.search_structured_typo_terms where scope_id = $1::bigint) || ':' ||
                    (select count(*) from core.search_structured_keys where scope_id = $1::bigint) as snapshot`,
            [scopeId],
          );
        const before = yield* scopeRows(publicScope);
        expect(
          yield* sqlState(
            writeStaff(
              runtime,
              { registration: registrationHex, scopeId: publicScope, tenantId: tenantA, unit: sharedUnit },
              {
                entry: entryOf({ fingerprint: 'x', legalEntityId: entityA, typoTerms: ['leakage'] }),
                resourceId: 'x',
                version: '1',
              },
            ).pipe(inSession(runtime, tenantA)),
          ),
        ).toBe(NOT_PROVISIONED);
        expect(yield* scopeRows(publicScope)).toEqual(before);

        // A staff scope stays staff after its last unit is deregistered: its dictionary never moves to
        // a public corpus.
        const deregistered = yield* registerUnit(tenantA, staffScope, sharedUnit, '1', null);
        yield* writeStaff(runtime, deregistered, {
          entry: entryOf({ fingerprint: 'k', legalEntityId: entityA, typoTerms: ['keeper'] }),
          resourceId: 'k',
          version: '1',
        }).pipe(inSession(runtime, tenantA));
        yield* staffKeys(runtime, deregistered, [termKey('category', 'kept')]).pipe(inSession(runtime, tenantA));
        expect(
          yield* runtime
            .unsafe('delete from core.search_structured_units where scope_id = $1::bigint returning unit_id', [
              staffScope,
            ])
            .pipe(inSession(runtime, tenantA)),
        ).toHaveLength(1);
        const dictionary = yield* scopeRows(staffScope);
        expect(dictionary).toEqual([{ snapshot: '0:1:1' }]);
        const toPublic = "update core.search_structured_scopes set corpus_kind = 'public' where scope_id = $1::bigint";
        expect(yield* sqlState(runtime.unsafe(toPublic, [staffScope]).pipe(inSession(runtime, tenantA)))).toBe(STATE);
        expect(yield* sqlState(admin.unsafe(toPublic, [staffScope]))).toBe(STATE);
        expect(
          yield* admin.unsafe<{ corpusKind: string }>(
            'select corpus_kind as "corpusKind" from core.search_structured_scopes where scope_id = $1::bigint',
            [staffScope],
          ),
        ).toEqual([{ corpusKind: 'staff' }]);
        expect(yield* scopeRows(staffScope)).toEqual(dictionary);
        const [index] = yield* admin.unsafe<{ id: string }>(
          `insert into core.search_index_entries (tenant_id, source_module_key, source_resource_type, source_resource_id,
             writer_module_key, projection_key, slice_key, generation_key, structured_scope_id, title, body_text)
           select tenant_id, source_module_key, source_resource_type, 'public-in-staff', writer_module_key, projection_key,
             slice_key, generation_key, scope_id, 'Public', ''
             from core.search_structured_scopes where scope_id = $1::bigint
           returning search_index_entry_id::text as id`,
          [staffScope],
        );
        expect(
          yield* sqlConstraint(
            admin.unsafe(
              `insert into core.search_structured_entries (entry_id, tenant_id, scope_id, resource_id, entry_ordinal,
                 member_count, title_sort, title_key, segmented, lex_short, lex_full, role_spans, has_member_text,
                 product_value_ids, product_num_ids, product_num_values, values_segmented,
                 product_metrics, typo_term_ids, structured_fingerprint)
               values ($1::uuid, '${tenantA}', $2::bigint, 'public-in-staff', 0, 1, 'P', 'p', false, 'p'::tsvector,
                 'p'::tsvector, '{}', false, '{}', '{}', '{}', false, '{}', '{}', 'public')`,
              [index?.id ?? '', staffScope],
            ),
          ),
        ).toEqual({ code: FOREIGN_KEY, constraint: 'core_search_structured_entries_tenant_scope_fk' });
        // A public entry never carries an owner source revision.
        const [publicIndex] = yield* admin.unsafe<{ id: string }>(
          `insert into core.search_index_entries (tenant_id, source_module_key, source_resource_type, source_resource_id,
             writer_module_key, projection_key, slice_key, generation_key, structured_scope_id, title, body_text)
           select tenant_id, source_module_key, source_resource_type, 'public-revision', writer_module_key, projection_key,
             slice_key, generation_key, scope_id, 'Public', ''
             from core.search_structured_scopes where scope_id = $1::bigint
           returning search_index_entry_id::text as id`,
          [publicScope],
        );
        expect(
          yield* sqlConstraint(
            admin.unsafe(
              `insert into core.search_structured_entries (entry_id, tenant_id, scope_id, resource_id, entry_ordinal,
                 member_count, title_sort, title_key, segmented, lex_short, lex_full, role_spans, has_member_text,
                 product_value_ids, product_num_ids, product_num_values, values_segmented,
                 product_metrics, typo_term_ids, structured_fingerprint, source_revision)
               values ($1::uuid, '${tenantA}', $2::bigint, 'public-revision', 0, 1, 'P', 'p', false, 'p'::tsvector,
                 'p'::tsvector, '{}', false, '{}', '{}', '{}', false, '{}', '{}', 'public', 'rev-1')`,
              [publicIndex?.id ?? '', publicScope],
            ),
          ),
        ).toEqual({ code: CHECK, constraint: 'core_search_structured_entries_corpus_ck' });
      }),
    );

    suite.effect('takes staff ids from the sequence without serializing owners on the scope', () =>
      Effect.gen(function* staffIds() {
        const { admin, runtime, runtimeUrl } = yield* StaffStorage;
        const crypto = yield* SecureRandom.SecureRandom;
        // A typo term is letters only: the run's own suffix spells its hex digits as letters.
        const suffix = (yield* crypto.uuidV4())
          .slice(0, 8)
          .replaceAll(/\d/gu, (digit) => 'ghijklmnop'.charAt(Number(digit)));
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const nextKeyId = () =>
          admin.unsafe<{ nextKeyId: number }>(
            'select next_key_id as "nextKeyId" from core.search_structured_scopes where scope_id = $1::bigint',
            [target.scopeId],
          );
        const before = yield* nextKeyId();
        yield* writeStaff(runtime, target, termUpsert('t-0', `alpha${suffix}`)).pipe(inSession(runtime, tenantA));
        expect(yield* nextKeyId()).toEqual(before);

        const first = yield* makeTestPgSession(runtimeUrl);
        const second = yield* makeTestPgSession(runtimeUrl);
        const firstPid = yield* backendPid(first);
        const secondPid = yield* backendPid(second);
        // Different new terms: neither transaction waits for the other.
        yield* beginIn(first, tenantA);
        yield* writeStaff(first, target, termUpsert('t-1', `beta${suffix}`));
        yield* beginIn(second, tenantA);
        yield* writeStaff(second, target, termUpsert('t-2', `gamma${suffix}`)).pipe(Effect.timeout('5 seconds'));
        yield* commit(first);
        yield* commit(second);

        // The same new term: the second write waits on the first one's uncommitted term, then both
        // entries carry the id of the one typo term row.
        const disjoint = yield* admin.unsafe<{ id: number; term: string }>(
          `select term_id as id, term from core.search_structured_typo_terms
            where scope_id = $1::bigint and term = any($2::text[]) order by term`,
          [target.scopeId, `{beta${suffix},gamma${suffix}}`],
        );
        expect(disjoint.map(({ term }) => term)).toEqual([`beta${suffix}`, `gamma${suffix}`]);
        expect(
          [...(yield* entriesOf(target.scopeId, 't-1')), ...(yield* entriesOf(target.scopeId, 't-2'))].map(
            ({ typoTermIds }) => typoTermIds,
          ),
        ).toEqual(disjoint.map(({ id }) => `{${id}}`));
        const shared = `delta${suffix}`;
        yield* beginIn(first, tenantA);
        yield* writeStaff(first, target, termUpsert('t-3', shared));
        yield* beginIn(second, tenantA);
        const waiting = yield* Effect.forkChild(writeStaff(second, target, termUpsert('t-4', shared)));
        yield* awaitBlocked(firstPid, secondPid);
        yield* commit(first);
        yield* Fiber.join(waiting);
        yield* commit(second);
        const terms = yield* admin.unsafe<{ id: number }>(
          'select term_id as id from core.search_structured_typo_terms where scope_id = $1::bigint and term = $2',
          [target.scopeId, shared],
        );
        expect(terms).toHaveLength(1);
        const termIds = `{${terms[0]?.id ?? ''}}`;
        expect(
          [...(yield* entriesOf(target.scopeId, 't-3')), ...(yield* entriesOf(target.scopeId, 't-4'))].map(
            ({ typoTermIds }) => typoTermIds,
          ),
        ).toEqual([termIds, termIds]);
        expect(yield* nextKeyId()).toEqual(before);
      }),
    );

    suite.effect('persists the facet values the owner built, segmented when a facet is large', () =>
      Effect.gen(function* facetValues() {
        const { admin, runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const keyInputs = [
          termKey('category', 'books'),
          termKey('size', 'S'),
          termKey('size', 'M'),
          { facet_key: 'weight', kind: 3, unit_key: 'kg', value_key: '' },
        ];
        const ids = yield* staffKeys(runtime, target, keyInputs).pipe(session);
        // The Party unit is registered, so the shared runtime's refusal is the login binding alone.
        const partyTarget = yield* registerUnit(tenantA, target.scopeId, partyUnit, '1', null);
        expect(yield* staffKeys(runtime, target, keyInputs).pipe(session)).toEqual(ids);
        const [books = 0, small = 0, medium = 0, weight = 0] = ids;
        expect(
          yield* Effect.forEach(
            [
              staffKeys(runtime, partyTarget, keyInputs).pipe(session),
              staffKeys(runtime, target, keyInputs).pipe(inSession(runtime, tenantB)),
            ],
            sqlState,
            { concurrency: 1 },
          ),
        ).toEqual([PRIVILEGE, PRIVILEGE]);

        yield* writeStaff(runtime, target, {
          entry: entryOf({
            fingerprint: 'facets',
            legalEntityId: entityA,
            members: [memberOf(0, [small]), memberOf(1, [medium])],
            productNumIds: [weight],
            productNumValues: ['1.5'],
            productValueIds: [books],
          }),
          resourceId: 'facets',
          version: '1',
        }).pipe(session);
        expect(yield* entriesOf(target.scopeId, 'facets')).toEqual([
          expect.objectContaining({
            productNumIds: idList([weight]),
            productNumValues: '{1.5}',
            productValueIds: idList([books]),
            valuesSegmented: false,
          }),
        ]);
        expect(
          yield* admin.unsafe<{ valueIds: string }>(
            `select m.value_ids::text as "valueIds" from core.search_structured_members as m
               join core.search_structured_entries as e on e.entry_id = m.entry_id
              where e.scope_id = $1::bigint and e.resource_id = 'facets' order by m.ordinal`,
            [target.scopeId],
          ),
        ).toEqual([{ valueIds: idList([small]) }, { valueIds: idList([medium]) }]);

        // One facet of 100 values is two bounded rows in slot order; inline arrays stay empty.
        const categories = Array.from({ length: 100 }, (_, index) =>
          termKey('category', `category-${String(index).padStart(3, '0')}`),
        );
        const categoryIds = yield* staffKeys(runtime, target, categories).pipe(session);
        const segments = segmentCoreSearchFacetValues(categoryIds).map(({ firstSlot, items }): ValueSegmentRow => ({
          facet_key: 'category',
          first_slot: firstSlot,
          key_ids: items,
          member_ordinal: 0,
          num_values: null,
          value_kind: 2,
          value_level: 1,
        }));
        yield* writeStaff(runtime, target, {
          entry: entryOf({
            fingerprint: 'deep',
            legalEntityId: entityA,
            valueSegments: segments,
            valuesSegmented: true,
          }),
          resourceId: 'deep',
          version: '1',
        }).pipe(session);
        const [deep] = yield* entriesOf(target.scopeId, 'deep');
        expect(deep).toEqual(
          expect.objectContaining({
            productNumIds: '{}',
            productValueIds: '{}',
            valuesSegmented: true,
          }),
        );
        expect(
          yield* admin.unsafe<{ count: number; firstSlot: number }>(
            `select first_slot as "firstSlot", cardinality(key_ids) as count from core.search_structured_value_segments
              where entry_id = $1::uuid order by first_slot`,
            [deep?.entryId ?? ''],
          ),
        ).toEqual([
          { count: 64, firstSlot: 0 },
          { count: 36, firstSlot: 64 },
        ]);
        expect(
          yield* admin.unsafe<{ ids: string }>(
            `select array_agg(u.id order by s.first_slot, u.position)::text as ids
               from core.search_structured_value_segments as s, unnest(s.key_ids) with ordinality as u(id, position)
              where s.entry_id = $1::uuid`,
            [deep?.entryId ?? ''],
          ),
        ).toEqual([{ ids: idList(categoryIds) }]);
        expect(
          yield* sqlConstraint(
            admin.unsafe(
              `insert into core.search_structured_value_segments (entry_id, value_level, member_ordinal, value_kind,
                 facet_key, first_slot, tenant_id, scope_id, key_ids)
               values ($1::uuid, 1, 0, 2, 'oversized', 0, '${tenantA}', $2::bigint, $3::int[])`,
              [deep?.entryId ?? '', target.scopeId, idList(Array.from({ length: 65 }, (_, index) => index + 1))],
            ),
          ),
        ).toEqual({ code: CHECK, constraint: 'core_search_structured_value_segments_slots_ck' });
        expect(
          yield* sqlConstraint(
            writeStaff(runtime, target, {
              entry: entryOf({
                fingerprint: 'mixed',
                legalEntityId: entityA,
                productValueIds: [books],
                valuesSegmented: true,
              }),
              resourceId: 'mixed',
              version: '1',
            }).pipe(session),
          ),
        ).toEqual({ code: CHECK, constraint: 'core_search_structured_entries_values_ck' });

        // A level of exactly 64 values stays inline.
        const inline = categoryIds.slice(0, 64);
        yield* writeStaff(runtime, target, {
          entry: entryOf({ fingerprint: 'inline', legalEntityId: entityA, productValueIds: inline }),
          resourceId: 'inline',
          version: '1',
        }).pipe(session);
        const [inlineEntry] = yield* entriesOf(target.scopeId, 'inline');
        expect(inlineEntry).toEqual(
          expect.objectContaining({ productValueIds: idList(inline), valuesSegmented: false }),
        );
        expect(
          yield* admin.unsafe('select 1 from core.search_structured_value_segments where entry_id = $1::uuid', [
            inlineEntry?.entryId ?? '',
          ]),
        ).toEqual([]);
      }),
    );

    suite.effect('stores the first occurrence of a one-token role at the offsets the F0 builder states', () =>
      Effect.gen(function* firstOccurrence() {
        const { admin, runtime } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const document: CoreSearchStructuredDocument = {
          codes: [],
          facets: [],
          fields: [
            {
              role: 'title',
              source: { fact: 'party.name', grants: { display: true, match: true }, revision: '7' },
              text: 'Alpha',
            },
          ],
          members: [],
          metrics: [],
        };
        const occurrences = occurrenceRows(document);
        expect(occurrences).toEqual([expect.objectContaining({ position_from: 0, position_to: 0 })]);
        expect(
          yield* writeStaff(runtime, target, {
            entry: entryOf({ fingerprint: 'one-token', legalEntityId: entityA, occurrences }),
            resourceId: 'one-token',
            version: '1',
          }).pipe(inSession(runtime, tenantA)),
        ).toEqual(applied);
        const [stored] = yield* entriesOf(target.scopeId, 'one-token');
        expect(
          yield* admin.unsafe<{ positionFrom: number; positionTo: number; role: string; slot: number }>(
            `select position_from as "positionFrom", position_to as "positionTo", field_role as role, field_slot as slot
               from core.search_structured_occurrences where entry_id = $1::uuid`,
            [stored?.entryId ?? ''],
          ),
        ).toEqual([{ positionFrom: 0, positionTo: 0, role: 'title', slot: 0 }]);
      }),
    );

    suite.effect('stores the owner source revision on the entry of every target epoch', () =>
      Effect.gen(function* sourceRevision() {
        const { admin, runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, sharedUnit, '1', '2');
        yield* writeStaff(runtime, target, {
          entry: entryOf({ fingerprint: 'r7', legalEntityId: entityA, sourceRevision: 'rev-7' }),
          resourceId: 'revised',
          version: '3',
        }).pipe(session);
        const revised = yield* entriesOf(target.scopeId, 'revised');
        expect(revised.map(({ sourceRevision: revision, unitEpoch }) => ({ revision, unitEpoch }))).toEqual([
          { revision: 'rev-7', unitEpoch: '1' },
          { revision: 'rev-7', unitEpoch: '2' },
        ]);
        expect(
          yield* admin.unsafe<{ factRevision: string }>(
            `select fact_revision as "factRevision" from core.search_structured_occurrences
              where entry_id = any($1::uuid[]) order by entry_id`,
            [`{${revised.map(({ entryId }) => entryId).join(',')}}`],
          ),
        ).toEqual([{ factRevision: 'f-1' }, { factRevision: 'f-1' }]);
        yield* writeStaff(runtime, target, {
          entry: entryOf({ fingerprint: 'plain', legalEntityId: entityA }),
          resourceId: 'plain',
          version: '1',
        }).pipe(session);
        expect((yield* entriesOf(target.scopeId, 'plain')).map(({ sourceRevision: revision }) => revision)).toEqual([
          null,
          null,
        ]);
      }),
    );

    suite.effect('judges the ownership of every target epoch before any version', () =>
      Effect.gen(function* ownershipFirst() {
        const { party } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, partyUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        const ofEntityA = inGatewayScope(party, yield* partyGrant(entityA));
        // Serving epoch 1 holds entity A's version 5; building epoch 2 holds entity B's version 5.
        yield* writeStaff(party, target, {
          entry: entryOf({ fingerprint: 'a5', legalEntityId: entityA }),
          resourceId: 'split',
          version: '5',
        }).pipe(tenantWide);
        const splitEpoch = (yield* changeEpoch(party, target, 'begin').pipe(tenantWide))?.buildingEpoch ?? '';
        yield* writeStaff(party, target, {
          entry: entryOf({ fingerprint: 'b5', legalEntityId: entityB }),
          rebuildEpoch: splitEpoch,
          resourceId: 'split',
          version: '5',
        }).pipe(tenantWide);
        // Entity A's version 5 in both epochs: the control whose refusal is the stale version.
        yield* writeStaff(party, target, {
          entry: entryOf({ fingerprint: 's5', legalEntityId: entityA }),
          resourceId: 'same',
          version: '5',
        }).pipe(tenantWide);
        const stateOf = (resourceId: string) =>
          Effect.all({
            entries: entriesOf(target.scopeId, resourceId),
            ledger: ledgerOf(target.scopeId, resourceId),
          });
        const split = yield* stateOf('split');
        expect(split.entries.map(({ legalEntityId, unitEpoch }) => ({ legalEntityId, unitEpoch }))).toEqual([
          { legalEntityId: entityA, unitEpoch: '1' },
          { legalEntityId: entityB, unitEpoch: splitEpoch },
        ]);
        const same = yield* stateOf('same');
        const staleOf = (resourceId: string) => [
          sqlState(writeStaff(party, target, { legalEntityId: entityA, resourceId, version: '4' }).pipe(ofEntityA)),
          sqlState(
            writeStaff(party, target, {
              entry: entryOf({ fingerprint: 'a4', legalEntityId: entityA }),
              resourceId,
              version: '4',
            }).pipe(ofEntityA),
          ),
          sqlState(prepareStaff(party, target, { legalEntityId: entityA, resourceId, version: '4' }).pipe(ofEntityA)),
          sqlState(
            prepareStaff(party, target, {
              fingerprint: 'a4',
              legalEntityId: entityA,
              resourceId,
              version: '4',
            }).pipe(ofEntityA),
          ),
        ];
        // Entity B's live building entry refuses entity A before the stale version is judged.
        expect(yield* Effect.all(staleOf('split'))).toEqual([PRIVILEGE, PRIVILEGE, PRIVILEGE, PRIVILEGE]);
        expect(yield* stateOf('split')).toEqual(split);
        expect(yield* Effect.all(staleOf('same'))).toEqual([INVALID, INVALID, INVALID, INVALID]);
        expect(yield* stateOf('same')).toEqual(same);
      }),
    );

    suite.effect('prepares a write with the judgement of the write and writes nothing', () =>
      Effect.gen(function* preparation() {
        const { runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const upsert = { fingerprint: 'p1', legalEntityId: entityA, resourceId: 'prepared', version: '1' };
        expect(yield* prepareStaff(runtime, target, upsert).pipe(session)).toBe(true);
        expect(yield* ledgerOf(target.scopeId, 'prepared')).toEqual([]);
        expect(
          yield* writeStaff(runtime, target, { entry: entry('p1'), resourceId: 'prepared', version: '1' }).pipe(
            session,
          ),
        ).toEqual(applied);
        const stored = yield* ledgerOf(target.scopeId, 'prepared');
        expect(
          yield* Effect.all([
            prepareStaff(runtime, target, upsert).pipe(session),
            prepareStaff(runtime, target, { ...upsert, fingerprint: 'p2', version: '2' }).pipe(session),
            prepareStaff(runtime, target, { legalEntityId: entityA, resourceId: 'prepared', version: '2' }).pipe(
              session,
            ),
          ]),
        ).toEqual([false, true, true]);
        const refusals = [
          // The stored version with other content: another fingerprint, or a tombstone.
          prepareStaff(runtime, target, { ...upsert, fingerprint: 'other' }).pipe(session),
          prepareStaff(runtime, target, { legalEntityId: entityA, resourceId: 'prepared', version: '1' }).pipe(session),
          // A malformed preparation: no index profile, an upsert without its legal entity.
          prepareStaff(runtime, target, { ...upsert, profile: null, version: '3' }).pipe(session),
          prepareStaff(runtime, target, { fingerprint: 'p3', resourceId: 'prepared', version: '3' }).pipe(session),
          // A writer expecting another index profile than its scope's.
          prepareStaff(runtime, target, { ...upsert, profile: 'b'.repeat(64), version: '3' }).pipe(session),
          // A foreign tenant, a writer not bound to the login and a unit nobody registered.
          prepareStaff(runtime, target, { ...upsert, version: '3' }).pipe(inSession(runtime, tenantB)),
          prepareStaff(runtime, { ...target, unit: partyUnit }, { ...upsert, version: '3' }).pipe(session),
          prepareStaff(
            runtime,
            { ...target, unit: { ...sharedUnit, resourceType: 'catalog.unknown' } },
            { ...upsert, version: '3' },
          ).pipe(session),
        ];
        expect(yield* Effect.forEach(refusals, sqlState, { concurrency: 1 })).toEqual([
          INVALID,
          INVALID,
          INVALID,
          INVALID,
          STATE,
          PRIVILEGE,
          PRIVILEGE,
          NOT_PROVISIONED,
        ]);
        expect(yield* ledgerOf(target.scopeId, 'prepared')).toEqual(stored);
        // A unit with no open epoch takes nothing.
        const unopened = yield* staffTarget(tenantA, sharedUnit, '0', null);
        expect(yield* prepareStaff(runtime, unopened, upsert).pipe(session)).toBe(false);
      }),
    );

    suite.effect('stores per-key summaries and keyed sets with their entry and removes them with it', () =>
      Effect.gen(function* summariesAndSets() {
        const { admin, runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const [red = 0, blue = 0] = yield* staffKeys(runtime, target, [
          termKey('colour', 'red'),
          termKey('colour', 'blue'),
        ]).pipe(session);
        const summaries: readonly SummaryRow[] = [
          { key: 'colour', kind: 'terms', metric: null, state: 'uniform', value_count: 2 },
          { key: 'price', kind: 'metric', metric: '12.5', state: 'uniform', value_count: 0 },
          { key: 'rating', kind: 'metric', metric: null, state: 'uniform', value_count: 0 },
          { key: 'weight/kg', kind: 'number', metric: null, state: 'varying', value_count: 0 },
        ];
        const uniformColour: ValueSegmentRow = {
          facet_key: 'colour',
          first_slot: 0,
          key_ids: [red, blue],
          member_ordinal: 0,
          num_values: null,
          value_kind: 2,
          value_level: 3,
        };
        // 2,451 direct categories: 39 bounded segments in slot order.
        const categories = Array.from({ length: 2451 }, (_, index) => uid(100_000 + index));
        const segments: readonly KeyedSetSegmentRow[] = Array.from(
          { length: Math.ceil(categories.length / 64) },
          (_, index) => ({
            first_slot: index * 64,
            key: 'commerce.direct-category',
            values: categories.slice(index * 64, index * 64 + 64),
          }),
        );
        const keyedSets: readonly KeyedSetRow[] = [
          { basis: 'classification-7', key: 'commerce.direct-category', value_count: categories.length },
          { basis: 'classification-7', key: 'commerce.empty', value_count: 0 },
        ];
        expect(
          yield* writeStaff(runtime, target, {
            entry: entryOf({
              fingerprint: 's1',
              keyedSets,
              keyedSetSegments: segments,
              legalEntityId: entityA,
              members: [memberOf(0), memberOf(1)],
              summaries,
              valueSegments: [uniformColour],
            }),
            resourceId: 'summarized',
            version: '1',
          }).pipe(session),
        ).toEqual(applied);
        const [stored] = yield* entriesOf(target.scopeId, 'summarized');
        const entryId = stored?.entryId ?? '';
        expect(
          yield* admin.unsafe<{ count: number; key: string; kind: string; metric: string | null; state: string }>(
            `select summary_kind as kind, summary_key as key, state, value_count as count, metric_value::text as metric
                   from core.search_structured_value_summaries where entry_id = $1::uuid order by summary_kind, summary_key`,
            [entryId],
          ),
        ).toEqual([
          { count: 0, key: 'price', kind: 'metric', metric: '12.5', state: 'uniform' },
          { count: 0, key: 'rating', kind: 'metric', metric: null, state: 'uniform' },
          { count: 0, key: 'weight/kg', kind: 'number', metric: null, state: 'varying' },
          { count: 2, key: 'colour', kind: 'terms', metric: null, state: 'uniform' },
        ]);
        expect(
          yield* admin.unsafe<{ ids: string; summaryKind: string }>(
            `select summary_kind as "summaryKind", key_ids::text as ids from core.search_structured_value_segments
                  where entry_id = $1::uuid and value_level = 3`,
            [entryId],
          ),
        ).toEqual([{ ids: idList([red, blue]), summaryKind: 'terms' }]);
        expect(
          yield* admin.unsafe<{ basis: string; count: number; key: string; stored: number; values: string[] | null }>(
            `select k.set_key as key, k.basis, k.value_count as count,
                        (select count(*)::integer from core.search_structured_keyed_set_segments as s
                          where s.entry_id = k.entry_id and s.set_key = k.set_key) as stored,
                        (select array_agg(v.value order by s.first_slot, v.position)
                           from core.search_structured_keyed_set_segments as s,
                                unnest(s.set_values) with ordinality as v(value, position)
                          where s.entry_id = k.entry_id and s.set_key = k.set_key) as values
                   from core.search_structured_keyed_sets as k where k.entry_id = $1::uuid order by k.set_key`,
            [entryId],
          ),
        ).toEqual([
          {
            basis: 'classification-7',
            count: categories.length,
            key: 'commerce.direct-category',
            stored: 39,
            values: categories,
          },
          { basis: 'classification-7', count: 0, key: 'commerce.empty', stored: 0, values: null },
        ]);

        // A uniform value set without its summary, a uniform term summary without values and an
        // oversized set segment are refused; the refused write leaves the stored entry as it was.
        const refused = [
          entryOf({ fingerprint: 's2', legalEntityId: entityA, valueSegments: [uniformColour] }),
          entryOf({
            fingerprint: 's2',
            legalEntityId: entityA,
            summaries: [{ key: 'colour', kind: 'terms', metric: null, state: 'uniform', value_count: 0 }],
          }),
          entryOf({
            fingerprint: 's2',
            keyedSets: [{ basis: 'classification-7', key: 'commerce.direct-category', value_count: 65 }],
            keyedSetSegments: [{ first_slot: 0, key: 'commerce.direct-category', values: categories.slice(0, 65) }],
            legalEntityId: entityA,
          }),
        ];
        expect(
          yield* Effect.forEach(
            refused,
            (refusedEntry) =>
              sqlConstraint(
                writeStaff(runtime, target, { entry: refusedEntry, resourceId: 'summarized', version: '2' }).pipe(
                  session,
                ),
              ),
            { concurrency: 1 },
          ),
        ).toEqual([
          { code: FOREIGN_KEY, constraint: 'core_search_structured_value_segments_summary_fk' },
          { code: CHECK, constraint: 'core_search_structured_value_summaries_ck' },
          { code: CHECK, constraint: 'core_search_structured_keyed_set_segments_ck' },
        ]);
        expect(yield* entriesOf(target.scopeId, 'summarized')).toEqual([stored]);

        // A replacement without summaries or sets, then a tombstone: nothing of the old entry stays.
        const childRows = () =>
          admin.unsafe<{ rows: number }>(
            `select ((select count(*) from core.search_structured_value_summaries where entry_id = $1::uuid)
                       + (select count(*) from core.search_structured_value_segments where entry_id = $1::uuid)
                       + (select count(*) from core.search_structured_keyed_sets where entry_id = $1::uuid)
                       + (select count(*) from core.search_structured_keyed_set_segments where entry_id = $1::uuid))::integer
                         as rows`,
            [entryId],
          );
        expect(
          yield* writeStaff(runtime, target, { entry: entry('s2'), resourceId: 'summarized', version: '2' }).pipe(
            session,
          ),
        ).toEqual(applied);
        expect(yield* childRows()).toEqual([{ rows: 0 }]);
        expect(
          yield* writeStaff(runtime, target, { legalEntityId: entityA, resourceId: 'summarized', version: '3' }).pipe(
            session,
          ),
        ).toEqual(applied);
        expect(yield* entriesOf(target.scopeId, 'summarized')).toEqual([]);
      }),
    );

    suite.effect('stores a name of any length: the order index holds only a bounded prefix', () =>
      Effect.gen(function* longNames() {
        const { admin, runtime } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        // 6,000 UTF-8 bytes each: far beyond one btree tuple, so only a prefix may be indexed.
        const title = 'ž'.repeat(3000);
        expect(
          yield* writeStaff(runtime, target, {
            entry: entryOf({ fingerprint: 'long', legalEntityId: entityA, titleKey: title }),
            resourceId: '漢'.repeat(300),
            version: '1',
          }).pipe(inSession(runtime, tenantA)),
        ).toEqual(applied);
        expect(
          yield* admin.unsafe<{ bytes: number }>(
            `select octet_length(title_key) as bytes from core.search_structured_entries
                  where scope_id = $1::bigint`,
            [target.scopeId],
          ),
        ).toEqual([{ bytes: 6000 }]);
        expect(
          yield* admin.unsafe<{ definition: string }>(
            `select pg_get_indexdef(i.indexrelid) as definition from pg_catalog.pg_index as i
                   join pg_catalog.pg_class as c on c.oid = i.indexrelid
                  where c.relname in ('core_search_structured_entries_title_prefix_idx', 'core_search_structured_entries_order_idx')`,
          ),
        ).toEqual([{ definition: expect.stringContaining('"left"(title_key, 128) COLLATE "C"') }]);
      }),
    );

    suite.effect('refuses every backfill of a company-selected session and keeps tenant-wide rebuilds working', () =>
      Effect.gen(function* companyBackfill() {
        const { party } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, partyUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        const ofEntityA = inGatewayScope(party, yield* partyGrant(entityA));
        // Entity B's resource is only in the serving epoch; the new building epoch holds nothing yet.
        yield* writeStaff(party, target, ofB('1')).pipe(tenantWide);
        const building = (yield* changeEpoch(party, target, 'begin').pipe(tenantWide))?.buildingEpoch ?? '';
        const before = yield* tenantRows(tenantA);
        const own = { entry: entryOf({ fingerprint: 'own', legalEntityId: entityA }), resourceId: 'own', version: '1' };
        const backfills = [
          // Entity A backfilling entity B's resource into the empty building epoch.
          sqlState(writeStaff(party, target, { ...ofB('2', entityA), rebuildEpoch: building }).pipe(ofEntityA)),
          // A backfill writes every company's resources of the unit: even entity A's own is refused.
          sqlState(writeStaff(party, target, { ...own, rebuildEpoch: building }).pipe(ofEntityA)),
          sqlState(
            prepareStaff(party, target, {
              fingerprint: 'own',
              legalEntityId: entityA,
              rebuildEpoch: building,
              resourceId: 'own',
              version: '1',
            }).pipe(ofEntityA),
          ),
        ];
        expect(yield* Effect.all(backfills)).toEqual([PRIVILEGE, PRIVILEGE, PRIVILEGE]);
        expect(yield* tenantRows(tenantA)).toEqual(before);
        // The tenant-wide rebuild backfills entity B's resource and flips.
        expect(yield* writeStaff(party, target, { ...ofB('1'), rebuildEpoch: building }).pipe(tenantWide)).toEqual(
          applied,
        );
        expect(yield* changeEpoch(party, target, 'flip', building, '1').pipe(tenantWide)).toEqual({
          buildingEpoch: null,
          servingEpoch: building,
        });
        expect(
          (yield* entriesOf(target.scopeId, 'of-b')).map(({ legalEntityId, unitEpoch }) => ({
            legalEntityId,
            unitEpoch,
          })),
        ).toEqual([
          { legalEntityId: entityB, unitEpoch: '1' },
          { legalEntityId: entityB, unitEpoch: building },
        ]);
      }),
    );

    suite.effect('keeps the owner of a resource on its tombstone and checks it before any version', () =>
      Effect.gen(function* tombstoneOwners() {
        const { party, runtime } = yield* StaffStorage;
        const target = yield* staffTarget(tenantA, partyUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        const ofEntityA = inGatewayScope(party, yield* partyGrant(entityA));
        const ofEntityB = inGatewayScope(party, yield* partyGrant(entityB));
        // Entity B writes and deletes its resource.
        expect(yield* writeStaff(party, target, ofB('1')).pipe(ofEntityB)).toEqual(applied);
        expect(
          yield* writeStaff(party, target, { legalEntityId: entityB, resourceId: 'of-b', version: '2' }).pipe(
            ofEntityB,
          ),
        ).toEqual(applied);
        const deleted = [{ legalEntityId: entityB, live: false, unitEpoch: '1', version: '2' }];
        expect(yield* ownersOf(target.scopeId, 'of-b')).toEqual(deleted);
        // Entity A takes over the deleted resource neither by a tombstone nor by an upsert of a higher
        // version, and no session, tenant-wide included, names another owner on a tombstone.
        const takeovers = [
          sqlState(
            writeStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '9' }).pipe(ofEntityA),
          ),
          sqlState(writeStaff(party, target, ofB('9', entityA)).pipe(ofEntityA)),
          sqlState(
            prepareStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '9' }).pipe(ofEntityA),
          ),
          sqlState(
            writeStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '9' }).pipe(tenantWide),
          ),
        ];
        expect(yield* Effect.all(takeovers)).toEqual([PRIVILEGE, PRIVILEGE, PRIVILEGE, INVALID]);
        expect(yield* ownersOf(target.scopeId, 'of-b')).toEqual(deleted);
        // Entity B unarchives its resource with its next version.
        expect(yield* writeStaff(party, target, ofB('3')).pipe(ofEntityB)).toEqual(applied);
        // A tenant-wide upsert moves the resource to entity A; its tombstone then names entity A.
        expect(yield* writeStaff(party, target, ofB('4', entityA)).pipe(tenantWide)).toEqual(applied);
        expect(
          yield* sqlState(
            writeStaff(party, target, { legalEntityId: entityB, resourceId: 'of-b', version: '5' }).pipe(tenantWide),
          ),
        ).toBe(INVALID);
        expect(
          yield* writeStaff(party, target, { legalEntityId: entityA, resourceId: 'of-b', version: '5' }).pipe(
            ofEntityA,
          ),
        ).toEqual(applied);
        expect(yield* ownersOf(target.scopeId, 'of-b')).toEqual([
          { legalEntityId: entityA, live: false, unitEpoch: '1', version: '5' },
        ]);

        // A first seen tombstone keeps the owner it names in both open epochs, and a company that is
        // not that owner cannot take the resource in either.
        const building = (yield* changeEpoch(party, target, 'begin').pipe(tenantWide))?.buildingEpoch ?? '';
        expect(
          yield* writeStaff(party, target, { legalEntityId: entityB, resourceId: 'first-seen', version: '1' }).pipe(
            ofEntityB,
          ),
        ).toEqual(applied);
        const firstSeen = [
          { legalEntityId: entityB, live: false, unitEpoch: '1', version: '1' },
          { legalEntityId: entityB, live: false, unitEpoch: building, version: '1' },
        ];
        expect(yield* ownersOf(target.scopeId, 'first-seen')).toEqual(firstSeen);
        expect(
          yield* sqlState(
            writeStaff(party, target, {
              entry: entryOf({ fingerprint: 'fa', legalEntityId: entityA }),
              resourceId: 'first-seen',
              version: '2',
            }).pipe(ofEntityA),
          ),
        ).toBe(PRIVILEGE);
        expect(yield* ownersOf(target.scopeId, 'first-seen')).toEqual(firstSeen);

        // A forbidden unit's resources belong to the tenant, an optional unit's to their company or
        // the tenant: a tombstone names exactly the stored owner, null included.
        const session = inSession(runtime, tenantA);
        const forbidden = yield* registerUnit(
          tenantA,
          yield* createScope(tenantA, 'staff'),
          sharedUnit,
          '1',
          null,
          'forbidden',
        );
        const tenantOwned = { entry: entry('t1'), legalEntityId: null, resourceId: 'tenant-owned', version: '1' };
        expect(yield* writeStaff(runtime, forbidden, tenantOwned).pipe(session)).toEqual(applied);
        expect(
          yield* sqlState(
            writeStaff(runtime, forbidden, { legalEntityId: entityA, resourceId: 'tenant-owned', version: '2' }).pipe(
              session,
            ),
          ),
        ).toBe(INVALID);
        expect(
          yield* writeStaff(runtime, forbidden, { legalEntityId: null, resourceId: 'tenant-owned', version: '2' }).pipe(
            session,
          ),
        ).toEqual(applied);
        const optional = yield* registerUnit(
          tenantA,
          yield* createScope(tenantA, 'staff'),
          sharedUnit,
          '1',
          null,
          'optional',
        );
        expect(yield* writeStaff(runtime, optional, tenantOwned).pipe(session)).toEqual(applied);
        expect(
          yield* writeStaff(runtime, optional, { entry: entry('c1'), resourceId: 'company-owned', version: '1' }).pipe(
            session,
          ),
        ).toEqual(applied);
        const optionalTombstones = [
          writeStaff(runtime, optional, { legalEntityId: entityA, resourceId: 'tenant-owned', version: '2' }),
          writeStaff(runtime, optional, { legalEntityId: null, resourceId: 'company-owned', version: '2' }),
        ];
        expect(
          yield* Effect.forEach(optionalTombstones, (write) => sqlState(write.pipe(session)), { concurrency: 1 }),
        ).toEqual([INVALID, INVALID]);
        expect(
          yield* Effect.all([
            writeStaff(runtime, optional, { legalEntityId: null, resourceId: 'tenant-owned', version: '2' }).pipe(
              session,
            ),
            writeStaff(runtime, optional, { legalEntityId: entityA, resourceId: 'company-owned', version: '2' }).pipe(
              session,
            ),
          ]),
        ).toEqual([applied, applied]);
        expect([
          ...(yield* ownersOf(optional.scopeId, 'company-owned')),
          ...(yield* ownersOf(optional.scopeId, 'tenant-owned')),
        ]).toEqual([
          { legalEntityId: entityA, live: false, unitEpoch: '1', version: '2' },
          { legalEntityId: null, live: false, unitEpoch: '1', version: '2' },
        ]);
      }),
    );

    suite.effect('never lets a company-selected session move a resource between the tenant and its company', () =>
      Effect.gen(function* companyAttribution() {
        const { runtime } = yield* StaffStorage;
        const tenantWide = inSession(runtime, tenantA);
        const ofEntityA = inSession(runtime, tenantA, entityA);
        // An optional unit with both epochs open: every write targets the serving and the building epoch.
        const optional = yield* registerUnit(
          tenantA,
          yield* createScope(tenantA, 'staff'),
          sharedUnit,
          '1',
          '2',
          'optional',
        );
        const owners = (resourceId: string) => epochOwnersOf(optional.scopeId, resourceId);
        expect(yield* writeStaff(runtime, optional, upsertOf('tenant-owned', '1', null)).pipe(tenantWide)).toEqual(
          applied,
        );
        expect(yield* writeStaff(runtime, optional, upsertOf('company-owned', '1', entityA)).pipe(tenantWide)).toEqual(
          applied,
        );
        const before = yield* tenantRows(tenantA);
        const transitions = [
          // The tenant's resource to entity A, and entity A's own resource to the tenant.
          sqlState(writeStaff(runtime, optional, upsertOf('tenant-owned', '2', entityA)).pipe(ofEntityA)),
          sqlState(writeStaff(runtime, optional, upsertOf('company-owned', '2', null)).pipe(ofEntityA)),
          sqlState(
            prepareStaff(runtime, optional, {
              fingerprint: 'tenant-owned-2',
              legalEntityId: entityA,
              resourceId: 'tenant-owned',
              version: '2',
            }).pipe(ofEntityA),
          ),
          sqlState(
            prepareStaff(runtime, optional, {
              fingerprint: 'company-owned-2',
              resourceId: 'company-owned',
              version: '2',
            }).pipe(ofEntityA),
          ),
        ];
        expect(yield* Effect.all(transitions)).toEqual(transitions.map(() => PRIVILEGE));
        expect(yield* tenantRows(tenantA)).toEqual(before);
        expect(yield* owners('tenant-owned')).toEqual(ownedBy(null));
        expect(yield* owners('company-owned')).toEqual(ownedBy(entityA));

        // Writes that keep the stored owner, the tenant included, stay allowed for the company.
        expect(yield* writeStaff(runtime, optional, upsertOf('tenant-owned', '2', null)).pipe(ofEntityA)).toEqual(
          applied,
        );
        expect(yield* writeStaff(runtime, optional, upsertOf('company-owned', '2', entityA)).pipe(ofEntityA)).toEqual(
          applied,
        );
        // A tenant-wide upsert reassigns the resource in both epochs.
        expect(yield* writeStaff(runtime, optional, upsertOf('tenant-owned', '3', entityA)).pipe(tenantWide)).toEqual(
          applied,
        );
        expect(yield* owners('tenant-owned')).toEqual(ownedBy(entityA));
        expect(yield* owners('company-owned')).toEqual(ownedBy(entityA));
      }),
    );

    suite.effect('refuses a live entry without a summaries array and stores an entry with none', () =>
      Effect.gen(function* summariesRequired() {
        const { admin, runtime } = yield* StaffStorage;
        const session = inSession(runtime, tenantA);
        const target = yield* staffTarget(tenantA, sharedUnit, '1', null);
        const document = entryOf({ fingerprint: 'sum', legalEntityId: entityA });
        const without = (key: string) => Object.fromEntries(Object.entries(document).filter(([name]) => name !== key));
        const before = yield* tenantRows(tenantA);
        const malformed = [
          without('summaries'),
          { ...document, summaries: null },
          { ...document, summaries: {} },
          { ...document, summaries: 'none' },
          without('typo_terms'),
          { ...document, typo_terms: [{ delete_keys: [], term: 'warehouse' }] },
          { ...document, typo_terms: [{ term: 'ware' }] },
          { ...document, typo_terms: ['warehouse'] },
          // Outside the folded vocabulary domain: a capital, a precomposed and a decomposed accented
          // letter, and full-width compatibility letters.
          { ...document, typo_terms: [{ term: 'WAREHOUSE' }] },
          { ...document, typo_terms: [{ term: 'žluťoučký' }] },
          { ...document, typo_terms: [{ term: 'z\u030Clutoucky' }] },
          { ...document, typo_terms: [{ term: 'ｗａｒｅｈｏｕｓｅ' }] },
        ];
        expect(
          yield* Effect.forEach(
            malformed,
            (refused) =>
              Effect.flatMap(encodeJson(refused), (raw) =>
                sqlState(writeRawStaff(runtime, target, 'summaries', raw).pipe(session)),
              ),
            { concurrency: 1 },
          ),
        ).toEqual(malformed.map(() => INVALID));
        expect(yield* tenantRows(tenantA)).toEqual(before);
        // [] is the summaries of an entry without any summary key; a null document is a tombstone.
        const empty = yield* encodeJson({ ...document, summaries: [] });
        expect(yield* writeRawStaff(runtime, target, 'summaries', empty).pipe(session)).toEqual([applied]);
        expect(yield* ledgerOf(target.scopeId, 'summaries')).toEqual([
          { fingerprint: 'sum', live: true, unitEpoch: '1', version: '1' },
        ]);
        // Every folded term the producer emits is taken: several scripts, and the four words U+FDFA
        // folds to (a one-letter token whose folded form holds spaces).
        const folded = ['zlutoucky', 'straße', 'привіт', 'σισυφος', normalizeLexicalText('\uFDFA')];
        expect(
          yield* writeStaff(runtime, target, {
            entry: entryOf({ fingerprint: 'folded', legalEntityId: entityA, typoTerms: folded }),
            resourceId: 'folded',
            version: '1',
          }).pipe(session),
        ).toEqual(applied);
        expect(
          yield* admin.unsafe<{ term: string }>(
            `select term from core.search_structured_typo_terms where scope_id = $1::bigint order by term collate "C"`,
            [target.scopeId],
          ),
        ).toEqual(folded.toSorted().map((term) => ({ term })));
      }),
    );

    suite.effect('derives the staff typo keys of a term on the trusted side, exactly as typoIndexKeys does', () =>
      Effect.gen(function* typoKeys() {
        const { admin, party, runtime } = yield* StaffStorage;
        const scopeId = yield* createScope(tenantA, 'staff');
        // Below and at the two-deletion threshold, repeated letters (duplicate delete strings),
        // multi-byte letters of several scripts and the longest vocabulary term.
        const terms = [
          'aaaaaaaa',
          'aaaaaaaaa',
          'abcdefgh',
          'abcdefghi',
          'žluťoučký',
          'привіт',
          'straße',
          'αβγδεζηθικ',
          '漢字漢字漢字',
          'abcdefghijklmnopqrstuvwxyzabcdef',
          // A one-letter token whose folded form is four words: spaces are hashed like any byte.
          normalizeLexicalText('\uFDFA'),
        ];
        expect(yield* Effect.forEach(terms, (term) => derivedTypoKeys(scopeId, term), { concurrency: 1 })).toEqual(
          terms.map((term) => applicationTypoKeys(scopeId, term)),
        );
        expect(yield* sqlState(derivedTypoKeys(scopeId, 'abcd'))).toBe(INVALID);

        // Two owners of one scope contribute the same term. The owner whose entry the caller cannot
        // see writes it first and cannot choose its keys; the visible owner's entry is found by the
        // keys Core derived, whoever wrote the term first.
        const hidden = yield* registerUnit(tenantA, scopeId, partyUnit, '1', null);
        const visible = yield* registerUnit(tenantA, scopeId, sharedUnit, '1', null);
        const tenantWide = inGatewayScope(party, yield* partyGrant());
        const forged = {
          ...termUpsert('hidden', 'warehouse').entry,
          typo_terms: [{ delete_keys: [], term: 'warehouse' }],
        };
        expect(
          yield* sqlState(
            writeStaff(party, hidden, { entry: forged, resourceId: 'hidden', version: '1' }).pipe(tenantWide),
          ),
        ).toBe(INVALID);
        expect(yield* writeStaff(party, hidden, termUpsert('hidden', 'warehouse')).pipe(tenantWide)).toEqual(applied);
        expect(
          yield* writeStaff(runtime, visible, termUpsert('visible', 'warehouse')).pipe(inSession(runtime, tenantA)),
        ).toEqual(applied);
        const stored = yield* admin.unsafe<{ id: number; keys: readonly string[] }>(
          `select term_id as id, delete_keys::text[] as keys from core.search_structured_typo_terms
            where scope_id = $1::bigint and term = 'warehouse'`,
          [scopeId],
        );
        expect(stored).toEqual([{ id: expect.any(Number), keys: applicationTypoKeys(scopeId, 'warehouse') }]);
        // The reader identity probes the dictionary with the keys of the misspelled query token, as
        // the structured reader does, and reaches the term through the visible owner's entry.
        const probe = `{${typoQueryKeys(scopeId, 'warehousr', 1).join(',')}}`;
        expect(
          yield* runtime
            .unsafe<{ resourceId: string; term: string }>(
              `select t.term, e.resource_id as "resourceId"
                 from core.search_structured_typo_lookup($1::uuid, $2::bigint, $3::bigint[]) as t
                 join core.search_structured_typo_terms as d
                   on d.tenant_id = $1::uuid and d.scope_id = $2::bigint and d.term = t.term
                 join core.search_structured_entries as e
                   on e.tenant_id = $1::uuid and e.scope_id = $2::bigint and d.term_id = any(e.typo_term_ids)
                 join core.search_structured_units as u
                   on u.tenant_id = e.tenant_id and u.scope_id = e.scope_id and u.unit_id = e.unit_id
                      and u.serving_epoch = e.unit_epoch
                where u.writer_module_key = $4`,
              [tenantA, scopeId, probe, visible.unit.writer],
            )
            .pipe(inSession(runtime, tenantA)),
        ).toEqual([{ resourceId: 'visible', term: 'warehouse' }]);
        expect(
          [...(yield* entriesOf(scopeId, 'hidden')), ...(yield* entriesOf(scopeId, 'visible'))].map(
            ({ typoTermIds }) => typoTermIds,
          ),
        ).toEqual([`{${stored[0]?.id ?? ''}}`, `{${stored[0]?.id ?? ''}}`]);
      }),
    );

    suite.effect('binds every staff operation to the live registration of its unit and to its generation', () =>
      Effect.gen(function* registrations() {
        const { admin, runtime } = yield* StaffStorage;
        const crypto = yield* SecureRandom.SecureRandom;
        const session = inSession(runtime, tenantA);
        const resolveScope = (generationKey: string | null) => staffScopes(runtime, generationKey).pipe(session);
        // A generation rollover that keeps the index profile: a generation never resolves to the
        // scope of another one.
        const generationOne = yield* crypto.uuidV4();
        const generationTwo = yield* crypto.uuidV4();
        const first = yield* createScope(tenantA, 'staff', generationOne);
        const second = yield* createScope(tenantA, 'staff', generationTwo);
        const previous = yield* registerUnit(tenantA, first, sharedUnit, '1', null);
        const current = yield* registerUnit(tenantA, second, sharedUnit, '0', null);
        expect(yield* resolveScope(generationTwo)).toEqual([second]);
        expect(yield* sqlState(resolveScope(null))).toBe(INVALID);
        // Reconciling the module in the new generation retires its previous-generation unit
        // (provisionOntosSearchStaffCorpus, under the tenant lock). A delayed writer of the previous
        // generation then resolves no scope, and its writes, key allocations and epoch commands are
        // refused as not provisioned, while the current generation is unchanged.
        expect(
          yield* runtime
            .unsafe('delete from core.search_structured_units where scope_id = $1::bigint returning unit_id', [first])
            .pipe(session),
        ).toHaveLength(1);
        expect(yield* resolveScope(generationOne)).toEqual([]);
        const delayed = [
          sqlState(
            writeStaff(runtime, previous, { entry: entry('old'), resourceId: 'old', version: '1' }).pipe(session),
          ),
          sqlState(staffKeys(runtime, previous, [termKey('category', 'books')]).pipe(session)),
          sqlState(changeEpoch(runtime, previous, 'begin').pipe(session)),
        ];
        expect(yield* Effect.all(delayed)).toEqual(delayed.map(() => NOT_PROVISIONED));
        expect(yield* resolveScope(generationTwo)).toEqual([second]);

        // The registration of a unit never changes in place.
        expect(
          yield* sqlState(
            admin.unsafe(
              'update core.search_structured_units set registration_fingerprint = $2 where scope_id = $1::bigint',
              [second, 'd'.repeat(64)],
            ),
          ),
        ).toBe(STATE);

        // An unchanged registration keeps its unit and its epochs: its writer serves and writes on.
        const served = (yield* changeEpoch(runtime, current, 'begin').pipe(session))?.buildingEpoch ?? '';
        expect(
          yield* writeStaff(runtime, current, {
            entry: entry('k1'),
            rebuildEpoch: served,
            resourceId: 'kept',
            version: '1',
          }).pipe(session),
        ).toEqual(applied);
        expect(yield* changeEpoch(runtime, current, 'flip', served, '0').pipe(session)).toEqual({
          buildingEpoch: null,
          servingEpoch: served,
        });
        expect(
          yield* writeStaff(runtime, current, { entry: entry('k2'), resourceId: 'kept', version: '2' }).pipe(session),
        ).toEqual(applied);
        expect(yield* ledgerOf(second, 'kept')).toEqual([
          { fingerprint: 'k2', live: true, unitEpoch: served, version: '2' },
        ]);

        // A changed mapping is a new incarnation: Core replaces the unit, and for a writer still
        // deployed with the old registration it is not provisioned: every operation is refused,
        // delayed backfills and flips of the old incarnation's open build included.
        const abandoned = (yield* changeEpoch(runtime, current, 'begin').pipe(session))?.buildingEpoch ?? '';
        expect(
          yield* runtime
            .unsafe('delete from core.search_structured_units where scope_id = $1::bigint returning unit_id', [second])
            .pipe(session),
        ).toHaveLength(1);
        const replacement = yield* registerUnit(tenantA, second, sharedUnit, '0', null, 'required', 'd'.repeat(64));
        const stale = [
          sqlState(
            writeStaff(runtime, current, { entry: entry('k3'), resourceId: 'kept', version: '3' }).pipe(session),
          ),
          sqlState(
            writeStaff(runtime, current, { legalEntityId: entityA, resourceId: 'kept', version: '3' }).pipe(session),
          ),
          sqlState(
            writeStaff(runtime, current, {
              entry: entry('k3'),
              rebuildEpoch: abandoned,
              resourceId: 'kept',
              version: '3',
            }).pipe(session),
          ),
          sqlState(
            prepareStaff(runtime, current, {
              fingerprint: 'k3',
              legalEntityId: entityA,
              resourceId: 'kept',
              version: '3',
            }).pipe(session),
          ),
          sqlState(changeEpoch(runtime, current, 'flip', abandoned, served).pipe(session)),
          sqlState(changeEpoch(runtime, current, 'begin').pipe(session)),
          // A stale deployment allocates no dictionary key against the replacement unit.
          sqlState(staffKeys(runtime, current, [termKey('category', 'books')]).pipe(session)),
        ];
        expect(yield* Effect.all(stale)).toEqual(stale.map(() => NOT_PROVISIONED));

        // The replacement starts unserved: a live write takes nothing until its own rebuild, whose
        // epoch is fresh, never one of the old incarnation.
        expect(
          yield* writeStaff(runtime, replacement, { entry: entry('k3'), resourceId: 'kept', version: '3' }).pipe(
            session,
          ),
        ).toEqual(notApplied);
        const fresh = (yield* changeEpoch(runtime, replacement, 'begin').pipe(session))?.buildingEpoch ?? '';
        expect(BigInt(fresh)).toBeGreaterThan(BigInt(abandoned));
        expect(
          yield* writeStaff(runtime, replacement, {
            entry: entry('k3'),
            rebuildEpoch: fresh,
            resourceId: 'kept',
            version: '3',
          }).pipe(session),
        ).toEqual(applied);
        expect(yield* changeEpoch(runtime, replacement, 'flip', fresh, '0').pipe(session)).toEqual({
          buildingEpoch: null,
          servingEpoch: fresh,
        });

        // An exhausted epoch sequence refuses a begin and changes nothing.
        const [sequence] = yield* admin.unsafe<{ last: string }>(
          'select last_value::text as last from core.search_structured_staff_epoch_seq',
        );
        yield* admin.unsafe("select setval('core.search_structured_staff_epoch_seq', 9223372036854775807)");
        expect(yield* sqlState(changeEpoch(runtime, replacement, 'begin').pipe(session))).toBe('2200H');
        yield* admin.unsafe("select setval('core.search_structured_staff_epoch_seq', $1::bigint)", [
          sequence?.last ?? '',
        ]);
        expect(
          yield* admin.unsafe<EpochState>(
            `select serving_epoch::text as "servingEpoch", building_epoch::text as "buildingEpoch"
               from core.search_structured_units where scope_id = $1::bigint`,
            [second],
          ),
        ).toEqual([{ buildingEpoch: null, servingEpoch: fresh }]);
      }),
    );
  },
);
