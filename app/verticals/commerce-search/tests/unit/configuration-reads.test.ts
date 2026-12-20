import {
  defineDatabaseIdentityEnrollment,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Order, Predicate, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { ConfigurationTargetSchema, optionsLayerKey } from '../../shared/configuration/policy.ts';
import type { ConfigurationTarget } from '../../shared/configuration/policy.ts';
import {
  capabilitiesRevisionOf,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import { ConfigurationPersistenceUnavailable } from '../../src/configuration/lifecycle/errors.ts';
import { fingerprintConfigurationSection } from '../../src/configuration/lifecycle/fingerprint.ts';
import {
  CapabilitiesViewRequestSchema,
  ConfigurationReadInvalid,
  ConfigurationViewRequestSchema,
  makeConfigurationReads,
} from '../../src/configuration/lifecycle/reads.ts';
import type { CapabilitiesView, ConfigurationRevisionsPage } from '../../shared/configuration-contracts.ts';
import type { ConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import {
  PROJECTION_RECONCILIATION_INTERVAL_MS,
  makeProjectionStatusReads,
} from '../../src/configuration/lifecycle/status.ts';
import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';

const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);

const tenantId = 'c38052e3-8ef9-47a6-9070-e9c381afa812';
const principalId = 'b7aef147-023e-450e-889b-df0650604500';
const sellerId = 'd1a2b3c4-0000-4000-8000-000000000001';
const runtimeRole = 'ontos_runtime';
const summer = 'summer-outlet';
const languageTag = 'cs-CZ';
const activeRevision = '627aa9e8-44e1-4f82-a31e-295abaf1801d';
const activeActivation = 'a1000000-0000-4000-8000-000000000001';
const validationOne = 'b1000000-0000-4000-8000-000000000001';
const tenantTarget = { kind: 'TENANT' } as const;
const summerTarget = { kind: 'STOREFRONT', storefrontAppId: summer } as const;
const recorded = '2026-12-04T10:00:00.000Z';
const fingerprint = 'f'.repeat(64);
const relations = defineRelations({});
const compositionRevision = 'search-reads-composition';
const schemaName = 'commerce_search';
const projectionTables = [
  'discovery_group_units',
  'discovery_slices',
  'projection_runners',
  'slice_lanes',
  'slice_run_pages',
  'slice_runs',
];

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}
type Respond = (statement: Statement) => readonly object[];

const principal = (legalEntityId?: string) => {
  const context = {
    authBindingId: '5584903d-2331-4832-9070-027242943585',
    authContextRef: 'search-reads-test',
    authMethod: 'session',
    principalId,
    tenantId,
  };
  return trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
        legalEntityId === undefined ? context : { ...context, legalEntityId },
      ),
      correlationId: 'search-reads-test',
    },
    'a'.repeat(64),
  );
};

const everyRowAccess: ListAccessPredicate = { groups: [] };

/** The real scoped executor and SQL renderer over scripted rows; every statement is recorded. */
const harness = Effect.fn('CommerceSearch.configurationReadsHarness')(function* harness(
  respond: Respond,
  legalEntityId?: string,
) {
  const statements: Statement[] = [];
  const connection = testSqlConnection((sql, params) => {
    statements.push({ params, sql });
    if (sql === 'select current_user::text as role') {
      return Effect.succeed([{ role: runtimeRole }]);
    }
    if (sql.includes("set_config('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: legalEntityId ?? '', role: runtimeRole, tenant_id: tenantId }]);
    }
    return Effect.succeed(sql.includes(`"${schemaName}"`) ? respond({ params, sql }) : []);
  });
  const context = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  );
  const db = yield* makeWithDefaults({ relations }).pipe(Effect.provide(context));
  const scope = principal(legalEntityId);
  const run = <A, E, R>(
    use: (executor: ScopedTransactionExecutor, scope: OperationalScope) => Effect.Effect<A, E, R>,
  ) =>
    db.transaction((transaction) =>
      installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
        Effect.flatMap((executor) => use(executor, scope)),
      ),
    );
  const configuration = <A, E, R>(
    use: (reads: ConfigurationReads) => Effect.Effect<A, E, R>,
    listAccess: ListAccessPredicate = everyRowAccess,
  ) =>
    run((executor, operational) =>
      makeConfigurationReads(executor, operational, compositionRevision, listAccess).pipe(Effect.flatMap(use)),
    );
  const projection = run((executor, operational) =>
    makeProjectionStatusReads(executor, operational, compositionRevision).pipe(
      Effect.flatMap(({ readProjectionStatus }) => readProjectionStatus()),
    ),
  );
  return { configuration, projection, statements };
});

/** Every `"schema"."table"` a statement names, by schema. */
const namedTables = (statements: readonly Statement[]) =>
  statements.flatMap(({ sql }) =>
    [...sql.matchAll(/"(?<owner>[a-z_]+)"\."(?<name>[a-z_]+)"/gu)].map(({ groups }) => ({
      name: groups?.['name'] ?? '',
      owner: groups?.['owner'] ?? '',
    })),
  );
const ownerTables = (statements: readonly Statement[]) =>
  [...new Set(namedTables(statements).flatMap(({ name, owner }) => (owner === schemaName ? [name] : [])))].toSorted();
const touchesOwner = (statements: readonly Statement[]) =>
  statements.some(({ sql }) => sql.includes(`"${schemaName}"`));
const table = (name: string) => `"${schemaName}"."${name}"`;

const headRow = (
  activationId: string | null,
  activeGeneration: number,
  draftVersion: number,
  revisionId: string | null,
  sliceActive = false,
) => ({
  activationId,
  activeGeneration,
  draftVersion,
  initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  revisionId,
  sliceActive,
});
const activationRow = (fields: {
  readonly actionInvocationId: string;
  readonly activationId: string;
  readonly generation: number;
  readonly revisionId: string;
  readonly target: object;
}) => ({
  actionInvocationId: fields.actionInvocationId,
  activationId: fields.activationId,
  basisFingerprint: fingerprint,
  generation: fields.generation,
  operation: 'ACTIVATE',
  previousActivationId: null,
  previousGeneration: null,
  principalId,
  recordedAt: recorded,
  revisionId: fields.revisionId,
  sourceActivationId: null,
  sourceGeneration: null,
  target: fields.target,
  tenantId,
  validationId: validationOne,
  validationOutcome: 'READY',
});

const emptySection = { layers: [], schemaVersion: 1 } as const;
const tenantLayer = { kind: 'TENANT', options: { autocompleteEnabled: false, autocompleteLimits: { categories: 0 } } };
const summerLayer = { kind: 'STOREFRONT', options: { wordPrefixEnabled: false }, storefrontAppId: summer };
const winterLayer = { kind: 'STOREFRONT', options: { synonymsEnabled: false }, storefrontAppId: 'winter-outlet' };
const optionsBody = { layers: [tenantLayer, summerLayer, winterLayer], schemaVersion: 1 };

/** One activated revision whose stored sections and fingerprints are those of `options`. */
const activeConfiguration = Effect.fn('CommerceSearch.activeConfigurationRows')(function* activeConfiguration(
  options: typeof optionsBody | typeof emptySection,
  businessDefaultsVersion = BUSINESS_DEFAULTS_VERSION,
) {
  const [lexiconFingerprint, merchandisingFingerprint, optionsFingerprint] = yield* Effect.forEach(
    [emptySection, emptySection, options],
    fingerprintConfigurationSection,
  );
  const revision = {
    actionInvocationId: '00000000-0000-4000-8000-0000000000aa',
    basedOnRevisionId: null,
    businessDefaultsVersion,
    editedSection: 'OPTIONS',
    editedTarget: tenantTarget,
    fingerprint,
    lexiconFingerprint,
    lexiconKind: 'LEXICON',
    merchandisingFingerprint,
    merchandisingKind: 'MERCHANDISING',
    optionsFingerprint,
    optionsKind: 'OPTIONS',
    principalId,
    recordedAt: recorded,
    revisionId: activeRevision,
    revisionNumber: 4,
    tenantId,
  };
  const respond: Respond = ({ sql }) => {
    if (sql.includes(table('configuration_heads'))) {
      return [headRow(activeActivation, 2, 5, activeRevision)];
    }
    if (sql.includes(table('configuration_revisions'))) {
      return [revision];
    }
    if (sql.includes(table('configuration_sections'))) {
      return [
        { body: emptySection, kind: 'LEXICON' },
        { body: emptySection, kind: 'MERCHANDISING' },
        { body: options, kind: 'OPTIONS' },
      ];
    }
    return [];
  };
  return respond;
});

const defaultsOnly: Respond = ({ sql }) =>
  sql.includes(table('configuration_heads')) ? [headRow(null, 0, 0, null)] : [];

const storefrontSorts = ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'];
/** A not-installed capability stays supported and configured, and is not usable now. */
const expectSupportedButNotUsable = (view: CapabilitiesView) => {
  const contentPublication = 'content.publication';
  expect(view.supported.fullSearch.content).toEqual([false, true]);
  expect(view.supported.sorts).toContain('PRICE_ASC');
  expect(view.configured.fullSearch.content).toBe(true);
  expect(view.configured.allowedSorts).toEqual(storefrontSorts);
  expect(view.installed[contentPublication]).toEqual({ kind: 'not_installed' });
  expect(view.usableNow.capabilities[contentPublication]).toBe(false);
  expect(view.usableNow.capabilities['morphology.cs']).toBe(false);
};

const expectedLeaves = [
  'allowedSorts',
  'autocompleteEnabled',
  'defaultSort',
  'groupOrder',
  'membershipMode',
  'morphologyEnabled',
  'priceAvailabilityPolicy',
  'semanticEnabled',
  'synonymsEnabled',
  'tierOrder',
  'typoEnabled',
  'variantPolicy',
  'wordPrefixEnabled',
  ...['categories', 'content', 'products'].flatMap((key) => [`autocompleteLimits.${key}`, `fullSearch.${key}`]),
  ...['A', 'B', 'C', 'D'].map((key) => `classWeights.${key}`),
  ...['long', 'medium'].map((key) => `typoBudgets.${key}`),
  ...['CATEGORY', 'BRAND', 'VARIANT_AXES', 'PRICE', 'AVAILABILITY'].flatMap((key) =>
    ['enabled', 'order'].map((leaf) => `facetSelections.${key}.${leaf}`),
  ),
  ...[
    'PRODUCT_TITLE',
    'BRAND_NAME',
    'VARIANT_AXIS_VALUE',
    'CATEGORY_TITLE',
    'PRODUCT_DESCRIPTION',
    'CATEGORY_DESCRIPTION',
    'CONTENT_TITLE',
    'CONTENT_TEXT',
  ].flatMap((key) => ['enabled', 'typo', 'weightClass'].map((leaf) => `fields.${key}.${leaf}`)),
].toSorted();
const defaultsOrigin = { kind: 'ONTOS_DEFAULTS', version: 'ontos-commerce-search-defaults-v1' };
const dataStatements = (statements: readonly Statement[]) =>
  statements.filter(({ sql }) => sql.includes(`"${schemaName}"`));
const capabilityRequest = { languageTag, marketId: 'cz-retail', target: summerTarget };

interface CapabilitySliceFixture {
  readonly languageTag: string;
  readonly marketId: string;
  readonly seller: string;
  readonly state: string;
}
const capabilityCut =
  (fixture: CapabilitySliceFixture | undefined): Respond =>
  ({ params, sql }) => {
    expect(sql).toContain('exists (');
    const expected = {
      channel: 'B2C',
      language_tag: fixture?.languageTag,
      market_id: fixture?.marketId,
      selling_legal_entity_id: fixture?.seller,
      state: fixture?.state,
      storefront_app_id: summer,
      subject_class: 'GUEST',
      tenant_id: tenantId,
    };
    const bindings = new Map(
      [...sql.matchAll(/"discovery_slices"\."(?<column>[a-z_]+)" = \$(?<number>\d+)/gu)].map(([, column, number]) => [
        column,
        params[Number(number) - 1],
      ]),
    );
    expect(new Set(bindings.keys())).toEqual(new Set(Object.keys(expected)));
    const sliceActive =
      fixture !== undefined && Object.entries(expected).every(([column, value]) => bindings.get(column) === value);
    return [headRow(null, 0, 0, null, sliceActive)];
  };

const invocation = (index: number) => `c0000000-0000-4000-8000-00000000000${index}`;
const activationCutOf = (target: ConfigurationTarget) => ({
  activation: {
    activationId: activeActivation,
    generation: 2,
    revisionId: activeRevision,
    target,
  },
  activeGeneration: 2,
  revision: null,
  validation: null,
});

describe('configuration reads', () => {
  it.effect('reports the origin of every leaf, including explicit Tenant false and zero', () =>
    Effect.gen(function* provenancePerLeaf() {
      const { configuration, statements } = yield* harness(yield* activeConfiguration(optionsBody));
      const view = yield* configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget }));
      const tenantOrigin = { kind: 'TENANT', layerKey: optionsLayerKey(tenantTarget), revisionId: activeRevision };
      const defaults = defaultsOrigin;
      expect(Object.keys(view.provenance).toSorted()).toEqual(expectedLeaves);
      expect(view).toMatchObject({
        activationId: activeActivation,
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: 5,
        generation: 2,
        options: { autocompleteEnabled: false, synonymsEnabled: true, wordPrefixEnabled: false },
        revisionId: activeRevision,
        scope: { languageTag, storefrontAppId: summer, tenantId },
      });
      expect(view.options.autocompleteLimits).toEqual({ categories: 0, content: 2, products: 5 });
      expect(view.provenance['autocompleteEnabled']).toEqual(tenantOrigin);
      expect(view.provenance['autocompleteLimits.categories']).toEqual(tenantOrigin);
      expect(view.provenance['autocompleteLimits.products']).toEqual(defaults);
      expect(view.provenance['wordPrefixEnabled']).toEqual({
        kind: 'STOREFRONT',
        layerKey: optionsLayerKey(summerTarget),
        revisionId: activeRevision,
      });
      expect(view.provenance['synonymsEnabled']).toEqual(defaults);
      expect(view.provenance['fields.PRODUCT_TITLE.weightClass']).toEqual(defaults);
      expect(ownerTables(statements)).toEqual([
        'configuration_activations',
        'configuration_heads',
        'configuration_revisions',
        'configuration_sections',
      ]);
    }),
  );

  it.effect('reports defaults-only provenance at generation zero and refuses an unaddressed scope', () =>
    Effect.gen(function* defaultsView() {
      const { configuration, statements } = yield* harness(defaultsOnly);
      const view = yield* configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget }));
      expect(view).toMatchObject({
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: 0,
        generation: 0,
      });
      expect(view.provenance).toEqual(Object.fromEntries(expectedLeaves.map((leaf) => [leaf, defaultsOrigin])));
      const before = statements.length;
      const decode = Schema.decodeUnknownEffect(ConfigurationViewRequestSchema, { onExcessProperty: 'error' });
      const failures = yield* Effect.forEach(
        [{ target: tenantTarget }, { languageTag, target: tenantTarget }, { target: summerTarget }],
        (raw) =>
          Effect.flip(
            decode(raw).pipe(
              Effect.flatMap((request) => configuration((reads) => reads.readConfigurationView(request))),
            ),
          ),
      );
      expect(failures.every(Schema.isSchemaError)).toBe(true);
      expect(touchesOwner(statements.slice(before))).toBe(false);
    }),
  );

  it.effect('refuses a well-formed but unsupported defaults pin', () =>
    Effect.gen(function* unsupportedPin() {
      const { configuration } = yield* harness(
        yield* activeConfiguration(optionsBody, 'ontos-commerce-search-defaults-v99'),
      );
      const failure = yield* Effect.flip(
        configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget })),
      );
      expect(Schema.is(ConfigurationPersistenceUnavailable)(failure)).toBe(true);
      expect(failure).toHaveProperty('cause', 'Unsupported pinned business defaults version');
    }),
  );

  it.effect('pins both effective reads to the activation captured with the head', () =>
    Effect.gen(function* capturedHead() {
      const original = yield* activeConfiguration(optionsBody);
      yield* Effect.forEach([undefined, sellerId], (seller) =>
        Effect.gen(function* promoteAfterCapture() {
          let readsOfHead = 0;
          const { configuration, statements } = yield* harness((statement) => {
            if (statement.sql.includes(table('configuration_heads'))) {
              readsOfHead += 1;
              expect(statement.sql).toContain(`left join ${table('configuration_activations')}`);
              expect(statement.sql).toContain(
                `${table('configuration_activations')}."generation" = ${table('configuration_heads')}."active_generation"`,
              );
              return readsOfHead === 1 ? original(statement) : [headRow(invocation(1), 3, 6, invocation(2))];
            }
            if (statement.sql.includes(table('configuration_revisions'))) {
              expect(statement.params).toContain(activeRevision);
            }
            expect(statement.params).not.toContain(invocation(2));
            return original(statement);
          }, seller);
          const view = yield* seller === undefined
            ? configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget }))
            : configuration((reads) => reads.readCapabilitiesView(capabilityRequest)).pipe(
                Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)),
              );
          expect(view).toMatchObject({ activationId: activeActivation, generation: 2, revisionId: activeRevision });
          if ('draftVersion' in view) {
            expect(view.draftVersion).toBe(5);
          }
          expect(
            dataStatements(statements).filter(({ sql }) => sql.includes(table('configuration_activations'))),
          ).toHaveLength(1);
          expect(readsOfHead).toBe(1);
        }),
      );
    }),
  );

  it.effect('fails closed for a dangling active generation', () =>
    Effect.gen(function* danglingGeneration() {
      const { configuration, statements } = yield* harness(() => [headRow(null, 2, 5, null)]);
      const failure = yield* Effect.flip(
        configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget })),
      );
      expect(Schema.is(ConfigurationPersistenceUnavailable)(failure)).toBe(true);
      expect(dataStatements(statements)).toHaveLength(1);
    }),
  );

  it.effect('derives activation status from the immutable row of each invocation', () =>
    Effect.gen(function* activationStatus() {
      const activations = [
        activationRow({
          actionInvocationId: invocation(1),
          activationId: activeActivation,
          generation: 2,
          revisionId: activeRevision,
          target: tenantTarget,
        }),
        activationRow({
          actionInvocationId: invocation(2),
          activationId: 'a1000000-0000-4000-8000-000000000002',
          generation: 1,
          revisionId: activeRevision,
          target: summerTarget,
        }),
      ];
      const validations = [
        { invocationId: invocation(3), outcome: 'READY', revisionId: activeRevision, target: summerTarget },
        { invocationId: invocation(4), outcome: 'BLOCKED', revisionId: activeRevision, target: tenantTarget },
      ];
      const respond: Respond = ({ params, sql }) => {
        expect(sql).toContain(table('configuration_activations'));
        expect(sql).toContain(table('configuration_validations'));
        expect(sql).toContain(table('configuration_revisions'));
        const activation = activations.find(({ actionInvocationId }) => params.includes(actionInvocationId));
        return [
          {
            activation:
              activation === undefined
                ? null
                : {
                    activationId: activation.activationId,
                    generation: activation.generation,
                    revisionId: activation.revisionId,
                    target: activation.target,
                  },
            activeGeneration: 2,
            revision: params.includes(invocation(5)) ? { target: summerTarget } : null,
            validation: validations.find(({ invocationId }) => params.includes(invocationId)) ?? null,
          },
        ];
      };
      const { configuration, statements } = yield* harness(respond);
      const statuses = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (index) =>
        configuration((reads) => reads.readActivationStatus({ actionInvocationId: invocation(index) })),
      );
      expect(statuses).toEqual([
        {
          activationId: activeActivation,
          generation: 2,
          revisionId: activeRevision,
          state: 'EFFECTIVE',
          target: tenantTarget,
        },
        { state: 'ACCEPTED', target: summerTarget },
        { revisionId: activeRevision, state: 'PREPARED', target: summerTarget },
        { code: 'NOT_READY', state: 'REJECTED', target: tenantTarget },
        { state: 'ACCEPTED', target: summerTarget },
        { state: 'UNKNOWN' },
      ]);
      expect(statements.every(({ sql }) => !sql.startsWith('insert') && !sql.startsWith('update'))).toBe(true);
    }),
  );

  it.effect('answers a foreign activation status exactly as a missing invocation, from one statement', () =>
    Effect.gen(function* foreignActivationStatus() {
      const shopA = 'shop-a';
      const shopB = 'shop-b';
      const grantedShopA: ListAccessPredicate = {
        groups: [
          {
            clauses: [
              {
                conditions: [
                  Schema.decodeUnknownSync(ListAccessConditionSchema)({
                    _tag: 'RecordKeyIn',
                    recordKeys: [shopA],
                  }),
                ],
              },
            ],
          },
        ],
      };
      const missing = { activation: null, activeGeneration: null, revision: null, validation: null };
      const statusOf = (respond: Respond) =>
        Effect.gen(function* readOne() {
          const { configuration, statements } = yield* harness(respond);
          const before = dataStatements(statements).length;
          const status = yield* configuration(
            (reads) => reads.readActivationStatus({ actionInvocationId: invocation(1) }),
            grantedShopA,
          );
          return { ran: dataStatements(statements).length - before, status };
        });
      const missingAnswer = yield* statusOf(() => [missing]);
      expect(missingAnswer).toEqual({ ran: 1, status: { state: 'UNKNOWN' } });
      const foreignAnswers = yield* Effect.forEach(
        [{ kind: 'STOREFRONT', storefrontAppId: shopB } as const, tenantTarget],
        (target) => statusOf(() => [activationCutOf(Schema.decodeUnknownSync(ConfigurationTargetSchema)(target))]),
        { concurrency: 1 },
      );
      expect(foreignAnswers).toEqual([missingAnswer, missingAnswer]);
    }),
  );

  it.effect('refuses capabilities requests with a missing or malformed market before any statement', () =>
    Effect.gen(function* invalidCapabilityMarket() {
      const { configuration, statements } = yield* harness(defaultsOnly, sellerId);
      const decode = Schema.decodeUnknownEffect(CapabilitiesViewRequestSchema, { onExcessProperty: 'error' });
      const read = (request: typeof CapabilitiesViewRequestSchema.Encoded) =>
        configuration((reads) => reads.readCapabilitiesView(request)).pipe(
          Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates)),
        );
      const malformed = { ...capabilityRequest, marketId: '' };
      const failures = yield* Effect.forEach([{ languageTag, target: summerTarget }, malformed], (raw) =>
        Effect.flip(decode(raw).pipe(Effect.flatMap(read))),
      );
      expect(failures.every(Schema.isSchemaError)).toBe(true);
      expect(Schema.is(ConfigurationReadInvalid)(yield* Effect.flip(read(malformed)))).toBe(true);
      expect(touchesOwner(statements)).toBe(false);
    }),
  );

  it.effect('reports supported values, configured values and current usability separately', () =>
    Effect.gen(function* capabilities() {
      const catalogInstalled: CommerceSearchCapabilityStates = {
        ...commerceSearchCapabilityStates,
        'catalog.search-source': { adapterRevision: 'catalog-source-v1', kind: 'installed' },
        'content.publication': { kind: 'not_installed' },
      };
      const catalogUninstalled: CommerceSearchCapabilityStates = {
        ...commerceSearchCapabilityStates,
        'catalog.search-source': { kind: 'not_installed' },
        'content.publication': { kind: 'not_installed' },
      };
      const marketId = 'cz-retail';
      const request = { languageTag, marketId, target: summerTarget };
      const read = (configuration: ConfigurationReads, states: CommerceSearchCapabilityStates) =>
        configuration.readCapabilitiesView(request).pipe(Effect.provide(commerceSearchCapabilitiesLayer(states)));
      const missingSeller = yield* harness(defaultsOnly);
      const failure = yield* Effect.flip(missingSeller.configuration((reads) => read(reads, catalogInstalled)));
      expect(Schema.is(ConfigurationPersistenceUnavailable)(failure)).toBe(true);
      expect(touchesOwner(missingSeller.statements)).toBe(false);
      const matching = { languageTag, marketId, seller: sellerId, state: 'ACTIVE' };
      const fixtures = [
        undefined,
        ...['PLANNED', 'BUILDING', 'RETIRED'].map((state) => ({ ...matching, state })),
        { ...matching, seller: principalId },
        { ...matching, marketId: 'other-market' },
        { ...matching, languageTag: 'en-US' },
        matching,
      ];
      const readFixture = Effect.fnUntraced(function* readFixture(fixture: CapabilitySliceFixture | undefined) {
        const { configuration } = yield* harness(capabilityCut(fixture), sellerId);
        return yield* configuration((reads) => read(reads, catalogInstalled));
      });
      const views = yield* Effect.forEach(fixtures, readFixture, { concurrency: 1 });
      const ready = views.at(-1);
      expect(ready?.usableNow.sorts).toEqual(storefrontSorts);
      expect(ready?.usableNow.capabilities['catalog.search-source']).toBe(true);
      expect(ready?.usableNow.capabilities['content.publication']).toBe(false);
      expect(ready?.capabilitiesRevision).toBe(capabilitiesRevisionOf(catalogInstalled));
      const uninstalled = yield* harness(capabilityCut(matching), sellerId);
      const unready = yield* uninstalled.configuration((reads) => read(reads, catalogUninstalled));
      expect(unready.configured.allowedSorts).toEqual(storefrontSorts);
      expect(unready.installed['catalog.search-source'].kind).toBe('not_installed');
      expect(unready.usableNow.capabilities['catalog.search-source']).toBe(false);
      expect(unready.usableNow.sorts).toEqual([]);
      yield* Effect.forEach(views.slice(0, -1), (view) =>
        Effect.sync(() => {
          expectSupportedButNotUsable(view);
          expect(view.installed['catalog.search-source'].kind).toBe('installed');
          expect(view.usableNow.capabilities['catalog.search-source']).toBe(false);
          expect(view.usableNow.sorts).toEqual([]);
        }),
      );
    }),
  );
});

const revisionHistoryRow = (revisionId: string, revisionNumber: number, at: string, basedOn: string | null) => ({
  actionInvocationId: `e000000${revisionNumber}-0000-4000-8000-000000000000`,
  basedOnRevisionId: basedOn,
  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  editedSection: 'OPTIONS',
  editedTarget: tenantTarget,
  fingerprint,
  principalId,
  recordedAt: at,
  revisionId,
  revisionNumber,
});
const revisionOne = 'd0000000-0000-4000-8000-000000000001';
const revisionTwo = 'd0000000-0000-4000-8000-000000000002';
const revisionThree = 'd0000000-0000-4000-8000-000000000003';
const revisionFour = 'd0000000-0000-4000-8000-000000000004';
const latest = '2026-12-04T10:00:01.000000Z';
const blockedProblems = ['PROFILE_GENERATION_REQUIRED', 'CAPABILITY_NOT_INSTALLED'];
const activationHistoryRow = {
  actionInvocationId: 'e1000000-0000-4000-8000-000000000000',
  activationId: activeActivation,
  basisFingerprint: fingerprint,
  generation: 1,
  operation: 'ACTIVATE',
  previousActivationId: null,
  principalId,
  recordedAt: latest,
  revisionId: revisionThree,
  sourceActivationId: null,
  target: tenantTarget,
  validationId: validationOne,
};
const validationHistoryRow = {
  actionInvocationId: 'e2000000-0000-4000-8000-000000000000',
  basisFingerprint: fingerprint,
  observedGeneration: 0,
  outcome: 'BLOCKED',
  principalId,
  problems: blockedProblems,
  recordedAt: latest,
  revisionFingerprint: fingerprint,
  revisionId: revisionThree,
  validationId: validationOne,
  warnings: [],
};
const HistoryTableSchema = Schema.Literals([
  'configuration_activations',
  'configuration_revisions',
  'configuration_validations',
]);
const historyEntries = [
  { id: activeActivation, row: activationHistoryRow, table: 'configuration_activations' },
  { id: validationOne, row: validationHistoryRow, table: 'configuration_validations' },
  {
    id: revisionThree,
    row: revisionHistoryRow(revisionThree, 3, '2026-12-04T10:00:00.900000Z', revisionTwo),
    table: 'configuration_revisions',
  },
  {
    id: revisionFour,
    row: revisionHistoryRow(revisionFour, 4, '2026-12-04T10:00:00.300200Z', revisionThree),
    table: 'configuration_revisions',
  },
  // Same millisecond, different microseconds.
  {
    id: revisionTwo,
    row: revisionHistoryRow(revisionTwo, 2, '2026-12-04T10:00:00.300200Z', revisionOne),
    table: 'configuration_revisions',
  },
  {
    id: revisionOne,
    row: revisionHistoryRow(revisionOne, 1, '2026-12-04T10:00:00.300100Z', null),
    table: 'configuration_revisions',
  },
];
type HistoryEntry = (typeof historyEntries)[number];
const instantOf = ({ row }: HistoryEntry) => row.recordedAt;

/**
 * Emulates the keyset predicate of each history statement over the scripted rows: the cursor instant is
 * compared as text, which orders like the instant at microsecond precision.
 */
const historyCut =
  (entries: readonly HistoryEntry[], expectedLimit: number): Respond =>
  ({ params, sql }) => {
    const branches = [
      ...sql.matchAll(/from "commerce_search"\."(?<name>[a-z_]+)"(?<query>[\s\S]*?) limit \$(?<limit>\d+)/gu),
    ];
    expect(branches).toHaveLength(3);
    const readBranch = (name: typeof HistoryTableSchema.Type, idColumn: string) => {
      const { groups } = branches.find((branch) => branch.groups?.['name'] === name) ?? {};
      const query = groups?.['query'] ?? '';
      expect(query).toContain(`order by ${table(name)}."recorded_at" desc, ${table(name)}."${idColumn}" desc`);
      const indices = [...query.matchAll(/\$(?<index>\d+)/gu)].map(([, index]) => Number(index) - 1);
      const [boundTenant, instant, cursorId] = indices.map((index) => params[index]);
      expect(boundTenant).toBe(tenantId);
      const after = (entry: HistoryEntry) => {
        if (!Predicate.isString(instant)) {
          return true;
        }
        if (query.includes(') < (')) {
          return instantOf(entry) < instant || (instantOf(entry) === instant && entry.id < String(cursorId));
        }
        return query.includes(' <= ') ? instantOf(entry) <= instant : instantOf(entry) < instant;
      };
      const lookahead = params[Number(groups?.['limit']) - 1];
      expect(lookahead).toBe(expectedLimit + 1);
      return entries
        .filter((entry) => entry.table === name && after(entry))
        .toSorted((left, right) => Order.String(instantOf(right), instantOf(left)) || Order.String(right.id, left.id))
        .slice(0, Number(lookahead))
        .map(({ row }) => row);
    };
    return [
      {
        activations: readBranch('configuration_activations', 'activation_id'),
        revisions: readBranch('configuration_revisions', 'revision_id'),
        validations: readBranch('configuration_validations', 'validation_id'),
      },
    ];
  };

type HistoryItem = ConfigurationRevisionsPage['items'][number];
const itemId = (item: HistoryItem): string => {
  if (item.kind === 'ACTIVATION') {
    return item.activation.activationId;
  }
  return item.kind === 'VALIDATION' ? item.validation.validationId : item.revision.revisionId;
};
const itemIds = (page: ConfigurationRevisionsPage) => page.items.map(itemId);

describe('configuration history', () => {
  it.effect('pages one keyset timeline at microsecond precision and returns recorded verdicts', () =>
    Effect.gen(function* historyPages() {
      let expectedLimit = 2;
      const { configuration, statements } = yield* harness((statement) =>
        historyCut(historyEntries, expectedLimit)(statement),
      );
      const read = (request: { readonly cursor?: string; readonly limit: number }) =>
        configuration((reads) => reads.readConfigurationRevisions(request));
      const first = yield* read({ limit: 2 });
      const second = yield* read({ cursor: yield* Effect.fromNullishOr(first.next), limit: 2 });
      const third = yield* read({ cursor: yield* Effect.fromNullishOr(second.next), limit: 2 });
      expect([first, second, third].map(itemIds)).toEqual([
        [activeActivation, validationOne],
        [revisionThree, revisionFour],
        [revisionTwo, revisionOne],
      ]);
      expect(third.next).toBeUndefined();
      const [, afterValidation, afterRevision] = dataStatements(statements);
      expect(afterValidation?.sql).toContain(`${table('configuration_activations')}."recorded_at" < $`);
      expect(afterValidation?.sql).toContain(`${table('configuration_revisions')}."recorded_at" <= $`);
      expect(afterValidation?.params.filter((param) => param === latest)).toHaveLength(3);
      expect(afterValidation?.params).toContain(validationOne);
      expect(afterRevision?.params.filter((param) => param === '2026-12-04T10:00:00.300200Z')).toHaveLength(3);
      expect(afterRevision?.params).toContain(revisionFour);
      expect(afterRevision?.sql).toContain('to_char(');
      expectedLimit = 6;
      const whole = yield* read({ limit: 6 });
      expect(whole.next).toBeUndefined();
      expect(itemIds(whole)).toEqual([
        activeActivation,
        validationOne,
        revisionThree,
        revisionFour,
        revisionTwo,
        revisionOne,
      ]);
      expect(whole.items[1]).toEqual({
        kind: 'VALIDATION',
        validation: {
          actionInvocationId: 'e2000000-0000-4000-8000-000000000000',
          assessment: { outcome: 'BLOCKED', problems: blockedProblems, warnings: [] },
          basisFingerprint: fingerprint,
          observedGeneration: 0,
          principalId,
          recordedAt: DateTime.makeUnsafe(latest),
          revisionFingerprint: fingerprint,
          revisionId: revisionThree,
          validationId: validationOne,
        },
      });
      expect(whole.items.at(-1)).toMatchObject({ kind: 'REVISION', revision: { revisionNumber: 1 } });
      expect(whole.items.at(-1)).not.toHaveProperty('revision.basedOnRevisionId');
      expect(whole.items[0]).not.toHaveProperty('activation.previousActivationId');
      expect(ownerTables(statements)).toEqual(HistoryTableSchema.literals);
      expect(statements.every(({ sql }) => !/^(?:insert|update|delete)/u.test(sql))).toBe(true);
      expect(statements.some(({ sql }) => sql.includes('configuration_lane_inventory'))).toBe(false);
    }),
  );

  it.effect('never combines an older history cut with a newly committed validation', () =>
    Effect.gen(function* historyCutTransition() {
      let calls = 0;
      const { configuration, statements } = yield* harness((statement) => {
        calls += 1;
        const visible =
          calls === 1
            ? historyEntries.filter(({ id }) => id !== activeActivation && id !== validationOne)
            : historyEntries;
        return historyCut(visible, 10)(statement);
      });
      const read = configuration((reads) => reads.readConfigurationRevisions({ limit: 10 }));
      const before = yield* read;
      expect(before.next).toBeUndefined();
      expect(itemIds(before)).toEqual([revisionThree, revisionFour, revisionTwo, revisionOne]);
      expect(dataStatements(statements)).toHaveLength(1);
      const after = yield* read;
      expect(itemIds(after).slice(0, 2)).toEqual([activeActivation, validationOne]);
      expect(dataStatements(statements)).toHaveLength(2);
    }),
  );

  it.effect('refuses a malformed cursor or limit before any statement', () =>
    Effect.gen(function* malformedCursor() {
      const { configuration, statements } = yield* harness(historyCut(historyEntries, 2));
      const encode = Schema.encodeSync(Schema.StringFromBase64Url);
      const position = (instantKey: string) =>
        encode(
          Schema.encodeSync(Schema.fromJsonString(Schema.Json))({ id: revisionOne, instantKey, kind: 'REVISION' }),
        );
      const failures = yield* Effect.forEach(
        [
          { cursor: 'not-a-cursor', limit: 2 },
          { cursor: position('0000-12-04T10:00:00.000000Z'), limit: 2 },
          { cursor: position('2026-02-30T10:00:00.000000Z'), limit: 2 },
          { cursor: position('2026-12-04T10:00:00.300Z'), limit: 2 },
          { limit: 0 },
          { limit: 101 },
        ],
        (request) => Effect.flip(configuration((reads) => reads.readConfigurationRevisions(request))),
      );
      expect(failures.every(Schema.is(ConfigurationReadInvalid))).toBe(true);
      expect(touchesOwner(statements)).toBe(false);
      const valid = yield* configuration((reads) =>
        reads.readConfigurationRevisions({ cursor: position('2026-12-04T10:00:00.300200Z'), limit: 2 }),
      );
      expect(valid.items).toHaveLength(1);
    }),
  );
});

const sliceOne = '51000000-0000-4000-8000-000000000001';
const sliceTwo = '51000000-0000-4000-8000-000000000002';
const sliceThree = '51000000-0000-4000-8000-000000000003';
const laneOne = '52000000-0000-4000-8000-000000000001';
const laneTwo = '52000000-0000-4000-8000-000000000002';
const laneThree = '52000000-0000-4000-8000-000000000003';
const runOne = '53000000-0000-4000-8000-000000000001';
const runTwo = '53000000-0000-4000-8000-000000000002';
const verifiedAt = '2026-12-04T08:00:00.123456Z';
const heartbeat = '2026-12-04T09:59:30.000000Z';
const nextReconcile = '2026-12-04T10:15:00.000000Z';
const categoryUnit = '55000000-0000-4000-8000-000000000001';
const contentUnit = '55000000-0000-4000-8000-000000000002';
const sliceRow = (sliceId: string, state: string, servingLaneId: string | null) => ({
  categoryUnitId: null,
  contentUnitId: null,
  languageTag,
  marketId: 'cz-retail',
  servingLaneId,
  sliceId,
  state,
  storefrontAppId: summer,
});
const laneRow = (laneId: string, sliceId: string, state: string, validUntil: string | null) => ({
  failedAttempts: 0,
  failure: null,
  laneId,
  profileFingerprint: `profile-${laneId.slice(-1)}`,
  reclaimed: false,
  retryAt: null,
  sliceId,
  state,
  validFrom: validUntil === null ? null : verifiedAt,
  validUntil,
});
const catalogStall = {
  pagesStaged: 1,
  stallAttempts: 2,
  stallCode: 'UNAVAILABLE',
  stalledAt: verifiedAt,
  stallOwner: 'catalog',
};
/** The stall columns of a run row: all of them, or none while the run is not stalled. */
type StallColumns = { readonly [Column in keyof typeof catalogStall]: (typeof catalogStall)[Column] | null };
const noStall: StallColumns = {
  pagesStaged: null,
  stallAttempts: null,
  stallCode: null,
  stalledAt: null,
  stallOwner: null,
};
const runRow = (
  runId: string,
  status: string,
  startedAt: string,
  updatedAt: string,
  stall: StallColumns = noStall,
) => ({
  ...stall,
  laneId: laneOne,
  runId,
  sliceId: sliceOne,
  startedAt,
  status,
  updatedAt,
});
const projectionRows: Respond = ({ sql }) => {
  expect(sql).toContain('statement_timestamp()');
  const lane = table('slice_lanes');
  expect(sql.replaceAll(/[()]/gu, '')).toContain(
    `${lane}."valid_from" <= read_instant.read_at and ${lane}."valid_until" > read_instant.read_at and ${lane}."release_deadline" is null or ${lane}."release_deadline" > read_instant.read_at`,
  );
  return [
    {
      groupUnits: [
        {
          coveredAt: verifiedAt,
          groupKind: 'CATEGORIES',
          languageTag,
          profileFingerprint: 'group-profile',
          rebuilding: false,
          skippedCount: 2,
          state: 'SERVING',
          storefrontAppId: summer,
          unitId: categoryUnit,
        },
        {
          coveredAt: null,
          groupKind: 'CONTENT',
          languageTag,
          profileFingerprint: 'group-profile',
          rebuilding: true,
          skippedCount: 0,
          state: 'REQUESTED',
          storefrontAppId: summer,
          unitId: contentUnit,
        },
      ],
      lanes: [
        { ...laneRow(laneOne, sliceOne, 'SERVING', '2026-12-04T10:00:00.000500Z'), current: true },
        { ...laneRow(laneTwo, sliceTwo, 'SERVING', '2026-12-04T10:00:00.000000Z'), current: false },
        { ...laneRow(laneThree, sliceThree, 'REQUESTED', null), current: null },
      ],
      runners: [{ heartbeatAt: heartbeat, nextReconcileAt: nextReconcile }],
      runs: [
        runRow(runTwo, 'RUNNING', '2026-12-04T09:00:00.000000Z', '2026-12-04T09:30:00.000000Z', catalogStall),
        runRow(runOne, 'ACTIVATED', '2026-12-04T07:00:00.000000Z', verifiedAt),
      ],
      slices: [
        { ...sliceRow(sliceOne, 'ACTIVE', laneOne), categoryUnitId: categoryUnit },
        sliceRow(sliceTwo, 'ACTIVE', laneTwo),
        sliceRow(sliceThree, 'PLANNED', null),
      ],
    },
  ];
};

const rankedRunId = (index: number) => `54000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const instant = (text: string) => DateTime.makeUnsafe(text);

describe('projection status', () => {
  it.effect(
    'shows slices, lanes, runs, the runner heartbeat and the reconciliation bound from projection tables only',
    () =>
      Effect.gen(function* projectionStatus() {
        const { projection, statements } = yield* harness(projectionRows, sellerId);
        const status = yield* projection;
        expect(PROJECTION_RECONCILIATION_INTERVAL_MS).toBe(900_000);
        expect(status).toEqual({
          groupUnits: [
            {
              coveredAt: instant(verifiedAt),
              groupKind: 'CATEGORIES',
              languageTag,
              profileFingerprint: 'group-profile',
              rebuilding: false,
              skippedCount: 2,
              state: 'SERVING',
              storefrontAppId: summer,
              unitId: categoryUnit,
            },
            {
              groupKind: 'CONTENT',
              languageTag,
              profileFingerprint: 'group-profile',
              rebuilding: true,
              skippedCount: 0,
              state: 'REQUESTED',
              storefrontAppId: summer,
              unitId: contentUnit,
            },
          ],
          nextReconciliationAt: instant(nextReconcile),
          reconciliationIntervalMs: 900_000,
          runnerHeartbeatAt: instant(heartbeat),
          slices: [
            {
              categoryUnitId: categoryUnit,
              freshness: 'READY',
              lanes: [{ laneId: laneOne, profileFingerprint: 'profile-1', state: 'SERVING' }],
              languageTag,
              lastVerifiedAt: instant(verifiedAt),
              marketId: 'cz-retail',
              runs: [
                {
                  failure: {
                    code: 'UNAVAILABLE',
                    failedAttempts: 2,
                    lastAttemptAt: instant(verifiedAt),
                    owner: 'catalog',
                    pagesStaged: 1,
                  },
                  laneId: laneOne,
                  runId: runTwo,
                  startedAt: instant('2026-12-04T09:00:00.000Z'),
                  status: 'RUNNING',
                },
                {
                  finishedAt: instant(verifiedAt),
                  laneId: laneOne,
                  runId: runOne,
                  startedAt: instant('2026-12-04T07:00:00.000Z'),
                  status: 'ACTIVATED',
                },
              ],
              servingLaneId: laneOne,
              sliceId: sliceOne,
              state: 'ACTIVE',
              storefrontAppId: summer,
            },
            {
              freshness: 'STALE',
              lanes: [{ laneId: laneTwo, profileFingerprint: 'profile-2', state: 'SERVING' }],
              languageTag,
              lastVerifiedAt: instant(verifiedAt),
              marketId: 'cz-retail',
              runs: [],
              servingLaneId: laneTwo,
              sliceId: sliceTwo,
              state: 'ACTIVE',
              storefrontAppId: summer,
            },
            {
              freshness: 'UNVERIFIED',
              lanes: [{ laneId: laneThree, profileFingerprint: 'profile-3', state: 'REQUESTED' }],
              languageTag,
              marketId: 'cz-retail',
              runs: [],
              sliceId: sliceThree,
              state: 'PLANNED',
              storefrontAppId: summer,
            },
          ],
        });
        expect(ownerTables(statements)).toEqual(projectionTables);
        const owners = new Set(namedTables(statements).map(({ owner }) => owner));
        expect([...owners].every((owner) => [schemaName, ...projectionTables, 'ranked_runs'].includes(owner))).toBe(
          true,
        );
        const ranked = statements.find(({ sql }) => sql.includes(table('slice_runs')));
        expect(ranked?.sql).toContain(
          `row_number() over (partition by ${table('slice_lanes')}."slice_id" order by ${table('slice_runs')}."started_at" desc, ${table('slice_runs')}."run_id" desc)`,
        );
        expect(statements.filter(({ sql }) => sql.includes(table('slice_runs')))).toHaveLength(1);
        expect(ranked?.params).toContain(10);
        // Retired group units drop out of the status; the live ones report whether a build of them is staged.
        const units = statements.find(({ sql }) => sql.includes(table('discovery_group_units')));
        expect(units?.sql).toContain(`${table('discovery_group_units')}."state" <> $`);
        expect(units?.sql).toContain(`${table('discovery_group_units')}."build" is not null`);
        expect(units?.params).toContain('RETIRED');
        expect(
          statements
            .filter(({ sql }) => sql.includes(table('discovery_slices')) || sql.includes(table('projection_runners')))
            .every(({ params }) => params.includes(sellerId) && params.includes(tenantId)),
        ).toBe(true);
      }),
  );

  it.effect('never reports a serving pointer with missing or non-serving evidence as ready', () =>
    Effect.gen(function* missingServingEvidence() {
      const { projection } = yield* harness(
        () => [
          {
            groupUnits: [],
            lanes: [
              { ...laneRow(laneOne, sliceOne, 'VERIFIED', nextReconcile), current: true },
              { ...laneRow(laneTwo, sliceTwo, 'REQUESTED', null), current: null },
            ],
            runners: [],
            runs: [],
            slices: [
              sliceRow(sliceOne, 'ACTIVE', laneOne),
              sliceRow(sliceTwo, 'ACTIVE', laneTwo),
              sliceRow(sliceThree, 'ACTIVE', laneThree),
            ],
          },
        ],
        sellerId,
      );
      const { slices } = yield* projection;
      expect(slices.map(({ freshness }) => freshness)).toEqual(['UNVERIFIED', 'UNVERIFIED', 'UNVERIFIED']);
    }),
  );

  it.effect('cuts runs per slice before reporting and never mixes retirement with the previous serving lanes', () =>
    Effect.gen(function* rankedStatusTransition() {
      let calls = 0;
      const tied = '2026-12-04T09:00:00.000000Z';
      const older = '2026-12-04T08:00:00.000000Z';
      const { projection, statements } = yield* harness((statement) => {
        calls += 1;
        const { params, sql } = statement;
        const [, positionParameter] = /where "ranked_runs"\."position" <= \$(?<index>\d+) order by/u.exec(sql) ?? [];
        const cutoff = params[Number(positionParameter) - 1];
        expect(cutoff).toBe(10);
        const ranked = [sliceOne, sliceTwo].flatMap((sliceId, sliceIndex) =>
          Array.from({ length: 11 }, (_, index) => {
            const startedAt = index === 0 ? older : tied;
            return {
              ...runRow(rankedRunId(sliceIndex * 20 + index), 'ACTIVATED', startedAt, verifiedAt),
              laneId: sliceIndex === 0 ? laneOne : laneTwo,
              sliceId,
            };
          })
            .toSorted(
              (left, right) => Order.String(right.startedAt, left.startedAt) || Order.String(right.runId, left.runId),
            )
            .slice(0, Number(cutoff)),
        );
        const retired = calls > 1;
        return [
          {
            groupUnits: [],
            lanes: [
              { ...laneRow(laneOne, sliceOne, retired ? 'RETIRED' : 'SERVING', nextReconcile), current: true },
              { ...laneRow(laneTwo, sliceTwo, 'SERVING', nextReconcile), current: true },
            ],
            runners: [],
            runs: ranked,
            slices: [
              sliceRow(sliceOne, retired ? 'RETIRED' : 'ACTIVE', retired ? null : laneOne),
              sliceRow(sliceTwo, 'ACTIVE', laneTwo),
            ],
          },
        ];
      }, sellerId);
      const before = yield* projection;
      expect(dataStatements(statements)).toHaveLength(1);
      expect(before.slices[0]).toMatchObject({
        freshness: 'READY',
        lanes: [{ state: 'SERVING' }],
        servingLaneId: laneOne,
        state: 'ACTIVE',
      });
      expect(before.slices.map(({ runs }) => runs.map((run) => run.runId))).toEqual(
        [0, 20].map((offset) => Array.from({ length: 10 }, (_, index) => rankedRunId(offset + 10 - index))),
      );
      const after = yield* projection;
      expect(dataStatements(statements)).toHaveLength(2);
      expect(after.slices[0]).toMatchObject({
        freshness: 'UNVERIFIED',
        lanes: [{ state: 'RETIRED' }],
        state: 'RETIRED',
      });
      expect(after.slices[0]).not.toHaveProperty('servingLaneId');
      expect(after).not.toHaveProperty('runnerHeartbeatAt');
    }),
  );

  it.effect('reports the reclamation of every retired lane of a retired slice, with its failure and retry', () =>
    Effect.gen(function* reclamationStatus() {
      const retryAt = '2026-12-04T11:00:00.000000Z';
      const { projection, statements } = yield* harness(
        () => [
          {
            groupUnits: [],
            lanes: [
              {
                ...laneRow(laneOne, sliceOne, 'RETIRED', null),
                current: null,
                failedAttempts: 3,
                failure: 'CORE_REFUSED',
                retryAt,
              },
              { ...laneRow(laneTwo, sliceOne, 'RETIRED', null), current: null, reclaimed: true },
              // A lane superseded on a live slice is not reclaimed: it reports no reclamation.
              { ...laneRow(laneThree, sliceTwo, 'RETIRED', null), current: null },
            ],
            runners: [],
            runs: [],
            slices: [sliceRow(sliceOne, 'RETIRED', null), sliceRow(sliceTwo, 'PLANNED', null)],
          },
        ],
        sellerId,
      );
      const { slices } = yield* projection;
      expect(slices.map(({ lanes }) => lanes)).toEqual([
        [
          {
            laneId: laneOne,
            profileFingerprint: 'profile-1',
            reclamation: { failedAttempts: 3, failure: 'CORE_REFUSED', retryAt: instant(retryAt), state: 'PENDING' },
            state: 'RETIRED',
          },
          {
            laneId: laneTwo,
            profileFingerprint: 'profile-2',
            reclamation: { failedAttempts: 0, state: 'RECLAIMED' },
            state: 'RETIRED',
          },
        ],
        [{ laneId: laneThree, profileFingerprint: 'profile-3', state: 'RETIRED' }],
      ]);
      const lanes = statements.find(({ sql }) => sql.includes(`${table('slice_lanes')}."reclaim_failure"`));
      expect(lanes?.sql).toContain(`${table('slice_lanes')}."reclaim_failed_attempts"`);
      expect(lanes?.sql).toContain(
        `coalesce((${table('slice_lanes')}."reclamation" ->> 'state') = 'RECLAIMED', false)`,
      );
    }),
  );

  it.effect('refuses a Tenant-wide projection status and seller-scoped configuration reads before any statement', () =>
    Effect.gen(function* scopeRefusals() {
      const tenantWide = yield* harness(projectionRows);
      expect(Schema.is(ConfigurationPersistenceUnavailable)(yield* Effect.flip(tenantWide.projection))).toBe(true);
      expect(touchesOwner(tenantWide.statements)).toBe(false);
      const seller = yield* harness(defaultsOnly, sellerId);
      const refused = yield* seller.configuration((reads) =>
        Effect.all([
          Effect.flip(reads.readConfigurationView({ languageTag, target: summerTarget })),
          Effect.flip(reads.readConfigurationRevisions({ limit: 10 })),
          Effect.flip(reads.readActivationStatus({ actionInvocationId: invocation(1) })),
          Effect.flip(
            reads
              .readRevisionReadiness({ revisionId: activeRevision, target: summerTarget })
              .pipe(Effect.provide(commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates))),
          ),
        ]),
      );
      expect(refused).toHaveLength(4);
      expect(refused.every(Schema.is(ConfigurationPersistenceUnavailable))).toBe(true);
      expect(touchesOwner(seller.statements)).toBe(false);
    }),
  );
});
