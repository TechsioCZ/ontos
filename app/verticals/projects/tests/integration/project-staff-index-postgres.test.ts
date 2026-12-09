import { NodeCrypto } from '@effect/platform-node';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffUnitSchema, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations, legalEntities, tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { CreateProjectPayloadSchema } from '../../shared/actions/create-project.ts';
import { ProjectPersistenceUnavailable } from '../../shared/domain/project.ts';
import { createProjectAction } from '../../src/actions/create-project.action.ts';
import { updateProjectAction } from '../../src/actions/update-project.action.ts';
import { projects } from '../../src/db/schema.ts';
import { projectStaffIndexUnit } from '../../src/search/project.staff-index.ts';
import {
  projectStaffWorkForTransaction,
  rebuildProjectStaffIndex,
} from '../../src/services/project-staff-index.service.ts';
import type { ProjectStaffIndexTransact } from '../../src/services/project-staff-index.service.ts';
import { projectsManifest } from '../../vertical.manifest.ts';

/*
 * The Project unit of the OntOS Search staff corpus over PostgreSQL, as the shared runtime role with
 * forced row security and the real Core staff routines: Core provisions the Tenant's corpus scope
 * and the Project unit with its company scope, the rebuild serves a unit epoch, and every Project
 * change through the registered Create and Update service factories writes its entry through the
 * writer bound to its own business transaction. The corpus is read back through Core's PostgreSQL
 * staff reader.
 */

const COMPOSITION_REVISION = 'project-staff-index-test';
const MODULE = projectStaffIndexUnit.writerModuleKey;

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

type CoreTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const runScoped = <Value, Failure, Requirements>(
  database: CoreTestDatabase,
  scope: OperationalScope,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.transaction((transaction) =>
    installOperationalScope(transaction, scope).pipe(Effect.flatMap((scoped) => operation(scoped))),
  );

const isUnavailable = Schema.is(ProjectPersistenceUnavailable);

/** The registrations the module manifest publishes, exactly as module activation provisions them. */
const RegistrationsSchema = Schema.Struct({
  staffSearch: Schema.Array(
    Schema.Struct({
      declaration: Schema.Struct({
        dimensions: Schema.Array(Schema.String),
        exactLookup: Schema.Boolean,
        fieldGrantsInexpressible: Schema.Boolean,
        legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
        searchable: Schema.Boolean,
      }),
      unit: CoreSearchStaffUnitSchema,
    }),
  ),
});
const registrations: readonly CoreSearchStaffUnitRegistration[] = Schema.decodeUnknownSync(RegistrationsSchema)(
  projectsManifest.publicSurface,
).staffSearch;

const cleanup = (admin: CoreTestDatabase, tenantId: string) =>
  admin.transaction((transaction) =>
    Effect.gen(function* cleanupProjectStaffIndex() {
      // The corpus scope cascades to its units, epochs, versions and entries.
      yield* transaction.execute(
        sql`delete from core.search_structured_scopes where tenant_id = ${tenantId}`,
        'objects',
      );
      yield* transaction.delete(projects).where(eq(projects.tenantId, tenantId));
      yield* transaction.delete(legalEntities).where(eq(legalEntities.tenantId, tenantId));
      yield* transaction.delete(tenants).where(eq(tenants.tenantId, tenantId));
    }),
  );

/** A fresh Tenant with one Legal Entity, the runtime role's database and the Projects writers. */
const acquireTenant = Effect.gen(function* acquireProjectsTenant() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const [tenantId, companyId, principalId, correlationId] = yield* Effect.all([nextUuid, nextUuid, nextUuid, nextUuid]);
  yield* Effect.addFinalizer(() => cleanup(admin, tenantId).pipe(Effect.orDie));
  yield* admin.transaction((transaction) =>
    Effect.gen(function* seedTenant() {
      yield* transaction.insert(tenants).values({
        defaultLocale: 'cs',
        name: 'Projects staff index',
        slug: `projects-staff-index-${tenantId}`,
        status: 'active',
        tenantId,
      });
      yield* transaction.insert(legalEntities).values({
        legalEntityId: companyId,
        legalName: `Company ${companyId}`,
        registrationCountry: 'CZ',
        registrationNumber: companyId,
        status: 'active',
        tenantId,
      });
    }),
  );
  const tenantScope: OperationalScope = {
    authContextRef: `better-auth-session:${correlationId}`,
    authMethod: 'session',
    correlationId,
    principalId,
    tenantId,
  };
  const writers = yield* makeCoreSearchStaffWriters(MODULE);
  return {
    admin,
    companyScope: { ...tenantScope, legalEntityId: companyId },
    principalId,
    runtime,
    tenantScope,
    writers,
  };
});

/** Short owner transactions of the runtime role, each with the Projects staff work bound to it. */
const transactOf =
  (runtime: CoreTestDatabase, writers: CoreSearchStaffWritersService): ProjectStaffIndexTransact<unknown> =>
  (scope, work) =>
    runScoped(runtime, scope, (transaction) =>
      projectStaffWorkForTransaction(transaction).pipe(Effect.flatMap(work)),
    ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

const createServices = getActionServiceFactory(createProjectAction);
const updateServices = getActionServiceFactory(updateProjectAction);

/** Runs `change` on the services the registered Create factory builds for its own business transaction. */
const creating = <Value, Failure>(
  runtime: CoreTestDatabase,
  scope: OperationalScope,
  writers: CoreSearchStaffWritersService,
  change: (services: Effect.Success<ReturnType<typeof createServices>>) => Effect.Effect<Value, Failure>,
) =>
  runScoped(runtime, scope, (transaction) =>
    createServices(transaction, scope, COMPOSITION_REVISION).pipe(Effect.flatMap(change)),
  ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

/** Runs `change` on the services the registered Update factory builds for its own business transaction. */
const updating = <Value, Failure>(
  runtime: CoreTestDatabase,
  scope: OperationalScope,
  writers: CoreSearchStaffWritersService,
  change: (services: Effect.Success<ReturnType<typeof updateServices>>) => Effect.Effect<Value, Failure>,
) =>
  runScoped(runtime, scope, (transaction) =>
    updateServices(transaction, scope, COMPOSITION_REVISION).pipe(Effect.flatMap(change)),
  ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

const createPayload = (name: string, prefix: string, ownerPrincipalId: string) =>
  Schema.decodeEffect(CreateProjectPayloadSchema)({ name, ownerPrincipalId, prefix, shortText: 'Mission control' });

/** The committed names of the Tenant's Projects with this prefix, read in a fresh transaction. */
const committedNames = (runtime: CoreTestDatabase, scope: OperationalScope, prefix: string) =>
  runScoped(runtime, scope, (transaction) =>
    transaction
      .select({ name: projects.name })
      .from(projects)
      .where(and(eq(projects.tenantId, scope.tenantId), eq(projects.prefix, prefix))),
  );

const tenantWideReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: { groups: [] },
      tenantWide: true,
      unit: projectStaffIndexUnit,
    },
  ],
};

/** What a caller finds through Core's PostgreSQL staff reader, by text or by exact prefix. */
const finder = (runtime: CoreTestDatabase, tenantId: string) =>
  Effect.fn('ProjectStaffIndexPostgresTest.find')(function* find(
    query: { readonly code?: string; readonly text?: string },
    scope: OperationalScope,
    authorization: CoreSearchStaffAuthorization = tenantWideReader,
  ) {
    const deployment = yield* ontosSearchCorpusDeployment(tenantId);
    const corpus = makePostgresCoreSearchStaffCorpus({ executor: runtime }, deployment);
    const base: CoreSearchStructuredPageRequestInput = {
      binding: 'project-staff-index-postgres',
      counts: [],
      filters: [],
      include: { matchedMembers: 0, total: true },
      order: { kind: 'name' },
      pageSize: 10,
      profileFingerprint: deployment.binding.fingerprint,
      unit: ontosSearchCorpusUnit(tenantId),
    };
    const request: CoreSearchStructuredPageRequestInput =
      query.code === undefined
        ? {
            ...base,
            lexical: {
              query: query.text ?? '',
              request: {
                policy: {
                  morphology: { kind: 'disabled' },
                  prefix: false,
                  synonyms: false,
                  typo: { kind: 'disabled' },
                },
                rules: [],
                scope: ontosSearchLexicalScope(tenantId),
                slots: [{ alternatives: [{ kind: 'token', text: query.text ?? '' }], id: 'slot-0' }],
              },
            },
          }
        : { ...base, codes: { compatibility: 'strict', probes: [query.code] } };
    const page: CoreSearchStructuredPage = yield* corpus.queryPage(request, authorization, scope);
    return page.hits.map(({ document }) => document.ref.resourceId);
  });

/** The legal entity of every stored Project entry of the Tenant: Projects are Tenant records. */
const storedLegalEntities = (admin: CoreTestDatabase, tenantId: string) =>
  admin.execute<{ legal_entity_id: null | string }>(
    sql`select e.legal_entity_id from core.search_structured_entries e
          join core.search_structured_units u on u.tenant_id = e.tenant_id and u.scope_id = e.scope_id and u.unit_id = e.unit_id
         where e.tenant_id = ${tenantId} and u.source_resource_type = ${projectStaffIndexUnit.resourceType}`,
    'objects',
  );

const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

it.live('refuses a Project change in a Tenant Core has not provisioned and commits neither', () =>
  Effect.scoped(
    Effect.gen(function* unprovisioned() {
      const { principalId, runtime, tenantScope, writers } = yield* acquireTenant;
      const payload = yield* createPayload('Apollo', 'APL', principalId);
      const refused = yield* Effect.flip(
        creating(runtime, tenantScope, writers, (services) => services.create(payload, principalId)),
      );
      expect(isUnavailable(refused) && refused.reason).toContain('has not provisioned');
      expect(yield* committedNames(runtime, tenantScope, 'APL')).toStrictEqual([]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);

it.live('commits every Project create and update with its staff entry, and neither when the change fails', () =>
  Effect.scoped(
    Effect.gen(function* provisionedChanges() {
      const { admin, companyScope, principalId, runtime, tenantScope, writers } = yield* acquireTenant;
      const find = finder(runtime, tenantScope.tenantId);
      // Module activation provisions the corpus scope and the Project unit with its company scope.
      yield* admin.transaction((transaction) =>
        provisionOntosSearchStaffCorpus(transaction, { registrations, tenantId: tenantScope.tenantId }),
      );
      // A Project created before any epoch exists is committed; its entry waits for the rebuild.
      const apolloPayload = yield* createPayload('Apollo', 'APL', principalId);
      const apollo = yield* creating(runtime, tenantScope, writers, (services) =>
        services.create(apolloPayload, principalId),
      );
      expect(yield* find({ code: 'APL' }, tenantScope)).toStrictEqual([]);

      const transact = transactOf(runtime, writers);
      expect(yield* rebuildProjectStaffIndex({ scope: tenantScope, transact })).toStrictEqual({ servingEpoch: '1' });
      expect(yield* find({ code: 'APL' }, tenantScope)).toStrictEqual([apollo.projectId]);

      // A create after the rebuild is searchable in its own commit, also under a company selection.
      const geminiPayload = yield* createPayload('Gemini', 'GEM', principalId);
      const gemini = yield* creating(runtime, tenantScope, writers, (services) =>
        services.create(geminiPayload, principalId),
      );
      expect(yield* find({ text: 'Gemini' }, tenantScope)).toStrictEqual([gemini.projectId]);
      // Ordered by name: Apollo before Gemini.
      expect(yield* find({ text: 'Mission' }, companyScope)).toStrictEqual([apollo.projectId, gemini.projectId]);
      // A decision that admits the caller only per company never shows a Tenant record.
      const companyOnly: CoreSearchStaffAuthorization = {
        units: tenantWideReader.units.map((unit) => ({
          ...unit,
          legalEntityIds: [companyScope.legalEntityId],
          tenantWide: false,
        })),
      };
      expect(yield* find({ text: 'Gemini' }, companyScope, companyOnly)).toStrictEqual([]);

      // An update replaces the entry in the commit that renames the Project.
      yield* updating(runtime, tenantScope, writers, (services) =>
        services.update({ name: 'Mercury', projectId: gemini.projectId, shortText: null }),
      );
      expect(yield* find({ text: 'Gemini' }, tenantScope)).toStrictEqual([]);
      expect(yield* find({ text: 'Mercury' }, tenantScope)).toStrictEqual([gemini.projectId]);

      // A change that fails after its entry was written rolls back the Project and the entry together.
      const failed = yield* Effect.flip(
        updating(runtime, tenantScope, writers, (services) =>
          services
            .update({ name: 'Vostok', projectId: gemini.projectId, shortText: null })
            .pipe(
              Effect.andThen(
                Effect.fail(
                  new ProjectPersistenceUnavailable({ code: 'project_persistence_unavailable', reason: 'Injected' }),
                ),
              ),
            ),
        ),
      );
      expect(isUnavailable(failed)).toBe(true);
      expect(yield* committedNames(runtime, tenantScope, 'GEM')).toStrictEqual([{ name: 'Mercury' }]);
      expect(yield* find({ text: 'Vostok' }, tenantScope)).toStrictEqual([]);
      expect(yield* find({ text: 'Mercury' }, tenantScope)).toStrictEqual([gemini.projectId]);

      // Every stored Project entry is a Tenant record: no Legal Entity.
      const stored = yield* storedLegalEntities(admin, tenantScope.tenantId);
      expect(stored.length > 0 && stored.every(({ legal_entity_id: legalEntityId }) => legalEntityId === null)).toBe(
        true,
      );
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);
