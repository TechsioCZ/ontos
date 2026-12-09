import { NodeCrypto } from '@effect/platform-node';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Predicate, Schema } from 'effect';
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
import { createProductCategoryAction } from '../../src/actions/create-product-category.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { renameProductCategoryAction } from '../../src/actions/rename-product-category.action.ts';
import { retireProductCategoryAction } from '../../src/actions/retire-product-category.action.ts';
import { retireProductAction } from '../../src/actions/retire-product.action.ts';
import { catalogPersistenceForScope } from '../../src/persistence/catalog-persistence.ts';
import type { CatalogPersistence } from '../../src/persistence/catalog-persistence.ts';
import { productStaffIndexPage } from '../../src/persistence/catalog-staff-index-source.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { catalogProductStaffIndex, rebuildCatalogStaffIndex } from '../../src/persistence/catalog-staff-index.ts';
import type { CatalogStaffIndexTransact } from '../../src/persistence/catalog-staff-index.ts';
import { productCategoryStaffIndexUnit } from '../../src/search/product-category.staff-index.ts';
import { productStaffIndexUnit } from '../../src/search/product.staff-index.ts';
import { catalogManifest } from '../../vertical.manifest.ts';

/*
 * The Catalog units of the OntOS Search staff corpus over PostgreSQL, as the shared runtime role
 * with forced row security and the real Core staff routines (F-8). Core provisions the Tenant's
 * corpus scope and the tenant-scoped Product and Product Category units; the owner rebuild reads
 * the Tenant's Products and serves a unit epoch; every create, rename and retirement through the
 * registered Action service factories writes or removes the entry in its own business transaction,
 * without a legal entity. The corpus is read back through Core's PostgreSQL staff reader: a caller
 * admitted tenant-wide sees the entries from the tenant context and from any company selection; a
 * caller admitted only in a company sees none of them.
 */

const COMPOSITION_REVISION = 'catalog-staff-index-test';
const MODULE = productStaffIndexUnit.writerModuleKey;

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

const isUnavailable = Schema.is(CatalogPersistenceUnavailable);
const STAFF_WRITE_FAILED = 'The Catalog staff search entry was not written';

/** The registrations the module manifest publishes, exactly as module activation provisions them. */
const registrations = catalogManifest.publicSurface.staffSearch ?? [];

const cleanup = (admin: CoreTestDatabase, tenantId: string) =>
  // The corpus scope cascades to its units, epochs, versions and entries. The Catalog rows of the
  // fresh Tenant stay as immutable evidence in the disposable integration database.
  admin.execute(sql`delete from core.search_structured_scopes where tenant_id = ${tenantId}`, 'objects');

/** A fresh Tenant with two Legal Entities, the runtime role's database and the Catalog writers. */
const acquireTenant = Effect.gen(function* acquireCatalogTenant() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const [tenantId, companyA, companyB, principalId, correlationId] = yield* Effect.all([
    nextUuid,
    nextUuid,
    nextUuid,
    nextUuid,
    nextUuid,
  ]);
  yield* Effect.addFinalizer(() => cleanup(admin, tenantId).pipe(Effect.orDie));
  yield* admin.transaction((transaction) =>
    Effect.gen(function* seedTenant() {
      yield* transaction.insert(tenants).values({
        defaultLocale: 'cs',
        name: 'Catalog staff index',
        slug: `catalog-staff-index-${tenantId}`,
        status: 'active',
        tenantId,
      });
      yield* transaction.insert(legalEntities).values(
        [companyA, companyB].map((legalEntityId) => ({
          legalEntityId,
          legalName: `Company ${legalEntityId}`,
          registrationCountry: 'CZ',
          registrationNumber: legalEntityId,
          status: 'active',
          tenantId,
        })),
      );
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
  return { admin, companyA, principalId, runtime, tenantScope, writers };
});

/** Short owner transactions of the runtime role for the rebuild. */
const transactOf =
  (runtime: CoreTestDatabase): CatalogStaffIndexTransact<unknown, ScopedTransactionExecutor> =>
  (scope, work) =>
    runScoped(runtime, scope, work);

const createProductServices = getActionServiceFactory(createProductAction);
const retireProductServices = getActionServiceFactory(retireProductAction);
const createCategoryServices = getActionServiceFactory(createProductCategoryAction);
const renameCategoryServices = getActionServiceFactory(renameProductCategoryAction);
const retireCategoryServices = getActionServiceFactory(retireProductCategoryAction);

/** Runs `change` on the services a registered Action factory builds for its own business transaction. */
const governed = <Services, FactoryFailure, FactoryRequirements, Value, Failure, Requirements>(
  runtime: CoreTestDatabase,
  scope: OperationalScope,
  writers: CoreSearchStaffWritersService,
  factory: (
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    compositionRevision: string,
  ) => Effect.Effect<Services, FactoryFailure, FactoryRequirements>,
  change: (services: Services) => Effect.Effect<Value, Failure, Requirements>,
) =>
  runScoped(runtime, scope, (transaction) =>
    factory(transaction, scope, COMPOSITION_REVISION).pipe(Effect.flatMap(change)),
  ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

const productInput = (
  principalId: string,
  tenantId: string,
  identity: { readonly actionInvocationId: string; readonly variantId: string },
  name: string,
) => ({
  ...identity,
  description: `${name} for workshop walls`,
  name,
  principalId,
  reason: 'Catalog maintenance',
  tenantId,
});

type ProductCreateOutcome = Effect.Success<ReturnType<CatalogPersistence['create']>>;

/** The created Product of a create outcome, or a failure when the owner refused it. */
const createdProduct = (outcome: ProductCreateOutcome) =>
  Predicate.isTagged(outcome, 'created')
    ? Effect.succeed(outcome.product)
    : Effect.die(`The owner refused the Product create (${outcome._tag})`);

/** A fresh Action invocation and initial Variant identity of one Product create. */
const productIdentity = Effect.all({ actionInvocationId: nextUuid, variantId: nextUuid });

/** A caller whose LIST decision of the Catalog units admits it tenant-wide, or only in one company. */
const callerOf = (admission: { readonly legalEntityIds: readonly string[]; readonly tenantWide: boolean }) => {
  const authorization: CoreSearchStaffAuthorization = {
    units: [productStaffIndexUnit, productCategoryStaffIndexUnit].map((unit) => ({
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: admission.legalEntityIds,
      predicate: { groups: [] },
      tenantWide: admission.tenantWide,
      unit,
    })),
  };
  return authorization;
};

/** What a caller finds by text through Core's PostgreSQL staff reader, under the caller's scope. */
const finder = (runtime: CoreTestDatabase, tenantId: string) =>
  Effect.fn('CatalogStaffIndexPostgresTest.find')(function* find(
    text: string,
    authorization: CoreSearchStaffAuthorization,
    scope: OperationalScope,
  ) {
    const deployment = yield* ontosSearchCorpusDeployment(tenantId);
    const corpus = makePostgresCoreSearchStaffCorpus({ executor: runtime }, deployment);
    const request: CoreSearchStructuredPageRequestInput = {
      binding: 'catalog-staff-index-postgres',
      counts: [],
      filters: [],
      include: { matchedMembers: 0, total: true },
      lexical: {
        query: text,
        request: {
          policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
          rules: [],
          scope: ontosSearchLexicalScope(tenantId),
          slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
        },
      },
      order: { kind: 'name' },
      pageSize: 10,
      profileFingerprint: deployment.binding.fingerprint,
      unit: ontosSearchCorpusUnit(tenantId),
    };
    const page = yield* corpus.queryPage(request, authorization, scope);
    return page.hits.map(({ document }) => document.ref.resourceId);
  });

const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

it.live('refuses a Product create in a Tenant Core has not provisioned and commits neither', () =>
  Effect.scoped(
    Effect.gen(function* unprovisioned() {
      const { admin, principalId, runtime, tenantScope, writers } = yield* acquireTenant;
      const identity = yield* productIdentity;
      const refused = yield* Effect.flip(
        governed(runtime, tenantScope, writers, createProductServices, (services) =>
          services.create(productInput(principalId, tenantScope.tenantId, identity, 'Oak shelves')),
        ),
      );
      expect(isUnavailable(refused) && refused.reason).toBe(STAFF_WRITE_FAILED);
      const committed = yield* admin.execute<{ readonly count: number }>(
        sql`select count(*)::int as count from catalog.products where tenant_id = ${tenantScope.tenantId}`,
        'objects',
      );
      expect(committed).toStrictEqual([{ count: 0 }]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);

it.live('rebuilds the existing Products and commits every Product and Category change with its entry', () =>
  Effect.scoped(
    Effect.gen(function* provisionedChanges() {
      const { admin, companyA, principalId, runtime, tenantScope, writers } = yield* acquireTenant;
      const { tenantId } = tenantScope;
      const find = finder(runtime, tenantId);
      const tenantWide = callerOf({ legalEntityIds: [], tenantWide: true });
      const companyOnly = callerOf({ legalEntityIds: [companyA], tenantWide: false });
      const inCompanyA: OperationalScope = { ...tenantScope, legalEntityId: companyA };
      const [existingIdentity, createdIdentity, failedIdentity] = yield* Effect.all([
        productIdentity,
        productIdentity,
        productIdentity,
      ]);
      const [retireInvocation, categoryInvocation, renameInvocation, retireCategoryInvocation] = yield* Effect.all([
        nextUuid,
        nextUuid,
        nextUuid,
        nextUuid,
      ]);

      // A Product created before the module was activated exists only in the owner.
      const existing = yield* runScoped(runtime, tenantScope, (transaction) =>
        catalogPersistenceForScope(transaction, tenantScope).pipe(
          Effect.flatMap((persistence) =>
            persistence.create(productInput(principalId, tenantId, existingIdentity, 'Oak shelves')),
          ),
          Effect.flatMap(createdProduct),
        ),
      );
      const existingId = existing.productRef.resourceId;
      // Module activation provisions the corpus scope and the Catalog units with their company scope.
      yield* admin.transaction((transaction) =>
        provisionOntosSearchStaffCorpus(transaction, { registrations, tenantId }),
      );
      expect(yield* find('oak', tenantWide, tenantScope)).toStrictEqual([]);

      const rebuilt = yield* rebuildCatalogStaffIndex({
        page: productStaffIndexPage,
        pageSize: 1,
        scope: tenantScope,
        transact: transactOf(runtime),
        unit: catalogProductStaffIndex,
      }).pipe(Effect.provideService(CoreSearchStaffWriters, writers));
      expect(rebuilt).toStrictEqual({ servingEpoch: '1' });
      expect(yield* find('oak', tenantWide, tenantScope)).toStrictEqual([existingId]);
      // The tenant-scoped entry has no company: a tenant-wide decision admits it from any company
      // selection, a company decision never does.
      expect(yield* find('oak', tenantWide, inCompanyA)).toStrictEqual([existingId]);
      expect(yield* find('oak', companyOnly, inCompanyA)).toStrictEqual([]);

      // A create after the rebuild is searchable in its own commit.
      const created = yield* governed(runtime, tenantScope, writers, createProductServices, (services) =>
        services.create(productInput(principalId, tenantId, createdIdentity, 'Walnut rack')),
      ).pipe(Effect.flatMap(createdProduct));
      const createdId = created.productRef.resourceId;
      expect(yield* find('walnut', tenantWide, tenantScope)).toStrictEqual([createdId]);

      // A retirement removes the entry in the commit that retires the Product.
      yield* governed(runtime, tenantScope, writers, retireProductServices, (services) =>
        services.retire({
          actionInvocationId: retireInvocation,
          effectiveAt: new Date('2026-06-01T00:00:00.000Z'),
          expectedRevision: created.revision,
          principalId,
          productId: createdId,
          reason: 'Discontinued',
          tenantId,
        }),
      );
      expect(yield* find('walnut', tenantWide, tenantScope)).toStrictEqual([]);

      // A create that fails after its entry was written rolls back the Product and the entry together.
      const failed = yield* Effect.flip(
        governed(runtime, tenantScope, writers, createProductServices, (services) =>
          services
            .create(productInput(principalId, tenantId, failedIdentity, 'Vostok bench'))
            .pipe(
              Effect.andThen(
                Effect.fail(
                  new CatalogPersistenceUnavailable({ code: 'catalog_persistence_unavailable', reason: 'Injected' }),
                ),
              ),
            ),
        ),
      );
      expect(isUnavailable(failed)).toBe(true);
      expect(yield* find('vostok', tenantWide, tenantScope)).toStrictEqual([]);

      // Product Categories: created, renamed and retired, each with its entry in its own commit.
      const categoryId = yield* nextUuid;
      const categoryChange = { principalId, reason: 'Catalog maintenance', tenantId };
      yield* governed(runtime, tenantScope, writers, createCategoryServices, (services) =>
        services.createCategory({
          ...categoryChange,
          actionInvocationId: categoryInvocation,
          categoryId,
          name: 'Shelving',
        }),
      );
      expect(yield* find('shelving', tenantWide, inCompanyA)).toStrictEqual([categoryId]);
      yield* governed(runtime, tenantScope, writers, renameCategoryServices, (services) =>
        services.renameCategory({
          ...categoryChange,
          actionInvocationId: renameInvocation,
          categoryId,
          expectedRevision: 1,
          name: 'Racking',
        }),
      );
      expect(yield* find('shelving', tenantWide, tenantScope)).toStrictEqual([]);
      expect(yield* find('racking', tenantWide, tenantScope)).toStrictEqual([categoryId]);
      yield* governed(runtime, tenantScope, writers, retireCategoryServices, (services) =>
        services.retireCategory({
          ...categoryChange,
          actionInvocationId: retireCategoryInvocation,
          categoryId,
          expectedRevision: 2,
        }),
      );
      expect(yield* find('racking', tenantWide, tenantScope)).toStrictEqual([]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);
