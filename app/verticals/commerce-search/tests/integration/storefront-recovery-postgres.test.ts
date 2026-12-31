/**
 * A Guest storefront on real PostgreSQL for recovery and restore proofs: Search's own state (configuration and
 * Lexicon persistence, seller run state, lanes, the Core generation and its structured index) is the product's,
 * and every storefront answer runs the production Full Search, suggestions and listing reads with their production
 * query services. Only the foreign owners a read calls (Customer Context admission and Assortment's coverage proof)
 * are stand-ins, and they answer from the test's Current owner facts.
 */

import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionStore,
  DATABASE_POOLS,
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  makeCoreSearchProjectionStoreLive,
  scopedRoutineInvokerFromTransaction,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration, ScopedRoutineInvoker } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import type { MorphologyIdentity } from '@app/core-runtime/search/lexical/contracts';
import {
  CzechMorphologyDictionaryLive,
  loadShippedCsMorphologyLexicons,
} from '@app/core-runtime/search/lexical/morphology/live';
import {
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { PgClient } from '@effect/sql-pg';
import { defineRelations, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  discoveryQueryServiceFactory,
  storefrontFullSearchQueryOptions,
  storefrontListingQueryOptions,
  storefrontSuggestionsQueryOptions,
} from '../../api/query-live.ts';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { LexiconChangesSchema } from '../../shared/configuration/lexicon.ts';
import { ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import type { OptionsLayer } from '../../shared/configuration/policy.ts';
import { CommerceSearchCapabilitiesLive, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import type { ConfigurationAssessmentInputs } from '../../src/configuration/lifecycle/operations.ts';
import { makeConfigurationCommands } from '../../src/configuration/lifecycle/operations.ts';
import { discoveryDefaultsV2 as currentDefaults } from '../../src/configuration/policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import { recoverStep } from '../../src/projection/lane-build/maintenance.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import { claimRunnerLease, makeRunState } from '../../src/projection/run/run-state.ts';
import type { RunnerStore } from '../../src/projection/runner/run.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { runFullSearch } from '../../src/query/full-search.ts';
import {
  DiscoveryGenerationRegistrationsLive,
  DiscoveryGenerationStoreLive,
  DiscoveryReadStores,
  DiscoveryReadStoresLive,
} from '../../src/query/lane-store.ts';
import { runProductListing } from '../../src/query/listing.ts';
import type { GroupResponse } from '../../src/query/listing.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { runSuggestions } from '../../src/query/suggestions.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withGroupPages } from '../support/group-page-fakes.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const withReactivity = Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make);

const encodeGroupProfile = Schema.encodeSync(Schema.fromJsonString(CoreSearchStructuredProfileSchema));
const emptyCoreGroupPages = () => [];
const marketId = 'online';
const runnerId = 'recovery-runner';
const leaseDurationMs = 600_000;
const knownLayout = '{"metricLayout":{"metrics":[],"metricBindings":{}}}';
const relations = defineRelations({});
const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
const storefrontAppId = Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('recovery-shop');
const productTitle = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
const categoryKey = facetKeyOf({ kind: 'category' });

/** The Assortment seal Search stores on a lane: the protection metadata a backup of the lane carries. */
interface CoverageSeal {
  readonly coverageDigest: string;
  readonly coverageSetId: string;
  readonly policyEpoch: string;
}

/**
 * Assortment's Current Guest coverage. `CURRENT` only for the seal of the Current policy; a seal it moved past is
 * `STALE`, or `CATCHING_UP` with the presented Products it no longer admits while the runner catches up.
 */
interface CurrentOwnerFacts {
  readonly current: CoverageSeal;
  readonly movedSeal: 'STALE' | 'CATCHING_UP';
  readonly notAdmitted: ReadonlySet<string>;
}

const newSeal = (): CoverageSeal => ({
  coverageDigest: `v1-${crypto.randomUUID().replaceAll('-', '').repeat(2)}`,
  coverageSetId: crypto.randomUUID(),
  policyEpoch: crypto.randomUUID(),
});

/** Commerce Search runs on the shared runtime login; it enrolls no owner identity of its own. */
const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);

const installCoreAuthority = Effect.fn('CommerceSearchTest.installRecoveryCoreAuthority')(
  function* installCoreAuthority(admin: PgClient.PgClient) {
    const revision = 'a'.repeat(64);
    yield* admin`select pg_advisory_lock(hashtextextended('ontos.search-test-authority', 0))`;
    yield* admin`create temporary table recovery_test_saved_authority as
    select * from core.application_composition_authority where authority_key = 'active'`;
    yield* Effect.addFinalizer(() =>
      admin
        .withTransaction(
          Effect.gen(function* restoreAuthority() {
            yield* admin`delete from core.application_composition_authority where authority_key = 'active'`;
            yield* admin`insert into core.application_composition_authority select * from recovery_test_saved_authority`;
            yield* admin`drop table recovery_test_saved_authority`;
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

interface StorefrontRecoveryFacts {
  readonly analyzer: { readonly kind: 'none' } | { readonly identity: MorphologyIdentity; readonly kind: 'morphology' };
  readonly languageTag: 'cs' | 'en';
}

const buildStorefrontRecoveryFixture = function* buildStorefrontRecoveryFixture(fixtureFacts: StorefrontRecoveryFacts) {
  const { analyzer, languageTag } = fixtureFacts;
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
  // The Storefront Registry registration the Shell verified the storefront's client for and Customer Context's basis
  // names: the storefront's Content unit holds the pages of exactly it.
  const storefrontApplicationId = crypto.randomUUID();
  const compositionRevision = yield* installCoreAuthority(admin);
  const slug = `recovery-test-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}, ${slug}, 'Search recovery test', 'active', ${languageTag})`;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanCoreFixture() {
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenantId}`;
      yield* admin`delete from core.tenants where tenant_id = ${tenantId}`;
    }).pipe(Effect.orDie),
  );

  // The test's Tenant is new: its first configuration save pins it to the current business defaults, so its lanes and
  // the catalog grants are those of the current version (v2 also searches the published Content text).
  const { options } = currentDefaults;
  const profile = yield* discoveryStructuredProfile({
    analyzer,
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  // The seller's runner serves the storefront's Category unit and the Content unit of its Guest page choice of the
  // shipped defaults (D26).
  const groupOwnerInstalled = { adapterRevision: 'v1', kind: 'installed' } as const;
  const groupUnits = yield* groupUnitsOfOptions({
    analyzer,
    installed: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': groupOwnerInstalled,
      'content.publication': groupOwnerInstalled,
    },
    options,
    pageChoice: contentPageChoice('B2C', storefrontApplicationId),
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

  /** The Core store the runner writes one lane's generations through. */
  const coreWriter = Effect.fn('CommerceSearchTest.coreWriter')(function* coreWriter(laneId: string) {
    const registration: CoreSearchProjectionRegistration = {
      ...discoveryGenerationReadRegistration,
      structured: { ...laneStructured({ laneId, tenantId }, profile, lexicalScope), facetDictionaryBinding },
      validateCoverage: () => Effect.void,
    };
    const store = Context.get(
      yield* Layer.build(
        makeCoreSearchProjectionStoreLive([registration]).pipe(
          Layer.provide(Layer.succeed(CoreDatabase, writerDb)),
          Layer.provide(CzechMorphologyDictionaryLive),
        ),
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
  const publishGeneration = Effect.fn('CommerceSearchTest.publishGeneration')(function* publishGeneration(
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

  const sliceBasisKey = `v1:${'b'.repeat(64)}`;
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
  /** Seal a lane with this Core pair and Assortment seal, as the runner's SEAL step writes it. */
  const sealLane = Effect.fn('CommerceSearchTest.sealLane')(function* sealLane(
    laneId: string,
    expectedSealRevision: string,
    pair: { readonly activeRevision: string; readonly invalidationRevision: string },
    seal: CoverageSeal,
  ) {
    expect(
      yield* state((run) =>
        run.sealLane({
          analyzerIdentity: analyzer.kind === 'morphology' ? coreSearchStableDigest(analyzer.identity) : analyzer.kind,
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
      ),
    ).toEqual([{ applied: true }]);
  });

  /** Claim a requested lane, build its first generation, seal it and promote it under the active configuration. */
  const serveLane = Effect.fn('CommerceSearchTest.serveLane')(function* serveLane(
    laneId: string,
    documents: readonly Product[],
    seal: CoverageSeal,
    configurationGeneration: number,
  ) {
    const runId = crypto.randomUUID();
    expect(
      yield* state((run) =>
        run.claimSliceRun({
          generationKey: crypto.randomUUID(),
          laneId,
          leaseDurationMs,
          rebuildVersion: '1',
          runId,
          runnerId,
        }),
      ),
    ).toEqual([{ runId }]);
    const generation = yield* publishGeneration(laneId, documents);
    yield* sealLane(laneId, '0', generation, seal);
    expect(
      yield* state((run) =>
        run.promoteLane({
          attributeRoleBindings: {},
          expectedConfigurationGeneration: configurationGeneration,
          expectedProfileFingerprint: profileFingerprint,
          groupUnits,
          laneId,
        }),
      ),
    ).toEqual([{ applied: true }]);
  });

  /**
   * The enrolled Guest slice of the storefront with its first requested lane, planned from a basis naming the
   * storefront's registration, and its serving group units, the Content unit with its page choice.
   */
  const enrollSlice = Effect.fn('CommerceSearchTest.enrollSlice')(function* enrollSlice() {
    const sliceId = crypto.randomUUID();
    const laneId = crypto.randomUUID();
    yield* admin`insert into commerce_search.discovery_slices
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
      values (${tenantId}, ${seller}, ${sliceId}, ${storefrontAppId}, ${marketId}, ${languageTag}, 'B2C', 'GUEST', 'PLANNED',
       ${knownLayout}::jsonb || jsonb_build_object('storefrontApplicationId', ${storefrontApplicationId}::text))`;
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

  // ---- Configuration: the production commands over Search's own persistence. ----
  const scope = trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: crypto.randomUUID(),
      authContextRef: 'storefront:recovery',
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
    { appId: 'commerce-storefront-api', buildMarker: 'recovery-test', principalId },
  );
  // Configuration Actions run in a Tenant-wide session: no seller, no storefront.
  const configurationScope = trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: crypto.randomUUID(),
        authContextRef: 'search-config-recovery',
        authMethod: 'session',
        principalId,
        tenantId,
      }),
      correlationId: 'search-config-recovery',
    },
    'a'.repeat(64),
  );
  const searchClient = yield* connect(connections.runtime.connectionString);
  const searchDb = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, searchClient));
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  const catalogUses = yield* resolveEffectivePolicy({
    businessDefaults: currentDefaults,
    revisionId: 'recovery',
    scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag, storefrontAppId, tenantId }),
    section: { layers: [], schemaVersion: 1 },
  }).pipe(
    Effect.flatMap(effectiveCapabilityRequirements),
    Effect.map((requirements) => requirements.catalogUses),
  );
  const assessmentInputs = {
    allocateLaneId: Effect.sync(() => crypto.randomUUID()),
    capabilities: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'catalog.search-source': installed,
      'content.publication': installed,
    },
    lexiconBounds: { maxAlternatives: 4, maxDirections: 10, maxPhraseTokens: 4, maxRules: 20 },
    scopeFacts: (target) =>
      target.storefrontAppId === storefrontAppId
        ? Option.some({
            analyzer:
              analyzer.kind === 'morphology'
                ? { id: 'core.cs-conservative' as const, version: analyzer.identity.analyzerVersion }
                : { id: 'core.fold-only' as const, version: 'v1' },
            catalog: { grants: catalogUses, protectedIdentityTerms: [], revision: 'recovery' },
            ...(analyzer.kind === 'morphology'
              ? {
                  morphologyIdentity: analyzer.identity,
                  profileAnalyzer: { identity: analyzer.identity, kind: 'morphology' as const },
                }
              : { profileAnalyzer: { kind: 'none' as const } }),
            sliceLayout: () => ({ metricBindings: {}, metrics: [] }),
          })
        : Option.none(),
  } satisfies ConfigurationAssessmentInputs;
  const configurationCommand = <A, E>(
    use: (commands: Effect.Success<ReturnType<typeof makeConfigurationCommands>>) => Effect.Effect<A, E>,
  ) =>
    searchDb.transaction((transaction) =>
      installOperationalScope(transaction, configurationScope, fixtureEnrollment).pipe(
        Effect.flatMap((executor) => makeConfigurationCommands(executor, configurationScope, crypto.randomUUID())),
        Effect.flatMap(use),
      ),
    );
  /** Save the Tenant Lexicon layer as the next draft, validate it READY and activate it. */
  const activateLexicon = Effect.fn('CommerceSearchTest.activateLexicon')(function* activateLexicon(
    expectedGeneration: number,
    changes: typeof LexiconChangesSchema.Type,
  ) {
    const target = { kind: 'TENANT' } as const;
    const { revisionId } = yield* configurationCommand((commands) =>
      commands.saveSectionDraft({
        actionInvocationId: crypto.randomUUID(),
        edit: { changes, section: 'LEXICON' },
        expectedDraftVersion: expectedGeneration,
        target,
      }),
    );
    const { outcome, validationId } = yield* configurationCommand((commands) =>
      commands.validateRevision(
        { actionInvocationId: crypto.randomUUID(), expectedGeneration, revisionId, target },
        assessmentInputs,
      ),
    );
    expect(outcome).toBe('READY');
    const activation = yield* configurationCommand((commands) =>
      commands.activateConfiguration(
        {
          actionInvocationId: crypto.randomUUID(),
          expectedGeneration,
          operation: { kind: 'ACTIVATE', revisionId, validationId },
          target,
        },
        assessmentInputs,
      ),
    );
    expect(activation).toMatchObject({ generation: expectedGeneration + 1, revisionId });
    return activation.generation;
  });
  /** Save the Tenant Options layer as the next draft, validate it READY and activate it. */
  const activateOptions = Effect.fn('CommerceSearchTest.activateOptions')(function* activateOptions(
    expectedGeneration: number,
    layers: readonly OptionsLayer[],
  ) {
    const target = { kind: 'TENANT' } as const;
    const { revisionId } = yield* configurationCommand((commands) =>
      commands.saveSectionDraft({
        actionInvocationId: crypto.randomUUID(),
        edit: { options: layers, section: 'OPTIONS' },
        expectedDraftVersion: expectedGeneration,
        target,
      }),
    );
    const { outcome, validationId } = yield* configurationCommand((commands) =>
      commands.validateRevision(
        { actionInvocationId: crypto.randomUUID(), expectedGeneration, revisionId, target },
        assessmentInputs,
      ),
    );
    expect(outcome).toBe('READY');
    const activation = yield* configurationCommand((commands) =>
      commands.activateConfiguration(
        {
          actionInvocationId: crypto.randomUUID(),
          expectedGeneration,
          operation: { kind: 'ACTIVATE', revisionId, validationId },
          target,
        },
        assessmentInputs,
      ),
    );
    expect(activation).toMatchObject({ generation: expectedGeneration + 1, revisionId });
    return activation.generation;
  });

  // ---- Storefront reads: production query services over a real Search transaction. ----
  let sequence = 0;
  const openServices = (raw: Parameters<Parameters<typeof searchDb.transaction>[0]>[0]) =>
    installOperationalScope(raw, scope, fixtureEnrollment).pipe(
      Effect.flatMap((executor) => discoveryQueryServiceFactory(executor, scope, compositionRevision)),
      Effect.orDie,
    );
  const transaction: TransactionCapability<DiscoveryQueryServices> = (body) => {
    sequence += 1;
    const current = sequence;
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
  const owners = { facts: Option.none<CurrentOwnerFacts>() };
  const ownerCalls = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-search'), {
    answers: {
      coverage: (request) =>
        Effect.gen(function* currentCoverage() {
          const facts = Option.getOrThrow(owners.facts);
          const validFrom = yield* databaseNow;
          const validUntil = DateTime.add(validFrom, { hours: 1 });
          if (
            request.seal.digest === facts.current.coverageDigest &&
            request.seal.policyEpoch === facts.current.policyEpoch
          ) {
            return { _tag: 'Ok', value: { status: 'CURRENT', validFrom, validUntil } } as const;
          }
          if (facts.movedSeal === 'STALE') {
            return { _tag: 'Ok', value: { status: 'STALE' } } as const;
          }
          const rejectedProductRefs = request.productRefs.filter(({ resourceId }) => facts.notAdmitted.has(resourceId));
          return { _tag: 'Ok', value: { rejectedProductRefs, status: 'CATCHING_UP', validFrom, validUntil } } as const;
        }),
      guest: () =>
        databaseNow.pipe(
          Effect.map((now) => {
            const until = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
            const tuple = {
              channel: 'B2C',
              languageTag,
              marketId,
              sellingLegalEntityId: seller,
              storefrontAppId,
              tenantId,
            };
            const context = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
              ...tuple,
              evaluatedAt: DateTime.formatIso(now),
              guestEvidence: {
                evidenceRef: {
                  moduleId: guestDiscoveryOwner,
                  resourceId: sliceBasisKey,
                  resourceType: guestDiscoveryEvidenceType,
                  tenantId,
                },
                ownerModuleId: guestDiscoveryOwner,
              },
              materialBasis: {
                basisKey: sliceBasisKey,
                interval: { validUntil: until },
                revisions: {
                  marketAssociationId: seller,
                  marketAssociationRevision: 1,
                  marketDefinitionRevisionId: seller,
                  registryOwnerRevision: '1',
                },
                storefrontApplicationId,
                tuple,
              },
              nextApplicabilityBoundary: until,
              subject: { kind: 'GUEST', subjectRef: sliceBasisKey },
            });
            return { _tag: 'Ok', value: { context, outcome: 'ADMITTED' } } as const;
          }),
        ),
    },
    operationAt: DateTime.makeUnsafe(0),
    services: () => ({}),
  });
  const context = { call: ownerCalls.call, scope, transaction };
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
  const asOwners = (facts: CurrentOwnerFacts) =>
    Effect.sync(() => {
      owners.facts = Option.some(facts);
    });

  return {
    activateLexicon,
    activateOptions,
    admin,
    asOwners,
    category,
    context,
    enrollSlice,
    governed,
    languageTag,
    product,
    profileFingerprint,
    publishGeneration,
    queryServices,
    sealLane,
    seller,
    serveLane,
    state,
    storefrontAppId,
    tenantId,
  };
};

const storefrontRecoveryFixtureFor = (facts: StorefrontRecoveryFacts) =>
  Effect.gen(() => buildStorefrontRecoveryFixture(facts));

const storefrontRecoveryFixture = storefrontRecoveryFixtureFor({ analyzer: { kind: 'none' }, languageTag: 'en' });

/** Every Product resource ID an answer exposes anywhere: hits, suggestions, facets and counts. */
const exposedIds = (
  answer: GroupResponse | Effect.Success<ReturnType<typeof runProductListing>>,
  ids: readonly string[],
): readonly string[] => {
  const text = JSON.stringify(answer);
  return ids.filter((resourceId) => text.includes(resourceId));
};

type Fixture = Effect.Success<typeof storefrontRecoveryFixture>;

/** The storefront reads a shopper makes: Full Search (hits and exact total), suggestions and a faceted listing. */
const reads = (fixture: Fixture) => {
  const { context, languageTag, queryServices } = fixture;
  return {
    listing: (query: string) => {
      const request = { facets: 'include', languageTag, query } as const;
      return runProductListing(request, storefrontListingQueryOptions(request), context).pipe(
        Effect.provide(queryServices),
      );
    },
    search: (query: string) =>
      runFullSearch({ languageTag, query }, storefrontFullSearchQueryOptions, context).pipe(
        Effect.provide(queryServices),
      ),
    suggest: (query: string) =>
      runSuggestions({ languageTag, query }, storefrontSuggestionsQueryOptions, context).pipe(
        Effect.provide(queryServices),
      ),
  };
};

const foundProductIds =
  ({ search, suggest }: Pick<ReturnType<typeof reads>, 'search' | 'suggest'>, ids: readonly string[]) =>
  (query: string) =>
    Effect.all([search(query), suggest(query)], { concurrency: 1 }).pipe(
      Effect.map((answers) => answers.map((answer) => exposedIds(answer, ids))),
    );

const isUnavailable = Schema.is(QueryUnavailable);

const csMorphologyIdentity = Effect.gen(function* loadCsMorphologyIdentity() {
  const lexicons = yield* loadShippedCsMorphologyLexicons;
  if (lexicons.current.kind !== 'loaded') {
    return yield* Effect.die(new Error('The Czech morphology lexicon did not load'));
  }
  return lexicons.current.lexicon.identity;
});

it.live(
  'G6 #1702: a Core generation lost and rebuilt through RECOVER answers with the Current Lexicon, never a synonym retired before the loss',
  () =>
    Effect.gen(function* lostIndexRecovery() {
      const fixture = yield* storefrontRecoveryFixture;
      const {
        activateLexicon,
        admin,
        asOwners,
        enrollSlice,
        governed,
        languageTag,
        product,
        profileFingerprint,
        seller,
      } = fixture;
      const { serveLane, state, tenantId } = fixture;
      const { search, suggest } = reads(fixture);
      const sweatshirt = yield* product('Grey sweatshirt');
      const pullover = yield* product('Wool pullover');
      const shirt = yield* product('Linen shirt');
      const catalog = [sweatshirt, pullover, shirt];
      const ids = catalog.map(({ ref }) => ref.resourceId);
      const [sweatshirtId = '', pulloverId = ''] = ids;
      const found = foundProductIds({ search, suggest }, ids);
      const lexicon = Schema.decodeUnknownEffect(LexiconChangesSchema);
      const current = yield* lexicon([
        {
          kind: 'ADD',
          rule: { kind: 'EQUIVALENT', languageTag, revision: '1', ruleId: 'hoodie', terms: ['hoodie', 'sweatshirt'] },
        },
        {
          kind: 'ADD',
          rule: { kind: 'EQUIVALENT', languageTag, revision: '1', ruleId: 'jumper', terms: ['jumper', 'pullover'] },
        },
      ]);
      const seal = newSeal();
      yield* asOwners({ current: seal, movedSeal: 'STALE', notAdmitted: new Set() });

      // The storefront serves before any configuration: activation needs an ACTIVE slice to assess.
      const { laneId, sliceId } = yield* enrollSlice();
      yield* serveLane(laneId, catalog, seal, 0);
      // Both synonyms are Current and serve the indexed Products.
      const first = yield* activateLexicon(0, current);
      expect(yield* found('hoodie')).toEqual([[sweatshirtId], [sweatshirtId]]);
      expect(yield* found('jumper')).toEqual([[pulloverId], [pulloverId]]);

      // The owner retires one synonym before the loss; Search records it in its own retirement ledger.
      const retired = yield* activateLexicon(first, yield* lexicon([...current, { kind: 'RETIRE', ruleId: 'jumper' }]));
      expect(
        yield* admin`select rule_id as "ruleId" from commerce_search.lexicon_rule_retirements where tenant_id = ${tenantId}`,
      ).toEqual([{ ruleId: 'jumper' }]);
      expect(yield* found('jumper')).toEqual([[], []]);
      expect(yield* found('hoodie')).toEqual([[sweatshirtId], [sweatshirtId]]);

      // The physical index is lost: every Core generation, structured index and fence of the Tenant.
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenantId}`;
      // The lost generation never answers as a normal empty result.
      expect(isUnavailable(yield* Effect.flip(search('hoodie')))).toBe(true);
      expect(isUnavailable(yield* Effect.flip(suggest('hoodie')))).toBe(true);

      // An operator RECOVER: the runner's recovery step installs the seller fence, which closes the serving lane.
      const unusedStore: RunnerStore = {
        acknowledge: () => Effect.die('unused'),
        claimLease: () => Effect.die('unused'),
        readRequests: () => Effect.die('unused'),
        release: () => Effect.die('unused'),
        rotateEnrollment: () => Effect.die('unused'),
      };
      const recovered = yield* recoverStep({ forScope: makeRunState })({
        completeEnrollment: () => Effect.die('unused'),
        completeRebuild: () => Effect.die('unused'),
        deadlineMs: Number.MAX_SAFE_INTEGER,
        requests: [
          { request: { kind: 'RECOVER', languageTag, marketId, storefrontAppId }, requestId: crypto.randomUUID() },
        ],
        runnerId,
        // One seller transaction under the live runner lease; only the work's own failure is the step's.
        withLease: (work) =>
          governed((routineInvoker) =>
            Effect.exit(work({ legalEntityId: seller, routineInvoker, tenantId }, unusedStore)),
          ).pipe(
            Effect.orDie,
            Effect.flatMap((exit) => exit),
          ),
      });
      expect(recovered).toEqual({ pending: false, recoveryFenceCommitted: true });
      const [closed] = yield* admin<{ laneState: string; serving: string | null; sliceState: string }>`
        select l.state as "laneState", s.state as "sliceState", s.serving_lane_id as serving
        from commerce_search.slice_lanes l join commerce_search.discovery_slices s using (tenant_id, slice_id)
        where l.tenant_id = ${tenantId} and l.lane_id = ${laneId}`;
      expect(closed).toMatchObject({ serving: null, sliceState: 'PLANNED' });
      expect(closed?.laneState).not.toBe('SERVING');

      // The lane build of the next turn rebuilds the slice from the owners' Current Products under the new epoch.
      const rebuilt = crypto.randomUUID();
      expect(
        yield* state((run) =>
          run.requestLane({ attributeRoleBindings: {}, laneId: rebuilt, profileFingerprint, sliceId }),
        ),
      ).toHaveLength(1);
      yield* serveLane(rebuilt, catalog, seal, retired);

      // The answer uses the Current Lexicon from Search's own persistence: the retired synonym stays retired.
      expect(yield* found('hoodie')).toEqual([[sweatshirtId], [sweatshirtId]]);
      expect(yield* found('jumper')).toEqual([[], []]);
      expect(yield* found('pullover')).toEqual([[pulloverId], [pulloverId]]);
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      withReactivity,
      withStandInDatabaseClock,
    ),
  240_000,
);

it.live(
  'G6 #1702: a lost Core generation rebuilt through RECOVER keeps CS-MORPH and the Current Lexicon from Search persistence, never reviving a retired rule',
  () =>
    Effect.gen(function* czechMorphologyRecovery() {
      const identity = yield* csMorphologyIdentity;
      const fixture = yield* storefrontRecoveryFixtureFor({
        analyzer: { identity, kind: 'morphology' },
        languageTag: 'cs',
      });
      const {
        activateLexicon,
        activateOptions,
        admin,
        asOwners,
        enrollSlice,
        governed,
        languageTag,
        product,
        profileFingerprint,
        seller,
      } = fixture;
      const { serveLane, state, tenantId } = fixture;
      const read = reads(fixture);
      const { search } = read;
      const chair = yield* product('Jídelní židle');
      const table = yield* product('Dětský stůl');
      const catalog = [chair, table];
      const ids = catalog.map(({ ref }) => ref.resourceId);
      const [chairId = '', tableId = ''] = ids;
      const found = foundProductIds(read, ids);
      const lexicon = Schema.decodeUnknownEffect(LexiconChangesSchema);
      const current = yield* lexicon([
        {
          kind: 'ADD',
          rule: { from: 'křeslo', kind: 'ONE_WAY', languageTag, revision: '1', ruleId: 'kreslo', to: ['židle'] },
        },
        {
          kind: 'ADD',
          rule: { from: 'lavice', kind: 'ONE_WAY', languageTag, revision: '1', ruleId: 'lavice', to: ['stůl'] },
        },
      ]);
      const seal = newSeal();
      yield* asOwners({ current: seal, movedSeal: 'STALE', notAdmitted: new Set() });

      const { laneId, sliceId } = yield* enrollSlice();
      yield* serveLane(laneId, catalog, seal, 0);
      // The persisted options keep typo and prefix off, so only Czech morphology can match an inflected form.
      const options = yield* activateOptions(0, [
        { kind: 'TENANT', options: { typoEnabled: false, wordPrefixEnabled: false } },
      ]);
      expect(yield* found('židlemi')).toEqual([[chairId], [chairId]]);
      expect(yield* found('dětského')).toEqual([[tableId], [tableId]]);
      const withLexicon = yield* activateLexicon(options, current);
      expect(yield* found('křeslo')).toEqual([[chairId], [chairId]]);
      expect(yield* found('lavice')).toEqual([[tableId], [tableId]]);
      // Retire one synonym before the loss; Search records the retirement in its own ledger.
      const retired = yield* activateLexicon(
        withLexicon,
        yield* lexicon([...current, { kind: 'RETIRE', ruleId: 'kreslo' }]),
      );
      expect(yield* found('křeslo')).toEqual([[], []]);
      expect(yield* found('lavice')).toEqual([[tableId], [tableId]]);

      // The physical index is lost: every Core generation, structured index and fence of the Tenant.
      yield* admin`delete from core.search_projection_invalidations where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_projection_rebuilds where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_index_entries where tenant_id = ${tenantId}`;
      yield* admin`delete from core.search_structured_scopes where tenant_id = ${tenantId}`;
      expect(isUnavailable(yield* Effect.flip(search('dětského')))).toBe(true);

      const unusedStore: RunnerStore = {
        acknowledge: () => Effect.die('unused'),
        claimLease: () => Effect.die('unused'),
        readRequests: () => Effect.die('unused'),
        release: () => Effect.die('unused'),
        rotateEnrollment: () => Effect.die('unused'),
      };
      const recovered = yield* recoverStep({ forScope: makeRunState })({
        completeEnrollment: () => Effect.die('unused'),
        completeRebuild: () => Effect.die('unused'),
        deadlineMs: Number.MAX_SAFE_INTEGER,
        requests: [
          { request: { kind: 'RECOVER', languageTag, marketId, storefrontAppId }, requestId: crypto.randomUUID() },
        ],
        runnerId,
        withLease: (work) =>
          governed((routineInvoker) =>
            Effect.exit(work({ legalEntityId: seller, routineInvoker, tenantId }, unusedStore)),
          ).pipe(
            Effect.orDie,
            Effect.flatMap((exit) => exit),
          ),
      });
      expect(recovered).toEqual({ pending: false, recoveryFenceCommitted: true });
      const [closed] = yield* admin<{ laneState: string; serving: string | null; sliceState: string }>`
        select l.state as "laneState", s.state as "sliceState", s.serving_lane_id as serving
        from commerce_search.slice_lanes l join commerce_search.discovery_slices s using (tenant_id, slice_id)
        where l.tenant_id = ${tenantId} and l.lane_id = ${laneId}`;
      expect(closed).toMatchObject({ serving: null, sliceState: 'PLANNED' });
      expect(closed?.laneState).not.toBe('SERVING');

      const rebuilt = crypto.randomUUID();
      expect(
        yield* state((run) =>
          run.requestLane({ attributeRoleBindings: {}, laneId: rebuilt, profileFingerprint, sliceId }),
        ),
      ).toHaveLength(1);
      yield* serveLane(rebuilt, catalog, seal, retired);

      // The answer uses Search's persisted Current options, Lexicon and CS-MORPH; the retired rule stays retired.
      expect(yield* found('židlemi')).toEqual([[chairId], [chairId]]);
      expect(yield* found('dětského')).toEqual([[tableId], [tableId]]);
      expect(yield* found('křeslo')).toEqual([[], []]);
      expect(yield* found('lavice')).toEqual([[tableId], [tableId]]);
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      withReactivity,
      withStandInDatabaseClock,
    ),
  240_000,
);

/**
 * T1 serves three Products and is the copy a restore brings back: their documents and the lane's Assortment seal.
 * At T2 the Catalog owner withdraws the tent and Assortment no longer admits the stove for this storefront's Guest
 * shoppers; Search catches up. At T3 the T1 copy is restored over Search: a Core generation with all three
 * Products and the lane resealed with the T1 seal (the old protection metadata).
 */
const restoredStorefront = Effect.gen(function* restoredStorefront() {
  const fixture = yield* storefrontRecoveryFixture;
  const { admin, asOwners, enrollSlice, product, publishGeneration, sealLane, serveLane, tenantId } = fixture;
  const tent = yield* product('Alpine tent');
  const stove = yield* product('Alpine stove');
  const lamp = yield* product('Alpine lamp');
  const ids = [tent, stove, lamp].map(({ ref }) => ref.resourceId);
  const [tentId = '', stoveId = '', lampId = ''] = ids;
  const backup = { documents: [tent, stove, lamp], seal: newSeal() };
  yield* asOwners({ current: backup.seal, movedSeal: 'STALE', notAdmitted: new Set() });
  const { laneId } = yield* enrollSlice();
  yield* serveLane(laneId, backup.documents, backup.seal, 0);
  const storedSeal = admin`select coverage_digest as "coverageDigest", coverage_set_id as "coverageSetId",
    policy_epoch as "policyEpoch" from commerce_search.slice_lanes where tenant_id = ${tenantId} and lane_id = ${laneId}`;
  expect(yield* storedSeal).toEqual([backup.seal]);
  const storefrontReads = reads(fixture);

  const caughtUp = newSeal();
  const notAdmitted = new Set([tentId, stoveId]);
  return {
    backup,
    caughtUp,
    ids,
    lampId,
    restoreT1: Effect.gen(function* restoreT1() {
      const restored = yield* publishGeneration(laneId, backup.documents);
      yield* sealLane(laneId, '2', restored, backup.seal);
      expect(yield* storedSeal).toEqual([backup.seal]);
      // The restored index physically holds the withdrawn and the revoked Product again.
      expect(
        yield* admin`select source_resource_id as id from core.search_index_entries
          where tenant_id = ${tenantId} and generation_key = ${restored.activeGenerationKey} order by title`,
      ).toEqual([lampId, stoveId, tentId].map((id) => ({ id })));
    }),
    storefrontReads,
    stoveId,
    tentId,
    toT2: Effect.gen(function* toT2() {
      yield* asOwners({ current: caughtUp, movedSeal: 'STALE', notAdmitted });
      yield* sealLane(laneId, '1', yield* publishGeneration(laneId, [lamp]), caughtUp);
    }),
    withOwners: (movedSeal: 'STALE' | 'CATCHING_UP') => asOwners({ current: caughtUp, movedSeal, notAdmitted }),
  };
});

it.live(
  'G7 #1703 H4-12: a T1 copy restored after a withdrawal and a revocation never shows either Product in hits, totals or suggestions',
  () =>
    Effect.gen(function* restoredHitsAndSuggestions() {
      const storefront = yield* restoredStorefront;
      const { ids, lampId, storefrontReads } = storefront;
      const { search, suggest } = storefrontReads;
      expect(exposedIds(yield* search('alpine'), ids)).toEqual(ids);
      // The Content group answers from the unit of the storefront's own page choice, the registration the Shell verified.
      expect(yield* search('alpine')).toMatchObject({
        content: { hits: [], state: 'ready' },
        products: { total: { kind: 'exact', value: 3 } },
      });
      expect(exposedIds(yield* suggest('alpine'), ids)).toEqual(ids);

      yield* storefront.toT2;
      expect(exposedIds(yield* search('alpine'), ids)).toEqual([lampId]);
      expect(yield* search('alpine')).toMatchObject({ products: { total: { kind: 'exact', value: 1 } } });
      expect(exposedIds(yield* suggest('alpine'), ids)).toEqual([lampId]);

      yield* storefront.restoreT1;
      // Assortment refuses the restored seal: the whole answer is withheld, never served from the old copy.
      yield* storefront.withOwners('STALE');
      expect(isUnavailable(yield* Effect.flip(search('alpine')))).toBe(true);
      expect(isUnavailable(yield* Effect.flip(suggest('alpine')))).toBe(true);
      // Assortment admits the page while Search catches up: the rejected Products and every aggregate are dropped.
      yield* storefront.withOwners('CATCHING_UP');
      const caughtUp = yield* search('alpine');
      expect(exposedIds(caughtUp, ids)).toEqual([lampId]);
      expect(caughtUp).not.toHaveProperty('products.total');
      expect(exposedIds(yield* suggest('alpine'), ids)).toEqual([lampId]);
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      withReactivity,
      withStandInDatabaseClock,
    ),
  240_000,
);

it.live(
  'G7 #1703 H4-12: a T1 copy restored after a withdrawal and a revocation never counts either Product in listing facets or totals',
  () =>
    Effect.gen(function* restoredFacetsAndCounts() {
      const storefront = yield* restoredStorefront;
      const { ids, lampId, storefrontReads } = storefront;
      const { listing } = storefrontReads;
      const before = yield* listing('alpine');
      expect(exposedIds(before, ids)).toEqual(ids);
      expect(before).toMatchObject({ facets: { state: 'ready' }, products: { total: { kind: 'exact', value: 3 } } });

      yield* storefront.toT2;
      const current = yield* listing('alpine');
      expect(exposedIds(current, ids)).toEqual([lampId]);
      expect(current).toMatchObject({ facets: { state: 'ready' }, products: { total: { kind: 'exact', value: 1 } } });

      yield* storefront.restoreT1;
      yield* storefront.withOwners('STALE');
      expect(isUnavailable(yield* Effect.flip(listing('alpine')))).toBe(true);
      yield* storefront.withOwners('CATCHING_UP');
      const caughtUp = yield* listing('alpine');
      expect(exposedIds(caughtUp, ids)).toEqual([lampId]);
      // Counts over the restored copy would still include the rejected Products, so none are released.
      expect(caughtUp).not.toHaveProperty('products.total');
      expect(caughtUp).not.toMatchObject({ facets: { state: 'ready' } });
    }).pipe(
      Effect.provideService(DatabaseIdentityEnrollmentContext, fixtureEnrollment),
      withReactivity,
      withStandInDatabaseClock,
    ),
  240_000,
);
