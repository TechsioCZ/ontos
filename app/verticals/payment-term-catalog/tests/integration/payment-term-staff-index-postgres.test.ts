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
import { sql } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Predicate, Schema } from 'effect';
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
import { PaymentTermCatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { correctPaymentTermAction } from '../../src/actions/correct-payment-term.action.ts';
import { createPaymentTermAction } from '../../src/actions/create-payment-term.action.ts';
import { paymentTermCatalogPersistenceForScope } from '../../src/persistence/payment-term-catalog-persistence.ts';
import { rebuildPaymentTermStaffIndex } from '../../src/persistence/payment-term-staff-index.ts';
import { paymentTermStaffIndexUnit } from '../../src/search/payment-term.staff-index.ts';
import type { PaymentTermStaffIndexTransact } from '../../src/persistence/payment-term-staff-index.ts';
import { paymentTermCatalogManifest } from '../../vertical.manifest.ts';

/*
 * The Payment Term unit of the OntOS Search staff corpus over PostgreSQL, as the shared runtime role
 * with forced row security and the real Core staff routines: Core provisions the Tenant's corpus
 * scope and the Payment Term unit with its 'required' company scope, the owner rebuild reads every
 * term of the Tenant through `staff_index_page` and serves a unit epoch, and every create and
 * correction through the registered Action service factories writes its entry through the writer
 * bound to its own business transaction. The corpus is read back through Core's PostgreSQL staff
 * reader, per company.
 */

const COMPOSITION_REVISION = 'payment-term-staff-index-test';
const MODULE = paymentTermStaffIndexUnit.writerModuleKey;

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

const isUnavailable = Schema.is(PaymentTermCatalogPersistenceUnavailable);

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
  paymentTermCatalogManifest.publicSurface,
).staffSearch;

const net30Semantics = {
  calculationRuleVersion: 2,
  calendarRule: 'CALENDAR_DAYS',
  days: 30,
  dueDateAnchor: 'INVOICE_ISSUE_DATE',
  kind: 'NET_DAYS',
} as const;

const cleanup = (admin: CoreTestDatabase, tenantId: string) =>
  admin.transaction((transaction) =>
    Effect.gen(function* cleanupPaymentTermStaffIndex() {
      // The corpus scope cascades to its units, epochs, versions and entries.
      yield* transaction.execute(
        sql`delete from core.search_structured_scopes where tenant_id = ${tenantId}`,
        'objects',
      );
      // Append-only triggers reject deletes; replica mode is the test-only escape for owned fixture rows.
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      yield* transaction.execute(
        sql`delete from payment_term_catalog.payment_term_lifecycle_events where tenant_id = ${tenantId}`,
        'objects',
      );
      yield* transaction.execute(
        sql`delete from payment_term_catalog.payment_term_aliases where tenant_id = ${tenantId}`,
        'objects',
      );
      yield* transaction.execute(
        sql`delete from payment_term_catalog.payment_term_revisions where tenant_id = ${tenantId}`,
        'objects',
      );
      yield* transaction.execute(
        sql`delete from payment_term_catalog.payment_terms where tenant_id = ${tenantId}`,
        'objects',
      );
      yield* transaction.delete(legalEntities).where(sql`${legalEntities.tenantId} = ${tenantId}`);
      yield* transaction.delete(tenants).where(sql`${tenants.tenantId} = ${tenantId}`);
    }),
  );

/** A fresh Tenant with two Legal Entities, the runtime role's database and the Payment Term writers. */
const acquireTenant = Effect.gen(function* acquirePaymentTermTenant() {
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
        name: 'Payment Term staff index',
        slug: `payment-term-staff-index-${tenantId}`,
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
  return {
    admin,
    companyA,
    companyB,
    principalId,
    runtime,
    scopeA: { ...tenantScope, legalEntityId: companyA },
    scopeB: { ...tenantScope, legalEntityId: companyB },
    tenantScope,
    writers,
  };
});

/** Short owner transactions of the runtime role for the rebuild. */
const transactOf =
  (runtime: CoreTestDatabase): PaymentTermStaffIndexTransact<unknown> =>
  (scope, work) =>
    runScoped(runtime, scope, work);

const createServices = getActionServiceFactory(createPaymentTermAction);
const correctServices = getActionServiceFactory(correctPaymentTermAction);

/** Runs `change` on the services the registered Action factory builds for its own business transaction. */
const governed = <Value, Failure>(
  runtime: CoreTestDatabase,
  scope: OperationalScope,
  writers: CoreSearchStaffWritersService,
  factory: typeof createServices,
  change: (services: Effect.Success<ReturnType<typeof createServices>>) => Effect.Effect<Value, Failure>,
) =>
  runScoped(runtime, scope, (transaction) =>
    factory(transaction, scope, COMPOSITION_REVISION).pipe(Effect.flatMap(change)),
  ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

const createInput = (principalId: string, actionInvocationId: string, code: string, name: string) => ({
  actingPrincipalId: principalId,
  actionInvocationId,
  activeFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')),
  businessCode: code,
  compatibilityKey: 'net_days.invoice_issue_date.calendar_days.v2',
  displayName: name,
  explanation: `${name} payable after invoice issue.`,
  reason: 'Catalog governance',
  semantics: net30Semantics,
});

/** The id of the term a create outcome names, or a failure when the owner refused it. */
const createdId = (outcome: Effect.Success<ReturnType<Effect.Success<ReturnType<typeof createServices>>['create']>>) =>
  Predicate.isTagged(outcome, 'created')
    ? Effect.succeed(outcome.definition.paymentTermRef.resourceId)
    : Effect.die(`The owner refused the Payment Term create (${outcome._tag})`);

/** A caller who may read the Payment Terms of exactly one company. */
const readerOf = (legalEntityId: string): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: { groups: [] },
      tenantWide: false,
      unit: paymentTermStaffIndexUnit,
    },
  ],
});

/** What a caller of one company finds through Core's PostgreSQL staff reader, by text or by exact code. */
const finder = (runtime: CoreTestDatabase, tenantScope: OperationalScope) =>
  Effect.fn('PaymentTermStaffIndexPostgresTest.find')(function* find(
    query: { readonly code?: string; readonly text?: string },
    legalEntityId: string,
  ) {
    const { tenantId } = tenantScope;
    const deployment = yield* ontosSearchCorpusDeployment(tenantId);
    const corpus = makePostgresCoreSearchStaffCorpus({ executor: runtime }, deployment);
    const base: CoreSearchStructuredPageRequestInput = {
      binding: 'payment-term-staff-index-postgres',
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
    const page: CoreSearchStructuredPage = yield* corpus.queryPage(request, readerOf(legalEntityId), tenantScope);
    return page.hits.map(({ document }) => document.ref.resourceId);
  });

const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

it.live('refuses a Payment Term create in a Tenant Core has not provisioned and commits neither', () =>
  Effect.scoped(
    Effect.gen(function* unprovisioned() {
      const { principalId, runtime, scopeA, writers } = yield* acquireTenant;
      const invocationId = yield* nextUuid;
      const refused = yield* Effect.flip(
        governed(runtime, scopeA, writers, createServices, (services) =>
          services.create(createInput(principalId, invocationId, 'NET_30', 'Net 30')),
        ),
      );
      expect(isUnavailable(refused) && refused.reason).toContain('core_search_staff_not_provisioned');
      const current = yield* runScoped(runtime, scopeA, (transaction) =>
        paymentTermCatalogPersistenceForScope(transaction, scopeA).pipe(
          Effect.flatMap((persistence) =>
            persistence.listCurrent(10, DateTime.toDateUtc(DateTime.makeUnsafe('2026-06-01T00:00:00.000Z'))),
          ),
        ),
      );
      expect(current.definitions).toStrictEqual([]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);

it.live('rebuilds the existing terms per company and commits every create and correction with its entry', () =>
  Effect.scoped(
    Effect.gen(function* provisionedChanges() {
      const { admin, companyA, companyB, principalId, runtime, scopeA, scopeB, tenantScope, writers } =
        yield* acquireTenant;
      const find = finder(runtime, tenantScope);
      // A term created before the module was activated exists only in the owner.
      const [firstInvocation, secondInvocation, thirdInvocation, correction, failedCorrection] = yield* Effect.all([
        nextUuid,
        nextUuid,
        nextUuid,
        nextUuid,
        nextUuid,
      ]);
      const existing = yield* runScoped(runtime, scopeB, (transaction) =>
        paymentTermCatalogPersistenceForScope(transaction, scopeB).pipe(
          Effect.flatMap((persistence) =>
            persistence.create(createInput(principalId, firstInvocation, 'NET_60', 'Net 60')),
          ),
          Effect.flatMap(createdId),
        ),
      );
      // Module activation provisions the corpus scope and the Payment Term unit with its company scope.
      yield* admin.transaction((transaction) =>
        provisionOntosSearchStaffCorpus(transaction, { registrations, tenantId: tenantScope.tenantId }),
      );
      expect(yield* find({ code: 'NET_60' }, companyB)).toStrictEqual([]);

      const rebuilt = yield* rebuildPaymentTermStaffIndex({
        pageSize: 1,
        scope: tenantScope,
        transact: transactOf(runtime),
      }).pipe(Effect.provideService(CoreSearchStaffWriters, writers));
      expect(rebuilt).toStrictEqual({ servingEpoch: '1' });
      expect(yield* find({ code: 'NET_60' }, companyB)).toStrictEqual([existing]);
      expect(yield* find({ code: 'NET_60' }, companyA)).toStrictEqual([]);

      // A create after the rebuild is searchable in its own commit, only in its company.
      const created = yield* governed(runtime, scopeA, writers, createServices, (services) =>
        services.create(createInput(principalId, secondInvocation, 'NET_30', 'Net 30')),
      ).pipe(Effect.flatMap(createdId));
      expect(yield* find({ text: 'Net' }, companyA)).toStrictEqual([created]);
      expect(yield* find({ text: 'Net' }, companyB)).toStrictEqual([existing]);

      // A business code conflict commits no term and writes no entry.
      const conflict = yield* governed(runtime, scopeA, writers, createServices, (services) =>
        services.create(createInput(principalId, thirdInvocation, 'NET_30', 'Duplicate')),
      );
      expect(Predicate.isTagged(conflict, 'business_code_conflict')).toBe(true);
      expect(yield* find({ text: 'Duplicate' }, companyA)).toStrictEqual([]);

      // A correction replaces the entry in the commit that renames the term.
      yield* governed(runtime, scopeA, writers, correctServices, (services) =>
        services.correct({
          actingPrincipalId: principalId,
          actionInvocationId: correction,
          displayName: 'Thirty days',
          expectedMetadataRevision: 1,
          explanation: 'Payable within thirty days.',
          paymentTermId: created,
          reason: 'Clearer wording',
        }),
      );
      expect(yield* find({ text: 'Thirty' }, companyA)).toStrictEqual([created]);
      expect(yield* find({ text: 'Net' }, companyA)).toStrictEqual([]);

      // A correction that fails after its entry was written rolls back the term and the entry together.
      const failed = yield* Effect.flip(
        governed(runtime, scopeA, writers, correctServices, (services) =>
          services
            .correct({
              actingPrincipalId: principalId,
              actionInvocationId: failedCorrection,
              displayName: 'Vostok',
              expectedMetadataRevision: 2,
              explanation: 'Never committed.',
              paymentTermId: created,
              reason: 'Injected failure',
            })
            .pipe(
              Effect.andThen(
                Effect.fail(
                  new PaymentTermCatalogPersistenceUnavailable({
                    code: 'payment_term_catalog_persistence_unavailable',
                    reason: 'Injected',
                  }),
                ),
              ),
            ),
        ),
      );
      expect(isUnavailable(failed)).toBe(true);
      expect(yield* find({ text: 'Vostok' }, companyA)).toStrictEqual([]);
      expect(yield* find({ text: 'Thirty' }, companyA)).toStrictEqual([created]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);
