import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/effect-postgres/migrator';
import { Context, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { AccessDeclarationSchema } from '../../src/authorization/access-declaration.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import {
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffRebuildTarget,
  CoreSearchStaffUnitDeclaration,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
} from '../../src/search/foundation/contracts.ts';
import { ontosSearchProfileFingerprint } from '../../src/search/foundation/staff-corpus.ts';
import { provisionOntosSearchStaffCorpus } from '../../src/search/foundation/staff-provisioning.ts';
import type { OntosSearchStaffProvisioned } from '../../src/search/foundation/staff-provisioning.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * Module reconciliation of the OntOS Search staff units on a real PostgreSQL: the whole Core
 * migration chain on a database of this run's own. Each module's units become exactly its admitted
 * registrations, an identical registration keeps its row, a changed or withdrawn one loses it, other
 * modules are untouched, and the units left without a serving epoch are the rebuild work, recorded
 * in the provisioning transaction or not at all.
 */
const databasePrefix = 'ontos_test_search_staff_provisioning_';
const tenantId = '00000000-0000-4000-8000-000000000001';

const PARTY = 'party.registry';
const CATALOG = 'catalog';
const unitOf = (moduleId: string, resource: string): CoreSearchStaffUnitInput => ({
  moduleId,
  resourceType: `${moduleId}.${resource}`,
  writerModuleKey: moduleId,
});
const parties = unitOf(PARTY, 'party');
const counterparties = unitOf(PARTY, 'counterparty');
const products = unitOf(CATALOG, 'product');

const indexed: CoreSearchStaffUnitDeclaration = {
  dimensions: ['legal-entity', 'record-key'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  legalEntityScope: 'required',
  searchable: true,
};
const NAME = 'name';
const NOTE = 'note';
/** An indexed registration: the name is the title, the note is body text, both ungated. */
const registrationOf = (
  unit: CoreSearchStaffUnitInput,
  declaration: CoreSearchStaffUnitDeclaration = indexed,
): CoreSearchStaffUnitRegistration => ({
  declaration,
  fields: { body: [NOTE], identifiers: [], secondary: [], title: NAME },
  listRead: {
    accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
      key: `${unit.moduleId}.staff.list`,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'staff', level: 'basic' },
      risk: 'routine',
      selectors: [],
    }),
    accessFieldGroups: [],
    fieldGates: [
      { field: NAME, gates: [] },
      { field: NOTE, gates: [] },
    ],
    readKey: `${unit.moduleId}.staff.list`,
  },
  unit,
});
/** The same unit with the note moved to the secondary role: another mapping, the same company scope. */
const movedNote = (unit: CoreSearchStaffUnitInput): CoreSearchStaffUnitRegistration => ({
  ...registrationOf(unit),
  fields: { body: [], identifiers: [], secondary: [NOTE], title: NAME },
});
const blocked = (unit: CoreSearchStaffUnitInput) =>
  registrationOf(unit, { ...indexed, dimensions: [...indexed.dimensions, 'region'] });

interface ProvisioningStorageService {
  readonly admin: PgClient.PgClient;
}
class ProvisioningStorage extends Context.Service<ProvisioningStorage, ProvisioningStorageService>()(
  '@app/core-runtime/tests/integration/search-staff-provisioning.test/ProvisioningStorage',
) {}

const replacedDatabase = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.href;
};

const makeProvisioningStorage = Effect.gen(function* provisioningStorage() {
  const identities = yield* loadDatabaseIdentityConnections();
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `${databasePrefix}${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const sourceAdmin = yield* makeTestPgClient(identities.admin.connectionString);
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
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale)
     values ('${tenantId}', 'provisioning', 'Provisioning', 'active', 'cs')`,
  );
  return { admin } satisfies ProvisioningStorageService;
});
const provisioningLayer = Layer.effect(ProvisioningStorage, makeProvisioningStorage).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

interface UnitRow {
  readonly generationKey: string;
  readonly registrationFingerprint: string;
  readonly resourceType: string;
  readonly unitId: number;
}

const unitRows = Effect.gen(function* readUnits() {
  const { admin } = yield* ProvisioningStorage;
  return yield* admin.unsafe<UnitRow>(
    `select u.source_resource_type as "resourceType", u.registration_fingerprint as "registrationFingerprint",
            u.unit_id as "unitId", u.generation_key as "generationKey"
       from core.search_structured_units u
      where u.tenant_id = $1
      order by u.generation_key, u.source_resource_type`,
    [tenantId],
  );
});

/**
 * The durable rebuild work a caller records in the provisioning transaction, as the governed
 * durable work mechanism keys it: (tenant, corpus generation, unit, registration, incarnation).
 */
interface WorkRow {
  readonly incarnation: string;
  readonly registrationFingerprint: string;
  readonly unitKey: string;
}
const WORK_TABLE = 'public.staff_rebuild_work';
const pendingWork = Effect.gen(function* readWork() {
  const { admin } = yield* ProvisioningStorage;
  return yield* admin.unsafe<WorkRow>(
    `select unit_key as "unitKey", registration_fingerprint as "registrationFingerprint", incarnation
       from ${WORK_TABLE} where tenant_id = $1 order by unit_key, incarnation::bigint`,
    [tenantId],
  );
});
const recordWork = (transaction: ProvisioningTransaction, provisioned: OntosSearchStaffProvisioned) =>
  Effect.forEach(
    provisioned.rebuild,
    ({ incarnation, registrationFingerprint, unit }) =>
      transaction.execute(
        sql`insert into public.staff_rebuild_work
              (tenant_id, generation_key, unit_key, registration_fingerprint, incarnation)
            values (${provisioned.tenantId}::uuid, ${provisioned.generationKey}, ${coreSearchStaffUnitKey(unit)},
                    ${registrationFingerprint}, ${incarnation})
            on conflict do nothing`,
        'objects',
      ),
    { concurrency: 1, discard: true },
  );
type ProvisioningTransaction = Pick<CoreTransaction, 'execute'>;

/** One reconciliation of a module, its rebuild work recorded in the same transaction. */
const provisioned = (moduleKey: string, registrations: readonly CoreSearchStaffUnitRegistration[]) =>
  Effect.gen(function* provisionModule() {
    const { admin } = yield* ProvisioningStorage;
    const database = yield* makeTestDatabaseFromClient(admin, coreRelations);
    return yield* database.transaction((transaction) =>
      provisionOntosSearchStaffCorpus(transaction, { moduleKey, registrations, tenantId }).pipe(
        Effect.tap((result) => recordWork(transaction, result)),
      ),
    );
  });

const OLD_GENERATION = 'staff-corpus-1';
/** The logical work of rebuild targets, without their incarnations. */
const work = (targets: readonly CoreSearchStaffRebuildTarget[]) =>
  targets.map(({ registrationFingerprint, unit }) => ({ registrationFingerprint, unit }));
const workRowOf = ({ incarnation, registrationFingerprint, unit }: CoreSearchStaffRebuildTarget): WorkRow => ({
  incarnation,
  registrationFingerprint,
  unitKey: coreSearchStaffUnitKey(unit),
});
const generations = (rows: readonly UnitRow[]) =>
  rows.map(({ generationKey, resourceType }) => [generationKey, resourceType] as const);

it.layer(provisioningLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the module reconciliation of staff units on PostgreSQL',
  (suite) => {
    suite.effect('reconciles one module at a time and records its unserved units as rebuild work', () =>
      Effect.gen(function* reconciliation() {
        const { admin } = yield* ProvisioningStorage;
        const profile = yield* ontosSearchProfileFingerprint;
        const fingerprint = (registration: CoreSearchStaffUnitRegistration) =>
          coreSearchStaffRegistrationFingerprint(registration, profile);
        const target = (registration: CoreSearchStaffUnitRegistration) => ({
          registrationFingerprint: fingerprint(registration),
          unit: registration.unit,
        });
        const database = yield* makeTestDatabaseFromClient(admin, coreRelations);
        yield* admin.unsafe(
          `create table ${WORK_TABLE} (tenant_id uuid not null, generation_key text not null, unit_key text not null,
             registration_fingerprint text not null, incarnation text not null,
             primary key (tenant_id, generation_key, unit_key, registration_fingerprint, incarnation))`,
        );

        // A rolled back activation records neither units nor rebuild work.
        const rolledBack = yield* Effect.result(
          database.transaction((transaction) =>
            provisionOntosSearchStaffCorpus(transaction, {
              moduleKey: PARTY,
              registrations: [registrationOf(parties)],
              tenantId,
            }).pipe(
              Effect.tap((result) => recordWork(transaction, result)),
              Effect.andThen(Effect.fail('rolled back')),
            ),
          ),
        );
        expect(Result.isFailure(rolledBack)).toBe(true);
        expect([yield* unitRows, yield* pendingWork]).toEqual([[], []]);

        const partyModule = [registrationOf(parties), registrationOf(counterparties)];
        const first = yield* provisioned(PARTY, partyModule);
        expect(work(first.rebuild)).toEqual([target(registrationOf(counterparties)), target(registrationOf(parties))]);
        const catalog = yield* provisioned(CATALOG, [registrationOf(products)]);
        expect(work(catalog.rebuild)).toEqual([target(registrationOf(products))]);
        const initial = yield* unitRows;
        expect(initial.map(({ registrationFingerprint }) => registrationFingerprint)).toEqual([
          fingerprint(registrationOf(products)),
          fingerprint(registrationOf(counterparties)),
          fingerprint(registrationOf(parties)),
        ]);
        // The incarnation of each target is its unit row; one pending request per unit.
        expect(first.rebuild.map(({ incarnation }) => incarnation)).toEqual(
          [initial[1], initial[2]].map((row) => String(row?.unitId)),
        );
        const recorded = [...catalog.rebuild, ...first.rebuild].map(workRowOf);
        expect(yield* pendingWork).toEqual(
          recorded.toSorted((left, right) => left.unitKey.localeCompare(right.unitKey)),
        );
        const initialWork = yield* pendingWork;

        // Repeated: the same rows and the same work while the units are unserved; nothing new is recorded.
        expect((yield* provisioned(PARTY, partyModule)).rebuild).toEqual(first.rebuild);
        expect([yield* unitRows, yield* pendingWork]).toEqual([initial, initialWork]);

        // A serving unit under the identical registration needs no initial rebuild.
        yield* admin.unsafe(
          `update core.search_structured_units set serving_epoch = 7
            where tenant_id = $1 and source_resource_type = $2`,
          [tenantId, counterparties.resourceType],
        );
        expect(work((yield* provisioned(PARTY, partyModule)).rebuild)).toEqual([target(registrationOf(parties))]);
        expect(yield* pendingWork).toEqual(initialWork);

        // A changed mapping replaces the unit; a newly blocked one is withdrawn; Catalog is untouched.
        const changed = yield* provisioned(PARTY, [movedNote(counterparties), blocked(parties)]);
        expect(work(changed.rebuild)).toEqual([target(movedNote(counterparties))]);
        const after = yield* unitRows;
        expect(after.map(({ resourceType }) => resourceType)).toEqual([
          products.resourceType,
          counterparties.resourceType,
        ]);
        expect(after[0]).toEqual(initial[0]);
        expect(after[1]?.registrationFingerprint).toBe(fingerprint(movedNote(counterparties)));
        expect(after[1]?.unitId).not.toBe(initial[1]?.unitId);
        // The work of the replaced incarnation names no unit row any more: its delivery finds nothing to do.
        const live = new Set(after.map(({ unitId }) => String(unitId)));
        expect(
          (yield* pendingWork).map(({ incarnation, unitKey }) => [unitKey, live.has(incarnation)] as const),
        ).toEqual([
          [coreSearchStaffUnitKey(products), true],
          [coreSearchStaffUnitKey(counterparties), false],
          [coreSearchStaffUnitKey(counterparties), true],
          [coreSearchStaffUnitKey(parties), false],
        ]);

        // Withdrawn and readmitted under the identical registration: a new incarnation and new work.
        expect((yield* provisioned(PARTY, [registrationOf(parties)])).rebuild).toHaveLength(1);
        const [readmitted] = (yield* provisioned(PARTY, [registrationOf(parties)])).rebuild;
        expect(readmitted?.incarnation).not.toBe(String(initial[2]?.unitId));
        expect((yield* pendingWork).filter(({ unitKey }) => unitKey === coreSearchStaffUnitKey(parties))).toHaveLength(
          2,
        );

        // An empty set withdraws every unit of the module, and only of that module.
        expect((yield* provisioned(PARTY, [])).rebuild).toEqual([]);
        expect(yield* unitRows).toEqual([initial[0]]);
        // A registration of another module is refused before anything changes.
        expect(Result.isFailure(yield* Effect.result(provisioned(PARTY, [registrationOf(products)])))).toBe(true);
        expect(yield* unitRows).toEqual([initial[0]]);
      }),
    );

    suite.effect('withdraws the module units of an obsolete corpus generation, whatever the current set', () =>
      Effect.gen(function* obsoleteGeneration() {
        const { admin } = yield* ProvisioningStorage;
        yield* provisioned(PARTY, [registrationOf(parties)]);
        yield* provisioned(CATALOG, [registrationOf(products)]);
        // The served units, copied into a scope of the previous generation that an old deployment still resolves.
        const [current] = yield* admin.unsafe<{ readonly generationKey: string }>(
          `select generation_key as "generationKey" from core.search_structured_scopes where tenant_id = $1`,
          [tenantId],
        );
        const currentGeneration = current?.generationKey ?? '';
        const [old] = yield* admin.unsafe<{ readonly scopeId: string }>(
          `insert into core.search_structured_scopes (tenant_id, source_module_key, source_resource_type,
             writer_module_key, projection_key, slice_key, generation_key, profile_fingerprint, profile_json, corpus_kind)
           select tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key,
                  $3, profile_fingerprint, profile_json, corpus_kind
             from core.search_structured_scopes where tenant_id = $1 and generation_key = $2
           returning scope_id::text as "scopeId"`,
          [tenantId, currentGeneration, OLD_GENERATION],
        );
        yield* admin.unsafe(
          `insert into core.search_structured_units (tenant_id, scope_id, source_module_key, source_resource_type,
             writer_module_key, serving_epoch, profile_fingerprint, generation_key, registration_fingerprint,
             legal_entity_scope)
           select tenant_id, $3::bigint, source_module_key, source_resource_type, writer_module_key, 5,
                  profile_fingerprint, $4, registration_fingerprint, legal_entity_scope
             from core.search_structured_units where tenant_id = $1 and generation_key = $2`,
          [tenantId, currentGeneration, old?.scopeId ?? '0', OLD_GENERATION],
        );
        expect(generations(yield* unitRows)).toEqual([
          [OLD_GENERATION, products.resourceType],
          [OLD_GENERATION, parties.resourceType],
          [currentGeneration, products.resourceType],
          [currentGeneration, parties.resourceType],
        ]);
        // Reconciled after the bump with its unchanged set, and with none: no party unit of the old generation stays.
        yield* provisioned(PARTY, [registrationOf(parties)]);
        expect(generations(yield* unitRows)).toEqual([
          [OLD_GENERATION, products.resourceType],
          [currentGeneration, products.resourceType],
          [currentGeneration, parties.resourceType],
        ]);
        yield* provisioned(CATALOG, []);
        expect(generations(yield* unitRows)).toEqual([[currentGeneration, parties.resourceType]]);
      }),
    );
  },
);
