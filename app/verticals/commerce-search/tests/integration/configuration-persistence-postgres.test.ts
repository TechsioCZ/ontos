import {
  findPostgresFailure,
  loadDatabaseConnectionPair,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { PgClient } from '@effect/sql-pg';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ConfigurationTargetSchema } from '../../shared/configuration/policy.ts';
import { makeConfigurationRepository } from '../../src/configuration/persistence/configuration-persistence.ts';
import type {
  ConfigurationStorageCodecs,
  SaveDraftInput,
  WithCurrentAssessment,
} from '../../src/configuration/persistence/configuration-persistence.ts';
import { StaleDraft, StaleGeneration, StaleValidation } from '../../src/configuration/lifecycle/errors.ts';
import {
  promoteConfigurationLane,
  readConfigurationLaneInventory,
} from '../../src/configuration/lifecycle/lane-routines.ts';
import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';
import { runRoutines } from '../../src/projection/run/routines.sql.ts';
import { verifyCommerceSearchSchema } from '../../scripts/verify-db-schema.mts';

const principalId = 'b7aef147-023e-450e-889b-df0650604500';
const firstInvocation = '5584903d-2331-4832-9070-027242943585';
const ruleList = Schema.Array(Schema.String).check(
  Schema.isMaxLength(200),
  Schema.makeFilter((rules) => new Set(rules).size === rules.length),
);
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

const connect = (url: string) => PgClient.make({ maxConnections: 1, url: Redacted.make(url) });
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
        installOperationalScope(transaction, scope).pipe(Effect.flatMap((executor) => use(repository(executor)))),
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

it.live('promotes configuration lanes Tenant-wide across sellers and storefronts and refuses a seller session', () =>
  Effect.gen(function* configurationLanes() {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const admin = yield* connect(connections.admin.connectionString);
    const client = yield* connect(connections.runtime.connectionString);
    const db = yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, client));
    const tenantId = crypto.randomUUID();
    const sellers = [crypto.randomUUID(), crypto.randomUUID()] as const;
    const stamp = 'lane-proof';
    yield* Effect.addFinalizer(() =>
      Effect.all(
        [
          admin`update commerce_search.discovery_slices set serving_lane_id = null, state = 'PLANNED'
            where tenant_id = ${tenantId}`,
          admin`delete from commerce_search.slice_lanes where tenant_id = ${tenantId}`,
          admin`delete from commerce_search.discovery_slices where tenant_id = ${tenantId}`,
        ],
        { concurrency: 1, discard: true },
      ).pipe(Effect.orDie),
    );
    const seed = Effect.fn('CommerceSearch.seedConfigurationLane')(function* seedConfigurationLane(
      seller: string,
      storefront: string,
    ) {
      const slice = crypto.randomUUID();
      const lane = crypto.randomUUID();
      yield* admin`insert into commerce_search.discovery_slices
        (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel,
         subject_class, state, planned_from)
        values (${tenantId}, ${seller}, ${slice}, ${storefront}, 'sample-market', 'cs', 'B2C', 'GUEST', 'PLANNED',
         '{}'::jsonb)`;
      yield* admin`insert into commerce_search.slice_lanes
        (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings, analyzer_identity,
         catalog_basis, classification_basis, coverage_digest, coverage_set_id, policy_epoch, slice_basis_key,
         valid_from, valid_until)
        values (${tenantId}, ${slice}, ${lane}, ${stamp}, 'VERIFIED', '{}'::jsonb, ${stamp}, '{}'::jsonb, ${stamp},
         ${stamp}, ${crypto.randomUUID()}, ${stamp}, ${stamp}, '2026-01-01'::timestamptz, '2099-01-01'::timestamptz)`;
      return { lane, slice };
    });
    const first = yield* seed(sellers[0], 'store-one');
    const second = yield* seed(sellers[1], 'store-one');
    const other = yield* seed(sellers[0], 'store-two');
    const tenantWide = <A, E, R>(
      use: (executor: Parameters<typeof promoteConfigurationLane>[0]) => Effect.Effect<A, E, R>,
    ) =>
      db.transaction((transaction) =>
        installOperationalScope(transaction, makeScope(tenantId)).pipe(Effect.flatMap(use)),
      );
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
    expect(new Set(inventory.map(({ slice_id: slice }) => slice))).toEqual(
      new Set([first.slice, second.slice, other.slice]),
    );
    yield* Effect.forEach(
      [first, second],
      ({ lane }) =>
        tenantWide((executor) => promoteConfigurationLane(executor, { attributeRoleBindings: {}, laneId: lane })).pipe(
          Effect.map((rows) => expect(rows).toEqual([{ applied: true }])),
        ),
      { discard: true },
    );
    const promoted = {
      lanes: { [first.lane]: 'SERVING', [other.lane]: 'VERIFIED', [second.lane]: 'SERVING' },
      slices: {
        [first.slice]: { lane: first.lane, state: 'ACTIVE' },
        [other.slice]: { lane: null, state: 'PLANNED' },
        [second.slice]: { lane: second.lane, state: 'ACTIVE' },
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
