import { TrustedPrincipalContextSchema, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Order, Predicate, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { optionsLayerKey } from '../../shared/configuration/policy.ts';
import {
  capabilitiesRevisionOf,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { ConfigurationPersistenceUnavailable } from '../../src/configuration/lifecycle/errors.ts';
import { fingerprintConfigurationSection } from '../../src/configuration/lifecycle/fingerprint.ts';
import { ConfigurationReadInvalid, makeConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import type { CapabilitiesView, ConfigurationRevisionsPage } from '../../shared/configuration-contracts.ts';
import type { ConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import {
  PROJECTION_RECONCILIATION_INTERVAL_MS,
  makeProjectionStatusReads,
} from '../../src/configuration/lifecycle/status.ts';
import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';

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
const projectionTables = ['discovery_slices', 'projection_runners', 'slice_lanes', 'slice_runs'];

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
    if (sql.includes("current_setting('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: legalEntityId ?? '', role: runtimeRole, tenant_id: tenantId }]);
    }
    return Effect.succeed(respond({ params, sql }));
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
      installOperationalScope(transaction, scope).pipe(Effect.flatMap((executor) => use(executor, scope))),
    );
  const configuration = <A, E, R>(use: (reads: ConfigurationReads) => Effect.Effect<A, E, R>) =>
    run((executor, operational) =>
      makeConfigurationReads(executor, operational, compositionRevision).pipe(Effect.flatMap(use)),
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

const headRow = (activeGeneration: number, draftVersion: number) => ({
  activeGeneration,
  draftVersion,
  tenantId,
  updatedAt: recorded,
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
) {
  const [lexiconFingerprint, merchandisingFingerprint, optionsFingerprint] = yield* Effect.forEach(
    [emptySection, emptySection, options],
    fingerprintConfigurationSection,
  );
  const revision = {
    actionInvocationId: '00000000-0000-4000-8000-0000000000aa',
    basedOnRevisionId: null,
    businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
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
    if (sql.includes(table('configuration_heads')) && sql.includes('inner join')) {
      return [
        activationRow({
          actionInvocationId: '00000000-0000-4000-8000-0000000000bb',
          activationId: activeActivation,
          generation: 2,
          revisionId: activeRevision,
          target: tenantTarget,
        }),
      ];
    }
    if (sql.includes(table('configuration_heads'))) {
      return [headRow(2, 5)];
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
  sql.includes(table('configuration_heads')) && !sql.includes('inner join') ? [headRow(0, 0)] : [];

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
  expect(view.usableNow.capabilities['morphology.cs']).toBe(true);
};

const invocation = (index: number) => `c0000000-0000-4000-8000-00000000000${index}`;

describe('configuration reads', () => {
  it.effect('reports the origin of every leaf, including explicit Tenant false and zero', () =>
    Effect.gen(function* provenancePerLeaf() {
      const { configuration, statements } = yield* harness(yield* activeConfiguration(optionsBody));
      const view = yield* configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget }));
      const tenantOrigin = { kind: 'TENANT', layerKey: optionsLayerKey(tenantTarget), revisionId: activeRevision };
      const defaults = { kind: 'ONTOS_DEFAULTS', version: BUSINESS_DEFAULTS_VERSION };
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
      expect(new Set(Object.values(view.provenance).map(({ kind }) => kind))).toEqual(new Set(['ONTOS_DEFAULTS']));
      const before = statements.length;
      const tenantWide = yield* Effect.flip(
        configuration((reads) => reads.readConfigurationView({ target: tenantTarget })),
      );
      expect(Schema.is(ConfigurationReadInvalid)(tenantWide)).toBe(true);
      const withoutLanguage = yield* Effect.flip(
        configuration((reads) => reads.readConfigurationView({ target: summerTarget })),
      );
      expect(Schema.is(ConfigurationReadInvalid)(withoutLanguage)).toBe(true);
      expect(touchesOwner(statements.slice(before))).toBe(false);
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
        if (sql.includes(table('configuration_activations'))) {
          return activations.filter(({ actionInvocationId }) => params.includes(actionInvocationId));
        }
        if (sql.includes(table('configuration_heads'))) {
          return [headRow(2, 6)];
        }
        if (sql.includes(table('configuration_validations'))) {
          return validations.flatMap(({ invocationId, ...row }) => (params.includes(invocationId) ? [row] : []));
        }
        if (sql.includes(table('configuration_revisions'))) {
          return params.includes(invocation(5)) ? [{ editedTarget: summerTarget }] : [];
        }
        return [];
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

  it.effect('reports supported values, configured values and current usability separately', () =>
    Effect.gen(function* capabilities() {
      const catalogInstalled: CommerceSearchCapabilityStates = {
        ...commerceSearchCapabilityStates,
        'catalog.search-source': { adapterRevision: 'catalog-source-v1', kind: 'installed' },
      };
      const { configuration } = yield* harness(defaultsOnly);
      const read = (states: CommerceSearchCapabilityStates) =>
        configuration((reads) => reads.readCapabilitiesView({ languageTag, target: summerTarget })).pipe(
          Effect.provide(commerceSearchCapabilitiesLayer(states)),
        );
      const [registry, installed] = yield* Effect.all([read(commerceSearchCapabilityStates), read(catalogInstalled)], {
        concurrency: 1,
      });
      expectSupportedButNotUsable(registry);
      expectSupportedButNotUsable(installed);
      expect(registry.capabilitiesRevision).toBe(capabilitiesRevisionOf(commerceSearchCapabilityStates));
      expect(registry.usableNow.capabilities['catalog.search-source']).toBe(false);
      expect(registry.usableNow.sorts).toEqual([]);
      expect(installed.capabilitiesRevision).toBe(capabilitiesRevisionOf(catalogInstalled));
      expect(installed.usableNow.capabilities['catalog.search-source']).toBe(true);
      expect(installed.usableNow.sorts).toEqual(storefrontSorts);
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
const isHistoryTable = Schema.is(HistoryTableSchema);
const historyEntries = [
  { id: activeActivation, row: activationHistoryRow, table: 'configuration_activations' },
  { id: validationOne, row: validationHistoryRow, table: 'configuration_validations' },
  {
    id: revisionThree,
    row: revisionHistoryRow(revisionThree, 3, '2026-12-04T10:00:00.900000Z', revisionTwo),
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
const keysetHistory: Respond = ({ params, sql }) => {
  const [, name] = /from "commerce_search"\."(?<name>[a-z_]+)"/u.exec(sql) ?? [];
  if (!isHistoryTable(name)) {
    return [];
  }
  const instantIndex = params.findIndex((param) => Predicate.isString(param) && /^\d{4}-.*\d{6}Z$/u.test(param));
  const instant = String(params[instantIndex]);
  const cursorId = String(params[instantIndex + 1]);
  const after = (entry: HistoryEntry) => {
    if (instantIndex === -1) {
      return true;
    }
    if (sql.includes(') < (')) {
      return instantOf(entry) < instant || (instantOf(entry) === instant && entry.id < cursorId);
    }
    return sql.includes(' <= ') ? instantOf(entry) <= instant : instantOf(entry) < instant;
  };
  const limit = Number(params.at(-1));
  return historyEntries
    .filter((entry) => entry.table === name && after(entry))
    .toSorted((left, right) => Order.String(instantOf(right), instantOf(left)) || Order.String(right.id, left.id))
    .slice(0, limit)
    .map(({ row }) => row);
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
      const { configuration, statements } = yield* harness(keysetHistory);
      const read = (request: { readonly cursor?: string; readonly limit: number }) =>
        configuration((reads) => reads.readConfigurationRevisions(request));
      const first = yield* read({ limit: 2 });
      const second = yield* read({ cursor: yield* Effect.fromNullishOr(first.next), limit: 2 });
      const third = yield* read({ cursor: yield* Effect.fromNullishOr(second.next), limit: 2 });
      expect([first, second, third].map(itemIds)).toEqual([
        [activeActivation, validationOne],
        [revisionThree, revisionTwo],
        [revisionOne],
      ]);
      expect(third.next).toBeUndefined();
      const lastPageRevisions = statements.findLast(({ sql }) => sql.includes(table('configuration_revisions')));
      expect(lastPageRevisions?.params).toContain('2026-12-04T10:00:00.300200Z');
      expect(lastPageRevisions?.sql).toContain('to_char(');
      const whole = yield* read({ limit: 5 });
      expect(whole.next).toBeUndefined();
      expect(itemIds(whole)).toEqual([activeActivation, validationOne, revisionThree, revisionTwo, revisionOne]);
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

  it.effect('refuses a malformed cursor or limit before any statement', () =>
    Effect.gen(function* malformedCursor() {
      const { configuration, statements } = yield* harness(keysetHistory);
      const encode = Schema.encodeSync(Schema.StringFromBase64Url);
      const position = (instantKey: string) =>
        encode(
          Schema.encodeSync(Schema.fromJsonString(Schema.Json))({ id: revisionOne, instantKey, kind: 'REVISION' }),
        );
      const failures = yield* Effect.forEach(
        [
          { cursor: 'not-a-cursor', limit: 2 },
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
const sliceRow = (sliceId: string, state: string, servingLaneId: string | null) => ({
  languageTag,
  marketId: 'cz-retail',
  servingLaneId,
  sliceId,
  state,
  storefrontAppId: summer,
});
const laneRow = (laneId: string, sliceId: string, state: string, validUntil: string | null) => ({
  laneId,
  profileFingerprint: `profile-${laneId.slice(-1)}`,
  sliceId,
  state,
  validFrom: validUntil === null ? null : verifiedAt,
  validUntil,
});
const runRow = (runId: string, status: string, startedAt: string, updatedAt: string) => ({
  laneId: laneOne,
  runId,
  sliceId: sliceOne,
  startedAt,
  status,
  updatedAt,
});
const projectionRows: Respond = ({ sql }) => {
  if (sql.includes(table('slice_runs'))) {
    return [
      runRow(runTwo, 'RUNNING', '2026-12-04T09:00:00.000000Z', '2026-12-04T09:30:00.000000Z'),
      runRow(runOne, 'ACTIVATED', '2026-12-04T07:00:00.000000Z', verifiedAt),
    ];
  }
  if (sql.includes(table('projection_runners'))) {
    return [{ heartbeatAt: heartbeat, nextReconcileAt: nextReconcile }];
  }
  if (sql.includes(table('slice_lanes'))) {
    return [
      laneRow(laneOne, sliceOne, 'SERVING', '2026-12-05T00:00:00.000000Z'),
      laneRow(laneTwo, sliceTwo, 'SERVING', '2026-12-04T09:00:00.000000Z'),
      laneRow(laneThree, sliceThree, 'REQUESTED', null),
    ];
  }
  if (sql.includes(table('discovery_slices'))) {
    return [
      sliceRow(sliceOne, 'ACTIVE', laneOne),
      sliceRow(sliceTwo, 'ACTIVE', laneTwo),
      sliceRow(sliceThree, 'PLANNED', null),
    ];
  }
  return [];
};

const instant = (text: string) => DateTime.makeUnsafe(text);

describe('projection status', () => {
  it.effect(
    'shows slices, lanes, runs, the runner heartbeat and the reconciliation bound from projection tables only',
    () =>
      Effect.gen(function* projectionStatus() {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-12-04T10:00:00.000Z')));
        const { projection, statements } = yield* harness(projectionRows, sellerId);
        const status = yield* projection;
        expect(PROJECTION_RECONCILIATION_INTERVAL_MS).toBe(900_000);
        expect(status).toEqual({
          nextReconciliationAt: instant(nextReconcile),
          reconciliationIntervalMs: 900_000,
          runnerHeartbeatAt: instant(heartbeat),
          slices: [
            {
              freshness: 'READY',
              lanes: [{ laneId: laneOne, profileFingerprint: 'profile-1', state: 'SERVING' }],
              languageTag,
              lastVerifiedAt: instant(verifiedAt),
              marketId: 'cz-retail',
              runs: [
                { laneId: laneOne, runId: runTwo, startedAt: instant('2026-12-04T09:00:00.000Z'), status: 'RUNNING' },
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
        expect(ranked?.sql).toContain('row_number() over (partition by');
        expect(ranked?.params).toContain(10);
        expect(
          statements
            .filter(({ sql }) => sql.includes(table('discovery_slices')) || sql.includes(table('projection_runners')))
            .every(({ params }) => params.includes(sellerId) && params.includes(tenantId)),
        ).toBe(true);
      }),
  );

  it.effect('refuses a Tenant-wide projection status and seller-scoped configuration reads before any statement', () =>
    Effect.gen(function* scopeRefusals() {
      const tenantWide = yield* harness(projectionRows);
      expect(Schema.is(ConfigurationPersistenceUnavailable)(yield* Effect.flip(tenantWide.projection))).toBe(true);
      expect(touchesOwner(tenantWide.statements)).toBe(false);
      const seller = yield* harness(defaultsOnly, sellerId);
      const refused = yield* Effect.flip(
        seller.configuration((reads) => reads.readConfigurationView({ languageTag, target: summerTarget })),
      );
      expect(Schema.is(ConfigurationPersistenceUnavailable)(refused)).toBe(true);
      expect(touchesOwner(seller.statements)).toBe(false);
    }),
  );
});
