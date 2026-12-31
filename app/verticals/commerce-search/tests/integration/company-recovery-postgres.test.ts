/**
 * Two companies' B2B indexes on real PostgreSQL for the Privacy restore proofs of G7 #1703 and H4-12 #1707: Search's
 * own state (seller run state, company slices, lanes and their Assortment seals, the Core generation and its
 * structured index) is the product's, every business buyer's answer runs the production company admission and the
 * production Full Search, suggestions and listing reads, and the reconciliation pass runs the production company slice
 * planner. Only the foreign owners (Customer Context admission and enrolment, Assortment's company coverage) are
 * stand-ins, and they answer from the test's Current owner facts.
 *
 * Search consumes no Privacy message. When a company's owner has achieved a DELETE or ANONYMIZE, Customer Context no
 * longer admits a person for that company and no longer lists it as enrolled: that Current fact is all Search needs.
 * Category and Content groups are owner reads outside these proofs: both answer an empty group.
 */

import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { StorefrontProductSearchRequestSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import {
  StorefrontSearchRequestSchema,
  StorefrontSearchResponseSchema,
} from '@app/commerce-search-contracts/storefront-search';
import {
  StorefrontSearchSuggestionsRequestSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/storefront-search-suggestions';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionStore,
  DATABASE_POOLS,
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  makeCoreSearchProjectionStoreLive,
  ReadPermissionDenied,
  scopedRoutineInvokerFromTransaction,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ScopedRoutineInvoker,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers, ExecutionStandInStep } from '@app/core-runtime/testing/sdk';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { PgClient } from '@effect/sql-pg';
import { defineRelations, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Cause, Context, DateTime, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  answerStorefrontQuery,
  discoveryQueryServiceFactory,
  storefrontFullSearchQueryOptions,
  storefrontSuggestionsQueryOptions,
} from '../../api/query-live.ts';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { runStorefrontProductSearch } from '../../src/api/storefront-product-search.read.ts';
import { CommerceSearchCapabilitiesLive, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { BusinessDefaultsCatalog } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import { claimRunnerLease, makeRunState } from '../../src/projection/run/run-state.ts';
import { maintainCompanySlices } from '../../src/projection/runner/plan-step.ts';
import type { SliceMutation } from '../../src/projection/runner/plan-step.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { runFullSearch } from '../../src/query/full-search.ts';
import {
  DiscoveryGenerationRegistrationsLive,
  DiscoveryGenerationStoreLive,
  DiscoveryReadStores,
  DiscoveryReadStoresLive,
} from '../../src/query/lane-store.ts';
import { runSuggestions } from '../../src/query/suggestions.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withGroupPages } from '../support/group-page-fakes.ts';
import { admitStorefrontCompany } from '../../src/services/company-admission.ts';
import type { SignedInSelectionDenied } from '../../shared/domain/signed-in-selection-denied.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const languageTag = 'en';
const marketId = 'wholesale';
const runnerId = 'company-recovery-runner';
const leaseDurationMs = 600_000;
const relations = defineRelations({});
const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const encodeGroupProfile = Schema.encodeSync(Schema.fromJsonString(CoreSearchStructuredProfileSchema));
const emptyCoreGroupPages = () => [];
const storefrontAppId = Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('company-recovery-shop');
const productTitle = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
const categoryKey = facetKeyOf({ kind: 'category' });
const sliceBasisKey = `v1:${'b'.repeat(64)}`;
// Each read declares exactly these calls (pinned in foundation-contracts.test.ts).
const listingCalls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const searchCalls = discoveryQueryCalls('commerce.search.api.storefront-search');
const suggestionCalls = discoveryQueryCalls('commerce.search.api.storefront-search-suggestions');
const proofOf = (letter: string) => `ccc:discovery:v1:${letter.repeat(16)}.${'q'.repeat(24)}`;

/** The Assortment seal Search stores on a company lane: the protection metadata a backup of the lane carries. */
interface CoverageSeal {
  readonly coverageDigest: string;
  readonly coverageSetId: string;
  readonly policyEpoch: string;
}

const newSeal = (): CoverageSeal => ({
  coverageDigest: `v1-${crypto.randomUUID().replaceAll('-', '').repeat(2)}`,
  coverageSetId: crypto.randomUUID(),
  policyEpoch: crypto.randomUUID(),
});

/** One business buyer: the company their proof names, and the proof Customer Context admits them by. */
interface Buyer {
  readonly counterpartyId: string;
  readonly discoveryProof: string;
}

/**
 * Customer Context's and Assortment's Current facts. A company is admitted and enrolled exactly while it is listed in
 * `enrolled`; Assortment answers CURRENT only for the company's own Current seal.
 */
interface CurrentOwnerFacts {
  readonly enrolled: ReadonlyMap<string, CoverageSeal>;
}

const b2b = (buyer: Buyer) => ({ b2b: { ...buyer, marketId } });
const ownerCallsOf = (steps: readonly ExecutionStandInStep[]) =>
  steps.flatMap((step) => (step.kind === 'call' ? [step.name] : []));

/** Commerce Search runs on the shared runtime login; it enrolls no owner identity of its own. */
const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);

const installCoreAuthority = Effect.fn('CommerceSearchTest.installCompanyRecoveryCoreAuthority')(
  function* installCoreAuthority(admin: PgClient.PgClient) {
    const revision = 'a'.repeat(64);
    yield* admin`select pg_advisory_lock(hashtextextended('ontos.search-test-authority', 0))`;
    yield* admin`create temporary table company_recovery_test_saved_authority as
    select * from core.application_composition_authority where authority_key = 'active'`;
    yield* Effect.addFinalizer(() =>
      admin
        .withTransaction(
          Effect.gen(function* restoreAuthority() {
            yield* admin`delete from core.application_composition_authority where authority_key = 'active'`;
            yield* admin`insert into core.application_composition_authority select * from company_recovery_test_saved_authority`;
            yield* admin`drop table company_recovery_test_saved_authority`;
          }),
        )
        .pipe(
          Effect.andThen(admin`select pg_advisory_unlock(hashtextextended('ontos.search-test-authority', 0))`),
          Effect.orDie,
        ),
    );
    yield* admin`insert into core.application_composition_authority
    (authority_key, revision, phase, valid_until, subscriptions_json)
    values ('active', ${revision}, 'active', clock_timestamp() + interval '1 hour', '[]'::jsonb)
    on conflict (authority_key) do update set revision = excluded.revision, phase = excluded.phase,
      valid_until = excluded.valid_until, subscriptions_json = excluded.subscriptions_json`;
    return revision;
  },
);

const companyRecoveryFixture = Effect.gen(function* companyRecoveryFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* connect(connections.admin.connectionString);
  // The database clock is the one every owner interval and transaction instant of these proofs is read against.
  const databaseNow = admin<{ now: Date }>`select clock_timestamp() as now`.pipe(
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.die('PostgreSQL returned no clock') : Effect.succeed(DateTime.makeUnsafe(row.now)),
    ),
    Effect.orDie,
  );
  const tenantId = crypto.randomUUID();
  const seller = crypto.randomUUID();
  const principalId = crypto.randomUUID();
  const storefrontApplicationId = crypto.randomUUID();
  const compositionRevision = yield* installCoreAuthority(admin);
  const slug = `company-recovery-test-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}, ${slug}, 'Search company recovery test', 'active', ${languageTag})`;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanCoreFixture() {
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenantId}`;
      yield* admin`delete from core.tenants where tenant_id = ${tenantId}`;
    }).pipe(Effect.orDie),
  );

  // The Tenant is new and never saves a configuration: its reads resolve the current business defaults, so its lanes are
  // those of the current version, which the group reads require of every Category and Content unit they read.
  const currentDefaults = BusinessDefaultsCatalog.documents.get(BusinessDefaultsCatalog.currentVersion);
  if (currentDefaults === undefined) {
    return yield* Effect.die('The defaults catalog names no current document');
  }
  const { options } = currentDefaults;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  // The seller's runner serves the storefront's Category unit and the Content unit of its B2B page choice (its
  // registration) of the shipped defaults (D26): every company slice of the storefront shares them.
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  const groupUnits = yield* groupUnitsOfOptions({
    analyzer: { kind: 'none' },
    installed: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'content.publication': installed,
    },
    options,
    pageChoice: contentPageChoice('B2B', storefrontApplicationId),
    scope: { languageTag, storefrontAppId },
  });
  const lexicalScope = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const facetDictionaryBinding = facetMappingBinding(yield* facetOptionsOf(options));
  const coreDatabase = () =>
    makeCoreDatabase(connections.runtime, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 });
  const writerDb = yield* coreDatabase();
  const readerDb = yield* coreDatabase();
  const runtimeDb = yield* coreDatabase();
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: seller,
    compositionRevision,
    consumerModuleKey: discoveryGenerationReadRegistration.writerModuleKey,
    deliveryId: seller,
    domainEventId: seller,
    legalEntityScope: 'required',
    messageId: seller,
    ...discoveryProjectionWorker,
    tenantId,
    tenantSequenceNo: 1n,
  });

  /** One seller-scoped transaction of the runner routines as the runtime role, with their typed callers. */
  const governed = <A, E, R>(work: (invoker: ScopedRoutineInvoker) => Effect.Effect<A, E, R>) =>
    runtimeDb.executor.transaction((transaction) =>
      transaction
        .execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${seller}, true)`,
          'objects',
        )
        .pipe(
          Effect.andThen(
            work(
              scopedRoutineInvokerFromTransaction(
                (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
                { legalEntityId: seller, tenantId },
              ),
            ),
          ),
        ),
    );
  const state = <A, E>(work: (run: ReturnType<typeof makeRunState>) => Effect.Effect<A, E>) =>
    governed((invoker) => work(makeRunState(invoker, { runnerId })));
  expect(yield* governed((invoker) => claimRunnerLease(invoker, { leaseDurationMs, runnerId }))).toEqual([
    { applied: true },
  ]);
  // The B2B tuple an acknowledged ENROLL named: the anchor every reconciliation pass re-decides the companies of.
  yield* state((run) => run.recordDiscoveryTuple({ languageTag, marketId, storefrontAppId }));

  /** The Core store the runner writes one lane's generations through. */
  const coreWriter = Effect.fn('CommerceSearchTest.companyCoreWriter')(function* coreWriter(laneId: string) {
    const registration: CoreSearchProjectionRegistration = {
      ...discoveryGenerationReadRegistration,
      structured: { ...laneStructured({ laneId, tenantId }, profile, lexicalScope), facetDictionaryBinding },
      validateCoverage: () => Effect.void,
    };
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchProjectionStoreLive([registration]).pipe(Layer.provide(Layer.succeed(CoreDatabase, writerDb))),
      ),
      CoreSearchProjectionStore,
    );
    return { store, unit: yield* discoveryProjectionUnit({ laneId, tenantId }) };
  });

  const category = {
    categoryRef: {
      moduleId: 'commerce.catalog',
      resourceId: crypto.randomUUID(),
      resourceType: 'commerce.catalog.product-category',
      tenantId,
    },
    kind: 'category',
  } as const;
  const categoryTerm = facetTermOf(category);
  /** One Catalog Product as the runner indexes it: its title, its Category facet and the facet dictionary entry. */
  const product = (title: string, resourceId = crypto.randomUUID()) =>
    Schema.decodeUnknownEffect(CoreSearchProjectionDocumentSchema)({
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes: [],
        facetDictionary: {
          binding: facetDictionaryBinding,
          entries: [{ facet: categoryKey, payload: coreSearchStableJson(category), term: categoryTerm }],
        },
        facets: [{ facet: categoryKey, values: [{ kind: 'term', value: categoryTerm }] }],
        fields: [{ role: productTitle, text: title }],
        members: [],
        metrics: [],
      },
      title,
    });
  type Product = Effect.Success<ReturnType<typeof product>>;

  let rebuilds = 0;
  /** Stage and activate one complete Core generation of a lane under its current fence. */
  const publishGeneration = Effect.fn('CommerceSearchTest.publishCompanyGeneration')(function* publishGeneration(
    laneId: string,
    documents: readonly Product[],
  ) {
    const { store, unit } = yield* coreWriter(laneId);
    const current = yield* store.readGenerationForWorker(unit, worker);
    const target = {
      ...unit,
      expectedActiveRevision: current.activeRevision,
      expectedInvalidationRevision: current.invalidationRevision,
      generationKey: crypto.randomUUID(),
    };
    // Core accepts only a positive decimal rebuild version; one counter keeps every unit's versions increasing.
    rebuilds += 1;
    yield* store.rebuildGeneration({ ...target, kind: 'begin', rebuildVersion: String(rebuilds) }, worker);
    const staged = yield* store.rebuildGeneration(
      { ...unit, documents, generationKey: target.generationKey, kind: 'stage', page: 0 },
      worker,
    );
    yield* store.rebuildGeneration(
      {
        ...target,
        coverage: { current: true },
        expectedDigest: staged.digest,
        expectedDocumentCount: staged.documentCount,
        kind: 'activate',
      },
      worker,
    );
    const committed = yield* store.readGenerationForWorker(unit, worker);
    expect(committed.activeGenerationKey).toBe(target.generationKey);
    return committed;
  });

  const catalogBasis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
    incarnation: crypto.randomUUID(),
    inventoryEpoch: '1',
    locale: languageTag,
    schemaVersion: '1',
    sourceEpoch: '1',
    tenantId,
  });
  const sealInterval = {
    validFrom: DateTime.formatIso(DateTime.subtract(yield* databaseNow, { minutes: 5 })),
    validUntil: DateTime.formatIso(DateTime.add(yield* databaseNow, { hours: 2 })),
  };
  /** The seal step of a lane build: this Core pair and Assortment seal, under the build's run. */
  const sealLane = (
    laneId: string,
    expectedSealRevision: string,
    pair: { readonly activeRevision: string; readonly invalidationRevision: string },
    seal: CoverageSeal,
  ) =>
    state((run) =>
      run.sealLane({
        analyzerIdentity: 'none',
        attributeRoleBindings: {},
        catalogBasis,
        classificationBasis: 'classification-1',
        coreActiveRevision: pair.activeRevision,
        coreInvalidationRevision: pair.invalidationRevision,
        coverageDigest: seal.coverageDigest,
        coverageSetId: seal.coverageSetId,
        expectedSealRevision,
        laneId,
        policyEpoch: seal.policyEpoch,
        releaseDeadline: null,
        runnerId,
        sliceBasisKey,
        ...sealInterval,
      }),
    );
  /** The promotion step of a lane build of this profile under the configuration generation the storefront serves. */
  const promoteLane = (laneId: string, expectedProfileFingerprint: string) =>
    state((run) =>
      run.promoteLane({
        attributeRoleBindings: {},
        expectedConfigurationGeneration: 0,
        expectedProfileFingerprint,
        groupUnits,
        laneId,
      }),
    );
  /** The claim of a lane build: one RUNNING run under the runner lease. */
  const claimRun = (laneId: string) => {
    const runId = crypto.randomUUID();
    return state((run) =>
      run.claimSliceRun({
        generationKey: crypto.randomUUID(),
        laneId,
        leaseDurationMs,
        rebuildVersion: '1',
        runId,
        runnerId,
      }),
    ).pipe(Effect.map((rows) => ({ rows, runId })));
  };

  /** Claim a requested lane, build its first generation, seal it and promote it. */
  const serveLane = Effect.fn('CommerceSearchTest.serveCompanyLane')(function* serveLane(
    laneId: string,
    documents: readonly Product[],
    seal: CoverageSeal,
  ) {
    const { rows, runId } = yield* claimRun(laneId);
    expect(rows).toEqual([{ runId }]);
    const generation = yield* publishGeneration(laneId, documents);
    expect(yield* sealLane(laneId, '0', generation, seal)).toEqual([{ applied: true }]);
    expect(yield* promoteLane(laneId, profileFingerprint)).toEqual([{ applied: true }]);
    return generation;
  });

  /**
   * One company's slice of the B2B tuple, planned from the eligible basis and the registration it names, with its first
   * requested lane and the storefront's serving group units, the Content unit with its page choice.
   */
  const enrollCompany = Effect.fn('CommerceSearchTest.enrollCompany')(function* enrollCompany(counterpartyId: string) {
    const sliceId = crypto.randomUUID();
    const laneId = crypto.randomUUID();
    const plannedFrom = JSON.stringify({
      basis: 'eligible',
      basisKey: sliceBasisKey,
      metricLayout: { metricBindings: {}, metrics: [] },
      storefrontApplicationId,
    });
    yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class,
       counterparty_id, state, planned_from)
      values (${tenantId}, ${seller}, ${sliceId}, ${storefrontAppId}, ${marketId}, ${languageTag}, 'B2B', 'COUNTERPARTY',
       ${counterpartyId}, 'PLANNED', ${plannedFrom}::jsonb)`;
    yield* admin`insert into commerce_search.slice_lanes
      (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
      values (${tenantId}, ${sliceId}, ${laneId}, ${profileFingerprint}, 'REQUESTED', '{}'::jsonb)`;
    yield* Effect.forEach(
      groupUnits,
      (unit) => {
        const choice = Option.getOrNull(unit.pageChoice);
        return admin`insert into commerce_search.discovery_group_units
          (tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
           profile, analyzer_identity, state, core_active_revision, core_invalidation_revision, covered_position, covered_at,
           channel, storefront_application_id)
          values (${tenantId}, ${seller}, ${crypto.randomUUID()}, ${storefrontAppId}, ${languageTag}, ${unit.group},
           ${unit.profileFingerprint}, ${encodeGroupProfile(unit.profile)}::jsonb, ${unit.analyzerIdentity}, 'SERVING',
           1, 0, 0, clock_timestamp(), ${choice?.channel ?? null},
           ${choice?.storefrontApplicationId ?? null}::uuid)
          on conflict do nothing`;
      },
      { concurrency: 1, discard: true },
    );
    return { laneId, sliceId };
  });

  // ---- Storefront reads: the production query services over a real Search transaction. ----
  const scope = trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: crypto.randomUUID(),
      authContextRef: 'storefront:company-recovery',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      correlationId: crypto.randomUUID(),
      legalEntityId: seller,
      principalId,
      tenantId,
      trustedStorefrontId: storefrontAppId,
      trustedStorefrontResourceId: storefrontApplicationId,
    },
    'a'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'company-recovery-test', principalId },
  );
  const searchClient = yield* connect(connections.runtime.connectionString);
  const searchDb = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, searchClient));
  /** Every Search transaction a read opens; a refused buyer must open none. */
  let transactions = 0;
  const openServices = (raw: Parameters<Parameters<typeof searchDb.transaction>[0]>[0]) =>
    installOperationalScope(raw, scope, fixtureEnrollment).pipe(
      Effect.flatMap((executor) => discoveryQueryServiceFactory(executor, scope, compositionRevision)),
      Effect.orDie,
    );
  const transaction: TransactionCapability<DiscoveryQueryServices> = (body) => {
    transactions += 1;
    const current = transactions;
    const run = (services: DiscoveryQueryServices) =>
      databaseNow.pipe(
        Effect.flatMap((operationAt) => Effect.exit(body(services, { operationAt, sequence: current }))),
      );
    return searchDb
      .transaction((raw) => openServices(raw).pipe(Effect.flatMap(run)))
      .pipe(
        Effect.orDie,
        Effect.flatMap((exit) => exit),
      );
  };

  let ownerFacts: CurrentOwnerFacts = { enrolled: new Map() };
  const proofs = new Map<string, string>();
  /** Customer Context's admission of the person behind `counterpartyId`'s proof, Current at the database clock. */
  const companyAdmission = (counterpartyId: string, now: DateTime.Utc) =>
    Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
      context: {
        channel: 'B2B',
        evaluatedAt: DateTime.formatIso(DateTime.subtract(now, { seconds: 30 })),
        evidenceRef: `v1:${'e'.repeat(64)}`,
        languageTag,
        marketId,
        materialBasis: {
          basisKey: sliceBasisKey,
          interval: {},
          revisions: {
            marketAssociationId: 'association-1',
            marketAssociationRevision: 1,
            marketDefinitionRevisionId: 'definition-1',
            registryOwnerRevision: 'registry-1',
          },
          storefrontApplicationId,
          tuple: {
            channel: 'B2B',
            languageTag,
            marketId,
            sellingLegalEntityId: seller,
            storefrontAppId,
            tenantId,
          },
        },
        nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
        principalId: crypto.randomUUID(),
        sellingLegalEntityId: seller,
        storefrontAppId,
        storefrontApplicationId,
        subject: { counterpartyId, kind: 'COUNTERPARTY', profileId: crypto.randomUUID() },
        tenantId,
      },
      outcome: 'ADMITTED',
    });
  const deniedAdmission = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    outcome: 'DENIED',
  });
  const answers: ExecutionStandInAnswers<typeof listingCalls> = {
    // Assortment re-admits the buyer and answers CURRENT only for the company's own Current seal.
    companyCoverage: (request) =>
      Effect.gen(function* currentCompanyCoverage() {
        const sealed = ownerFacts.enrolled.get(request.counterpartyId);
        const now = yield* databaseNow;
        const current =
          sealed !== undefined &&
          request.seal.digest === sealed.coverageDigest &&
          request.seal.policyEpoch === sealed.policyEpoch;
        return {
          _tag: 'Ok' as const,
          value: current
            ? {
                status: 'CURRENT' as const,
                validFrom: now,
                validUntil: DateTime.add(now, { hours: 1 }),
              }
            : { status: 'STALE' as const },
        };
      }),
    // Customer Context admits a person only for a company it Currently enrols; any other proof is DENIED.
    signedIn: (request) =>
      Effect.gen(function* currentCompanyAdmission() {
        const counterpartyId = proofs.get(request.discoveryProof);
        if (counterpartyId === undefined || !ownerFacts.enrolled.has(counterpartyId)) {
          return {
            _tag: 'Ok',
            value: deniedAdmission,
          } as const;
        }
        return { _tag: 'Ok', value: companyAdmission(counterpartyId, yield* databaseNow) } as const;
      }),
  };
  const script = { answers, operationAt: DateTime.makeUnsafe(0), services: () => ({}) };
  const searchOwners = makeExecutionStandIn(searchCalls, script);
  const suggestionOwners = makeExecutionStandIn(suggestionCalls, script);
  const listingOwners = makeExecutionStandIn(listingCalls, script);
  /*
   * The Core group page is served empty, exactly as the old empty owner fakes did: the slice pointers and the keyed
   * owner check statement (`catalog.public_category_hits`, `content.published_page_hits` and the unit rows) still run
   * in PostgreSQL, and Core's own tests prove group page reads.
   */
  const queryStores = Layer.effect(
    DiscoveryReadStores,
    Effect.gen(function* queryStores() {
      const live = yield* DiscoveryReadStores;
      return DiscoveryReadStores.of({
        forLane: (structured) =>
          live.forLane(structured, []).pipe(Effect.map((store) => withGroupPages(store, emptyCoreGroupPages))),
      });
    }),
  ).pipe(Layer.provide(DiscoveryReadStoresLive.pipe(Layer.provide(CzechMorphologyDictionaryLive))));
  /** The host's storefront read services; no fast-path memo, so each read takes the full release check. */
  const queryLayer = Layer.mergeAll(
    CommerceSearchCapabilitiesLive,
    EffectiveConfigurationCacheLive,
    queryStores,
    DiscoveryGenerationStoreLive.pipe(Layer.provide(DiscoveryGenerationRegistrationsLive)),
  ).pipe(Layer.provide(Layer.succeed(CoreDatabase, readerDb)));
  const queryServices = yield* Layer.build(queryLayer);

  /** A buyer of `counterpartyId` with their own discovery proof. */
  const buyerOf = (counterpartyId: string): Buyer => {
    const discoveryProof = proofOf(String.fromCodePoint(97 + proofs.size));
    proofs.set(discoveryProof, counterpartyId);
    return { counterpartyId, discoveryProof };
  };
  /**
   * What one read did besides answering: the owner calls it made and the Search transactions it opened. A refused
   * buyer and a never-enrolled one must be indistinguishable here too, not only in the answer.
   */
  const observed = <A, E>(read: Effect.Effect<A, E>, steps: readonly ExecutionStandInStep[]) =>
    Effect.gen(function* observedRead() {
      const calls = steps.length;
      const opened = transactions;
      const exit = yield* Effect.exit(read);
      return { calls: ownerCallsOf(steps.slice(calls)), exit, transactions: transactions - opened };
    });

  /**
   * The business buyer's reads. Listing is the production read; Full Search and suggestions run the production
   * company admission and query exactly as their reads do, with the Category and Content owners answering empty.
   */
  const reads = {
    listing: (buyer: Buyer, query: string) =>
      observed(
        runStorefrontProductSearch(
          Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)({
            ...b2b(buyer),
            facets: 'include',
            languageTag,
            query,
          }),
          { call: listingOwners.call, scope, transaction },
        ).pipe(
          Effect.map(({ result }) => result),
          Effect.provide(queryServices),
        ),
        listingOwners.steps,
      ),
    search: (buyer: Buyer, query: string) => {
      const { b2b: selection, ...intent } = Schema.decodeUnknownSync(StorefrontSearchRequestSchema)({
        ...b2b(buyer),
        languageTag,
        query,
      });
      const context = { call: searchOwners.call, scope, transaction };
      return observed(
        answerStorefrontQuery(
          admitStorefrontCompany(intent.languageTag, selection ?? b2b(buyer).b2b, context).pipe(
            Effect.flatMap((company) =>
              runFullSearch(
                { ...intent, languageTag: company.context.languageTag },
                { ...storefrontFullSearchQueryOptions, requestedMarketId: company.context.marketId },
                { ...context, company },
              ),
            ),
          ),
          StorefrontSearchResponseSchema,
        ).pipe(
          Effect.map(({ result }) => result),
          Effect.provide(queryServices),
        ),
        searchOwners.steps,
      );
    },
    suggest: (buyer: Buyer, query: string) => {
      const { b2b: selection, ...intent } = Schema.decodeUnknownSync(StorefrontSearchSuggestionsRequestSchema)({
        ...b2b(buyer),
        languageTag,
        query,
      });
      const context = { call: suggestionOwners.call, scope, transaction };
      return observed(
        answerStorefrontQuery(
          admitStorefrontCompany(intent.languageTag, selection ?? b2b(buyer).b2b, context).pipe(
            Effect.flatMap((company) =>
              runSuggestions(
                { ...intent, languageTag: company.context.languageTag },
                { ...storefrontSuggestionsQueryOptions, requestedMarketId: company.context.marketId },
                { ...context, company },
              ),
            ),
          ),
          StorefrontSearchSuggestionsResponseSchema,
        ).pipe(
          Effect.map(({ result }) => result),
          Effect.provide(queryServices),
        ),
        suggestionOwners.steps,
      );
    },
  };

  /** The applied company slice mutations of one reconciliation pass, as the pass asked for them. */
  let applied: SliceMutation[] = [];
  /** Only a company leaving is expected of these proofs; a plan would need the lane build to follow it. */
  const applyRetirement = Effect.fn('CommerceSearchTest.applyCompanyRetirement')(function* applyRetirement(
    decision: SliceMutation,
  ) {
    if (decision.kind !== 'RETIRE') {
      return yield* Effect.die(`Unexpected ${decision.kind} of a company slice`);
    }
    const retired = yield* state((run) => run.retireSlice({ sliceId: decision.sliceId })).pipe(Effect.orDie);
    expect(retired).toEqual([{ applied: true }]);
    return retired;
  });
  /**
   * One reconciliation pass of the company slices, with the production planner over the stored slices and tuples:
   * Customer Context's eligible B2B basis and its complete enrolled list at this moment.
   */
  const reconcileCompanies = Effect.gen(function* reconcileCompanies() {
    applied = [];
    const enrolled = [...ownerFacts.enrolled.keys()].toSorted();
    yield* maintainCompanySlices({
      apply: (decisions) => {
        applied = [...applied, ...decisions];
        return Effect.forEach(decisions, applyRetirement, { concurrency: 1, discard: true });
      },
      deadlineMs: Number.MAX_SAFE_INTEGER,
      readCompanies: () =>
        Effect.succeed({
          basis: {
            basis: {
              basisKey: sliceBasisKey,
              storefrontApplicationId,
              tuple: { channel: 'B2B', languageTag, marketId, sellingLegalEntityId: seller, storefrontAppId, tenantId },
            },
            outcome: 'ELIGIBLE_PROJECTION_BASIS',
          },
          enrolled: { counterpartyIds: enrolled, generation: `v1:${enrolled.join(',')}`, outcome: 'ENROLLED' },
        } as const),
      readSlices: state((run) => run.readSlices()).pipe(Effect.orDie),
      readTuples: state((run) => run.readDiscoveryTuples()).pipe(Effect.orDie),
      scope: { sellingLegalEntityId: seller, tenantId },
    });
    return applied;
  });

  const asOwners = (facts: CurrentOwnerFacts) =>
    Effect.sync(() => {
      ownerFacts = facts;
    });

  return {
    admin,
    asOwners,
    buyerOf,
    claimRun,
    enrollCompany,
    product,
    profileFingerprint,
    promoteLane,
    publishGeneration,
    reads,
    reconcileCompanies,
    sealLane,
    serveLane,
    state,
    tenantId,
  };
});

/** What a business buyer's read answers: a Full Search, suggestions or listing response. */
type ReadAnswer =
  | typeof StorefrontSearchResponseSchema.Type
  | typeof StorefrontSearchSuggestionsResponseSchema.Type
  | typeof StorefrontProductSearchResponseSchema.Type;
/** What a storefront read refuses with: the public 403, 503 or 400 problem, or a Retail shopper's typed denial. */
type ReadRefusal =
  | OperationContextUnavailable
  | ReadHandlerUnavailable
  | ReadInputValidationError
  | ReadPermissionDenied
  | SignedInSelectionDenied;

/** Every Product resource ID an answer exposes anywhere: hits, suggestions, facets and counts. */
const exposedIds = (answer: ReadAnswer, ids: readonly string[]): readonly string[] => {
  const text = JSON.stringify(answer);
  return ids.filter((resourceId) => text.includes(resourceId));
};

/** One read as `observed` reports it: its Exit, the owner calls it made and the Search transactions it opened. */
interface Observed {
  readonly calls: readonly string[];
  readonly exit: Exit.Exit<ReadAnswer, ReadRefusal>;
  readonly transactions: number;
}

const answerOf = ({ exit }: Observed): Effect.Effect<ReadAnswer> =>
  Exit.match(exit, {
    onFailure: () => Effect.die('Expected an answer, not a refusal'),
    onSuccess: (answer) => Effect.succeed(answer),
  });

/** The refusal itself (the error the read answers with) and every side effect of reaching it. */
const refusalOf = (observed: Observed) => ({
  calls: observed.calls,
  error: Exit.match(observed.exit, {
    onFailure: (cause) => Option.getOrUndefined(Cause.findErrorOption(cause)),
    onSuccess: () => null,
  }),
  transactions: observed.transactions,
});

/**
 * T1: companies X and Y each serve their own index; X's lane holds X's own Product, Y's lane Y's own, both hold the
 * shared one. This is the copy a restore brings back: X's slice row, its serving lane with X's T1 Assortment seal, and
 * the Core generation of that lane.
 */
const twoCompanies = Effect.gen(function* twoCompanies() {
  const fixture = yield* companyRecoveryFixture;
  const { admin, asOwners, buyerOf, enrollCompany, product, serveLane, tenantId } = fixture;
  const companyX = crypto.randomUUID();
  const companyY = crypto.randomUUID();
  const shared = yield* product('Steel shelf');
  const xOwn = yield* product('Steel shelf for X');
  const yOwn = yield* product('Steel shelf for Y');
  const ids = [shared, xOwn, yOwn].map(({ ref }) => ref.resourceId);
  const [sharedId = '', xId = '', yId = ''] = ids;
  const seals = { x: newSeal(), y: newSeal() };
  yield* asOwners({
    enrolled: new Map([
      [companyX, seals.x],
      [companyY, seals.y],
    ]),
  });
  const x = yield* enrollCompany(companyX);
  const y = yield* enrollCompany(companyY);
  const xGeneration = yield* serveLane(x.laneId, [shared, xOwn], seals.x);
  yield* serveLane(y.laneId, [shared, yOwn], seals.y);
  const sliceOf = (sliceId: string) =>
    admin<{ retiredAt: Date | null; serving: string | null; state: string }>`
      select state, serving_lane_id as serving, retired_at as "retiredAt"
      from commerce_search.discovery_slices where tenant_id = ${tenantId} and slice_id = ${sliceId}`;
  const laneOf = (laneId: string) =>
    admin<{ coverageDigest: string; coverageSetId: string; policyEpoch: string; state: string }>`
      select state, coverage_digest as "coverageDigest", coverage_set_id as "coverageSetId",
        policy_epoch as "policyEpoch"
      from commerce_search.slice_lanes where tenant_id = ${tenantId} and lane_id = ${laneId}`;
  const indexedIn = (generationKey: string) =>
    admin<{ id: string }>`select source_resource_id as id from core.search_index_entries
      where tenant_id = ${tenantId} and generation_key = ${generationKey} order by title`;
  const backup = { lane: yield* laneOf(x.laneId), slice: yield* sliceOf(x.sliceId) };
  expect(backup).toMatchObject({ lane: [{ ...seals.x, state: 'SERVING' }], slice: [{ serving: x.laneId }] });
  const [slice] = backup.slice;
  const [lane] = backup.lane;
  if (slice === undefined || lane === undefined) {
    return yield* Effect.die('Expected the T1 copy of X');
  }
  return {
    backup,
    buyers: { neverEnrolled: buyerOf(crypto.randomUUID()), x: buyerOf(companyX), y: buyerOf(companyY) },
    fixture,
    ids,
    indexedIn,
    laneOf,
    /** T2: the owner achieved DELETE or ANONYMIZE for X; Customer Context neither admits nor enrols X any more. */
    removeX: asOwners({ enrolled: new Map([[companyY, seals.y]]) }),
    /** T3: Search's own state of X is restored from the T1 copy; X's T1 Core generation is still its active one. */
    restoreX: Effect.gen(function* restoreX() {
      yield* admin`update commerce_search.discovery_slices
        set state = ${slice.state}, serving_lane_id = ${slice.serving}, retired_at = ${slice.retiredAt}
        where tenant_id = ${tenantId} and slice_id = ${x.sliceId}`;
      yield* admin`update commerce_search.slice_lanes
        set state = ${lane.state}, coverage_digest = ${lane.coverageDigest}, coverage_set_id = ${lane.coverageSetId},
          policy_epoch = ${lane.policyEpoch}
        where tenant_id = ${tenantId} and lane_id = ${x.laneId}`;
      expect(yield* sliceOf(x.sliceId)).toEqual(backup.slice);
      expect(yield* laneOf(x.laneId)).toEqual(backup.lane);
      // The restored copy physically holds X's own Product again, under X's old seal.
      expect(yield* indexedIn(xGeneration.activeGenerationKey)).toEqual([sharedId, xId].map((id) => ({ id })));
    }),
    sharedId,
    sliceOf,
    x,
    xId,
    y,
    yId,
  };
});

it.live(
  'G7 #1703 H4-12: a company restored after its Privacy DELETE is refused exactly like a never-enrolled company, and the other company is answered unchanged',
  () =>
    Effect.gen(function* restoredCompanyRefused() {
      const companies = yield* twoCompanies;
      const { buyers, fixture, ids, sharedId, xId, yId } = companies;
      const { reads } = fixture;
      const query = 'shelf';
      const answers = (buyer: Buyer): Effect.Effect<readonly Observed[]> =>
        Effect.all([reads.search(buyer, query), reads.suggest(buyer, query), reads.listing(buyer, query)], {
          concurrency: 1,
        });

      // T1: each company sees its own index; the never-enrolled company is refused before any lane is read.
      for (const answer of yield* Effect.all((yield* answers(buyers.x)).map((observed) => answerOf(observed)))) {
        expect(exposedIds(answer, ids)).toEqual([sharedId, xId]);
      }
      const yBefore = yield* answers(buyers.y);
      const yAnswers = yield* Effect.all(yBefore.map((observed) => answerOf(observed)));
      for (const answer of yAnswers) {
        expect(exposedIds(answer, ids)).toEqual([sharedId, yId]);
      }
      expect(yAnswers[0]).toMatchObject({ products: { total: { kind: 'exact', value: 2 } } });
      expect(yAnswers[2]).toMatchObject({
        facets: { state: 'ready' },
        products: { total: { kind: 'exact', value: 2 } },
      });
      const neverEnrolled = (yield* answers(buyers.neverEnrolled)).map(refusalOf);
      for (const refusal of neverEnrolled) {
        expect(refusal).toMatchObject({ calls: ['signedIn'], transactions: 0 });
        expect(refusal.error).toBeInstanceOf(ReadPermissionDenied);
      }

      // A real proof for X cannot authorize Y's selection in the admission shared with preview.
      const mismatched = { ...buyers.x, counterpartyId: buyers.y.counterpartyId };
      expect((yield* answers(mismatched)).map(refusalOf)).toEqual(neverEnrolled);

      // T2: Search catches up with the owner's Current fact and retires X's slice; Y keeps its own.
      yield* companies.removeX;
      expect(yield* fixture.reconcileCompanies).toEqual([
        {
          key: expect.objectContaining({ counterpartyId: buyers.x.counterpartyId }),
          kind: 'RETIRE',
          sliceId: companies.x.sliceId,
        },
      ]);
      expect(yield* companies.sliceOf(companies.x.sliceId)).toMatchObject([{ serving: null, state: 'RETIRED' }]);
      expect(yield* companies.sliceOf(companies.y.sliceId)).toMatchObject([
        { serving: companies.y.laneId, state: 'ACTIVE' },
      ]);

      // T3: the T1 copy of X is restored over Search, with its serving lane, generation and old seal.
      yield* companies.restoreX;

      // X's buyer gets exactly the status and body a never-enrolled company gets, through the same single owner call
      // and without opening a Search transaction: the restored slice is never read, so it cannot show.
      const restored = (yield* answers(buyers.x)).map(refusalOf);
      expect(restored).toStrictEqual(neverEnrolled);

      // Y is an independent part and is answered exactly as before.
      const yAfter = yield* Effect.all((yield* answers(buyers.y)).map((observed) => answerOf(observed)));
      for (const answer of yAfter) {
        expect(exposedIds(answer, ids)).toEqual([sharedId, yId]);
      }
      // Y's buyer reads the Content unit of the storefront's B2B page choice, for the registration the Shell verified.
      expect(yAfter[0]).toMatchObject({
        content: { hits: [], state: 'ready' },
        products: { total: { kind: 'exact', value: 2 } },
      });
      expect(yAfter[2]).toMatchObject({ facets: { state: 'ready' }, products: { total: { kind: 'exact', value: 2 } } });
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  240_000,
);

it.live(
  'G7 #1703 H4-12: the next reconciliation pass retires a restored company slice again, and a late lane build for it is never activated',
  () =>
    Effect.gen(function* restoredCompanyRetired() {
      const companies = yield* twoCompanies;
      const { buyers, fixture, ids, sharedId, x, y, yId } = companies;
      const { claimRun, product, profileFingerprint, promoteLane, publishGeneration, sealLane, state } = fixture;

      // A lane build of X started before the owner's DELETE: requested, claimed and with its generation staged. A slice
      // keeps one live lane per profile and rebuilds its serving lane in place, so a second lane of X exists only for
      // a changed profile: the next configuration's, while X still serves from its T1 lane.
      const late = crypto.randomUUID();
      const nextProfileFingerprint = crypto.randomUUID().replaceAll('-', '').repeat(2);
      expect(
        yield* state((run) =>
          run.requestLane({
            attributeRoleBindings: {},
            laneId: late,
            profileFingerprint: nextProfileFingerprint,
            sliceId: x.sliceId,
          }),
        ),
      ).toEqual([{ applied: true }]);
      const lateClaim = yield* claimRun(late);
      expect(lateClaim.rows).toEqual([{ runId: lateClaim.runId }]);
      const lateGeneration = yield* publishGeneration(late, [yield* product('Steel shelf for X, late')]);

      yield* companies.removeX;
      yield* fixture.reconcileCompanies;
      yield* companies.restoreX;

      // The next pass reads the complete Current list, which no longer names X: the restored slice is retired again.
      expect(yield* fixture.reconcileCompanies).toEqual([
        {
          key: expect.objectContaining({ counterpartyId: buyers.x.counterpartyId }),
          kind: 'RETIRE',
          sliceId: x.sliceId,
        },
      ]);
      expect(yield* companies.sliceOf(x.sliceId)).toMatchObject([{ serving: null, state: 'RETIRED' }]);
      expect(yield* companies.laneOf(x.laneId)).toMatchObject([{ state: 'RETIRED' }]);
      expect(yield* companies.sliceOf(y.sliceId)).toMatchObject([{ serving: y.laneId, state: 'ACTIVE' }]);
      // A pass with nothing left to decide changes nothing.
      expect(yield* fixture.reconcileCompanies).toEqual([]);

      // The late build of X can neither seal, nor promote, nor claim again: X never serves from it.
      expect(yield* companies.laneOf(late)).toMatchObject([{ state: 'RETIRED' }]);
      expect(yield* sealLane(late, '0', lateGeneration, newSeal())).toEqual([]);
      expect(yield* promoteLane(late, nextProfileFingerprint)).toEqual([]);
      expect((yield* claimRun(late)).rows).toEqual([]);
      expect(
        yield* state((run) =>
          run.requestLane({
            attributeRoleBindings: {},
            laneId: crypto.randomUUID(),
            profileFingerprint,
            sliceId: x.sliceId,
          }),
        ),
      ).toEqual([]);
      expect(yield* companies.sliceOf(x.sliceId)).toMatchObject([{ serving: null, state: 'RETIRED' }]);

      // Y is still served from its own index.
      expect(exposedIds(yield* answerOf(yield* fixture.reads.search(buyers.y, 'shelf')), ids)).toEqual([sharedId, yId]);
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  240_000,
);
