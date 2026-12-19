import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Context, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { scopedRoutineInvokerFromTransaction } from '../../src/db/scoped-routine.ts';
import type { ScopedRoutineSqlExecution } from '../../src/db/scoped-routine.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AccessDeclarationSchema } from '../../src/authorization/access-declaration.ts';
import {
  coreSearchDocumentOccurrences,
  CoreSearchStaffEntryWriteColumnsSchema,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
  joinCoreSearchSlots,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffAliasWriteInput,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffLegalEntityScope,
  CoreSearchStaffUnitRegistration,
} from '../../src/search/foundation/contracts.ts';
import { CoreSearchStaffNotProvisioned } from '../../src/search/foundation/staff-not-provisioned.ts';
import type { CoreSearchStaffWriterService } from '../../src/search/foundation/staff-writer.ts';
import { ontosSearchCorpusDeployment } from '../../src/search/foundation/staff-corpus.ts';
import { provisionOntosSearchStaffCorpus } from '../../src/search/foundation/staff-provisioning.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../../src/search/projection.ts';
import type { CoreSearchProjectionUnavailableError, CoreSearchStructuredBinding } from '../../src/search/projection.ts';
import {
  buildStructuredIndexDocument,
  structuredDocumentValueKeys,
  structuredTitleKey,
} from '../../src/search/structured/build.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  CoreSearchStructuredDocumentSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredScopeIdSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import { makeInMemoryCoreSearchStaffCorpus } from '../../src/search/structured/in-memory.ts';
import {
  makePostgresCoreSearchStaffCorpus,
  makePostgresCoreSearchStaffEpochRetirement,
} from '../../src/search/structured/live.ts';
import {
  STRUCTURED_MAX_CODES,
  STRUCTURED_MAX_MEMBERS,
  structuredFacetUnitKey,
} from '../../src/search/structured/model.ts';
import type { MorphologyLexicon } from '../../src/search/structured/model.ts';
import { structuredKeyReference } from '../../src/search/structured/persistence.ts';
import {
  makeCoreSearchStaffWriter,
  makeCoreSearchStaffWriters,
} from '../../src/search/structured/persistence-write.ts';
import { STRUCTURED_KEY_KIND_NUMBER, STRUCTURED_KEY_KIND_TERM } from '../../src/search/structured/sql/candidates.ts';
import {
  STRUCTURED_VALUES_PRODUCT,
  structuredDocumentRows,
  structuredStaffEntryJson,
} from '../../src/search/structured/sql/write.ts';
import { registerTestGatewayScopeGrant } from '../../src/testing/gateway-scope-grant.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * The staff write path of E2 against a real PostgreSQL: the whole Core migration chain on a database
 * of this run's own, and the Party Registry request login with nothing in `core` but schema usage
 * and the migration's EXECUTE on the staff routines (no table privilege). Every write is the live
 * adapter (`makeCoreSearchStaffWriter`) on that login's own business transaction under an
 * established gateway scope; the stored rows are read back as the table owner, from a separate
 * connection.
 */
const databasePrefix = 'ontos_test_search_structured_write_';
const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const tenantA = uid(1);
const tenantB = uid(2);
const entityA = uid(11);
const entityB = uid(12);
const principalA = uid(21);

const PARTY = 'party.registry';
const ASSORTMENT = 'commerce.assortment';
const partyUnit = { moduleId: PARTY, resourceType: 'party.registry.party', writerModuleKey: PARTY };
const assortmentUnit = { moduleId: ASSORTMENT, resourceType: 'commerce.assortment.set', writerModuleKey: ASSORTMENT };
/** Units of the Party Registry writer with each company scope (F-8), all writable by the Party login. */
const counterpartyUnit = { moduleId: PARTY, resourceType: 'party.registry.counterparty', writerModuleKey: PARTY };
const contactUnit = { moduleId: PARTY, resourceType: 'party.registry.contact', writerModuleKey: PARTY };
const unprovisionedUnit = { moduleId: PARTY, resourceType: 'party.registry.unprovisioned', writerModuleKey: PARTY };
type StaffUnit = typeof partyUnit;

const TITLE = 'title';
const LABEL = 'variant-label';
const BODY = 'body';
const REVISION = '1';
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const HEAVY_TITLE = 'Souprava';

const profileInput: CoreSearchStructuredProfileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: TITLE, typo: true, weightClass: 'A' },
    { key: LABEL, typo: false, weightClass: 'B' },
    { key: BODY, typo: false, weightClass: 'C' },
  ],
};
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'ontos-search',
  consumerScope: 'staff-corpus',
  tenantId: tenantA,
});
const bindingOf = (input: CoreSearchStructuredProfileInput): CoreSearchStructuredBinding => {
  const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(input);
  return {
    fingerprint: coreSearchStructuredProfileFingerprint(profile),
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
};
const binding = bindingOf(profileInput);
/** The lexicon a build is given. */
interface LexiconOption {
  readonly lexicon?: MorphologyLexicon;
}
/** `binding` declares no analyzer, so its build is given no lexicon. */
const noLexicon: LexiconOption = {};
const morphologyBinding = bindingOf({
  ...profileInput,
  analyzer: {
    identity: {
      analyzerId: 'core.cs-inflection',
      analyzerVersion: '1',
      dictionaryId: 'core.cs-inflection-lexicon',
      dictionaryVersion: '2026-01-01.0a1b2c3d',
    },
    kind: 'morphology',
  },
});

/* The worst entry inside the bounds ------------------------------------------------------------ */

const word = (index: number): string =>
  `slovo${LETTERS[Math.floor(index / 676) % 26] ?? ''}${LETTERS[Math.floor(index / 26) % 26] ?? ''}${LETTERS[index % 26] ?? ''}`;
const memberKeyOf = (index: number): string => `variant-${index.toString().padStart(4, '0')}`;
const source = (fact: string) => ({ fact, grants: { display: true, match: true }, revision: REVISION });
type FacetValue = CoreSearchStructuredDocumentInput['facets'][number]['values'][number];
type StaffUpsertInput = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
const termValues = (prefix: string, count: number): readonly [FacetValue, ...FacetValue[]] => [
  { kind: 'term', value: `${prefix}0` },
  ...Array.from({ length: count - 1 }, (_, index): FacetValue => ({ kind: 'term', value: `${prefix}${index + 1}` })),
];

/**
 * 1,000 members (plus `extra.members`) with nine sourced label fields each, 70 own colors on the
 * first member, an own size and width; 4,000 sourced codes (plus `extra.codes`); 100 product
 * categories; eight product body fields of 1,700 words.
 */
const heavyStructured = (extra: { readonly codes?: number; readonly members?: number } = {}) => {
  const members = Array.from(
    { length: STRUCTURED_MAX_MEMBERS + (extra.members ?? 0) },
    (_, index): CoreSearchStructuredDocumentInput['members'][number] => ({
      facets: [
        ...(index === 0 ? [{ facet: 'color', values: termValues('c', 70) }] : []),
        { facet: 'size', values: [{ kind: 'term' as const, value: `s${index}` }] },
        { facet: 'width', values: [{ kind: 'number' as const, unit: 'cm', value: `${index}.5` }] },
      ],
      fields: Array.from({ length: 9 }, (__, field) => ({
        role: LABEL,
        source: source(`label-${index}-${field}`),
        text: `stitek ${word(index * 9 + field)}`,
      })),
      key: memberKeyOf(index),
      metrics: [{ key: 'price', value: { kind: 'known' as const, value: `${index + 1}.00` } }],
    }),
  );
  const codes = Array.from({ length: STRUCTURED_MAX_CODES + (extra.codes ?? 0) }, (_, index) => ({
    kind: 'sku',
    member: memberKeyOf(index % STRUCTURED_MAX_MEMBERS),
    source: source(`sku-${index}`),
    state: 'current' as const,
    target: memberKeyOf(index % STRUCTURED_MAX_MEMBERS),
    value: `SKU-${index.toString().padStart(5, '0')}`,
  }));
  const bodies = Array.from({ length: 8 }, (_, value) => ({
    role: BODY,
    source: source(`body-${value}`),
    text: Array.from({ length: 1700 }, (__, index) => word(value * 1700 + index)).join(' '),
  }));
  const structured: CoreSearchStructuredDocumentInput = {
    codes,
    facets: [
      { facet: 'category', values: termValues('k', 100) },
      { facet: 'weight', values: [{ kind: 'number' as const, unit: 'g', value: '250' }] },
    ],
    fields: [{ role: TITLE, source: source('title'), text: HEAVY_TITLE }, ...bodies],
    members,
    metrics: [],
  };
  return structured;
};

const columnsOf = (resourceId: string, legalEntityId: string) => ({
  legalEntityId,
  listAccess: { recordKey: resourceId, teamIds: [] },
  unit: partyUnit,
});
const upsertOf = (
  resourceId: string,
  version: string,
  structured: CoreSearchStructuredDocumentInput,
  legalEntityId = entityA,
  title = HEAVY_TITLE,
): StaffUpsertInput => ({
  columns: columnsOf(resourceId, legalEntityId),
  kind: 'upsert',
  resourceId,
  structured,
  title,
  version,
});
const small = (text: string): CoreSearchStructuredDocumentInput => ({
  codes: [],
  facets: [],
  fields: [{ role: TITLE, source: source('party-name'), text }],
  members: [],
  metrics: [],
});
const tombstoneOf = (resourceId: string, version: string, legalEntityId = entityA): CoreSearchStaffEntryWriteInput => ({
  kind: 'tombstone',
  legalEntityId,
  resourceId,
  unit: partyUnit,
  version,
});

/* The database ---------------------------------------------------------------------------------- */

interface WriteStorageService {
  readonly admin: PgClient.PgClient;
  readonly party: PgClient.PgClient;
}
class WriteStorage extends Context.Service<WriteStorage, WriteStorageService>()(
  '@app/core-runtime/tests/integration/search-structured-write.test/WriteStorage',
) {}

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

const makeWriteStorage = Effect.gen(function* writeStorage() {
  const identities = yield* loadDatabaseIdentityConnections();
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `${databasePrefix}${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const sourceAdmin = yield* makeTestPgClient(identities.admin.connectionString);
  yield* sourceAdmin.unsafe(`do $$
    begin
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
  yield* Effect.suspend(() =>
    migrate(migrations, {
      migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations_core',
    }),
  );
  yield* Effect.forEach(
    [
      // Schema usage only: the staff routines' EXECUTE is the migration's; no table privilege.
      'grant usage on schema core to party_registry_runtime',
      `insert into trust.gateway_audience_roles (audience, role_name)
         values ('party-registry', 'party_registry_runtime') on conflict do nothing`,
      'grant usage on schema trust to party_registry_runtime',
      'grant execute on function trust.establish_gateway_scope(text) to party_registry_runtime',
      `insert into core.tenants (tenant_id, slug, name, status, default_locale) values
         ('${tenantA}', 'write-a', 'Tenant A', 'active', 'cs'),
         ('${tenantB}', 'write-b', 'Tenant B', 'active', 'cs')`,
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values
         ('${entityA}', '${tenantA}', 'A s.r.o.', 'CZ', '20000001', 'active'),
         ('${entityB}', '${tenantA}', 'B s.r.o.', 'CZ', '20000002', 'active')`,
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${principalA}', '${tenantA}', 'human', 'Operator', 'active')`,
    ],
    (statement) => admin.unsafe(statement),
    { concurrency: 1, discard: true },
  );
  return {
    admin,
    party: yield* makeTestPgClient(
      replacedDatabase(identities.runtime.party_registry_request.connectionString, database),
    ),
  } satisfies WriteStorageService;
});

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * The indexed registration of `unit` with company scope `legalEntityScope`: its title, label and
 * body fields, listed under the unit's own LIST read with no field gate.
 */
const baseRegistration = (
  unit: StaffUnit,
  legalEntityScope: CoreSearchStaffLegalEntityScope,
): CoreSearchStaffUnitRegistration => ({
  declaration: {
    dimensions: legalEntityScope === 'forbidden' ? ['record-key'] : ['legal-entity', 'record-key'],
    exactLookup: false,
    fieldGrantsInexpressible: false,
    legalEntityScope,
    searchable: true,
  },
  fields: { body: [BODY], identifiers: [], secondary: [LABEL], title: TITLE },
  listRead: {
    accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
      key: `${unit.resourceType}.staff.list`,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'staff-write', level: 'basic' },
      risk: 'routine',
      selectors: [],
    }),
    accessFieldGroups: [],
    fieldGates: [TITLE, LABEL, BODY].map((field) => ({ field, gates: [] })),
    readKey: `${unit.resourceType}.staff.list`,
  },
  unit,
});

const scopedRegistration = (
  unit: StaffUnit,
  legalEntityScope: CoreSearchStaffLegalEntityScope,
  relations?: readonly StaffUnit[],
): CoreSearchStaffUnitRegistration => {
  const registration = baseRegistration(unit, legalEntityScope);
  return relations === undefined ? registration : { ...registration, relations };
};

/**
 * A staff scope of its own generation pinned to `pinned`, with the given units, epochs and company
 * scopes (`required` unless named).
 */
const createStaffScope = Effect.fn('SearchStructuredWriteTest.createStaffScope')(function* createStaffScope(
  pinned: CoreSearchStructuredBinding,
  units: readonly {
    readonly building: string | null;
    readonly legalEntityScope?: CoreSearchStaffLegalEntityScope;
    readonly relations?: readonly StaffUnit[];
    readonly serving: string;
    readonly unit: StaffUnit;
  }[],
  generationKey?: string,
) {
  const { admin } = yield* WriteStorage;
  const generation = generationKey ?? (yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4()));
  const [row] = yield* admin.unsafe<{ scopeId: string }>(
    `insert into core.search_structured_scopes
       (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key,
        generation_key, profile_fingerprint, profile_json, corpus_kind)
     values ($1, 'ontos-search', 'ontos-search.entry', 'ontos-search', 'staff', 'default', $2, $3, $4::jsonb, 'staff')
     returning scope_id::text as "scopeId"`,
    [tenantA, generation, pinned.fingerprint, yield* encodeJson(pinned.profile)],
  );
  const scopeId = yield* Schema.decodeEffect(CoreSearchStructuredScopeIdSchema)(row?.scopeId ?? '');
  yield* Effect.forEach(
    units,
    ({ building, legalEntityScope, relations, serving, unit }) =>
      admin.unsafe(
        `insert into core.search_structured_units
           (tenant_id, scope_id, source_module_key, source_resource_type, writer_module_key, serving_epoch, building_epoch,
            profile_fingerprint, generation_key, registration_fingerprint, legal_entity_scope)
         values ($1, $2::bigint, $3, $4, $5, $6::bigint, $7::bigint, $8, $9, $10, $11)`,
        [
          tenantA,
          scopeId,
          unit.moduleId,
          unit.resourceType,
          unit.writerModuleKey,
          serving,
          building,
          pinned.fingerprint,
          generation,
          coreSearchStaffRegistrationFingerprint(
            scopedRegistration(unit, legalEntityScope ?? 'required', relations),
            pinned.fingerprint,
          ),
          legalEntityScope ?? 'required',
        ],
      ),
    { concurrency: 1, discard: true },
  );
  return scopeId;
});

const principalOf = (tenantId: string) => ({
  authBindingId: uid(31),
  authContextRef: 'better-auth-session:core-search-structured-write-integration',
  authMethod: 'session' as const,
  principalId: principalA,
  tenantId,
});
const operationalScope = (tenantId: string, legalEntityId?: string): OperationalScope =>
  Object.freeze({
    ...Schema.decodeSync(TrustedPrincipalContextSchema)(
      legalEntityId === undefined ? principalOf(tenantId) : { ...principalOf(tenantId), legalEntityId },
    ),
    correlationId: 'core-search-structured-write-integration',
  });
const tenantWide = operationalScope(tenantA);

interface OwnerTransaction {
  /** The executor scope; tenant A tenant-wide unless named. */
  readonly executorScope?: OperationalScope;
  /** A legal entity the gateway grant is restricted to. */
  readonly grantLegalEntityId?: string;
}

/**
 * The registration fingerprint of every unit of a scope, by unit key, read as the table owner: the
 * trusted deployment of a writer built from the registrations Core provisioned.
 */
const registeredFingerprints = (scopeId: string) =>
  Effect.gen(function* registeredFingerprintsEffect() {
    const { admin } = yield* WriteStorage;
    const rows = yield* admin.unsafe<{
      fingerprint: string;
      moduleId: string;
      resourceType: string;
      writerModuleKey: string;
    }>(
      `select source_module_key as "moduleId", source_resource_type as "resourceType",
              writer_module_key as "writerModuleKey", registration_fingerprint as fingerprint
         from core.search_structured_units where scope_id = $1::bigint`,
      [scopeId],
    );
    const fingerprints: ReadonlyMap<string, string> = new Map(
      rows.map(({ fingerprint, ...unit }) => [coreSearchStaffUnitKey(unit), fingerprint]),
    );
    return fingerprints;
  });

/** The scoped routine executor of an owner transaction whose established scope is `scope`. */
const ownerExecutor = (transaction: CoreTransaction, scope: OperationalScope) => {
  const routineScope =
    scope.legalEntityId === undefined
      ? { tenantId: scope.tenantId }
      : { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId };
  const execute: ScopedRoutineSqlExecution = (statement) => transaction.execute(statement, 'objects');
  return { ...scopedRoutineInvokerFromTransaction(execute, routineScope), scope: routineScope };
};

/**
 * One business transaction of the Party Registry request login under an established gateway
 * scope, with the live staff writer of one deployment on it. `body` decides whether it commits.
 */
const inOwnerTransaction = <A, E, R = never>(
  deployment: {
    readonly binding: CoreSearchStructuredBinding;
    /** The registration fingerprints the writer is deployed with; the scope's registered ones unless named. */
    readonly registrationFingerprints?: ReadonlyMap<string, string>;
    /** The related units each unit declares, by unit key; none unless named. */
    readonly relations?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly scopeId: typeof CoreSearchStructuredScopeIdSchema.Type;
    readonly writerModuleKey?: string;
  },
  body: (writer: CoreSearchStaffWriterService) => Effect.Effect<A, E, R>,
  options: OwnerTransaction = {},
) =>
  Effect.gen(function* ownerTransaction() {
    const { admin, party } = yield* WriteStorage;
    const grant = yield* registerTestGatewayScopeGrant(
      admin,
      options.grantLegalEntityId === undefined
        ? { audience: 'party-registry', principalId: principalA, tenantId: tenantA }
        : {
            audience: 'party-registry',
            legalEntityId: options.grantLegalEntityId,
            principalId: principalA,
            tenantId: tenantA,
          },
    );
    const database = yield* makeTestDatabaseFromClient(party, coreRelations);
    const executorScope = options.executorScope ?? tenantWide;
    const registrationFingerprints =
      deployment.registrationFingerprints ?? (yield* registeredFingerprints(deployment.scopeId));
    return yield* database.transaction((transaction) =>
      Effect.gen(function* businessTransaction() {
        yield* transaction.execute(
          sql`select established_tenant_id from trust.establish_gateway_scope(${Redacted.value(grant.assertion)})`,
          'objects',
        );
        const executor = ownerExecutor(transaction, executorScope);
        const writer = yield* makeCoreSearchStaffWriter({
          binding: deployment.binding,
          executor,
          registrationFingerprints,
          relations: deployment.relations ?? new Map(),
          scopeId: deployment.scopeId,
          writerModuleKey: deployment.writerModuleKey ?? PARTY,
        });
        return yield* body(writer);
      }),
    );
  });

/* Reads as the table owner, on a separate connection -------------------------------------------- */

const liveEntries = (scopeId: string, resourceId: string) =>
  Effect.gen(function* liveEntriesEffect() {
    const { admin } = yield* WriteStorage;
    return yield* admin.unsafe<{ entryId: string; legalEntityId: string; unitEpoch: string }>(
      `select entry_id::text as "entryId", unit_epoch::text as "unitEpoch", legal_entity_id::text as "legalEntityId"
         from core.search_structured_entries where scope_id = $1::bigint and resource_id = $2 order by unit_epoch`,
      [scopeId, resourceId],
    );
  });

/** Every staff row of a scope, to prove that a refused write changed nothing. */
const scopeRows = (scopeId: string) =>
  Effect.gen(function* scopeRowsEffect() {
    const { admin } = yield* WriteStorage;
    const [row] = yield* admin.unsafe<{ snapshot: string }>(
      `select coalesce((select string_agg(concat_ws(':', unit_id, unit_epoch, resource_id, version, revision, live, fingerprint),
                                          ',' order by unit_id, unit_epoch, resource_id)
                          from core.search_structured_staff_versions where scope_id = $1::bigint), '') || '|' ||
              coalesce((select string_agg(concat_ws(':', entry_id, legal_entity_id, structured_fingerprint), ',' order by entry_id)
                          from core.search_structured_entries where scope_id = $1::bigint), '') || '|' ||
              (select count(*)::text from core.search_structured_keys where scope_id = $1::bigint) || '|' ||
              (select count(*)::text from core.search_structured_typo_terms where scope_id = $1::bigint) || '|' ||
              (select string_agg(concat_ws(':', unit_id, serving_epoch, building_epoch), ',' order by unit_id)
                 from core.search_structured_units where scope_id = $1::bigint) as snapshot`,
      [scopeId],
    );
    return row?.snapshot ?? '';
  });

const keyCount = (scopeId: string) =>
  Effect.gen(function* keyCountEffect() {
    const { admin } = yield* WriteStorage;
    const [row] = yield* admin.unsafe<{ keys: number }>(
      'select count(*)::integer as keys from core.search_structured_keys where scope_id = $1::bigint',
      [scopeId],
    );
    return row?.keys ?? -1;
  });

/** The dictionary ids the routine allocated, by `structuredValueKey` / `structuredFacetUnitKey`. */
const allocatedIds = (scopeId: string, kind: number, keys: readonly string[]) =>
  Effect.gen(function* allocatedIdsEffect() {
    const { admin } = yield* WriteStorage;
    const rows = yield* admin.unsafe<{ facetKey: string; keyId: number; unitKey: string; valueKey: string }>(
      `select key_id as "keyId", facet_key as "facetKey", value_key as "valueKey", unit_key as "unitKey"
         from core.search_structured_keys where scope_id = $1::bigint and kind = $2::smallint`,
      [scopeId, kind],
    );
    const byReference = new Map(
      rows.map((row) => [coreSearchStableJson([row.facetKey, row.valueKey, row.unitKey]), row.keyId]),
    );
    return new Map(
      keys.flatMap((key): [string, number][] => {
        const reference = structuredKeyReference(
          kind === STRUCTURED_KEY_KIND_TERM ? STRUCTURED_KEY_KIND_TERM : STRUCTURED_KEY_KIND_NUMBER,
          key,
        );
        const id = byReference.get(coreSearchStableJson([reference.facetKey, reference.valueKey, reference.unitKey]));
        return id === undefined ? [] : [[key, id]];
      }),
    );
  });

/** The row value `(alias.a, alias.b, ...)` of `columns`. */
const rowTuple = (alias: string, columns: readonly string[]): string => {
  const qualified = columns.map((column) => `${alias}.${column}`).join(', ');
  return `(${qualified})`;
};

/** Rows of `table` for one entry that differ from the expected JSON rows, compared in PostgreSQL types. */
const differingRows =
  (table: string, recordType: string, keys: readonly string[], values: readonly string[]) =>
  (entryId: string, expected: readonly object[]) =>
    Effect.gen(function* differingRowsEffect() {
      const { admin } = yield* WriteStorage;
      const join = keys.map((key) => `s.${key} = e.${key}`).join(' and ');
      const [row] = yield* admin.unsafe<{ differing: number }>(
        `with e as (select * from jsonb_to_recordset($1::jsonb) as x(${recordType})),
              s as (select * from core.${table} where entry_id = $2::uuid)
         select count(*)::integer as differing from e full join s on ${join}
          where e.${keys[0] ?? ''} is null or s.${keys[0] ?? ''} is null or ${rowTuple('s', values)} is distinct from ${rowTuple('e', values)}`,
        [yield* encodeJson(expected), entryId],
      );
      return row?.differing ?? -1;
    });

const differingMembers = differingRows(
  'search_structured_members',
  'ordinal integer, member_key text, segmented boolean, lexemes tsvector, role_spans integer[], value_ids integer[], num_ids integer[], num_values numeric[], values_segmented boolean, metrics numeric[]',
  ['ordinal'],
  [
    'member_key',
    'segmented',
    'lexemes',
    'role_spans',
    'value_ids',
    'num_ids',
    'num_values',
    'values_segmented',
    'metrics',
  ],
);
const differingCodes = differingRows(
  'search_structured_codes',
  'code_ordinal integer, code_kind text, code_value text, state text, member_ordinal integer, target text',
  ['code_ordinal'],
  ['code_kind', 'code_value', 'state', 'member_ordinal', 'target'],
);
const differingSegments = differingRows(
  'search_structured_text_segments',
  'vector_kind smallint, member_ordinal integer, segment_ordinal integer, base_position integer, lexemes tsvector',
  ['vector_kind', 'member_ordinal', 'segment_ordinal'],
  ['base_position', 'lexemes'],
);
const differingValueSegments = differingRows(
  'search_structured_value_segments',
  'value_level smallint, member_ordinal integer, value_kind smallint, facet_key text, first_slot integer, key_ids integer[], num_values numeric[]',
  ['value_level', 'member_ordinal', 'value_kind', 'facet_key', 'first_slot'],
  ['key_ids', 'num_values'],
);
const differingOccurrences = differingRows(
  'search_structured_occurrences',
  'occurrence_ordinal integer, member_from integer, member_to integer, target_kind text, field_level text, field_role text, field_slot integer, position_from integer, position_to integer, code_ordinal integer, fact text, fact_revision text, locale text, locus text, match_granted boolean, display_granted boolean',
  ['occurrence_ordinal'],
  [
    'member_from',
    'member_to',
    'target_kind',
    'field_level',
    'field_role',
    'field_slot',
    'position_from',
    'position_to',
    'code_ordinal',
    'fact',
    'fact_revision',
    'locale',
    'locus',
    'match_granted',
    'display_granted',
  ],
);

const writeStorageLayer = Layer.effect(WriteStorage, makeWriteStorage).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);
const isInvalid = Schema.is(CoreSearchProjectionInvalid);
const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);

/* Tenant-scoped and optional units (F-8) --------------------------------------------------------- */

/** One Party Registry business transaction writing `entry` through the writer its owner writers give. */
const throughWriters = (entry: CoreSearchStaffEntryWriteInput) =>
  Effect.gen(function* throughOwnerWriters() {
    const { admin, party } = yield* WriteStorage;
    const grant = yield* registerTestGatewayScopeGrant(admin, {
      audience: 'party-registry',
      principalId: principalA,
      tenantId: tenantA,
    });
    const database = yield* makeTestDatabaseFromClient(party, coreRelations);
    return yield* database.transaction((transaction) =>
      Effect.gen(function* businessTransaction() {
        yield* transaction.execute(
          sql`select established_tenant_id from trust.establish_gateway_scope(${Redacted.value(grant.assertion)})`,
          'objects',
        );
        const writers = yield* makeCoreSearchStaffWriters({
          registrations: [scopedRegistration(partyUnit, 'forbidden')],
          writerModuleKey: PARTY,
        });
        const writer = yield* writers.forTransaction(ownerExecutor(transaction, tenantWide));
        return yield* writer.write(entry, tenantWide);
      }),
    );
  });

/** An upsert of `unit` without a legal entity: a record without a company. */
const withoutCompanyOf = (
  unit: StaffUnit,
  resourceId: string,
  title: string,
  structured: CoreSearchStructuredDocumentInput = small(title),
): CoreSearchStaffEntryWriteInput => ({
  columns: { listAccess: { recordKey: resourceId, teamIds: [] }, unit },
  kind: 'upsert',
  resourceId,
  structured,
  title,
  version: '1',
});

/** An upsert of `unit` in `legalEntityId`. */
const inCompanyOf = (
  unit: StaffUnit,
  resourceId: string,
  title: string,
  legalEntityId: string,
): CoreSearchStaffEntryWriteInput => ({
  columns: { legalEntityId, listAccess: { recordKey: resourceId, teamIds: [] }, unit },
  kind: 'upsert',
  resourceId,
  structured: small(title),
  title,
  version: '1',
});
/**
 * A LIST decision of `unit` admitting every row: per company (`legalEntityIds`) or tenant-wide,
 * taken under the registration of `unit` with company scope `legalEntityScope` (or under the
 * registration fingerprint `registrationFingerprint` when named).
 */
const admission = (
  unit: StaffUnit,
  coverage: {
    readonly hidden?: boolean;
    readonly legalEntityIds?: readonly string[];
    readonly legalEntityScope: CoreSearchStaffLegalEntityScope;
    readonly registrationFingerprint?: string;
    readonly relations?: readonly StaffUnit[];
    readonly tenantWide?: boolean;
  },
): CoreSearchStaffAuthorizedUnit => ({
  hiddenTitle: coverage.hidden ?? false,
  hiddenWeightClasses: coverage.hidden === true ? ['A'] : [],
  legalEntityIds: coverage.legalEntityIds ?? [],
  predicate: { groups: [] },
  registrationFingerprint:
    coverage.registrationFingerprint ??
    coreSearchStaffRegistrationFingerprint(
      scopedRegistration(unit, coverage.legalEntityScope, coverage.relations),
      binding.fingerprint,
    ),
  tenantWide: coverage.tenantWide ?? false,
  unit,
});
const STAFF_GENERATION = 'staff-visibility-differential';
const staffCorpusInput = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'staff', sliceKey: 'default', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId: tenantA,
};
const staffCorpus = Schema.decodeSync(CoreSearchProjectionUnitSchema)(staffCorpusInput);
const staffRequest = (query?: string): CoreSearchStructuredPageRequestInput => {
  const base: CoreSearchStructuredPageRequestInput = {
    binding: 'staff-visibility',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    order: { kind: 'name' },
    pageSize: 100,
    profileFingerprint: binding.fingerprint,
    unit: staffCorpusInput,
  };
  return query === undefined
    ? base
    : {
        ...base,
        lexical: {
          query,
          request: {
            policy: {
              morphology: { kind: 'disabled' },
              prefix: false,
              synonyms: false,
              typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
            },
            rules: [],
            scope: lexicalScope,
            slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
          },
        },
      };
};
/* Value summaries: every path shape the summary model distinguishes -------------------------------- */

const KG_M2 = 'kg/m²';
type SummaryMember = CoreSearchStructuredDocumentInput['members'][number];
type SummaryFacet = CoreSearchStructuredDocumentInput['facets'][number];
const termFacet = (facet: string, first: string, ...rest: readonly string[]): SummaryFacet => ({
  facet,
  values: [{ kind: 'term', value: first }, ...rest.map((value) => ({ kind: 'term' as const, value }))],
});
const weightFacet = (value: string): SummaryFacet => ({
  facet: 'weight',
  values: [{ kind: 'number', unit: KG_M2, value }],
});
const priceOf = (value: string | null) => ({
  key: 'price',
  value: value === null ? { kind: 'unknown' as const } : { kind: 'known' as const, value },
});
const summaryMember = (key: string, facets: SummaryMember['facets'], price: string | null): SummaryMember => ({
  facets,
  fields: [],
  key,
  metrics: [priceOf(price)],
});
const summaryDocument = (
  members: readonly SummaryMember[],
  facets: CoreSearchStructuredDocumentInput['facets'] = [],
  metrics: CoreSearchStructuredDocumentInput['metrics'] = [],
): CoreSearchStructuredDocumentInput => ({
  codes: [],
  facets,
  fields: [{ role: TITLE, source: source('summary-title'), text: 'Souhrn' }],
  members: [...members],
  metrics,
});
const commonCategories = Array.from({ length: 69 }, (_, index) => `c${index + 1}`);
/** Uniform, varying, inherited, memberless, absent, partial and multi-segment common values. */
const summaryEntries: readonly (readonly [string, CoreSearchStructuredDocumentInput])[] = [
  [
    'uniform',
    summaryDocument([
      summaryMember('u-1', [termFacet('color', 'red'), termFacet('size', 'm'), weightFacet('1.5')], '100'),
      summaryMember('u-2', [termFacet('color', 'red'), termFacet('size', 'm'), weightFacet('1.5')], '200'),
    ]),
  ],
  [
    'varying',
    summaryDocument([
      summaryMember('v-1', [termFacet('color', 'red'), weightFacet('1.5')], '100'),
      summaryMember('v-2', [termFacet('color', 'blue'), weightFacet('3')], null),
    ]),
  ],
  [
    'inherited',
    summaryDocument(
      [summaryMember('i-1', [termFacet('size', 'm')], '80'), summaryMember('i-2', [termFacet('size', 'l')], '90')],
      [termFacet('color', 'red')],
    ),
  ],
  ['memberless', summaryDocument([], [termFacet('color', 'blue'), weightFacet('2.5')], [priceOf('50')])],
  ['absent', summaryDocument([], [], [priceOf(null)])],
  [
    'partial',
    summaryDocument([summaryMember('p-1', [termFacet('color', 'red')], '70'), summaryMember('p-2', [], '75')]),
  ],
  [
    'wide-common',
    summaryDocument([
      summaryMember('w-1', [termFacet('category', 'c0', ...commonCategories)], '300'),
      summaryMember('w-2', [termFacet('category', 'c0', ...commonCategories)], '300'),
    ]),
  ],
];
const summaryRequestOf = (
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'staff-summary',
  counts: [
    { facet: 'color', kind: 'terms', limit: 10 },
    { buckets: ['2'], facet: 'weight', kind: 'range', unit: KG_M2 },
    { buckets: ['100'], kind: 'metric-range', members: 'all', metric: 'price' },
  ],
  filters: [],
  // Matched members make every page read its details statement too.
  include: { matchedMembers: 5, total: true },
  order: { direction: 'asc', kind: 'name' },
  pageSize: 100,
  profileFingerprint: binding.fingerprint,
  unit: staffCorpusInput,
  ...overrides,
});
const summaryRequests: readonly CoreSearchStructuredPageRequestInput[] = [
  summaryRequestOf({ filters: [{ facet: 'color', kind: 'terms', values: ['red'] }] }),
  summaryRequestOf({}),
  summaryRequestOf({
    filters: [
      { facet: 'color', kind: 'terms', values: ['red'] },
      { facet: 'size', kind: 'terms', values: ['m'] },
    ],
  }),
  summaryRequestOf({
    filters: [{ facet: 'weight', kind: 'range', min: { inclusive: true, value: '2' }, unit: KG_M2 }],
  }),
  // A unit no entry carries is an unallocated pair: nothing matches, nothing is counted.
  summaryRequestOf({ filters: [{ facet: 'weight', kind: 'range', min: { inclusive: true, value: '0' }, unit: 'g' }] }),
  summaryRequestOf({ filters: [{ facet: 'category', kind: 'terms', values: ['c65'] }] }),
  summaryRequestOf({ order: { direction: 'asc', kind: 'metric', members: 'all', metric: 'price' } }),
  summaryRequestOf({ order: { direction: 'desc', kind: 'metric', members: 'all', metric: 'price' } }),
  // Every use of one metric shares its member policy, so the price count also reads the matching members.
  summaryRequestOf({
    counts: [
      { facet: 'color', kind: 'terms', limit: 10 },
      { buckets: ['2'], facet: 'weight', kind: 'range', unit: KG_M2 },
      { buckets: ['100'], kind: 'metric-range', members: 'matching', metric: 'price' },
    ],
    filters: [{ facet: 'color', kind: 'terms', values: ['red'] }],
    order: { direction: 'asc', kind: 'metric', members: 'matching', metric: 'price' },
  }),
  summaryRequestOf({
    filters: [{ kind: 'metric-range', max: { inclusive: true, value: '100' }, members: 'all', metric: 'price' }],
  }),
];

/** What a caller learns from a page: its hits in order and the exact total. */
const answerOf = (page: CoreSearchStructuredPage) => ({
  hits: page.hits.map(({ document }) => `${document.ref.resourceType}/${document.ref.resourceId}:${document.title}`),
  total: page.total,
});
/** What a caller learns from a page with counts: its hits, the exact total and every count. */
const answerWithCounts = (page: CoreSearchStructuredPage) => ({
  ...answerOf(page),
  counts: page.counts,
  members: page.hits.map(({ matchedMembers }) => matchedMembers),
});

/** Titles sharing 128-character prefixes, duplicates, a supplementary-plane run and a long BMP run. */
const pagingPrefix = 'a'.repeat(140);
const pagingTitles = [
  `${pagingPrefix} b`,
  `${pagingPrefix} a`,
  `${pagingPrefix} \u00C1`,
  `${'a'.repeat(127)}\u{1D49C} z`,
  `${'a'.repeat(127)}\u{1D49C} y`,
  '\uFDFA'.repeat(300),
  `${pagingPrefix} a`,
  '\u{1F600}'.repeat(80),
  `${'\u{1F600}'.repeat(80)} b`,
];
const pagingResourceIds = ['\u754C'.repeat(281), 'r-2', 'r-3', 'r-4', 'r-5', 'r-6', 'r-1', 'r-8', 'r-7'];
/** A relevance read of `query`, as one token or one phrase slot. */
const relevanceRequest = (query: string, kind: 'phrase' | 'token'): CoreSearchStructuredPageRequestInput => {
  const base = staffRequest(query);
  const lexical = base.lexical ?? expect.fail('a lexical read');
  return {
    ...base,
    lexical: {
      ...lexical,
      request: { ...lexical.request, slots: [{ alternatives: [{ kind, text: query }], id: 'slot-0' }] },
    },
    order: {
      adjustments: [],
      classWeights: { A: 1000, B: 300, C: 100, D: 10 },
      kind: 'relevance',
      priorities: CORE_SEARCH_TIER_MECHANISMS,
    },
  };
};
/** Label, title and body words of the wide entry, and a phrase across two members. */
const wideRequests: readonly CoreSearchStructuredPageRequestInput[] = [
  relevanceRequest('stitek', 'token'),
  relevanceRequest(word(0), 'token'),
  relevanceRequest(word(8 * 1700 - 1), 'token'),
  relevanceRequest(`${word(8)} stitek`, 'phrase'),
  relevanceRequest(`stitek ${word(9)}`, 'phrase'),
];
/** A name browse of two hits per page in `direction`. */
const browse = (direction: 'asc' | 'desc'): CoreSearchStructuredPageRequestInput => ({
  ...staffRequest(),
  order: { direction, kind: 'name' },
  pageSize: 2,
});
type StaffPage = CoreSearchStructuredPage & { readonly next?: CoreSearchStructuredPageRequestInput['after'] };
/** Every hit of a browse, page after page along the continuation, as `answerOf` lists them. */
const pagesOf = <E>(
  read: (after: CoreSearchStructuredPageRequestInput['after']) => Effect.Effect<StaffPage, E>,
  after?: CoreSearchStructuredPageRequestInput['after'],
): Effect.Effect<readonly string[], E> =>
  read(after).pipe(
    Effect.flatMap((page) => {
      const { hits } = answerOf(page);
      return page.next === undefined
        ? Effect.succeed(hits)
        : pagesOf(read, page.next).pipe(Effect.map((rest) => [...hits, ...rest]));
    }),
  );

/** Every entry of `entries`, tenant-wide, through `writer`. */
const writeAll = (writer: CoreSearchStaffWriterService, entries: readonly CoreSearchStaffEntryWriteInput[]) =>
  Effect.forEach(entries, (entry) => writer.write(entry, tenantWide), { concurrency: 1, discard: true });

/** The backfill of `party-1` and `party-2` at `version` into the building epoch `rebuildEpoch`. */
const backfillAll = (writer: CoreSearchStaffWriterService, rebuildEpoch: string, version: string) =>
  Effect.forEach(
    ['party-1', 'party-2'],
    (resourceId) => writer.write({ ...upsertOf(resourceId, version, small(resourceId)), rebuildEpoch }, tenantWide),
    { concurrency: 1, discard: true },
  );

it.layer(writeStorageLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the structured staff write path on PostgreSQL',
  (suite) => {
    suite.effect('the Party Registry login writes through routines only and holds no Core table privilege', () =>
      Effect.gen(function* routineOnly() {
        const { admin } = yield* WriteStorage;
        const [privileges] = yield* admin.unsafe<{ anyTable: boolean }>(
          `select bool_or(has_table_privilege('party_registry_runtime', c.oid, 'SELECT, INSERT, UPDATE, DELETE')) as "anyTable"
             from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'core' and c.relname like 'search_structured%' and c.relkind = 'r'`,
        );
        expect(privileges).toEqual({ anyTable: false });
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        const created = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.write(upsertOf('party-1', '1', small('Jan Novák')), tenantWide),
        );
        expect(created).toEqual({ applied: true });
        expect(yield* liveEntries(scopeId, 'party-1')).toEqual([expect.objectContaining({ unitEpoch: '1' })]);
        const revoked = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.write(tombstoneOf('party-1', '2'), tenantWide),
        );
        expect(revoked).toEqual({ applied: true });
        expect(yield* liveEntries(scopeId, 'party-1')).toEqual([]);
      }),
    );

    suite.effect('stores a 1,000-member / 4,000-code entry losslessly and refuses 1,001 / 4,001 atomically', () =>
      Effect.gen(function* boundary() {
        const { admin } = yield* WriteStorage;
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        const heavy = heavyStructured();
        const write = upsertOf('bundle-1', '1', heavy);
        expect(yield* inOwnerTransaction({ binding, scopeId }, (writer) => writer.write(write, tenantWide))).toEqual({
          applied: true,
        });
        const [stored] = yield* liveEntries(scopeId, 'bundle-1');
        const entryId = stored?.entryId ?? expect.fail('the entry is stored');

        // The rows the F0 builder makes of the logical document with the ids the routine allocated.
        const structured = yield* Schema.decodeEffect(CoreSearchStructuredDocumentSchema)(heavy);
        const termKeyIds = yield* allocatedIds(
          scopeId,
          STRUCTURED_KEY_KIND_TERM,
          structuredDocumentValueKeys(structured),
        );
        const numberKeyIds = yield* allocatedIds(scopeId, STRUCTURED_KEY_KIND_NUMBER, [
          structuredFacetUnitKey('weight', 'g'),
          structuredFacetUnitKey('width', 'cm'),
        ]);
        const document = yield* Schema.decodeEffect(CoreSearchProjectionDocumentSchema)({
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '1',
          ref: { moduleId: PARTY, resourceId: 'bundle-1', resourceType: partyUnit.resourceType, tenantId: tenantA },
          searchableText: [],
          structured: heavy,
          title: HEAVY_TITLE,
        });
        const logical = Result.getOrThrow(
          buildStructuredIndexDocument({ binding, document, keyIds: termKeyIds, lexicon: noLexicon.lexicon }),
        );
        const rows = Result.getOrThrow(
          structuredDocumentRows({
            document: logical,
            entryId: '',
            entryOrdinal: null,
            numberKeyIds,
            profile: binding.profile,
            structured,
            termKeyIds,
          }),
        );
        const expected = structuredStaffEntryJson({
          columns: yield* Schema.decodeEffect(CoreSearchStaffEntryWriteColumnsSchema)(columnsOf('bundle-1', entityA)),
          fingerprint: logical.fingerprint,
          rows,
          scopeId,
          typoTerms: logical.typoTerms,
        });
        expect({
          codes: yield* differingCodes(
            entryId,
            rows.codes.map((code) => ({
              code_kind: code.codeKind,
              code_ordinal: code.codeOrdinal,
              code_value: code.codeValue,
              member_ordinal: code.memberOrdinal,
              state: code.state,
              target: code.target,
            })),
          ),
          members: yield* differingMembers(entryId, expected.members),
          occurrences: yield* differingOccurrences(
            entryId,
            expected.occurrences.map(({ ordinal, ...occurrence }) => ({ ...occurrence, occurrence_ordinal: ordinal })),
          ),
          segments: yield* differingSegments(
            entryId,
            expected.segments.map(({ ordinal, ...segment }) => ({ ...segment, segment_ordinal: ordinal })),
          ),
          valueSegments: yield* differingValueSegments(entryId, expected.value_segments),
        }).toEqual({ codes: 0, members: 0, occurrences: 0, segments: 0, valueSegments: 0 });

        // The boundary itself, read back against the logical F0 document.
        const counts = yield* admin.unsafe<{ codes: number; members: number; occurrences: number }>(
          `select (select count(*)::integer from core.search_structured_members where entry_id = $1::uuid) as members,
                  (select count(*)::integer from core.search_structured_codes where entry_id = $1::uuid) as codes,
                  (select count(*)::integer from core.search_structured_occurrences where entry_id = $1::uuid) as occurrences`,
          [entryId],
        );
        expect(counts).toEqual([
          {
            codes: STRUCTURED_MAX_CODES,
            members: STRUCTURED_MAX_MEMBERS,
            occurrences: coreSearchDocumentOccurrences(structured, binding.profile).length,
          },
        ]);
        const lastCode = yield* admin.unsafe<{ value: string }>(
          `select code_value as value from core.search_structured_codes where entry_id = $1::uuid
            order by code_ordinal desc limit 1`,
          [entryId],
        );
        expect(lastCode).toEqual([{ value: structured.codes.at(-1)?.value }]);
        const categories = yield* admin.unsafe<{ firstSlot: number; keyIds: readonly number[] }>(
          `select first_slot as "firstSlot", key_ids as "keyIds" from core.search_structured_value_segments
            where entry_id = $1::uuid and value_level = $2::smallint and facet_key = 'category' order by first_slot`,
          [entryId, STRUCTURED_VALUES_PRODUCT],
        );
        expect(
          joinCoreSearchSlots(
            categories.map(({ firstSlot, keyIds }, ordinal) => ({ firstSlot, items: keyIds, ordinal })),
          ),
        ).toEqual(
          logical.productValueKeys.filter((key) => key.startsWith('category')).map((key) => termKeyIds.get(key)),
        );

        // One member or one code more is refused before anything is called; the owner's commit keeps the rest.
        const before = yield* scopeRows(scopeId);
        const refused = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          Effect.all(
            [
              Effect.flip(writer.write(upsertOf('bundle-2', '1', heavyStructured({ members: 1 })), tenantWide)),
              Effect.flip(writer.write(upsertOf('bundle-3', '1', heavyStructured({ codes: 1 })), tenantWide)),
            ],
            { concurrency: 1 },
          ),
        );
        expect(refused.every(isInvalid)).toBe(true);
        expect(yield* scopeRows(scopeId)).toEqual(before);
      }),
    );

    suite.effect('a tombstone in the owner transaction removes the entry at commit and keeps it on rollback', () =>
      Effect.gen(function* revocation() {
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.write(upsertOf('party-r', '1', small('Eva Malá')), tenantWide),
        );
        const committed = yield* liveEntries(scopeId, 'party-r');
        expect(committed).toHaveLength(1);
        // Rolled back: the owner's transaction fails after the tombstone.
        const rolledBack = yield* Effect.flip(
          inOwnerTransaction({ binding, scopeId }, (writer) =>
            Effect.gen(function* tombstoneThenFail() {
              yield* writer.write(tombstoneOf('party-r', '2'), tenantWide);
              expect(yield* liveEntries(scopeId, 'party-r')).toEqual(committed);
              return yield* Effect.fail('owner business rule refused' as const);
            }),
          ),
        );
        expect(rolledBack).toBe('owner business rule refused');
        expect(yield* liveEntries(scopeId, 'party-r')).toEqual(committed);
        // Committed: a separate reader sees the entry during the transaction and not after it.
        const during = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          Effect.gen(function* tombstoneThenCommit() {
            yield* writer.write(tombstoneOf('party-r', '2'), tenantWide);
            return yield* liveEntries(scopeId, 'party-r');
          }),
        );
        expect(during).toEqual(committed);
        expect(yield* liveEntries(scopeId, 'party-r')).toEqual([]);
      }),
    );

    suite.effect('a writer of another writer, tenant or profile is refused and changes nothing', () =>
      Effect.gen(function* refusals() {
        const scopeId = yield* createStaffScope(binding, [
          { building: null, serving: '1', unit: partyUnit },
          { building: null, serving: '1', unit: assortmentUnit },
        ]);
        const before = yield* scopeRows(scopeId);
        const assortmentWrite: CoreSearchStaffEntryWriteInput = {
          ...upsertOf('set-1', '1', small('Sada')),
          columns: { legalEntityId: entityA, listAccess: { recordKey: 'set-1', teamIds: [] }, unit: assortmentUnit },
        };
        const tenantBScope = operationalScope(tenantB);
        const failures = [
          // The Party login is not the Assortment writer.
          yield* Effect.flip(
            inOwnerTransaction({ binding, scopeId, writerModuleKey: ASSORTMENT }, (writer) =>
              writer.write(assortmentWrite, tenantWide),
            ),
          ),
          // The executor names tenant B; the established scope is tenant A's.
          yield* Effect.flip(
            inOwnerTransaction(
              { binding, scopeId },
              (writer) => writer.write(upsertOf('party-t', '1', small('Cizí')), tenantBScope),
              { executorScope: tenantBScope },
            ),
          ),
          // The deployment expects another profile than the scope is pinned to.
          yield* Effect.flip(
            inOwnerTransaction({ binding: morphologyBinding, scopeId }, (writer) =>
              writer.write(upsertOf('party-p', '1', small('Profil')), tenantWide),
            ),
          ),
        ];
        expect(failures.every(isInvalid)).toBe(true);
        expect(yield* scopeRows(scopeId)).toEqual(before);
      }),
    );

    suite.effect('a scope whose legal entity is not the transaction one is refused in both directions', () =>
      Effect.gen(function* legalEntities() {
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.write(upsertOf('of-b', '1', small('Entita B'), entityB), tenantWide),
        );
        const before = yield* scopeRows(scopeId);
        const companyA = operationalScope(tenantA, entityA);
        const replacement = upsertOf('of-b', '2', small('Entita A'), entityA);
        const onCompany = { executorScope: companyA, grantLegalEntityId: entityA };
        const failures = [
          // A company-A tombstone and replacement on a tenant-wide transaction.
          yield* Effect.flip(
            inOwnerTransaction({ binding, scopeId }, (writer) =>
              writer.write(tombstoneOf('of-b', '2', entityB), companyA),
            ),
          ),
          yield* Effect.flip(inOwnerTransaction({ binding, scopeId }, (writer) => writer.write(replacement, companyA))),
          // A tenant-wide tombstone and replacement on a company-A transaction.
          yield* Effect.flip(
            inOwnerTransaction(
              { binding, scopeId },
              (writer) => writer.write(tombstoneOf('of-b', '2', entityB), tenantWide),
              onCompany,
            ),
          ),
          yield* Effect.flip(
            inOwnerTransaction({ binding, scopeId }, (writer) => writer.write(replacement, tenantWide), onCompany),
          ),
        ];
        expect(failures.every(isInvalid)).toBe(true);
        expect(yield* scopeRows(scopeId)).toEqual(before);
        expect(yield* liveEntries(scopeId, 'of-b')).toEqual([expect.objectContaining({ legalEntityId: entityB })]);
      }),
    );

    suite.effect('begin, backfill and flip change only the bound deployment generation', () =>
      Effect.gen(function* epochs() {
        const other = yield* createStaffScope(binding, [{ building: null, serving: '5', unit: partyUnit }]);
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '0', unit: partyUnit }]);
        const otherBefore = yield* scopeRows(other);
        const begun = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide),
        );
        // An opaque token from the Core epoch sequence: the caller uses it, never computes one.
        expect(begun).toEqual({ buildingEpoch: expect.stringMatching(/^[1-9]\d*$/u), servingEpoch: '0' });
        const rebuildEpoch = begun.buildingEpoch ?? expect.fail('begin opens a building epoch');
        const backfilled = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.write({ ...upsertOf('party-b', '1', small('Zpětně')), rebuildEpoch }, tenantWide),
        );
        expect(backfilled).toEqual({ applied: true });
        const flipped = yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          writer.changeEpoch(
            { expectedEpoch: begun.servingEpoch, kind: 'flip', nextEpoch: rebuildEpoch, unit: partyUnit },
            tenantWide,
          ),
        );
        expect(flipped).toEqual({ servingEpoch: rebuildEpoch });
        expect(yield* liveEntries(scopeId, 'party-b')).toEqual([expect.objectContaining({ unitEpoch: rebuildEpoch })]);
        expect(yield* scopeRows(other)).toEqual(otherBefore);
        // A writer deployed with another registration of the unit writes, backfills and flips nothing.
        const before = yield* scopeRows(scopeId);
        const otherRegistration = new Map([
          [
            coreSearchStaffUnitKey(partyUnit),
            coreSearchStaffRegistrationFingerprint(scopedRegistration(partyUnit, 'optional'), binding.fingerprint),
          ],
        ]);
        const staleDeployment = { binding, registrationFingerprints: otherRegistration, scopeId };
        const stale = [
          yield* Effect.flip(
            inOwnerTransaction(staleDeployment, (writer) =>
              writer.write(upsertOf('party-s', '1', small('Stará')), tenantWide),
            ),
          ),
          yield* Effect.flip(
            inOwnerTransaction(staleDeployment, (writer) =>
              writer.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide),
            ),
          ),
        ];
        expect(stale.every(isNotProvisioned)).toBe(true);
        expect(yield* scopeRows(scopeId)).toEqual(before);
      }),
    );

    suite.effect('a write no epoch takes needs no lexicon and allocates nothing; a replay is a no-op', () =>
      Effect.gen(function* untaken() {
        const unopened = yield* createStaffScope(morphologyBinding, [
          { building: null, serving: '0', unit: partyUnit },
        ]);
        const redFacets: CoreSearchStructuredDocumentInput['facets'] = [
          { facet: 'color', values: [{ kind: 'term', value: 'red' }] },
        ];
        const morphologyWrite = upsertOf('party-m', '1', { ...small('Stůl'), facets: redFacets });
        const before = yield* scopeRows(unopened);
        expect(
          yield* inOwnerTransaction({ binding: morphologyBinding, scopeId: unopened }, (writer) =>
            writer.write(morphologyWrite, tenantWide),
          ),
        ).toEqual({ applied: false });
        expect(yield* scopeRows(unopened)).toEqual(before);
        // Once an epoch is open the analyzer is required again, and nothing is allocated without it.
        yield* inOwnerTransaction({ binding: morphologyBinding, scopeId: unopened }, (writer) =>
          writer.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide),
        );
        const missingLexicon = yield* Effect.flip(
          inOwnerTransaction({ binding: morphologyBinding, scopeId: unopened }, (writer) =>
            writer.write(morphologyWrite, tenantWide),
          ),
        );
        expect(Schema.is(CoreSearchProjectionUnavailable)(missingLexicon)).toBe(true);
        expect(yield* keyCount(unopened)).toBe(0);

        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        const replayed = upsertOf('party-x', '1', { ...small('Opakování'), facets: redFacets });
        const first = yield* inOwnerTransaction({ binding, scopeId }, (writer) => writer.write(replayed, tenantWide));
        const afterFirst = yield* scopeRows(scopeId);
        const replay = yield* inOwnerTransaction({ binding, scopeId }, (writer) => writer.write(replayed, tenantWide));
        expect([first, replay]).toEqual([{ applied: true }, { applied: false }]);
        expect(yield* scopeRows(scopeId)).toEqual(afterFirst);
      }),
    );

    suite.effect('keeps long resource ids and titles whole and orders tied prefixes by the uncut tuple', () =>
      Effect.gen(function* nameOrder() {
        const { admin } = yield* WriteStorage;
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '1', unit: partyUnit }]);
        const prefix = 'a'.repeat(140);
        const titles = [`${prefix} b`, `${prefix} a`, `${prefix} \u00C1`, '\uFDFA'.repeat(300), `${prefix} a`];
        const resourceIds = ['\u754C'.repeat(281), 'r-2', 'r-3', 'r-4', 'r-1'];
        yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          Effect.forEach(
            titles,
            (title, index) =>
              writer.write(upsertOf(resourceIds[index] ?? '', '1', small(title), entityA, title), tenantWide),
            { concurrency: 1, discard: true },
          ),
        );
        const order = (direction: 'asc' | 'desc') =>
          admin.unsafe<{ resourceId: string; titleKey: string; titleSort: string }>(
            `select resource_id as "resourceId", title_key as "titleKey", title_sort as "titleSort"
               from core.search_structured_entries where scope_id = $1::bigint
              order by title_key collate "C" ${direction}, title_sort collate "C" ${direction},
                       resource_id collate "C" ${direction}, entry_id ${direction}`,
            [scopeId],
          );
        const logical = titles
          .map((title, index) => ({
            resourceId: resourceIds[index] ?? '',
            titleKey: structuredTitleKey(title),
            titleSort: title,
          }))
          .toSorted(
            (left, right) =>
              compareCoreSearchText(left.titleKey, right.titleKey) ||
              compareCoreSearchText(left.titleSort, right.titleSort) ||
              compareCoreSearchText(left.resourceId, right.resourceId),
          );
        expect(yield* order('asc')).toEqual(logical);
        expect(yield* order('desc')).toEqual(logical.toReversed());
      }),
    );
    suite.effect('dead staff epochs drain in bounded batches after an interruption; serving and building stay', () =>
      Effect.gen(function* epochRetirement() {
        const { admin } = yield* WriteStorage;
        const scopeId = yield* createStaffScope(binding, [{ building: null, serving: '0', unit: partyUnit }]);
        const owner = <A, E>(body: (writer: CoreSearchStaffWriterService) => Effect.Effect<A, E>) =>
          inOwnerTransaction({ binding, scopeId }, body);
        const beginFirst = owner((writer) => writer.changeEpoch({ kind: 'begin-first', unit: partyUnit }, tenantWide));
        const begin = owner((writer) => writer.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide)).pipe(
          Effect.map(({ buildingEpoch }) => buildingEpoch ?? expect.fail('begin opens a building epoch')),
        );
        const backfill = (rebuildEpoch: string, version: string) =>
          owner((writer) => backfillAll(writer, rebuildEpoch, version));
        const flip = (expectedEpoch: string, nextEpoch: string) =>
          owner((writer) =>
            writer.changeEpoch({ expectedEpoch, kind: 'flip', nextEpoch, unit: partyUnit }, tenantWide),
          );
        // Epoch 1 serves; epoch 2 is abandoned by the next begin; epoch 3 serves after the second flip,
        // then party-2 is tombstoned (its old copy in epoch 1 is dead); epoch 4 stays open.
        const initial = yield* beginFirst;
        const first = initial.buildingEpoch ?? expect.fail('begin-first opens a building epoch');
        yield* backfill(first, '1');
        // A separate transaction retries the same epoch after the original worker stops before the flip.
        expect(yield* beginFirst).toEqual(initial);
        yield* backfill(first, '1');
        yield* flip('0', first);
        expect(yield* beginFirst).toEqual({ servingEpoch: first });
        const abandoned = yield* begin;
        yield* backfill(abandoned, '1');
        const third = yield* begin;
        yield* backfill(third, '1');
        yield* flip(first, third);
        yield* owner((writer) => writer.write(tombstoneOf('party-2', '3'), tenantWide));
        const building = yield* begin;
        yield* owner((writer) => writer.write(upsertOf('party-1', '4', small('party-1 renamed')), tenantWide));
        /** Ledger records, entries and member rows per epoch, as the table owner sees them. */
        const perEpoch = admin.unsafe<{ entries: number; epoch: string; ledger: number; members: number }>(
          `select l.unit_epoch::text as epoch, count(*)::integer as ledger, count(e.entry_id)::integer as entries,
                  coalesce(sum((select count(*) from core.search_structured_members m where m.entry_id = e.entry_id)), 0)::integer
                    as members
             from core.search_structured_staff_versions l
             left join core.search_structured_entries e on e.entry_id = l.entry_id
            where l.scope_id = $1::bigint group by l.unit_epoch order by l.unit_epoch`,
          [scopeId],
        );
        const before = yield* perEpoch;
        expect(before.map(({ epoch, ledger }) => [epoch, ledger])).toEqual([
          [first, 2],
          [abandoned, 2],
          [third, 2],
          [building, 1],
        ]);
        const retirement = makePostgresCoreSearchStaffEpochRetirement({
          executor: yield* makeTestDatabaseFromClient(admin, coreRelations),
        });
        expect(yield* retirement.pendingScopes(tenantA)).toContain(scopeId);
        // One batch of one ledger record, then the cleanup is interrupted.
        const batch = yield* retirement.retire({ maxRows: 1, scopeId, tenantId: tenantA });
        expect(batch).toEqual({ deletedLedgerRows: 1, done: false });
        // The interrupted cleanup is rediscovered from the ledger and drained batch by batch.
        expect(yield* retirement.pendingScopes(tenantA)).toContain(scopeId);
        const drain = (
          deleted: number,
        ): Effect.Effect<number, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError> =>
          retirement
            .retire({ maxRows: 1, scopeId, tenantId: tenantA })
            .pipe(
              Effect.flatMap((next) =>
                next.done ? Effect.succeed(deleted + next.deletedLedgerRows) : drain(deleted + next.deletedLedgerRows),
              ),
            );
        expect(yield* drain(0)).toBe(3);
        expect(yield* retirement.pendingScopes(tenantA)).not.toContain(scopeId);
        // Only the dead epochs are gone, with their entries and child rows; serving and building are untouched.
        const after = yield* perEpoch;
        expect(after).toEqual(before.filter(({ epoch }) => epoch === third || epoch === building));
        const [orphans] = yield* admin.unsafe<{ orphans: number }>(
          `select count(*)::integer as orphans from core.search_structured_entries e
            where e.scope_id = $1::bigint and e.unit_epoch <> all($2::bigint[])`,
          [scopeId, [third, building]],
        );
        expect(orphans).toEqual({ orphans: 0 });
      }),
    );

    suite.effect('a unit company scope decides the legal entity of its entries; an unprovisioned unit is refused', () =>
      Effect.gen(function* companyScopes() {
        const scopeId = yield* createStaffScope(binding, [
          { building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit },
          { building: null, legalEntityScope: 'required', serving: '1', unit: counterpartyUnit },
          { building: null, legalEntityScope: 'optional', serving: '1', unit: contactUnit },
        ]);
        const write = (entry: CoreSearchStaffEntryWriteInput, options: OwnerTransaction = {}) =>
          inOwnerTransaction(
            { binding, scopeId },
            (writer) => writer.write(entry, options.executorScope ?? tenantWide),
            options,
          );
        const before = yield* scopeRows(scopeId);
        // Each refusal aborts its own owner transaction and changes nothing.
        const refusals = [
          yield* Effect.flip(write(inCompanyOf(partyUnit, 'party-a', 'Strana', entityA))),
          yield* Effect.flip(write(withoutCompanyOf(counterpartyUnit, 'cp-none', 'Odběratel'))),
        ];
        expect(refusals.every(isInvalid)).toBe(true);
        const unprovisioned = yield* Effect.flip(write(withoutCompanyOf(unprovisionedUnit, 'u-1', 'Nikde')));
        expect(isNotProvisioned(unprovisioned)).toBe(true);
        expect(yield* scopeRows(scopeId)).toEqual(before);
        const applied = yield* Effect.forEach(
          [
            withoutCompanyOf(partyUnit, 'party-t', 'Strana'),
            inCompanyOf(counterpartyUnit, 'cp-a', 'Odběratel', entityA),
            withoutCompanyOf(contactUnit, 'contact-t', 'Kontakt'),
            inCompanyOf(contactUnit, 'contact-a', 'Kontakt A', entityA),
          ],
          (entry) => write(entry),
          { concurrency: 1 },
        );
        expect(applied).toEqual(Array.from({ length: 4 }, () => ({ applied: true })));
        expect(yield* liveEntries(scopeId, 'party-t')).toEqual([
          expect.objectContaining({ legalEntityId: null, unitEpoch: '1' }),
        ]);
        // A company-scoped owner transaction replaces an entry without a company, never another company's.
        const inA = operationalScope(tenantA, entityA);
        const inB = operationalScope(tenantA, entityB);
        expect(
          yield* write(
            { ...withoutCompanyOf(partyUnit, 'party-t', 'Strana nová'), version: '2' },
            { executorScope: inA, grantLegalEntityId: entityA },
          ),
        ).toEqual({ applied: true });
        expect(
          isInvalid(
            yield* Effect.flip(
              write(
                { ...inCompanyOf(contactUnit, 'contact-a', 'Kontakt B', entityB), version: '2' },
                { executorScope: inB, grantLegalEntityId: entityB },
              ),
            ),
          ),
        ).toBe(true);
      }),
    );

    suite.effect('the owner writers resolve their scope through a definer routine, refused before provisioning', () =>
      Effect.gen(function* definerScope() {
        const { binding: neutral, generationKey } = yield* ontosSearchCorpusDeployment(tenantA);
        const entry = withoutCompanyOf(partyUnit, 'party-neutral', 'Strana');
        // No unit of the Party writer under the neutral profile yet: the tenant has no writer.
        expect(isNotProvisioned(yield* Effect.flip(throughWriters(entry)))).toBe(true);
        const scopeId = yield* createStaffScope(
          neutral,
          [{ building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit }],
          generationKey,
        );
        expect(yield* throughWriters(entry)).toEqual({ applied: true });
        expect(yield* liveEntries(scopeId, 'party-neutral')).toEqual([
          expect.objectContaining({ legalEntityId: null, unitEpoch: '1' }),
        ]);
      }),
    );

    suite.effect(
      'Core provisions the corpus scope and units idempotently and re-registers a changed company scope',
      () =>
        Effect.gen(function* provisioning() {
          const { admin } = yield* WriteStorage;
          const database = yield* makeTestDatabaseFromClient(admin, coreRelations);
          const blocked: CoreSearchStaffUnitRegistration = {
            ...scopedRegistration(contactUnit, 'required'),
            declaration: { ...scopedRegistration(contactUnit, 'required').declaration, dimensions: ['region'] },
          };
          const provision = (registrations: readonly CoreSearchStaffUnitRegistration[]) =>
            database.transaction((transaction) =>
              provisionOntosSearchStaffCorpus(transaction, { moduleKey: PARTY, registrations, tenantId: tenantB }),
            );
          const units = admin.unsafe<{ legalEntityScope: string; resourceType: string; unitId: number }>(
            `select u.source_resource_type as "resourceType", u.legal_entity_scope as "legalEntityScope", u.unit_id as "unitId"
             from core.search_structured_units u join core.search_structured_scopes s
               on s.tenant_id = u.tenant_id and s.scope_id = u.scope_id
            where u.tenant_id = $1 and s.projection_key = 'ontos-search.staff' order by u.source_resource_type`,
            [tenantB],
          );
          const scopes = admin.unsafe<{ scopes: number }>(
            `select count(*)::integer as scopes from core.search_structured_scopes
            where tenant_id = $1 and projection_key = 'ontos-search.staff' and corpus_kind = 'staff'`,
            [tenantB],
          );
          // Nothing admitted provisions nothing, not even the scope.
          yield* provision([blocked]);
          expect(yield* scopes).toEqual([{ scopes: 0 }]);
          const registrations = [
            scopedRegistration(partyUnit, 'forbidden'),
            scopedRegistration(counterpartyUnit, 'required'),
            blocked,
          ];
          yield* provision(registrations);
          const first = yield* units;
          yield* provision(registrations);
          expect(yield* units).toEqual(first);
          expect(yield* scopes).toEqual([{ scopes: 1 }]);
          expect(first.map(({ legalEntityScope, resourceType }) => [resourceType, legalEntityScope])).toEqual([
            [counterpartyUnit.resourceType, 'required'],
            [partyUnit.resourceType, 'forbidden'],
          ]);
          // A changed company scope re-registers the unit; the other unit keeps its row.
          yield* provision([
            scopedRegistration(partyUnit, 'optional'),
            scopedRegistration(counterpartyUnit, 'required'),
          ]);
          const changed = yield* units;
          expect(changed.map(({ legalEntityScope }) => legalEntityScope)).toEqual(['required', 'optional']);
          expect(changed[0]?.unitId).toBe(first[0]?.unitId);
          expect(changed[1]?.unitId).not.toBe(first[1]?.unitId);
          // The company scope of a unit row never changes in place.
          const update = yield* Effect.result(
            admin.unsafe(
              `update core.search_structured_units set legal_entity_scope = 'required' where tenant_id = $1`,
              [tenantB],
            ),
          );
          expect(Result.isFailure(update)).toBe(true);
        }),
    );

    suite.effect(
      'tenant-wide and company visibility in SQL equals the oracle, whatever hidden entries exist',
      () =>
        Effect.gen(function* visibilityDifferential() {
          const { admin } = yield* WriteStorage;
          const scoped = [
            { building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit },
            { building: null, legalEntityScope: 'required', serving: '1', unit: counterpartyUnit },
            { building: null, legalEntityScope: 'optional', serving: '1', unit: contactUnit },
          ] as const;
          const scopeId = yield* createStaffScope(binding, scoped, STAFF_GENERATION);
          const visible = [
            withoutCompanyOf(partyUnit, 'party-t', 'Kratka strana'),
            inCompanyOf(counterpartyUnit, 'cp-a', 'Kratka odberatel', entityA),
            withoutCompanyOf(contactUnit, 'contact-t', 'Kratka kontakt'),
            inCompanyOf(contactUnit, 'contact-a', 'Kratka adresa', entityA),
          ];
          const hidden = [
            // Another company's exact title matches, in a required and in an optional unit.
            inCompanyOf(counterpartyUnit, 'cp-b', 'Kratka', entityB),
            inCompanyOf(contactUnit, 'contact-b', 'Kratka', entityB),
            // Typo neighbours of the query in another company, frequent enough to take every typo slot.
            ...['kratke', 'kratki', 'kratko', 'kratku'].flatMap((term) =>
              Array.from({ length: 6 }, (_, copy) =>
                inCompanyOf(counterpartyUnit, `cp-b-${term}-${copy}`, term, entityB),
              ),
            ),
          ];
          yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
            Effect.forEach([...hidden, ...visible], (entry) => writer.write(entry, tenantWide), {
              concurrency: 1,
              discard: true,
            }),
          );
          // The oracle holds the visible entries only.
          const oracle = yield* makeInMemoryCoreSearchStaffCorpus({
            binding,
            corpus: staffCorpus,
            units: scoped.map(({ legalEntityScope, unit }) => scopedRegistration(unit, legalEntityScope)),
          });
          yield* Effect.forEach(
            scoped,
            ({ unit }) =>
              oracle
                .writer(PARTY)
                .changeEpoch({ kind: 'begin', unit }, tenantWide)
                .pipe(
                  Effect.flatMap(({ buildingEpoch }) =>
                    oracle
                      .writer(PARTY)
                      .changeEpoch(
                        { expectedEpoch: '0', kind: 'flip', nextEpoch: buildingEpoch ?? '1', unit },
                        tenantWide,
                      ),
                  ),
                ),
            { concurrency: 1, discard: true },
          );
          yield* Effect.forEach(visible, (entry) => oracle.writer(PARTY).write(entry, tenantWide), {
            concurrency: 1,
            discard: true,
          });
          const postgres = makePostgresCoreSearchStaffCorpus(
            { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
            { binding, corpus: staffCorpus, generationKey: STAFF_GENERATION },
          );
          // The party unit is admitted tenant-wide, the counterparty unit in company A only, the contact
          // unit tenant-wide and in company A.
          const forbidden = 'forbidden' as const;
          const optional = 'optional' as const;
          const mixed: CoreSearchStaffAuthorization = {
            units: [
              admission(partyUnit, { legalEntityScope: forbidden, tenantWide: true }),
              admission(counterpartyUnit, { legalEntityIds: [entityA], legalEntityScope: 'required' }),
              admission(contactUnit, { legalEntityScope: optional, tenantWide: true }),
              admission(contactUnit, { legalEntityIds: [entityA, entityB], legalEntityScope: optional }),
            ],
          };
          // A company decision of the party unit never admits its entries without a company.
          const companyOnly: CoreSearchStaffAuthorization = {
            units: [
              admission(partyUnit, { legalEntityIds: [entityA], legalEntityScope: forbidden }),
              admission(contactUnit, { legalEntityIds: [entityA], legalEntityScope: optional }),
            ],
          };
          // A decision taken under an earlier registration of the contact unit serves nothing of it
          // (no hit, count or typo statistic), while the party decision of the current one still serves.
          const stale: CoreSearchStaffAuthorization = {
            units: [
              admission(partyUnit, { legalEntityScope: forbidden, tenantWide: true }),
              admission(contactUnit, {
                legalEntityIds: [entityA, entityB],
                legalEntityScope: optional,
                registrationFingerprint: coreSearchStaffRegistrationFingerprint(
                  scopedRegistration(contactUnit, 'required'),
                  binding.fingerprint,
                ),
                tenantWide: true,
              }),
            ],
          };
          const inA = operationalScope(tenantA, entityA);
          const cases = [
            { authorization: mixed, scope: inA },
            { authorization: companyOnly, scope: inA },
            { authorization: companyOnly, scope: tenantWide },
            {
              authorization: { units: [admission(contactUnit, { legalEntityScope: optional, tenantWide: true })] },
              scope: inA,
            },
            { authorization: stale, scope: tenantWide },
          ];
          const reads = cases.flatMap(({ authorization, scope }) =>
            [staffRequest(), staffRequest('kratka'), staffRequest('kratky')].map((request) => ({
              authorization,
              request,
              scope,
            })),
          );
          const answers = (store: typeof postgres) =>
            Effect.forEach(
              reads,
              ({ authorization, request, scope }) =>
                store.queryPage(request, authorization, scope).pipe(Effect.map(answerOf)),
              { concurrency: 1 },
            );
          const expected = yield* answers(oracle);
          expect(yield* answers(postgres)).toEqual(expected);
          expect(expected[0]?.hits).toEqual([
            `${contactUnit.resourceType}/contact-a:Kratka adresa`,
            `${contactUnit.resourceType}/contact-t:Kratka kontakt`,
            `${counterpartyUnit.resourceType}/cp-a:Kratka odberatel`,
            `${partyUnit.resourceType}/party-t:Kratka strana`,
          ]);
          // Under company A the company-only admission sees company A, never an entry without a company.
          expect(expected[3]?.hits).toEqual([`${contactUnit.resourceType}/contact-a:Kratka adresa`]);
          // The stale decision of the contact unit serves only the party entry, and names the contact unit unavailable.
          expect(expected.at(-3)?.hits).toEqual([`${partyUnit.resourceType}/party-t:Kratka strana`]);
          const staleUnavailable = yield* Effect.forEach([oracle, postgres], (store) =>
            store
              .queryPage(staffRequest(), stale, tenantWide)
              .pipe(Effect.map(({ unavailableUnits }) => unavailableUnits)),
          );
          expect(staleUnavailable).toEqual([[contactUnit], [contactUnit]]);
        }),
      // The serialized PostgreSQL writes and 16 real queries can exceed the default on shared runners.
      60_000,
    );

    suite.effect('an entry related to an admitted entry is found by its text, as the oracle', () =>
      Effect.gen(function* relatedEntries() {
        const { admin } = yield* WriteStorage;
        const generation = 'staff-related-entries';
        const relations = [counterpartyUnit];
        const scoped = [
          { building: null, legalEntityScope: 'required', serving: '1', unit: counterpartyUnit },
          { building: null, legalEntityScope: 'optional', relations, serving: '1', unit: contactUnit },
        ] as const;
        const scopeId = yield* createStaffScope(binding, scoped, generation);
        /** A contact entry of company A related to the counterparty `cp-a`. */
        const relatedContact: CoreSearchStaffEntryWriteInput = {
          columns: {
            legalEntityId: entityA,
            listAccess: { recordKey: 'contact-a', teamIds: [] },
            related: [{ recordKey: 'cp-a', unit: counterpartyUnit }],
            unit: contactUnit,
          },
          kind: 'upsert',
          resourceId: 'contact-a',
          structured: small('Objednavka prvni'),
          title: 'Objednavka prvni',
          version: '1',
        };
        const renamed = (name: string, version: string): CoreSearchStaffEntryWriteInput => ({
          ...inCompanyOf(counterpartyUnit, 'cp-a', name, entityA),
          version,
        });
        const declared = new Map([
          [coreSearchStaffUnitKey(contactUnit), new Set([coreSearchStaffUnitKey(counterpartyUnit)])],
        ]);
        const oracle = yield* makeInMemoryCoreSearchStaffCorpus({
          binding,
          corpus: staffCorpus,
          units: scoped.map((unit) =>
            scopedRegistration(unit.unit, unit.legalEntityScope, 'relations' in unit ? unit.relations : undefined),
          ),
        });
        yield* Effect.forEach(
          scoped,
          ({ unit }) =>
            oracle
              .writer(PARTY)
              .changeEpoch({ kind: 'begin', unit }, tenantWide)
              .pipe(
                Effect.flatMap(({ buildingEpoch }) =>
                  oracle
                    .writer(PARTY)
                    .changeEpoch(
                      { expectedEpoch: '0', kind: 'flip', nextEpoch: buildingEpoch ?? '1', unit },
                      tenantWide,
                    ),
                ),
              ),
          { concurrency: 1, discard: true },
        );
        const both = (entries: readonly CoreSearchStaffEntryWriteInput[]) =>
          Effect.all([
            inOwnerTransaction({ binding, relations: declared, scopeId }, (writer) => writeAll(writer, entries)),
            writeAll(oracle.writer(PARTY), entries),
          ]);
        /** A contact entry of company A related to `cp-a` by the alias key `cp-alias`. */
        const aliasedContact: CoreSearchStaffEntryWriteInput = {
          ...relatedContact,
          columns: {
            ...relatedContact.columns,
            listAccess: { recordKey: 'contact-b', teamIds: [] },
            related: [{ recordKey: 'cp-alias', unit: counterpartyUnit }],
          },
          resourceId: 'contact-b',
          structured: small('Objednavka druha'),
          title: 'Objednavka druha',
        };
        const aliasBoth = (input: CoreSearchStaffAliasWriteInput) =>
          Effect.all([
            inOwnerTransaction({ binding, relations: declared, scopeId }, (writer) => writer.alias(input, tenantWide)),
            oracle.writer(PARTY).alias(input, tenantWide),
          ]);
        yield* both([renamed('Novak odberatel', '1'), relatedContact, aliasedContact]);
        yield* aliasBoth({ aliases: [{ aliasKey: 'cp-alias', recordKey: 'cp-a' }], unit: counterpartyUnit });
        const postgres = makePostgresCoreSearchStaffCorpus(
          { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
          { binding, corpus: staffCorpus, generationKey: generation },
        );
        const contact = admission(contactUnit, { legalEntityIds: [entityA], legalEntityScope: 'optional', relations });
        const counterparty = admission(counterpartyUnit, { legalEntityIds: [entityA], legalEntityScope: 'required' });
        const gated = admission(counterpartyUnit, {
          hidden: true,
          legalEntityIds: [entityA],
          legalEntityScope: 'required',
        });
        const cases: readonly CoreSearchStaffAuthorization[] = [
          { units: [contact, counterparty] },
          { units: [contact] },
          { units: [contact, gated] },
          { units: [counterparty] },
        ];
        const inA = operationalScope(tenantA, entityA);
        const answers = (store: typeof postgres, query: string) =>
          Effect.forEach(
            cases,
            (authorization) => store.queryPage(staffRequest(query), authorization, inA).pipe(Effect.map(answerOf)),
            { concurrency: 1 },
          );
        const contactHit = `${contactUnit.resourceType}/contact-a:Objednavka prvni`;
        const aliasedHit = `${contactUnit.resourceType}/contact-b:Objednavka druha`;
        const expected = yield* answers(oracle, 'novak');
        expect(yield* answers(postgres, 'novak')).toEqual(expected);
        expect(expected).toEqual([
          // In name order: the counterparty, then the second and the first Order (`druha` before `prvni`).
          { hits: [`${counterpartyUnit.resourceType}/cp-a:Novak odberatel`, aliasedHit, contactHit], total: 3 },
          // Without the related unit, or with its name hidden, the related name finds and counts nothing.
          { hits: [], total: 0 },
          { hits: [], total: 0 },
          { hits: [`${counterpartyUnit.resourceType}/cp-a:Novak odberatel`], total: 1 },
        ]);
        // A renamed related entry finds its related entries by the new name in the next read, never the old one.
        yield* both([renamed('Svoboda odberatel', '2')]);
        const after = yield* Effect.forEach([oracle, postgres], (store) =>
          Effect.all([answers(store, 'svoboda'), answers(store, 'novak')]),
        );
        expect(after[1]).toEqual(after[0]);
        expect(after[0]?.[0][0]?.hits).toEqual([
          aliasedHit,
          contactHit,
          `${counterpartyUnit.resourceType}/cp-a:Svoboda odberatel`,
        ]);
        expect(after[0]?.[1][0]).toEqual({ hits: [], total: 0 });
        // A merge moves the aliases of the merged record: the aliased entry follows the record it was merged into.
        yield* both([{ ...inCompanyOf(counterpartyUnit, 'cp-z', 'Zeman odberatel', entityA), version: '1' }]);
        yield* aliasBoth({ moved: { from: 'cp-a', to: 'cp-z' }, unit: counterpartyUnit });
        const merged = yield* Effect.forEach([oracle, postgres], (store) => answers(store, 'zeman'));
        expect(merged[1]).toEqual(merged[0]);
        expect(merged[0]?.[0]?.hits).toEqual([aliasedHit, `${counterpartyUnit.resourceType}/cp-z:Zeman odberatel`]);
      }),
    );

    suite.effect('staff entries expire at the owner boundary without another write', () =>
      Effect.gen(function* staffEntryExpiry() {
        const { admin } = yield* WriteStorage;
        const generation = 'staff-entry-expiry';
        const scopeId = yield* createStaffScope(
          binding,
          [{ building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit }],
          generation,
        );
        yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          Effect.forEach(
            [
              ['past', 946_684_800_000],
              ['future', 4_070_908_800_000],
            ] as const,
            ([resourceId, expiresAtEpochMillis]) =>
              writer.write(
                {
                  columns: {
                    expiresAtEpochMillis,
                    listAccess: { recordKey: resourceId, teamIds: [] },
                    unit: partyUnit,
                  },
                  kind: 'upsert',
                  resourceId,
                  structured: small('Active market'),
                  title: 'Active market',
                  version: '1',
                },
                tenantWide,
              ),
            { concurrency: 1, discard: true },
          ),
        );
        const corpus = makePostgresCoreSearchStaffCorpus(
          { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
          { binding, corpus: staffCorpus, generationKey: generation },
        );
        const page = yield* corpus.queryPage(
          staffRequest(),
          {
            units: [admission(partyUnit, { legalEntityScope: 'forbidden', tenantWide: true })],
          },
          tenantWide,
        );
        expect(answerOf(page)).toEqual({ hits: [`${partyUnit.resourceType}/future:Active market`], total: 1 });
      }),
    );

    suite.effect('staff value summaries written by the writer filter, count and order as the oracle', () =>
      Effect.gen(function* summaryDifferential() {
        const { admin } = yield* WriteStorage;
        const generation = 'staff-summary-differential';
        const units = [{ building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit }] as const;
        const summaryScope = yield* createStaffScope(binding, units, generation);
        const entries = summaryEntries.map(([resourceId, structured]) =>
          withoutCompanyOf(partyUnit, resourceId, `Souhrn ${resourceId}`, structured),
        );
        yield* inOwnerTransaction({ binding, scopeId: summaryScope }, (writer) =>
          Effect.forEach(entries, (entry) => writer.write(entry, tenantWide), { concurrency: 1, discard: true }),
        );
        // The writer persisted a uniform header and two level-3 segments for the 70 common categories.
        const [common] = yield* admin.unsafe<{ segments: number; state: string; values: number }>(
          `select y.state, y.value_count as values,
                  (select count(*)::integer from core.search_structured_value_segments g
                    where g.entry_id = y.entry_id and g.value_level = 3 and g.facet_key = y.summary_key) as segments
             from core.search_structured_value_summaries y join core.search_structured_entries e on e.entry_id = y.entry_id
            where e.scope_id = $1::bigint and e.resource_id = 'wide-common' and y.summary_kind = 'terms'
              and y.summary_key = 'category'`,
          [summaryScope],
        );
        expect(common).toEqual({ segments: 2, state: 'uniform', values: 70 });
        const oracle = yield* makeInMemoryCoreSearchStaffCorpus({
          binding,
          corpus: staffCorpus,
          units: units.map(({ legalEntityScope, unit }) => scopedRegistration(unit, legalEntityScope)),
        });
        const oracleWriter = oracle.writer(PARTY);
        const begun = yield* oracleWriter.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide);
        yield* oracleWriter.changeEpoch(
          { expectedEpoch: '0', kind: 'flip', nextEpoch: begun.buildingEpoch ?? '1', unit: partyUnit },
          tenantWide,
        );
        yield* Effect.forEach(entries, (entry) => oracleWriter.write(entry, tenantWide), {
          concurrency: 1,
          discard: true,
        });
        const postgres = makePostgresCoreSearchStaffCorpus(
          { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
          { binding, corpus: staffCorpus, generationKey: generation },
        );
        const authorization: CoreSearchStaffAuthorization = {
          units: [admission(partyUnit, { legalEntityScope: 'forbidden', tenantWide: true })],
        };
        const answers = (store: typeof postgres) =>
          Effect.forEach(
            summaryRequests,
            (request) => store.queryPage(request, authorization, tenantWide).pipe(Effect.map(answerWithCounts)),
            { concurrency: 1 },
          );
        const expected = yield* answers(oracle);
        expect(yield* answers(postgres)).toEqual(expected);
        // The red filter holds on one member path: the uniform, inherited, partial and varying entries have one,
        // the memberless blue and the absent entry none.
        expect(expected[0]?.hits).toEqual([
          `${partyUnit.resourceType}/inherited:Souhrn inherited`,
          `${partyUnit.resourceType}/partial:Souhrn partial`,
          `${partyUnit.resourceType}/uniform:Souhrn uniform`,
          `${partyUnit.resourceType}/varying:Souhrn varying`,
        ]);
      }),
    );

    suite.effect(
      'a staff name browse pages over shared long prefixes, duplicates and supplementary characters as the oracle',
      () =>
        Effect.gen(function* namePaging() {
          const { admin } = yield* WriteStorage;
          const generation = 'staff-name-paging';
          const units = [{ building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit }] as const;
          const scopeId = yield* createStaffScope(binding, units, generation);
          const entries = pagingTitles.map((title, index) =>
            withoutCompanyOf(partyUnit, pagingResourceIds[index] ?? `r-${index}`, title),
          );
          yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
            Effect.forEach(entries, (entry) => writer.write(entry, tenantWide), { concurrency: 1, discard: true }),
          );
          const oracle = yield* makeInMemoryCoreSearchStaffCorpus({
            binding,
            corpus: staffCorpus,
            units: units.map(({ legalEntityScope, unit }) => scopedRegistration(unit, legalEntityScope)),
          });
          const oracleWriter = oracle.writer(PARTY);
          const begun = yield* oracleWriter.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide);
          yield* oracleWriter.changeEpoch(
            { expectedEpoch: '0', kind: 'flip', nextEpoch: begun.buildingEpoch ?? '1', unit: partyUnit },
            tenantWide,
          );
          yield* Effect.forEach(entries, (entry) => oracleWriter.write(entry, tenantWide), {
            concurrency: 1,
            discard: true,
          });
          const postgres = makePostgresCoreSearchStaffCorpus(
            { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
            { binding, corpus: staffCorpus, generationKey: generation },
          );
          const authorization: CoreSearchStaffAuthorization = {
            units: [admission(partyUnit, { legalEntityScope: 'forbidden', tenantWide: true })],
          };
          const pages = (store: typeof postgres, direction: 'asc' | 'desc') =>
            pagesOf((after) =>
              store.queryPage(
                after === undefined ? browse(direction) : { ...browse(direction), after },
                authorization,
                tenantWide,
              ),
            );
          const directions = ['asc', 'desc'] as const;
          const expected = yield* Effect.all(directions.map((direction) => pages(oracle, direction)));
          expect(expected.map((hits) => hits.length)).toEqual([pagingTitles.length, pagingTitles.length]);
          expect(yield* Effect.all(directions.map((direction) => pages(postgres, direction)))).toEqual(expected);
        }),
    );

    suite.effect('the 1,000-member entry ranks, masks and refuses cross-member phrases as the oracle', () =>
      Effect.gen(function* wideDifferential() {
        const { admin } = yield* WriteStorage;
        const generation = 'staff-wide-differential';
        const units = [{ building: null, legalEntityScope: 'forbidden', serving: '1', unit: partyUnit }] as const;
        const scopeId = yield* createStaffScope(binding, units, generation);
        // The wide entry carries the word in a member label (B); the light one in its title (A).
        const entries = [
          withoutCompanyOf(partyUnit, 'wide', HEAVY_TITLE, heavyStructured()),
          withoutCompanyOf(partyUnit, 'light', `stitek ${word(0)}`),
        ];
        yield* inOwnerTransaction({ binding, scopeId }, (writer) =>
          Effect.forEach(entries, (entry) => writer.write(entry, tenantWide), { concurrency: 1, discard: true }),
        );
        const oracle = yield* makeInMemoryCoreSearchStaffCorpus({
          binding,
          corpus: staffCorpus,
          units: units.map(({ legalEntityScope, unit }) => scopedRegistration(unit, legalEntityScope)),
        });
        const oracleWriter = oracle.writer(PARTY);
        const begun = yield* oracleWriter.changeEpoch({ kind: 'begin', unit: partyUnit }, tenantWide);
        yield* oracleWriter.changeEpoch(
          { expectedEpoch: '0', kind: 'flip', nextEpoch: begun.buildingEpoch ?? '1', unit: partyUnit },
          tenantWide,
        );
        yield* Effect.forEach(entries, (entry) => oracleWriter.write(entry, tenantWide), {
          concurrency: 1,
          discard: true,
        });
        const postgres = makePostgresCoreSearchStaffCorpus(
          { executor: yield* makeTestDatabaseFromClient(admin, coreRelations) },
          { binding, corpus: staffCorpus, generationKey: generation },
        );
        const decision = admission(partyUnit, { legalEntityScope: 'forbidden', tenantWide: true });
        const authorizations: readonly CoreSearchStaffAuthorization[] = [
          { units: [decision] },
          { units: [{ ...decision, hiddenWeightClasses: ['B'] }] },
        ];
        const reads = authorizations.flatMap((authorization) =>
          wideRequests.map((request) => ({ authorization, request })),
        );
        const answers = (store: typeof postgres) =>
          Effect.forEach(
            reads,
            ({ authorization, request }) =>
              store.queryPage(request, authorization, tenantWide).pipe(Effect.map(answerOf)),
            { concurrency: 1 },
          );
        const expected = yield* answers(oracle);
        expect(yield* answers(postgres)).toEqual(expected);
        // Both entries match the label word; the weighted order is the oracle's, compared above.
        expect(expected[0]?.hits.toSorted()).toEqual([
          `${partyUnit.resourceType}/light:stitek ${word(0)}`,
          `${partyUnit.resourceType}/wide:${HEAVY_TITLE}`,
        ]);
        // A phrase never joins the last label of one member to the first word of the next.
        expect(expected[3]?.hits).toEqual([]);
        // Hidden member labels: the wide entry no longer matches a word only its labels carry.
        expect(expected[wideRequests.length]?.hits).toEqual([`${partyUnit.resourceType}/light:stitek ${word(0)}`]);
      }),
    );
  },
);
