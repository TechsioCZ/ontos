import {
  defineDatabaseIdentityEnrollment,
  findPostgresFailure,
  loadDatabaseConnectionPair,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStructuredProfileSchema } from '@app/core-runtime/search/structured/contracts';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { PgClient } from '@effect/sql-pg';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Fiber, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import type { ConfigurationRecordIdSchema } from '../../shared/actions/save-search-configuration-draft.ts';
import {
  ConfigurationScopeSchema,
  ConfigurationTargetSchema,
  OptionsLayerSchema,
} from '../../shared/configuration/policy.ts';
import { makeConfigurationRepository } from '../../src/configuration/persistence/configuration-persistence.ts';
import type {
  ConfigurationStorageCodecs,
  SaveDraftInput,
  WithCurrentAssessment,
} from '../../src/configuration/persistence/configuration-persistence.ts';
import { StaleDraft, StaleGeneration, StaleValidation } from '../../src/configuration/lifecycle/errors.ts';
import { makeConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import type { ConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import type { SliceMetricLayout } from '../../src/configuration/lifecycle/lane-routines.ts';
import {
  pointConfigurationGroupUnits,
  readConfigurationLaneInventory,
  requestConfigurationGroupUnit,
  SliceMetricLayoutSchema,
} from '../../src/configuration/lifecycle/lane-routines.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { configurationStorageCodecs, makeConfigurationCommands } from '../../src/configuration/lifecycle/operations.ts';
import type {
  ConfigurationAssessmentInputs,
  ConfigurationCommands,
} from '../../src/configuration/lifecycle/operations.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { verifyCommerceSearchSchema } from '../../scripts/verify-db-schema.mts';

const principalId = 'b7aef147-023e-450e-889b-df0650604500';
const firstInvocation = '5584903d-2331-4832-9070-027242943585';
const ruleList = Schema.Array(Schema.String).check(
  Schema.isMaxLength(200),
  Schema.makeFilter((rules) => new Set(rules).size === rules.length),
);
const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);
const lexiconLayerFields = { definitions: Schema.Array(Schema.String), retirements: Schema.Array(Schema.String) };
const lexicon = Schema.Struct({
  layers: Schema.Array(
    Schema.Union([
      ConfigurationTargetSchema.members[0].mapFields((fields) => ({ ...fields, ...lexiconLayerFields })),
      ConfigurationTargetSchema.members[1].mapFields((fields) => ({ ...fields, ...lexiconLayerFields })),
    ]),
  ),
  schemaVersion: Schema.Literal(1),
});
const basisSchema = Schema.Struct({
  owner: Schema.Struct({ revision: Schema.NumberFromString }),
  scopes: Schema.Array(Schema.String),
});
const codecs: ConfigurationStorageCodecs<
  typeof lexicon.Type,
  typeof ruleList.Type,
  typeof basisSchema.Type,
  string,
  string
> = {
  basis: basisSchema,
  lexicon,
  merchandisingRules: ruleList,
  problem: Schema.Literal('NOT_READY'),
  warning: Schema.Literal('LIMIT'),
};
type Draft = SaveDraftInput<typeof lexicon.Type, typeof ruleList.Type>;
const input: Draft = {
  actionInvocationId: firstInvocation,
  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  editedSection: 'OPTIONS',
  editedTarget: { kind: 'TENANT' },
  expectedDraftVersion: 0,
  sections: {
    lexicon: { layers: [], schemaVersion: 1 },
    merchandising: { layers: [], schemaVersion: 1 },
    options: { layers: [{ kind: 'TENANT', options: { membershipMode: 'RANK_ONLY' } }], schemaVersion: 1 },
  },
};
const makeScope = (tenantId: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: firstInvocation,
        authContextRef: 'search-config-test',
        authMethod: 'session',
        principalId,
        tenantId,
      }),
      correlationId: 'search-config-test',
    },
    'a'.repeat(64),
  );
const relations = defineRelations({});
const boundedSession = (client: PgClient.PgClient) => client`set local statement_timeout = '10s'`;

const waitForBlock = (
  observer: PgClient.PgClient,
  waiter: number,
  blocker: number,
  polls = 1000,
): Effect.Effect<unknown, unknown> =>
  observer<{
    blocked: boolean;
  }>`select ${blocker}::integer = any(pg_blocking_pids(${waiter}::integer)) as blocked`.pipe(
    Effect.flatMap(([row]) => {
      if (row?.blocked === true) {
        return Effect.void;
      }
      return polls > 1
        ? waitForBlock(observer, waiter, blocker, polls - 1)
        : Effect.fail('Expected PostgreSQL lock wait');
    }),
  );
const backend = (client: PgClient.PgClient) =>
  client<{ pid: number }>`select pg_backend_pid() as pid`.pipe(
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.fail('Missing PostgreSQL backend ID') : Effect.succeed(row.pid),
    ),
  );
// Bound lock failures at PostgreSQL; Effect's live test deadline also bounds the barriers.
const databaseFor = (session: PgClient.PgClient) =>
  makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, session));
const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
/** One Tenant-wide configuration transaction (no seller) of `scope` over the runtime `client`. */
const tenantWideSession =
  (
    db: Effect.Success<ReturnType<typeof databaseFor>>,
    client: PgClient.PgClient,
    scope: ReturnType<typeof makeScope>,
  ) =>
  <A, E, R>(use: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E, R>) =>
    db.transaction((transaction) =>
      boundedSession(client).pipe(
        Effect.andThen(installOperationalScope(transaction, scope, fixtureEnrollment)),
        Effect.flatMap(use),
      ),
    );
const ready = { basis: { owner: { revision: 1 }, scopes: [] }, outcome: 'READY', problems: [], warnings: [] } as const;
const repository = (executor: Parameters<typeof makeConfigurationRepository>[0]) =>
  makeConfigurationRepository(executor, { codecs, principalId });
const fenced: WithCurrentAssessment<
  typeof lexicon.Type,
  typeof ruleList.Type,
  typeof basisSchema.Type,
  string,
  string,
  never,
  never
> = (_revision, _sections, _target, _transition, resume) => resume({ ...ready, targetRetirementIds: [] });

it.live('persists draft, validation and activation with CAS and denies rewriting retained rows as runtime', () =>
  Effect.gen(function* configurationLifecycle() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, client));
    const tenantId = crypto.randomUUID();
    const scope = makeScope(tenantId);
    const run = <A, E, R>(use: (repo: ReturnType<typeof repository>) => Effect.Effect<A, E, R>) =>
      db.transaction((transaction) =>
        installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
          Effect.flatMap((executor) => use(repository(executor))),
        ),
      );
    const [identity] = yield* client<{ role: string }>`select current_user as role`;
    expect(identity?.role).toBe('ontos_runtime');
    const revision = yield* run((repo) => repo.saveDraft(input));
    expect(yield* run((repo) => repo.loadSections(revision.revisionId))).toEqual(input.sections);
    expect(
      Schema.is(StaleDraft)(
        yield* Effect.flip(run((repo) => repo.saveDraft({ ...input, actionInvocationId: crypto.randomUUID() }))),
      ),
    ).toBe(true);
    const request = {
      actionInvocationId: crypto.randomUUID(),
      expectedGeneration: 0,
      revisionId: revision.revisionId,
      target: input.editedTarget,
    };
    const validation = yield* run((repo) => repo.recordValidation(request, () => Effect.succeed(ready)));
    const lesser = '10000000-0000-4000-8000-000000000001';
    const greater = '10000000-0000-4000-8000-000000000002';
    const recordedAt = '2099-01-01T00:00:00Z';
    yield* client.withTransaction(
      Effect.gen(function* insertTiedValidations() {
        yield* client`select set_config('ontos.tenant_id', ${tenantId}, true)`;
        yield* Effect.forEach(
          [greater, lesser],
          (id) => client`insert into commerce_search.configuration_validations
          (tenant_id, validation_id, action_invocation_id, basis, basis_fingerprint, observed_generation,
           outcome, principal_id, problems, recorded_at, revision_fingerprint, revision_id, warnings)
          select tenant_id, ${id}, ${crypto.randomUUID()}, basis, basis_fingerprint, observed_generation,
           outcome, principal_id, problems, ${recordedAt}::timestamptz, revision_fingerprint, revision_id, warnings
          from commerce_search.configuration_validations where tenant_id = ${tenantId}
            and validation_id = ${validation.validationId}`,
          { discard: true },
        );
      }),
    );
    expect((yield* run((repo) => repo.loadLatestValidation(revision.revisionId)))?.validationId).toBe(greater);
    const activate = {
      ...request,
      actionInvocationId: crypto.randomUUID(),
      operation: 'ACTIVATE',
      validationId: greater,
    } as const;
    const previousHead = yield* run((repo) => repo.loadHead());
    expect(
      Schema.is(StaleValidation)(
        yield* Effect.flip(
          run((repo) =>
            repo.commitActivation(
              { ...activate, actionInvocationId: crypto.randomUUID(), validationId: lesser },
              fenced,
            ),
          ),
        ),
      ),
    ).toBe(true);
    expect(yield* run((repo) => repo.loadHead())).toEqual(previousHead);
    const activation = yield* run((repo) => repo.commitActivation(activate, fenced));
    expect(activation.generation).toBe(1);
    expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(1);
    expect(
      Schema.is(StaleGeneration)(
        yield* Effect.flip(
          run((repo) => repo.commitActivation({ ...activate, actionInvocationId: crypto.randomUUID() }, fenced)),
        ),
      ),
    ).toBe(true);
    expect(
      Schema.is(StaleGeneration)(
        yield* Effect.flip(
          run((repo) =>
            repo.recordValidation({ ...request, actionInvocationId: crypto.randomUUID() }, () => Effect.succeed(ready)),
          ),
        ),
      ),
    ).toBe(true);

    yield* Effect.forEach(
      [
        'update commerce_search.configuration_sections set body = body',
        'update commerce_search.configuration_revisions set revision_number = revision_number',
        'update commerce_search.configuration_validations set outcome = outcome',
        'update commerce_search.configuration_activations set generation = generation',
        'delete from commerce_search.lexicon_rule_retirements',
      ],
      (statement) =>
        Effect.gen(function* denyMutation() {
          const denied = yield* Effect.flip(
            client.withTransaction(
              client`select set_config('ontos.tenant_id', ${tenantId}, true)`.pipe(
                Effect.andThen(client.unsafe(statement)),
              ),
            ),
          );
          expect(Option.getOrNull(findPostgresFailure(denied))?.code).toBe('42501');
        }),
      { discard: true },
    );
  }).pipe(Effect.provide(Reactivity.layer)),
);

const stamp = 'lane-proof';
const languageTag = 'en';
const emptyLayout = { metricBindings: {}, metrics: [] } satisfies SliceMetricLayout;
const profileForLayout = ({ metrics }: SliceMetricLayout) =>
  discoveryProfileFingerprint({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics,
    options: discoveryDefaultsV1.options,
  });
const defaultProfile = profileForLayout(emptyLayout);
const encodeMetricLayout = Schema.encodeSync(Schema.fromJsonString(SliceMetricLayoutSchema));
const clearConfigurationFixture = (admin: PgClient.PgClient, tenantId: string) =>
  Effect.all(
    [
      admin`update commerce_search.discovery_slices set serving_lane_id = null, state = 'PLANNED'
      where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.slice_run_pages where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.slice_runs where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.slice_lanes where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.projection_runners where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.discovery_slices where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.discovery_group_units where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.configuration_heads where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.configuration_activations where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.configuration_validations where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.configuration_revisions where tenant_id = ${tenantId}`,
      admin`delete from commerce_search.configuration_sections where tenant_id = ${tenantId}`,
    ],
    { concurrency: 1, discard: true },
  ).pipe(Effect.orDie);
const encodeProfile = Schema.encodeSync(Schema.fromJsonString(CoreSearchStructuredProfileSchema));
/**
 * The seller's runner serves the Category and Content units of the shipped defaults for the storefront (D26): a
 * configuration answering those groups is ready only where they serve.
 */
const seedServingGroupUnits = Effect.fn('CommerceSearch.seedServingGroupUnits')(function* seedServingGroupUnits(
  admin: PgClient.PgClient,
  tenantId: string,
  seller: string,
  storefront: string,
) {
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  const units = yield* groupUnitsOfOptions({
    analyzer: { kind: 'none' },
    installed: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'content.publication': installed,
    },
    options: discoveryDefaultsV1.options,
    scope: { languageTag, storefrontAppId: storefront },
  });
  yield* Effect.forEach(
    units,
    (unit) => admin`insert into commerce_search.discovery_group_units
        (tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
         profile, analyzer_identity, state, core_active_revision, core_invalidation_revision, covered_position, covered_at)
        values (${tenantId}, ${seller}, ${crypto.randomUUID()}, ${storefront}, ${languageTag}, ${unit.group},
         ${unit.profileFingerprint}, ${encodeProfile(unit.profile)}::jsonb, ${unit.analyzerIdentity}, 'SERVING', 1, 0, 0,
         clock_timestamp())
        on conflict do nothing`,
    { concurrency: 1, discard: true },
  );
});
const seedConfigurationLane = Effect.fn('CommerceSearch.seedConfigurationLane')(function* seedConfigurationLane(
  admin: PgClient.PgClient,
  tenantId: string,
  seller: string,
  storefront: string,
  p1: string,
  serving: boolean,
  metricLayout: SliceMetricLayout = emptyLayout,
) {
  const slice = crypto.randomUUID();
  const lane = crypto.randomUUID();
  yield* admin`insert into commerce_search.discovery_slices
        (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel,
         subject_class, state, planned_from)
        values (${tenantId}, ${seller}, ${slice}, ${storefront}, 'sample-market', ${languageTag}, 'B2C', 'GUEST', 'PLANNED',
         jsonb_build_object('metricLayout', ${encodeMetricLayout(metricLayout)}::jsonb))`;
  yield* admin`insert into commerce_search.slice_lanes
        (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings, analyzer_identity,
         catalog_basis, classification_basis, coverage_digest, coverage_set_id, policy_epoch, slice_basis_key,
         valid_from, valid_until, core_active_revision, core_invalidation_revision)
        values (${tenantId}, ${slice}, ${lane}, ${p1}, ${serving ? 'SERVING' : 'VERIFIED'}, '{}'::jsonb, ${stamp}, '{}'::jsonb, ${stamp},
         ${stamp}, ${crypto.randomUUID()}, ${stamp}, ${stamp}, clock_timestamp(), clock_timestamp() + interval '1 week', 1, 0)`;
  if (serving) {
    yield* admin`update commerce_search.discovery_slices set serving_lane_id = ${lane}, state = 'ACTIVE'
          where tenant_id = ${tenantId} and slice_id = ${slice}`;
  }
  yield* seedServingGroupUnits(admin, tenantId, seller, storefront);
  return { lane, slice };
});
const assessmentInputs = Effect.fn('CommerceSearch.postgresAssessmentInputs')(function* postgresAssessmentInputs(
  tenantId: string,
  storefronts: readonly string[],
) {
  const grantPairs = yield* Effect.forEach(
    storefronts,
    (storefrontAppId) =>
      resolveEffectivePolicy({
        businessDefaults: discoveryDefaultsV1,
        revisionId: stamp,
        scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag, storefrontAppId, tenantId }),
        section: { layers: [], schemaVersion: 1 },
      }).pipe(
        Effect.flatMap(effectiveCapabilityRequirements),
        Effect.map(({ catalogUses }) => [storefrontAppId, catalogUses] as const),
      ),
    { concurrency: 1 },
  );
  const grants = new Map(grantPairs);
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  return {
    allocateLaneId: Effect.sync(() => crypto.randomUUID()),
    capabilities: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'catalog.search-source': installed,
      'content.publication': installed,
      'pricing.listing-price': installed,
    },
    lexiconBounds: { maxAlternatives: 4, maxDirections: 10, maxPhraseTokens: 4, maxRules: 20 },
    scopeFacts: ({ storefrontAppId }) =>
      Option.map(Option.fromNullishOr(grants.get(storefrontAppId)), (catalogGrants) => ({
        analyzer: { id: 'core.fold-only', version: 'v1' },
        catalog: { grants: catalogGrants, protectedIdentityTerms: [], revision: stamp },
        profileAnalyzer: { kind: 'none' },
        sliceLayout: () => ({ metricBindings: {}, metrics: [] }),
      })),
  } satisfies ConfigurationAssessmentInputs;
});

it.live(
  'reloads published configuration after runtime restart and rejects stale validation after a new activation',
  () =>
    Effect.gen(function* configurationRestart() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* connect(connections.admin.connectionString);
      const tenantId = crypto.randomUUID();
      const storefront = 'restart-store';
      yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
      yield* seedConfigurationLane(admin, tenantId, crypto.randomUUID(), storefront, yield* defaultProfile, true);
      const inputs = yield* assessmentInputs(tenantId, [storefront]);
      const target = { kind: 'TENANT' } as const;
      // Close the entire single-connection pool before the next owner transaction starts.
      const fresh = <A, E>(use: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
        Effect.scoped(
          Effect.gen(function* freshRuntime() {
            const client = yield* connect(connections.runtime.connectionString);
            const db = yield* databaseFor(client);
            return yield* db.transaction((transaction) =>
              installOperationalScope(transaction, makeScope(tenantId), fixtureEnrollment).pipe(Effect.flatMap(use)),
            );
          }),
        );
      const command = <A, E>(use: (commands: ConfigurationCommands) => Effect.Effect<A, E>) =>
        fresh((executor) =>
          makeConfigurationCommands(executor, makeScope(tenantId), crypto.randomUUID()).pipe(Effect.flatMap(use)),
        );
      type RecordId = typeof ConfigurationRecordIdSchema.Type;
      const activate = (revisionId: RecordId, validationId: RecordId, expectedGeneration: number) =>
        command((commands) =>
          commands.activateConfiguration(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration,
              operation: { kind: 'ACTIVATE', revisionId, validationId },
              target,
            },
            inputs,
          ),
        );
      const publish = Effect.fnUntraced(function* publish(version: number, wordPrefixEnabled: boolean) {
        const layer = Schema.decodeUnknownSync(OptionsLayerSchema)({ ...target, options: { wordPrefixEnabled } });
        const { revisionId } = yield* command((commands) =>
          commands.saveSectionDraft({
            actionInvocationId: crypto.randomUUID(),
            edit: { options: [layer], section: 'OPTIONS' },
            expectedDraftVersion: version,
            target,
          }),
        );
        const { outcome, validationId } = yield* command((commands) =>
          commands.validateRevision(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration: version,
              revisionId,
              target,
            },
            inputs,
          ),
        );
        expect(outcome).toBe('READY');
        const activation = yield* activate(revisionId, validationId, version);
        expect(activation).toMatchObject({ generation: version + 1, revisionId });
        return { ...activation, layer, validationId };
      });
      const first = yield* publish(0, true);
      const checkActive = ({ activationId, generation, layer, revisionId, validationId }: typeof first) =>
        fresh((executor) =>
          Effect.gen(function* readPublished() {
            const records = makeConfigurationRepository(executor, { codecs: configurationStorageCodecs, principalId });
            expect(yield* records.loadHead()).toEqual({ activeGeneration: generation, draftVersion: generation });
            const active = yield* records.loadActive();
            assert.isDefined(active);
            expect(active).toMatchObject({ activationId, generation, revisionId, validationId });
            expect((yield* records.loadSections(active.revisionId)).options).toEqual({
              layers: [layer],
              schemaVersion: 1,
            });
          }),
        );
      yield* checkActive(first);
      const second = yield* publish(1, false);
      expect(second.revisionId).not.toBe(first.revisionId);
      yield* checkActive(second);
      const stale = yield* Effect.flip(activate(first.revisionId, first.validationId, first.generation));
      expect(Schema.is(StaleGeneration)(stale) ? [stale.expected, stale.current] : stale).toEqual([1, 2]);
      const staleValidation = yield* Effect.flip(activate(first.revisionId, first.validationId, second.generation));
      expect(Schema.is(StaleValidation)(staleValidation) ? staleValidation.reason : staleValidation).toBe(
        'Activation requires the latest READY validation of this exact revision and generation',
      );
      yield* checkActive(second);
    }).pipe(Effect.provide(Reactivity.layer)),
);

const sealCandidate = Effect.fn('CommerceSearch.sealCandidate')(function* sealCandidate(
  client: PgClient.PgClient,
  tenantId: string,
  runner: string,
  { bindings, lane, predecessor, seller }: { bindings: string; lane: string; predecessor: string; seller: string },
) {
  const run = crypto.randomUUID();
  expect(
    yield* client`select * from commerce_search.commerce_search_acquire_runner_lease(
      ${tenantId}, ${seller}, ${runner}, 60000)`,
  ).toEqual([{ applied: true }]);
  expect(
    yield* client`select * from commerce_search.commerce_search_claim_slice_run(
      ${tenantId}, ${seller}, ${lane}, ${run}, ${crypto.randomUUID()}, 1::bigint, ${runner}, 60000)`,
  ).toEqual([{ runId: run }]);
  expect(
    yield* client`select * from commerce_search.commerce_search_seal_lane(
      ${tenantId}, ${seller}, ${lane}, '{}'::jsonb, ${crypto.randomUUID()},
      ${stamp}, ${stamp}, ${stamp}, ${stamp}, clock_timestamp(), clock_timestamp() + interval '1 day',
      ${stamp}, ${runner}, ${predecessor}::bigint, ${bindings}::jsonb, 1::bigint, 0::bigint, null::timestamptz)`,
  ).toEqual([{ applied: true }]);
});

it.live('reads each persisted metric layout through tenant-wide lane inventory', () =>
  Effect.gen(function* persistedMetricLayouts() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, client));
    const tenantId = crypto.randomUUID();
    const seller = crypto.randomUUID();
    const scope = makeScope(tenantId);
    const priceLayout = { metricBindings: { price: 'price' }, metrics: ['price'] } satisfies SliceMetricLayout;
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const priceProfile = yield* profileForLayout(priceLayout);
    const emptyProfile = yield* defaultProfile;
    const priced = yield* seedConfigurationLane(
      admin,
      tenantId,
      seller,
      'store-priced',
      priceProfile,
      true,
      priceLayout,
    );
    const empty = yield* seedConfigurationLane(admin, tenantId, seller, 'store-empty', emptyProfile, false);
    const inventory = yield* db.transaction((transaction) =>
      boundedSession(client).pipe(
        Effect.andThen(installOperationalScope(transaction, scope, fixtureEnrollment)),
        Effect.flatMap(readConfigurationLaneInventory),
      ),
    );
    expect(
      inventory.map(({ language_tag, metric_layout, slice_id, storefront_app_id }) => [
        slice_id,
        storefront_app_id,
        language_tag,
        metric_layout,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [priced.slice, 'store-priced', languageTag, priceLayout],
        [empty.slice, 'store-empty', languageTag, emptyLayout],
      ]),
    );
    expect(inventory).toHaveLength(2);
  }).pipe(Effect.provide(Reactivity.layer)),
);

/*
 * C12 review point 6, the configuration's group unit routines against PostgreSQL: a validation requests or holds the
 * unit its candidate needs, an activation points a slice only at serving units of the slice's own seller, storefront,
 * language and group, and a hold and the runner's retirement of the same unit are ordered by the unit row: the hold
 * committed first keeps the unit, a retirement committed first leaves the activation nothing to point at.
 */
it.live('requests, holds and points configuration group units and orders a hold against a retirement', () =>
  Effect.gen(function* configurationGroupUnits() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const observer = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const runnerClient = yield* connect(connections.runtime.connectionString);
    const db = yield* databaseFor(client);
    const tenantId = crypto.randomUUID();
    const seller = crypto.randomUUID();
    const scope = makeScope(tenantId);
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const storefront = 'group-store';
    const { slice } = yield* seedConfigurationLane(admin, tenantId, seller, storefront, yield* defaultProfile, true);
    const tenantWide = tenantWideSession(db, client, scope);
    const profile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
      analyzer: { kind: 'none' },
      exactTitle: true,
      formatVersion: 2,
      language: 'en',
      metrics: [],
      roles: [{ key: 'c', typo: true, weightClass: 'B' }],
    });
    const candidate = (unitId: string, profileFingerprint: string, sliceId = slice) =>
      tenantWide((executor) =>
        requestConfigurationGroupUnit(executor, {
          analyzerIdentity: 'none',
          group: 'CATEGORIES',
          profile,
          profileFingerprint,
          sliceId,
          unitId,
        }),
      );
    const point = (categoryUnitId: string | null, contentUnitId: string | null = null) =>
      tenantWide((executor) =>
        pointConfigurationGroupUnits(executor, { categoryUnitId, contentUnitId, sliceId: slice }),
      );
    const unitRow = (unitId: string) =>
      admin<{ held: boolean; state: string }>`select state, held_until > clock_timestamp() + interval '23 hours' as held
        from commerce_search.discovery_group_units where tenant_id = ${tenantId} and unit_id = ${unitId}`;
    const pointers = () =>
      admin<{ category: string | null; content: string | null }>`select category_unit_id::text as category,
        content_unit_id::text as content from commerce_search.discovery_slices
        where tenant_id = ${tenantId} and slice_id = ${slice}`;
    const serveUnit = (unitId: string) =>
      admin`update commerce_search.discovery_group_units set state = 'SERVING', build = null, core_active_revision = 1,
        core_invalidation_revision = 0, covered_position = 0, covered_at = clock_timestamp()
        where tenant_id = ${tenantId} and unit_id = ${unitId}`;
    const insertServing = (unitId: string, storefrontAppId: string, profileFingerprint: string) =>
      admin`insert into commerce_search.discovery_group_units
        (tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
         profile, analyzer_identity, state, core_active_revision, core_invalidation_revision, covered_position, covered_at)
        values (${tenantId}, ${seller}, ${unitId}, ${storefrontAppId}, ${languageTag}, 'CATEGORIES',
         ${profileFingerprint}, ${encodeProfile(profile)}::jsonb, 'none', 'SERVING', 1, 0, 0, clock_timestamp())`;

    // The candidate's unit does not live yet: it is requested for the slice's seller, storefront and language, and held.
    const requested = crypto.randomUUID();
    expect(yield* candidate(requested, 'candidate-profile')).toEqual([{ unitId: requested }]);
    expect(yield* unitRow(requested)).toEqual([{ held: true, state: 'REQUESTED' }]);
    expect(
      yield* admin`select selling_legal_entity_id::text as seller, storefront_app_id as storefront, language_tag as language
        from commerce_search.discovery_group_units where tenant_id = ${tenantId} and unit_id = ${requested}`,
    ).toEqual([{ language: languageTag, seller, storefront }]);
    // A second validation holds the same live unit; no other is requested. An unknown slice requests nothing.
    expect(yield* candidate(crypto.randomUUID(), 'candidate-profile')).toEqual([{ unitId: requested }]);
    expect(yield* candidate(crypto.randomUUID(), 'candidate-profile', crypto.randomUUID())).toEqual([]);
    expect(
      yield* admin`select count(*)::int as units from commerce_search.discovery_group_units
        where tenant_id = ${tenantId} and profile_fingerprint = 'candidate-profile'`,
    ).toEqual([{ units: 1 }]);

    // An activation points only at a serving unit of the slice's own storefront and group.
    expect(yield* point(requested)).toEqual([]);
    expect(yield* pointers()).toEqual([{ category: null, content: null }]);
    const foreign = crypto.randomUUID();
    yield* insertServing(foreign, 'other-store', 'candidate-profile');
    expect(yield* point(foreign)).toEqual([]);
    yield* serveUnit(requested);
    // A Category unit is never a Content pointer.
    expect(yield* point(null, requested)).toEqual([]);
    expect(yield* point(requested)).toEqual([{ applied: true }]);
    expect(yield* pointers()).toEqual([{ category: requested, content: null }]);
    expect(yield* unitRow(requested)).toEqual([{ held: true, state: 'SERVING' }]);
    expect(yield* point(null)).toEqual([{ applied: true }]);
    expect(yield* pointers()).toEqual([{ category: null, content: null }]);

    // The hold and the runner's retirement of one unit, ordered by its row.
    const runner = 'group-hold-runner';
    const inSellerSession = <A, E, R>(statement: Effect.Effect<A, E, R>) =>
      runnerClient.withTransaction(
        runnerClient`select set_config('ontos.tenant_id', ${tenantId}, true),
        set_config('ontos.legal_entity_id', ${seller}, true)`.pipe(
          Effect.andThen(boundedSession(runnerClient)),
          Effect.andThen(statement),
        ),
      );
    expect(
      yield* inSellerSession(
        runnerClient`select * from commerce_search.commerce_search_acquire_runner_lease(
        ${tenantId}, ${seller}, ${runner}, 60000)`,
      ),
    ).toEqual([{ applied: true }]);
    const retire = inSellerSession(
      runnerClient<{ unitId: string }>`select * from commerce_search.commerce_search_retire_group_units(
        ${tenantId}, ${seller}, ${runner}, '[]'::jsonb)`,
    );
    yield* admin`update commerce_search.discovery_group_units set held_until = null
      where tenant_id = ${tenantId} and unit_id = ${requested}`;
    const configurationPid = yield* backend(client);
    const runnerPid = yield* backend(runnerClient);
    const holding = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const validation = yield* Effect.forkScoped(
      tenantWide((executor) =>
        requestConfigurationGroupUnit(executor, {
          analyzerIdentity: 'none',
          group: 'CATEGORIES',
          profile,
          profileFingerprint: 'candidate-profile',
          sliceId: slice,
          unitId: crypto.randomUUID(),
        }).pipe(
          Effect.tap(() => Deferred.succeed(holding, true)),
          Effect.tap(() => Deferred.await(release)),
        ),
      ),
    );
    yield* Deferred.await(holding);
    const retirement = yield* Effect.forkScoped(retire);
    // The retirement waits for the held row, then rechecks it and keeps the unit.
    yield* waitForBlock(observer, runnerPid, configurationPid);
    yield* Deferred.succeed(release, true);
    expect(yield* Fiber.join(validation)).toEqual([{ unitId: requested }]);
    expect((yield* Fiber.join(retirement)).map(({ unitId }) => unitId)).not.toContain(requested);
    expect(yield* unitRow(requested)).toEqual([{ held: true, state: 'SERVING' }]);

    // A retirement committed first: the activation then has nothing to point at, and a validation requests afresh.
    const retiredFirst = crypto.randomUUID();
    yield* insertServing(retiredFirst, storefront, 'retired-profile');
    expect((yield* retire).map(({ unitId }) => unitId)).toContain(retiredFirst);
    expect(yield* point(retiredFirst)).toEqual([]);
    const fresh = crypto.randomUUID();
    expect(yield* candidate(fresh, 'retired-profile')).toEqual([{ unitId: fresh }]);
    expect(yield* unitRow(fresh)).toEqual([{ held: true, state: 'REQUESTED' }]);
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('requires current seals, rechecks a blocked promotion and lets the runner refresh each lane once', () =>
  Effect.gen(function* configurationFreshness() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const observer = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* databaseFor(client);
    const tenantId = crypto.randomUUID();
    const scope = makeScope(tenantId);
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const storefront = 'freshness-store';
    const profile = yield* defaultProfile;
    const seller = crypto.randomUUID();
    const otherSeller = crypto.randomUUID();
    const serving = yield* seedConfigurationLane(admin, tenantId, seller, storefront, profile, true);
    const verified = yield* seedConfigurationLane(admin, tenantId, otherSeller, storefront, profile, false);
    const command = <A, E>(use: (commands: ConfigurationCommands) => Effect.Effect<A, E>) =>
      db.transaction((transaction) =>
        boundedSession(client).pipe(
          Effect.andThen(installOperationalScope(transaction, scope, fixtureEnrollment)),
          Effect.flatMap((executor) => makeConfigurationCommands(executor, scope, crypto.randomUUID())),
          Effect.flatMap(use),
        ),
      );
    const target = { kind: 'TENANT' } as const;
    const inputs = yield* assessmentInputs(tenantId, [storefront]);
    const { revisionId } = yield* command((commands) =>
      commands.saveSectionDraft({
        actionInvocationId: crypto.randomUUID(),
        edit: { options: [], section: 'OPTIONS' },
        expectedDraftVersion: 0,
        target,
      }),
    );
    const validate = () =>
      command((commands) =>
        commands.validateRevision(
          { actionInvocationId: crypto.randomUUID(), expectedGeneration: 0, revisionId, target },
          inputs,
        ),
      );
    const refresh = (lane: string, owner: string) =>
      client.withTransaction(
        client`select set_config('ontos.tenant_id', ${tenantId}, true),
        set_config('ontos.legal_entity_id', ${owner}, true)`.pipe(
          Effect.andThen(
            sealCandidate(client, tenantId, 'freshness-runner', {
              bindings: '{}',
              lane,
              predecessor: '0',
              seller: owner,
            }),
          ),
        ),
      );
    const blocked = { outcome: 'BLOCKED', problems: ['PROFILE_GENERATION_REQUIRED'] };
    yield* admin`update commerce_search.slice_lanes set valid_from = clock_timestamp() + interval '1 day'
      where tenant_id = ${tenantId} and lane_id = ${serving.lane}`;
    expect(yield* validate()).toMatchObject(blocked);
    yield* admin`update commerce_search.slice_lanes set valid_from = clock_timestamp() - interval '1 day',
      valid_until = clock_timestamp() where tenant_id = ${tenantId} and lane_id = ${serving.lane}`;
    expect(yield* validate()).toMatchObject(blocked);
    // The existing serving lane is still the seller's in-place rebuild target, not a second request.
    yield* refresh(serving.lane, seller);
    const { outcome, validationId } = yield* validate();
    expect(outcome).toBe('READY');

    const blockerPid = yield* backend(admin);
    const activationPid = yield* backend(client);
    const held = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const blocker = yield* Effect.forkScoped(
      admin.withTransaction(
        Effect.gen(function* expireBeforePromotion() {
          yield* admin`update commerce_search.slice_lanes set release_deadline = clock_timestamp()
            where tenant_id = ${tenantId} and lane_id = ${verified.lane}`;
          yield* Deferred.succeed(held, true);
          yield* Deferred.await(release);
        }),
      ),
    );
    yield* Deferred.await(held);
    const activation = yield* Effect.forkScoped(
      Effect.flip(
        command((commands) =>
          commands.activateConfiguration(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration: 0,
              operation: { kind: 'ACTIVATE', revisionId, validationId },
              target,
            },
            inputs,
          ),
        ),
      ),
    );
    // Inventory saw the old committed seal. The new deadline becomes visible while promotion waits on the lane.
    yield* waitForBlock(observer, activationPid, blockerPid);
    yield* Deferred.succeed(release, true);
    yield* Fiber.join(blocker);
    expect(yield* Fiber.join(activation)).toBeInstanceOf(StaleValidation);
    expect(
      yield* admin`select generation from commerce_search.configuration_activations where tenant_id = ${tenantId}`,
    ).toEqual([]);
    expect(yield* validate()).toMatchObject(blocked);
    expect(yield* validate()).toMatchObject(blocked);
    const pending = yield* admin<{ lane: string; unsealed: boolean }>`select lane_id as lane,
      coverage_set_id is null and core_active_revision is null and successor is null as unsealed
      from commerce_search.slice_lanes where tenant_id = ${tenantId} and state = 'REQUESTED'`;
    expect(pending).toEqual([{ lane: expect.any(String), unsealed: true }]);
    const [replacement] = pending;
    assert.isDefined(replacement);
    expect(replacement.lane).not.toBe(verified.lane);
    expect(
      yield* admin`select state from commerce_search.slice_lanes where tenant_id = ${tenantId}
      and lane_id = ${verified.lane}`,
    ).toEqual([{ state: 'RETIRED' }]);
    yield* refresh(replacement.lane, otherSeller);
    expect((yield* validate()).outcome).toBe('READY');
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('activates only the targeted storefront across sellers and refuses seller configuration sessions', () =>
  Effect.gen(function* configurationLanes() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, client));
    const tenantId = crypto.randomUUID();
    const sellers = [crypto.randomUUID(), crypto.randomUUID()] as const;
    const storeOne = 'store-one';
    const storeTwo = 'store-two';
    const p1 = yield* defaultProfile;
    const sellerClient = yield* connect(connections.runtime.connectionString);
    const observer = yield* connect(connections.admin.connectionString);
    const activationPid = yield* backend(client);
    const sellerPid = yield* backend(sellerClient);
    const blockerPid = yield* backend(admin);
    const scope = makeScope(tenantId);
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const first = yield* seedConfigurationLane(admin, tenantId, sellers[0], storeOne, p1, true);
    const second = yield* seedConfigurationLane(admin, tenantId, sellers[1], storeOne, p1, true);
    const other = yield* seedConfigurationLane(admin, tenantId, sellers[0], storeTwo, p1, false);
    const tenantWide = tenantWideSession(db, client, scope);
    const state = Effect.gen(function* readState() {
      const slices = yield* admin<{ lane: string | null; slice: string; state: string }>`select slice_id as slice,
        serving_lane_id as lane, state from commerce_search.discovery_slices where tenant_id = ${tenantId}`;
      const lanes = yield* admin<{ lane: string; state: string }>`select lane_id as lane, state
        from commerce_search.slice_lanes where tenant_id = ${tenantId}`;
      return {
        lanes: Object.fromEntries(lanes.map((row) => [row.lane, row.state])),
        slices: Object.fromEntries(slices.map((row) => [row.slice, { lane: row.lane, state: row.state }])),
      };
    });

    const inventory = yield* tenantWide(readConfigurationLaneInventory);
    expect(
      inventory.map(({ language_tag, slice_id, storefront_app_id }) => [slice_id, storefront_app_id, language_tag]),
    ).toEqual(
      expect.arrayContaining([
        [first.slice, storeOne, languageTag],
        [second.slice, storeOne, languageTag],
        [other.slice, storeTwo, languageTag],
      ]),
    );
    expect(inventory).toHaveLength(3);

    const inputs = yield* assessmentInputs(tenantId, [storeOne, storeTwo]);
    const command = <A, E>(use: (commands: ConfigurationCommands) => Effect.Effect<A, E>) =>
      tenantWide((executor) =>
        makeConfigurationCommands(executor, scope, crypto.randomUUID()).pipe(Effect.flatMap(use)),
      );
    const target = Schema.decodeUnknownSync(ConfigurationTargetSchema)({
      kind: 'STOREFRONT',
      storefrontAppId: storeOne,
    });
    const layer = Schema.decodeUnknownSync(OptionsLayerSchema)({
      ...target,
      options: { fields: [{ key: { kind: 'PRODUCT_DESCRIPTION' }, typo: true }] },
    });
    const { revisionId } = yield* command((commands) =>
      commands.saveSectionDraft({
        actionInvocationId: crypto.randomUUID(),
        edit: { options: [layer], section: 'OPTIONS' },
        expectedDraftVersion: 0,
        target,
      }),
    );
    const validate = () =>
      command((commands) =>
        commands.validateRevision(
          {
            actionInvocationId: crypto.randomUUID(),
            expectedGeneration: 0,
            revisionId,
            target,
          },
          inputs,
        ),
      );
    expect((yield* validate()).outcome).not.toBe('READY');
    const [, seller] = sellers;
    const inSellerSession = <A, E, R>(sessionSeller: string, statement: Effect.Effect<A, E, R>) =>
      sellerClient.withTransaction(
        sellerClient`select set_config('ontos.tenant_id', ${tenantId}, true),
        set_config('ontos.legal_entity_id', ${sessionSeller}, true)`.pipe(
          Effect.andThen(boundedSession(sellerClient)),
          Effect.andThen(statement),
        ),
      );
    const runner = 'configuration-publication-runner';
    const prepared = yield* admin<{
      bindings: string;
      fingerprint: string;
      lane: string;
      predecessor: string;
      seller: string;
      slice: string;
    }>`select l.attribute_role_bindings::text as bindings, l.profile_fingerprint as fingerprint,
        l.lane_id as lane, l.seal_revision::text as predecessor, s.selling_legal_entity_id as seller, l.slice_id as slice
      from commerce_search.slice_lanes l join commerce_search.discovery_slices s using (tenant_id, slice_id)
      where l.tenant_id = ${tenantId} and l.state = 'REQUESTED'`;
    expect(new Set(prepared.map(({ slice }) => slice))).toEqual(new Set([first.slice, second.slice]));
    expect(prepared).toHaveLength(2);
    const beforeActivation = yield* state;
    yield* Effect.forEach(
      prepared,
      (lane) => inSellerSession(lane.seller, sealCandidate(sellerClient, tenantId, runner, lane)),
      { discard: true },
    );
    const { outcome, validationId } = yield* validate();
    expect(outcome).toBe('READY');
    const [candidate] = prepared;
    const lockedLane = yield* candidate === undefined
      ? Effect.fail('No verified lane to pause activation')
      : Effect.succeed(candidate);
    const p2 = lockedLane.fingerprint;
    expect(p2).not.toBe(p1);
    const activate = command((commands) =>
      commands.activateConfiguration(
        {
          actionInvocationId: crypto.randomUUID(),
          expectedGeneration: 0,
          operation: { kind: 'ACTIVATE', revisionId, validationId },
          target,
        },
        inputs,
      ),
    );
    const newSlice = crypto.randomUUID();
    const enroll = inSellerSession(
      seller,
      sellerClient`select * from commerce_search.commerce_search_upsert_slice_plan(
      ${tenantId}, ${seller}, ${newSlice}, ${storeOne}, 'new-market', ${languageTag},
      '{"metricLayout":{"metricBindings":{},"metrics":[]}}'::jsonb, null::uuid)`,
    );
    const held = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const blocker = yield* Effect.forkScoped(
      admin.withTransaction(
        Effect.gen(function* holdVerifiedLane() {
          yield* admin`select 1 from commerce_search.slice_lanes where tenant_id = ${tenantId}
        and lane_id = ${lockedLane.lane} for update`;
          yield* Deferred.succeed(held, true);
          yield* Deferred.await(release);
        }),
      ),
    );
    yield* Deferred.await(held);
    const activation = yield* Effect.forkScoped(activate);
    // Promotion is waiting on the verified lane: inventory and reassessment have already completed.
    yield* waitForBlock(observer, activationPid, blockerPid);
    const enrollment = yield* Effect.forkScoped(enroll);
    yield* waitForBlock(observer, sellerPid, activationPid);
    yield* Deferred.succeed(release, true);
    yield* Fiber.join(blocker);
    expect((yield* Fiber.join(activation)).generation).toBe(1);
    expect(yield* Fiber.join(enrollment)).toEqual([{ sliceId: newSlice }]);
    const activated = yield* state;
    expect(
      prepared.map(({ lane, slice }) => ({ lane: activated.lanes[lane], slice: activated.slices[slice] })),
    ).toEqual(prepared.map(({ lane }) => ({ lane: 'SERVING', slice: { lane, state: 'ACTIVE' } })));
    expect(activated.lanes[other.lane]).toBe(beforeActivation.lanes[other.lane]);
    expect(activated.slices[other.slice]).toEqual(beforeActivation.slices[other.slice]);

    expect(
      yield* inSellerSession(
        seller,
        sellerClient`select * from commerce_search.commerce_search_acquire_runner_lease(
        ${tenantId}, ${seller}, ${runner}, 60000)`,
      ),
    ).toEqual([{ applied: true }]);
    const verifyForNewSlice = (fingerprint: string) =>
      Effect.gen(function* stageVerifiedLane() {
        const lane = crypto.randomUUID();
        yield* admin`insert into commerce_search.slice_lanes
        (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings, analyzer_identity,
         catalog_basis, classification_basis, coverage_digest, coverage_set_id, policy_epoch, slice_basis_key,
         valid_from, valid_until, core_active_revision, core_invalidation_revision)
        select tenant_id, ${newSlice}, ${lane}, ${fingerprint}, 'VERIFIED', attribute_role_bindings, analyzer_identity,
          catalog_basis, classification_basis, coverage_digest, coverage_set_id, policy_epoch, slice_basis_key,
          valid_from, valid_until, core_active_revision, core_invalidation_revision from commerce_search.slice_lanes where tenant_id = ${tenantId}
          and lane_id = ${lockedLane.lane}`;
        yield* admin`insert into commerce_search.slice_runs
          (tenant_id, lane_id, run_id, generation_key, rebuild_version, status, lease_owner, lease_expires_at, recovery_epoch)
          values (${tenantId}, ${lane}, ${lane}, ${crypto.randomUUID()}, 1, 'ACTIVATED', ${runner},
            clock_timestamp() + interval '1 minute', 0)`;
        return lane;
      });
    const publish = (lane: string, generation: number, fingerprint: string) =>
      inSellerSession(
        seller,
        sellerClient`select * from commerce_search.commerce_search_promote_lane(
        ${tenantId}, ${seller}, ${lane}, '{}'::jsonb, ${generation}, ${fingerprint}, '[]'::jsonb)`,
      );
    const staleLane = yield* verifyForNewSlice(p1);
    expect(yield* publish(staleLane, 0, p1)).toEqual([]);
    const refused = yield* state;
    expect(refused.lanes[staleLane]).toBe('VERIFIED');
    expect(refused.slices[newSlice]).toEqual({ lane: null, state: 'PLANNED' });
    const currentLane = yield* verifyForNewSlice(p2);
    expect(yield* publish(currentLane, 1, p2)).toEqual([{ applied: true }]);
    const promoted = {
      lanes: {
        [currentLane]: 'SERVING',
        [first.lane]: 'RETIRED',
        [other.lane]: 'VERIFIED',
        [second.lane]: 'RETIRED',
        [staleLane]: 'VERIFIED',
        ...Object.fromEntries(prepared.map(({ lane }) => [lane, 'SERVING'])),
      },
      slices: {
        [newSlice]: { lane: currentLane, state: 'ACTIVE' },
        [other.slice]: { lane: null, state: 'PLANNED' },
        ...Object.fromEntries(prepared.map(({ lane, slice }) => [slice, { lane, state: 'ACTIVE' }])),
      },
    };
    expect(yield* state).toEqual(promoted);

    const sellerSession = (statement: Effect.Effect<unknown, unknown>) =>
      Effect.flip(
        client.withTransaction(
          client`select set_config('ontos.tenant_id', ${tenantId}, true),
            set_config('ontos.legal_entity_id', ${sellers[0]}, true)`.pipe(Effect.andThen(statement)),
        ),
      ).pipe(Effect.map((failure) => expect(Option.getOrNull(findPostgresFailure(failure))?.code).toBe('42501')));
    yield* sellerSession(
      client`select * from commerce_search.commerce_search_promote_configuration_lane(
        ${tenantId}, ${other.lane}, '{}'::jsonb)`,
    );
    yield* sellerSession(
      client`select * from commerce_search.commerce_search_configuration_lane_inventory(${tenantId})`,
    );
    expect(yield* state).toEqual(promoted);
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('re-resolves RESET after a concurrent draft save and historical validation commit', () =>
  Effect.gen(function* resetRace() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const writer = yield* connect(connections.runtime.connectionString);
    const resetter = yield* connect(connections.runtime.connectionString);
    const writerPid = yield* backend(writer);
    const resetterPid = yield* backend(resetter);
    yield* resetter`set statement_timeout = '10s'`;
    const tenantId = crypto.randomUUID();
    const scope = makeScope(tenantId);
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const storefront = 'reset-store';
    const p1 = yield* defaultProfile;
    yield* seedConfigurationLane(admin, tenantId, crypto.randomUUID(), storefront, p1, true);
    const writeDb = yield* databaseFor(writer);
    const resetDb = yield* databaseFor(resetter);
    const run = <A, E, R>(database: typeof writeDb, use: (commands: ConfigurationCommands) => Effect.Effect<A, E, R>) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
          Effect.flatMap((executor) => makeConfigurationCommands(executor, scope, crypto.randomUUID())),
          Effect.flatMap(use),
        ),
      );
    const target = { kind: 'TENANT' } as const;
    const inputs = yield* assessmentInputs(tenantId, [storefront]);
    const save = (
      commands: ConfigurationCommands,
      version: number,
      options: readonly (typeof OptionsLayerSchema.Type)[],
    ) =>
      commands.saveSectionDraft({
        actionInvocationId: crypto.randomUUID(),
        edit: {
          options,
          section: 'OPTIONS',
        },
        expectedDraftVersion: version,
        target,
      });
    const r1 = yield* run(writeDb, (commands) => save(commands, 0, []));
    const validateR1 = (commands: ConfigurationCommands) =>
      commands.validateRevision(
        {
          actionInvocationId: crypto.randomUUID(),
          expectedGeneration: 0,
          revisionId: r1.revisionId,
          target,
        },
        inputs,
      );
    expect((yield* run(writeDb, validateR1)).outcome).toBe('READY');
    const paused = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const saving = yield* Effect.forkScoped(
      run(writeDb, (commands) =>
        Effect.gen(function* holdNewDraft() {
          const next = Schema.decodeUnknownSync(OptionsLayerSchema)({
            ...target,
            options: { wordPrefixEnabled: false },
          });
          const r2 = yield* save(commands, 1, [next]);
          expect((yield* validateR1(commands)).outcome).toBe('READY');
          yield* Deferred.succeed(paused, true);
          yield* Deferred.await(release);
          return r2;
        }),
      ),
    );
    yield* Deferred.await(paused);
    const reset = yield* Effect.forkScoped(
      Effect.flip(
        run(resetDb, (commands) =>
          commands.activateConfiguration(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration: 0,
              operation: { kind: 'RESET' },
              target,
            },
            inputs,
          ),
        ),
      ),
    );
    yield* waitForBlock(admin, resetterPid, writerPid);
    yield* Deferred.succeed(release, true);
    const r2 = yield* Fiber.join(saving);
    expect(r2.revisionId).not.toBe(r1.revisionId);
    const rejection = yield* Fiber.join(reset);
    expect(Schema.is(StaleValidation)(rejection) ? rejection.reason : rejection).toBe(
      'Activation requires a validated draft head',
    );
    expect(
      yield* admin`select active_generation as generation, draft_version as draft
      from commerce_search.configuration_heads where tenant_id = ${tenantId}`,
    ).toEqual([{ draft: 2, generation: 0 }]);
    expect(
      yield* admin`select revision_id from commerce_search.configuration_activations where tenant_id = ${tenantId}`,
    ).toEqual([]);
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('returns configuration history and activation status only for the granted Storefronts', () =>
  Effect.gen(function* scopedHistory() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* databaseFor(client);
    const tenantId = crypto.randomUUID();
    const scope = makeScope(tenantId);
    yield* Effect.addFinalizer(() => clearConfigurationFixture(admin, tenantId));
    const everyRow: ListAccessPredicate = { groups: [] };
    const grantedShopA: ListAccessPredicate = {
      groups: [
        {
          clauses: [
            {
              conditions: [
                Schema.decodeUnknownSync(ListAccessConditionSchema)({
                  _tag: 'RecordKeyIn',
                  recordKeys: ['shop-a'],
                }),
              ],
            },
          ],
        },
      ],
    };
    const tenantTarget = Schema.decodeUnknownSync(ConfigurationTargetSchema)({ kind: 'TENANT' });
    const shopATarget = Schema.decodeUnknownSync(ConfigurationTargetSchema)({
      kind: 'STOREFRONT',
      storefrontAppId: 'shop-a',
    });
    const shopBTarget = Schema.decodeUnknownSync(ConfigurationTargetSchema)({
      kind: 'STOREFRONT',
      storefrontAppId: 'shop-b',
    });
    const tenantWide = tenantWideSession(db, client, scope);
    const save = (target: typeof tenantTarget, expectedDraftVersion: number) => {
      const invocation = crypto.randomUUID();
      return tenantWide((executor) =>
        makeConfigurationCommands(executor, scope, crypto.randomUUID()).pipe(
          Effect.flatMap((commands) =>
            commands.saveSectionDraft({
              actionInvocationId: invocation,
              edit: { options: [], section: 'OPTIONS' },
              expectedDraftVersion,
              target,
            }),
          ),
          Effect.map(({ revisionId }) => ({ invocation, revisionId, target })),
        ),
      );
    };
    const targets = [tenantTarget, shopATarget, shopBTarget];
    const saved = yield* Effect.forEach(targets, (target, index) => save(target, index), { concurrency: 1 });
    const [tenantSaved, shopASaved, shopBSaved] = saved;
    assert.isDefined(tenantSaved);
    assert.isDefined(shopASaved);
    assert.isDefined(shopBSaved);
    const configure = <A, E>(
      listAccess: ListAccessPredicate,
      use: (reads: ConfigurationReads) => Effect.Effect<A, E>,
    ) =>
      tenantWide((executor) =>
        makeConfigurationReads(executor, scope, undefined, listAccess).pipe(Effect.flatMap(use)),
      );
    const historyWith = (listAccess: ListAccessPredicate) =>
      configure(listAccess, (reads) => reads.readConfigurationRevisions({ limit: 10 }));
    const shopAItems = yield* historyWith(grantedShopA);
    expect(shopAItems.items).toHaveLength(1);
    expect(shopAItems.items[0]).toMatchObject({
      kind: 'REVISION',
      revision: { editedTarget: shopATarget, revisionId: shopASaved.revisionId },
    });
    const allItems = yield* historyWith(everyRow);
    expect(allItems.items).toHaveLength(3);
    expect(
      allItems.items
        .map((item) => (item.kind === 'REVISION' ? [item.revision.revisionId, item.revision.editedTarget] : undefined))
        .filter((entry) => entry !== undefined),
    ).toEqual(
      expect.arrayContaining([
        [shopBSaved.revisionId, shopBTarget],
        [shopASaved.revisionId, shopATarget],
        [tenantSaved.revisionId, tenantTarget],
      ]),
    );
    const statusOf = (listAccess: ListAccessPredicate, actionInvocationId: string) =>
      configure(listAccess, (reads) => reads.readActivationStatus({ actionInvocationId }));
    const foreignStatus = yield* statusOf(grantedShopA, shopBSaved.invocation);
    expect(foreignStatus).toEqual({ state: 'UNKNOWN' });
    expect(foreignStatus).toEqual(yield* statusOf(grantedShopA, crypto.randomUUID()));
    expect(yield* statusOf(grantedShopA, shopASaved.invocation)).toEqual({
      state: 'ACCEPTED',
      target: shopATarget,
    });
  }).pipe(Effect.provide(Reactivity.layer)),
);

const rejectGrant = (client: PgClient.PgClient, statements: readonly string[], reason: string) => {
  const verify = verifyCommerceSearchSchema.pipe(Effect.provideService(PgClient.PgClient, client));
  const rollback = 'rollback privilege proof';
  return Effect.gen(function* checkGrant() {
    const result = yield* Effect.flip(
      client.withTransaction(
        Effect.gen(function* temporaryGrant() {
          yield* Effect.forEach(statements, (statement) => client.unsafe(statement), { discard: true });
          expect(yield* Effect.flip(verify)).toMatchObject({ reason });
          return yield* Effect.fail(rollback);
        }),
      ),
    );
    expect(result).toBe(rollback);
    yield* verify;
  });
};

it.live('schema verifier rejects direct and inherited column-level grant options independently', () =>
  Effect.gen(function* rejectGrantOptions() {
    const { admin } = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const client = yield* connect(admin.connectionString);
    const verify = verifyCommerceSearchSchema.pipe(Effect.provideService(PgClient.PgClient, client));
    yield* verify;
    const role = `commerce_search_test_${crypto.randomUUID().replaceAll('-', '')}`;
    yield* rejectGrant(
      client,

      ['grant select on commerce_search.gateway_assertion_redemptions to ontos_runtime with grant option'],
      'Commerce Search runtime privileges mismatch on gateway_assertion_redemptions',
    );
    yield* rejectGrant(
      client,

      [
        `create role ${role}`,
        `grant select (tenant_id) on commerce_search.configuration_sections to ${role} with grant option`,
        `grant ${role} to ontos_runtime with inherit true`,
      ],
      'Commerce Search runtime privileges mismatch on configuration_sections',
    );
  }).pipe(Effect.provide(Reactivity.layer)),
);

it.live('schema verifier rejects inherited column INSERT and unrelated routine EXECUTE independently', () =>
  Effect.gen(function* rejectExtraGrants() {
    const { admin } = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const client = yield* connect(admin.connectionString);
    yield* verifyCommerceSearchSchema.pipe(Effect.provideService(PgClient.PgClient, client));
    const role = `commerce_search_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const { name, parameters } = runRoutines.nextSliceVersion;
    const signature = `commerce_search.${name}(${parameters.map(({ type }) => type).join(', ')})`;
    yield* rejectGrant(
      client,
      [
        `create role ${role}`,
        `grant insert (tenant_id) on commerce_search.discovery_slices to ${role}`,
        `grant ${role} to ontos_runtime with inherit true`,
      ],
      'Commerce Search runtime privileges mismatch on discovery_slices',
    );
    yield* rejectGrant(
      client,
      [`create role ${role}`, `grant execute on function ${signature} to ${role}`],
      `Commerce Search routine scope mismatch: ${signature}`,
    );
  }).pipe(Effect.provide(Reactivity.layer)),
);
