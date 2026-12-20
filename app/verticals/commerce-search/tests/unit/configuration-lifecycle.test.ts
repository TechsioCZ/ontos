import {
  defineDatabaseIdentityEnrollment,
  TrustedPrincipalContextSchema,
  scopedRoutineInvokerFromTransaction,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { ValidateSearchConfigurationResultSchema } from '../../shared/actions/validate-search-configuration.ts';
import { LexiconChangesSchema } from '../../shared/configuration/lexicon.ts';
import { MerchandisingRulesSchema } from '../../shared/configuration/merchandising.ts';
import {
  ConfigurationScopeSchema,
  ConfigurationTargetSchema,
  OptionsLayerSchema,
  OptionsSectionSchema,
} from '../../shared/configuration/policy.ts';
import type { ConfigurationTarget, SearchOptionsPatchSchema } from '../../shared/configuration/policy.ts';
import type { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import {
  CommerceSearchCapabilities,
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import type { CommerceSearchCapabilitiesService } from '../../src/capabilities/registry.ts';
import type { ActivationOperation } from '../../src/configuration/lifecycle/activate.ts';
import {
  ConfigurationPersistenceUnavailable,
  InvalidConfigurationWrite,
  InvocationConflict,
  StaleDraft,
  StaleGeneration,
  StaleValidation,
} from '../../src/configuration/lifecycle/errors.ts';
import {
  CONFIGURATION_LANE_ROUTINE_SQL,
  configurationLaneRoutines,
  promoteConfigurationLane,
  readConfigurationLaneInventory,
  requestConfigurationLane,
} from '../../src/configuration/lifecycle/lane-routines.ts';
import { makeConfigurationCommands } from '../../src/configuration/lifecycle/operations.ts';
import { makeConfigurationReads } from '../../src/configuration/lifecycle/reads.ts';
import type {
  ConfigurationAssessmentInputs,
  ConfigurationCommands,
  ConfigurationScopeFacts,
} from '../../src/configuration/lifecycle/operations.ts';
import type { SectionEdit } from '../../src/configuration/lifecycle/save.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  BusinessDefaultsCatalog,
  discoveryDefaultsV1,
  discoveryDefaultsV2,
} from '../../src/configuration/policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';

const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);

const tenantId = 'c38052e3-8ef9-47a6-9070-e9c381afa812';
const principalId = 'b7aef147-023e-450e-889b-df0650604500';
const runtimeRole = 'ontos_runtime';
const summer = 'summer-outlet';
const winter = 'winter-outlet';
const sliceA1 = '10000000-0000-4000-8000-0000000000a1';
const sliceA2 = '10000000-0000-4000-8000-0000000000a2';
const sliceB1 = '10000000-0000-4000-8000-0000000000b1';
const legacyLane = (slice: string) => `30000000-0000-4000-8000-${slice.slice(-12)}`;
const laneUuid = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const scope = trustVerifiedGatewayPrincipalContext(
  {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '5584903d-2331-4832-9070-027242943585',
      authContextRef: 'search-lifecycle-test',
      authMethod: 'session',
      principalId,
      tenantId,
    }),
    correlationId: 'search-lifecycle-test',
  },
  'a'.repeat(64),
);
const relations = defineRelations({});
const INVENTORY = 'commerce_search_configuration_lane_inventory';
const SNAPSHOT = 'commerce_search_configuration_lane_snapshot';
const REQUEST = 'commerce_search_request_configuration_lane';
const GROUP_UNITS = 'commerce_search_configuration_group_units';
const REQUEST_GROUP_UNIT = 'commerce_search_request_configuration_group_unit';
const POINT_GROUP_UNITS = 'commerce_search_point_configuration_group_units';
const decodeTarget = Schema.decodeUnknownSync(ConfigurationTargetSchema);
const decodeLayer = Schema.decodeUnknownSync(OptionsLayerSchema);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const tenant = decodeTarget({ kind: 'TENANT' });
const summerTarget = decodeTarget({ kind: 'STOREFRONT', storefrontAppId: summer });
const winterTarget = decodeTarget({ kind: 'STOREFRONT', storefrontAppId: winter });

const WrappedJsonSchema = Schema.Struct({ oid: Schema.Number, value: Schema.Json });
const ParameterSchema = Schema.Union([WrappedJsonSchema, Schema.Json]);
type Parameter = typeof ParameterSchema.Type;
const decodeParameters = Schema.decodeUnknownSync(Schema.Array(ParameterSchema));
/** A jsonb routine argument arrives wrapped with its type; every other argument is its plain value. */
const unwrap = (parameter: Parameter): Schema.Json =>
  Schema.is(WrappedJsonSchema)(parameter) ? parameter.value : parameter;
/** A jsonb column value arrives as JSON text. */
const columnJson = (parameter: Parameter | undefined): Schema.Json =>
  Schema.is(Schema.String)(parameter) ? decodeJson(parameter) : (parameter ?? null);
const sameJson = Schema.toEquivalence(Schema.Json);
const BindingsSchema = Schema.Record(Schema.String, Schema.String);
const decodeRequest = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String, BindingsSchema]),
);
const decodePromotion = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String, BindingsSchema]));

interface Statement {
  readonly params: readonly Parameter[];
  readonly sql: string;
}
interface Interleave {
  before: ((statement: Statement) => void) | null;
}
type Row = Record<string, Schema.Json>;
type RecordId = typeof ConfigurationRecordIdSchema.Type;
const LaneStateSchema = Schema.Literals(['REQUESTED', 'VERIFIED', 'SERVING', 'RETIRED']);
interface Lane {
  readonly attributeRoleBindings: Readonly<Record<string, string>>;
  readonly laneId: string;
  readonly profileFingerprint: string;
  readonly sliceId: string;
  state: typeof LaneStateSchema.Type;
}
/** A group unit of the one seller of the fixture slices. */
interface GroupUnit {
  readonly group: string;
  readonly languageTag: string;
  readonly profileFingerprint: string;
  state: 'REQUESTED' | 'SERVING';
  readonly storefrontAppId: string;
  readonly unitId: string;
}
interface Slice {
  categoryUnitId?: string | null;
  contentUnitId?: string | null;
  readonly languageTag: string;
  metricLayout: InventoryRow['metric_layout'];
  servingLaneId: string | null;
  readonly sliceId: string;
  state: string;
  readonly storefrontAppId: string;
}
const tables = {
  configuration_activations: 'activations',
  configuration_heads: 'heads',
  configuration_revisions: 'revisions',
  configuration_sections: 'sections',
  configuration_validations: 'validations',
  lexicon_rule_retirements: 'retirements',
} as const;
type Table = (typeof tables)[keyof typeof tables];
interface Store {
  groupUnits: GroupUnit[];
  lanes: Lane[];
  rows: Record<Table, Row[]>;
  slices: Slice[];
}
interface InventoryRow {
  readonly attribute_role_bindings: Readonly<Record<string, string>> | null;
  readonly lane_id: string | null;
  readonly lane_state: string | null;
  readonly language_tag: string;
  readonly metric_layout: { readonly metricBindings: object; readonly metrics: readonly string[] };
  readonly profile_fingerprint: string | null;
  readonly serving_lane_id: string | null;
  readonly slice_id: string;
  readonly slice_state: string;
  readonly storefront_app_id: string;
}

const jsonColumns = new Set(['basis', 'body', 'editedTarget', 'problems', 'target', 'warnings']);
const camel = (column: string) => column.replaceAll(/_(?<letter>[a-z])/gu, (_, letter: string) => letter.toUpperCase());
const lastIdentifier = (expression: string) =>
  [...expression.matchAll(/"(?<name>\w+)"/gu)].at(-1)?.groups?.['name'] ?? '';
const columnList = (list: string) => list.split(', ').map(lastIdentifier);
const tableOf = (sql: string): Table | undefined =>
  Object.entries(tables).find(([name]) =>
    new RegExp(`^(?:select .*? from|insert into|update) "commerce_search"\\."${name}"`, 'su').test(sql),
  )?.[1];
const routineName = (sql: string) => /"commerce_search"\."(?<name>commerce_search_\w+)"\(/u.exec(sql)?.groups?.['name'];
const text = (value: Schema.Json | undefined) => (Schema.is(Schema.String)(value) ? value : '');
const sortText = (value: Schema.Json | undefined) =>
  Schema.is(Schema.Number)(value) ? String(value).padStart(12, '0') : text(value);
const parameterAt = (params: readonly Parameter[], position: string | undefined) => params[Number(position) - 1];
const matches = (sql: string, params: readonly Parameter[]) => (row: Row) =>
  [...sql.matchAll(/"(?<column>\w+)" (?<operator>[<=]) \$(?<position>\d+)/gu)].every(({ groups }) => {
    const value = row[camel(groups?.['column'] ?? '')];
    const parameter = parameterAt(params, groups?.['position']);
    return groups?.['operator'] === '<' ? Number(value) < Number(parameter) : value === parameter;
  });
const project = (columns: readonly string[], rows: readonly Row[]) =>
  rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[camel(column)] ?? null])));
const compareRows =
  (order: readonly { readonly column: string; readonly descending: boolean }[]) => (left: Row, right: Row) =>
    order
      .map(({ column, descending }) => {
        const compared = sortText(left[column]).localeCompare(sortText(right[column]));
        return descending ? -compared : compared;
      })
      .find((result) => result !== 0) ?? 0;

const initialSlices = (): Slice[] =>
  [
    { sliceId: sliceA1, storefrontAppId: summer },
    { sliceId: sliceA2, storefrontAppId: summer },
    { sliceId: sliceB1, storefrontAppId: winter },
  ].map(({ sliceId, storefrontAppId }) => ({
    languageTag: 'en',
    metricLayout: { metricBindings: {}, metrics: [] },
    servingLaneId: legacyLane(sliceId),
    sliceId,
    state: 'ACTIVE',
    storefrontAppId,
  }));
const emptyRows = () =>
  ({
    activations: [],
    heads: [],
    retirements: [],
    revisions: [],
    sections: [],
    validations: [],
  }) satisfies Record<Table, Row[]>;
/** The natural key of the three tables whose inserts are `on conflict do nothing`. */
const naturalKey = (row: Row) =>
  `${text(row['tenantId'])}:${text(row['kind'])}:${text(row['fingerprint'])}${text(row['ruleId'])}`;

const inventoryRows = (store: Store): InventoryRow[] =>
  store.slices
    .filter(({ state }) => state !== 'RETIRED')
    .flatMap((slice): InventoryRow[] => {
      const lanes = store.lanes.filter(({ sliceId, state }) => sliceId === slice.sliceId && state !== 'RETIRED');
      const sliceColumns = {
        language_tag: slice.languageTag,
        metric_layout: slice.metricLayout,
        serving_lane_id: slice.servingLaneId,
        slice_id: slice.sliceId,
        slice_state: slice.state,
        storefront_app_id: slice.storefrontAppId,
      };
      if (lanes.length === 0) {
        return [
          {
            ...sliceColumns,
            attribute_role_bindings: null,
            lane_id: null,
            lane_state: null,
            profile_fingerprint: null,
          },
        ];
      }
      return lanes.map((lane) => ({
        ...sliceColumns,
        attribute_role_bindings: lane.attributeRoleBindings,
        lane_id: lane.laneId,
        lane_state: lane.state,
        profile_fingerprint: lane.profileFingerprint,
      }));
    });

const requestLane = (store: Store, params: readonly Parameter[]) => {
  const [, sliceId, laneId, profileFingerprint, attributeRoleBindings] = decodeRequest(params.map(unwrap));
  const live = store.slices.some((slice) => slice.sliceId === sliceId && slice.state !== 'RETIRED');
  const duplicate = store.lanes.some(
    (lane) =>
      lane.state !== 'RETIRED' &&
      lane.sliceId === sliceId &&
      lane.profileFingerprint === profileFingerprint &&
      sameJson(lane.attributeRoleBindings, attributeRoleBindings),
  );
  if (!live || duplicate) {
    return [];
  }
  store.lanes.push({ attributeRoleBindings, laneId, profileFingerprint, sliceId, state: 'REQUESTED' });
  return [{ applied: true }];
};

const promoteLane = (store: Store, params: readonly Parameter[], refused: ReadonlySet<string>) => {
  const [, laneId, bindings] = decodePromotion(params.map(unwrap));
  const lane = store.lanes.find((candidate) => candidate.laneId === laneId);
  const slice = store.slices.find((candidate) => candidate.sliceId === lane?.sliceId && candidate.state !== 'RETIRED');
  if (
    lane?.state !== 'VERIFIED' ||
    slice === undefined ||
    !sameJson(lane.attributeRoleBindings, bindings) ||
    refused.has(lane.laneId)
  ) {
    return [];
  }
  for (const serving of store.lanes.filter((candidate) => candidate.laneId === slice.servingLaneId)) {
    serving.state = 'RETIRED';
  }
  lane.state = 'SERVING';
  slice.servingLaneId = lane.laneId;
  slice.state = 'ACTIVE';
  return [{ applied: true }];
};

interface GroupUnitRow {
  readonly channel: string;
  readonly group_kind: string | null;
  readonly profile_fingerprint: string | null;
  readonly slice_id: string;
  readonly storefront_application_id: string;
  readonly unit_id: string | null;
  readonly unit_state: string | null;
}
/** Every slice of these tests is a Guest slice of a storefront whose registration its owner basis names. */
const slicePageChoice = { channel: 'B2C', storefront_application_id: TEST_STOREFRONT_REGISTRATION } as const;
const groupUnitRows = (store: Store): GroupUnitRow[] =>
  store.slices
    .filter(({ state }) => state !== 'RETIRED')
    .flatMap((slice): GroupUnitRow[] => {
      const units = store.groupUnits.filter(
        (unit) => unit.storefrontAppId === slice.storefrontAppId && unit.languageTag === slice.languageTag,
      );
      return units.length === 0
        ? [
            {
              ...slicePageChoice,
              group_kind: null,
              profile_fingerprint: null,
              slice_id: slice.sliceId,
              unit_id: null,
              unit_state: null,
            },
          ]
        : units.map((unit) => ({
            ...slicePageChoice,
            group_kind: unit.group,
            profile_fingerprint: unit.profileFingerprint,
            slice_id: slice.sliceId,
            unit_id: unit.unitId,
            unit_state: unit.state,
          }));
    });

/** The live unit of the slice's storefront and language for the group and profile, requested when none lives. */
const requestGroupUnit = (store: Store, params: readonly Parameter[]) => {
  const at = (index: number) => text(unwrap(params[index] ?? null));
  const [sliceId, unitId, group, profileFingerprint] = [at(1), at(2), at(3), at(4)] as const;
  const slice = store.slices.find((candidate) => candidate.sliceId === sliceId && candidate.state !== 'RETIRED');
  if (slice === undefined) {
    return [];
  }
  const { languageTag, storefrontAppId } = slice;
  const live = store.groupUnits.find(
    (unit) =>
      unit.storefrontAppId === storefrontAppId &&
      unit.languageTag === languageTag &&
      unit.group === group &&
      unit.profileFingerprint === profileFingerprint,
  );
  if (live !== undefined) {
    return [{ unitId: live.unitId }];
  }
  store.groupUnits.push({ group, languageTag, profileFingerprint, state: 'REQUESTED', storefrontAppId, unitId });
  return [{ unitId }];
};

/** Point a live slice at exactly the named units, each a serving unit of its group for the slice. */
const pointGroupUnits = (store: Store, params: readonly Parameter[]) => {
  const [, sliceId, categoryUnitId = null, contentUnitId = null] = params.map(unwrap);
  const slice = store.slices.find((candidate) => candidate.sliceId === sliceId && candidate.state !== 'RETIRED');
  const pointable = (unitId: Schema.Json, group: string) =>
    unitId === null ||
    store.groupUnits.some(
      (unit) =>
        unit.unitId === unitId &&
        unit.group === group &&
        unit.state === 'SERVING' &&
        unit.storefrontAppId === slice?.storefrontAppId &&
        unit.languageTag === slice.languageTag,
    );
  if (slice === undefined || !pointable(categoryUnitId, 'CATEGORIES') || !pointable(contentUnitId, 'CONTENT')) {
    return [];
  }
  slice.categoryUnitId = categoryUnitId === null ? null : text(categoryUnitId);
  slice.contentUnitId = contentUnitId === null ? null : text(contentUnitId);
  return [{ applied: true }];
};

/** A scripted PostgreSQL session over an in-memory store, with BEGIN/ROLLBACK snapshots. */
const harness = Effect.fn('test.lifecycleHarness')(function* harness(
  currentSeal: (lane: Lane, store: Store) => boolean = () => true,
  start: 'new' | 'existing' = 'existing',
) {
  const statements: Statement[] = [];
  let store: Store = {
    groupUnits: [],
    lanes: initialSlices().map(({ servingLaneId, sliceId }) => ({
      attributeRoleBindings: {},
      laneId: servingLaneId ?? '',
      profileFingerprint: 'legacy-profile',
      sliceId,
      state: 'SERVING',
    })),
    rows: emptyRows(),
    slices: initialSlices(),
  };
  if (start === 'existing') {
    store.rows.heads.push({
      activeGeneration: 0,
      draftVersion: 0,
      initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
      tenantId,
      updatedAt: '2026-12-04 10:00:00+00',
    });
  }
  // The seller's runner already serves the group units of the default options for every storefront.
  const defaults = yield* resolveEffectivePolicy({
    businessDefaults: discoveryDefaultsV1,
    revisionId: 'defaults',
    scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag: 'en', storefrontAppId: summer, tenantId }),
    section: { layers: [], schemaVersion: 1 },
  });
  for (const storefrontAppId of [summer, winter]) {
    const units = yield* groupUnitsOfOptions({
      analyzer: { kind: 'none' },
      installed: {
        ...commerceSearchCapabilityStates,
        'content.publication': { adapterRevision: 'v1', kind: 'installed' },
      },
      options: defaults.options,
      pageChoice: Option.some(pageChoiceOf(TEST_STOREFRONT_REGISTRATION)),
      scope: { languageTag: 'en', storefrontAppId },
    });
    store.groupUnits.push(
      ...units.map(({ group, languageTag, profileFingerprint }) => ({
        group,
        languageTag,
        profileFingerprint,
        state: 'SERVING' as const,
        storefrontAppId,
        unitId: crypto.randomUUID(),
      })),
    );
  }
  let snapshot = store;
  let clock = 0;
  let nextLane = 0;
  const refusedPromotions = new Set<string>();
  const counters = { facts: 0, lanes: 0 };
  const generatedColumns = (table: Table): Row => {
    clock += 1;
    const recordedAt = `2026-12-04 10:00:${String(clock % 60).padStart(2, '0')}.${String(clock).padStart(3, '0')}+00`;
    const generated = {
      activations: { activationId: crypto.randomUUID(), recordedAt, validationOutcome: 'READY' },
      heads: { activeGeneration: 0, draftVersion: 0, updatedAt: recordedAt },
      retirements: { recordedAt },
      revisions: {
        lexiconKind: 'LEXICON',
        merchandisingKind: 'MERCHANDISING',
        optionsKind: 'OPTIONS',
        recordedAt,
        revisionId: crypto.randomUUID(),
      },
      sections: { recordedAt },
      validations: { recordedAt, validationId: crypto.randomUUID() },
    } satisfies Record<Table, Row>;
    return generated[table];
  };
  const insert = (table: Table, { params, sql }: Statement) => {
    const { columns = '', values = '' } =
      /\((?<columns>[^()]*)\) values (?<values>.*?)(?: on conflict| returning|$)/su.exec(sql)?.groups ?? {};
    const names = columnList(columns).map(camel);
    const inserted = [...values.matchAll(/\((?<tuple>[^()]*)\)/gu)].map(({ groups }) => {
      const tuple = (groups?.['tuple'] ?? '').split(', ');
      const given = names.flatMap((name, index) => {
        const token = tuple[index] ?? '';
        if (!token.startsWith('$')) {
          return [];
        }
        const value = parameterAt(params, token.slice(1));
        return [[name, jsonColumns.has(name) ? columnJson(value) : (value ?? null)] as const];
      });
      return { ...generatedColumns(table), ...Object.fromEntries(given) };
    });
    const unique = table === 'heads' || table === 'retirements' || table === 'sections';
    const fresh = unique
      ? inserted.filter((row) => !store.rows[table].some((existing) => naturalKey(existing) === naturalKey(row)))
      : inserted;
    store.rows[table].push(...fresh);
    return fresh;
  };
  const select = (table: Table, { params, sql }: Statement) => {
    const columns = columnList(/^select (?<columns>.*?) from /su.exec(sql)?.groups?.['columns'] ?? '');
    if (table === 'sections') {
      const pairs = [
        ...sql.matchAll(
          /"kind" = \$(?<kind>\d+)\)* and \(*"commerce_search"\."configuration_sections"\."fingerprint" = \$(?<digest>\d+)/gu,
        ),
      ];
      return project(
        columns,
        store.rows.sections.filter((row) =>
          pairs.some(
            ({ groups }) =>
              row['kind'] === parameterAt(params, groups?.['kind']) &&
              row['fingerprint'] === parameterAt(params, groups?.['digest']),
          ),
        ),
      );
    }
    if (sql.includes(' inner join ')) {
      const generation = store.rows.heads[0]?.['activeGeneration'];
      return project(
        columns,
        store.rows.activations.filter((row) => row['generation'] === generation),
      );
    }
    const orderBy = / order by (?<order>.*?)(?: limit|$)/su.exec(sql)?.groups?.['order'] ?? '';
    const order =
      orderBy === ''
        ? []
        : orderBy
            .split(', ')
            .map((part) => ({ column: camel(lastIdentifier(part)), descending: part.endsWith(' desc') }));
    const limit = /limit \$(?<position>\d+)/u.exec(sql)?.groups?.['position'];
    const rows = store.rows[table].filter(matches(sql, params)).toSorted(compareRows(order));
    return project(columns, limit === undefined ? rows : rows.slice(0, Number(parameterAt(params, limit))));
  };
  const update = (table: Table, { params, sql }: Statement) => {
    const column = /set "(?<column>\w+)" = \$1/u.exec(sql)?.groups?.['column'] ?? '';
    for (const row of store.rows[table].filter(matches(sql.slice(sql.indexOf(' where ')), params))) {
      row[camel(column)] = params[0] ?? null;
    }
    return [];
  };
  const routine = (name: string, params: readonly Parameter[]): readonly object[] => {
    if (name === INVENTORY || name === SNAPSHOT) {
      return inventoryRows({
        ...store,
        lanes: store.lanes.filter((lane) => lane.state === 'REQUESTED' || currentSeal(lane, store)),
      });
    }
    if (name === GROUP_UNITS) {
      return groupUnitRows(store);
    }
    if (name === REQUEST_GROUP_UNIT) {
      return requestGroupUnit(store, params);
    }
    if (name === POINT_GROUP_UNITS) {
      return pointGroupUnits(store, params);
    }
    return name === REQUEST ? requestLane(store, params) : promoteLane(store, params, refusedPromotions);
  };
  const execute = (statement: Statement): readonly object[] => {
    const { sql } = statement;
    if (sql === 'BEGIN') {
      snapshot = structuredClone(store);
      return [];
    }
    if (sql === 'ROLLBACK') {
      store = snapshot;
      return [];
    }
    if (sql === 'select current_user::text as role') {
      return [{ role: runtimeRole }];
    }
    if (sql.includes("set_config('ontos.tenant_id'")) {
      return [{ legal_entity_id: '', role: runtimeRole, tenant_id: tenantId }];
    }
    const name = routineName(sql);
    if (name !== undefined) {
      return routine(name, statement.params);
    }
    const table = tableOf(sql);
    if (table === undefined) {
      return [];
    }
    if (sql.startsWith('insert')) {
      const rows = insert(table, statement);
      const returning = / returning (?<columns>.*)$/su.exec(sql)?.groups?.['columns'] ?? '';
      return returning === '' ? [] : project(columnList(returning), rows);
    }
    return sql.startsWith('update') ? update(table, statement) : select(table, statement);
  };
  /** Runs before each statement: a test commits another transaction's effect between two statements here. */
  const interleave: Interleave = { before: null };
  const connection = testSqlConnection((sql, raw) => {
    const statement = { params: decodeParameters(raw), sql };
    statements.push(statement);
    return Effect.sync(() => {
      interleave.before?.(statement);
      return execute(statement);
    });
  });
  const context = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  );
  const db = yield* makeWithDefaults({ relations }).pipe(Effect.provide(context));
  const grants = yield* Effect.forEach(
    [summer, winter],
    (storefrontAppId) =>
      resolveEffectivePolicy({
        businessDefaults: discoveryDefaultsV1,
        revisionId: 'grants',
        scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag: 'en', storefrontAppId, tenantId }),
        section: { layers: [], schemaVersion: 1 },
      }).pipe(
        Effect.flatMap(effectiveCapabilityRequirements),
        Effect.map(({ catalogUses }) => [storefrontAppId, catalogUses] as const),
      ),
    { concurrency: 1 },
  );
  const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
  const inputs: ConfigurationAssessmentInputs = {
    allocateLaneId: Effect.sync(() => {
      nextLane += 1;
      counters.lanes += 1;
      return laneUuid(nextLane);
    }),
    capabilities: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'catalog.search-source': installed,
      'content.publication': installed,
      'pricing.listing-price': installed,
    },
    lexiconBounds: { maxAlternatives: 4, maxDirections: 10, maxPhraseTokens: 4, maxRules: 20 },
    scopeFacts: ({ storefrontAppId }) => {
      counters.facts += 1;
      const facts: ConfigurationScopeFacts = {
        analyzer: { id: 'core.fold-only', version: 'v1' },
        catalog: {
          grants: grants.find(([candidate]) => candidate === storefrontAppId)?.[1] ?? [],
          protectedIdentityTerms: [],
          revision: 'catalog-1',
        },
        profileAnalyzer: { kind: 'none' },
        sliceLayout: () => ({ metricBindings: {}, metrics: [] }),
      };
      return Option.some(facts);
    },
  };
  const run = <A, E, R>(use: (commands: ConfigurationCommands) => Effect.Effect<A, E, R>) =>
    db.transaction((transaction) =>
      installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
        Effect.flatMap((executor) => makeConfigurationCommands(executor, scope, 'composition-revision')),
        Effect.flatMap(use),
      ),
    );
  /** The local registry stating exactly the facts the scripted validations assess with. */
  const registry: CommerceSearchCapabilitiesService = {
    lexiconBounds: inputs.lexiconBounds,
    read: Effect.succeed(inputs.capabilities),
    revision: 'test-capabilities',
    scopeEvidence: inputs.scopeFacts,
  };
  const readiness = (revisionId: string, target: ConfigurationTarget, capabilities = registry) =>
    db.transaction((transaction) =>
      installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
        Effect.flatMap((executor) => makeConfigurationReads(executor, scope, 'composition-revision')),
        Effect.flatMap((reads) => reads.readRevisionReadiness({ revisionId, target })),
        Effect.provideService(CommerceSearchCapabilities, capabilities),
      ),
    );
  const draftVersion = () => Number(store.rows.heads[0]?.['draftVersion'] ?? 0);
  const generation = () => Number(store.rows.heads[0]?.['activeGeneration'] ?? 0);
  const save = (edit: SectionEdit, target: ConfigurationTarget, expectedDraftVersion = draftVersion()) =>
    run((commands) =>
      commands.saveSectionDraft({ actionInvocationId: crypto.randomUUID(), edit, expectedDraftVersion, target }),
    );
  const validate = (
    revisionId: string,
    target: ConfigurationTarget,
    { actionInvocationId = crypto.randomUUID(), assessmentInputs = inputs, expectedGeneration = generation() } = {},
  ) =>
    run((commands) =>
      commands.validateRevision({ actionInvocationId, expectedGeneration, revisionId, target }, assessmentInputs),
    );
  const activate = (
    operation: ActivationOperation,
    target: ConfigurationTarget,
    { actionInvocationId = crypto.randomUUID(), expectedGeneration = generation() } = {},
  ) =>
    run((commands) =>
      commands.activateConfiguration({ actionInvocationId, expectedGeneration, operation, target }, inputs),
    );
  /** The runner seals every requested lane (R5 is verified there, not at configuration time) and serves every unit. */
  const verifyLanes = () =>
    Effect.sync(() => {
      for (const lane of store.lanes.filter(({ state }) => state === 'REQUESTED')) {
        lane.state = 'VERIFIED';
      }
      for (const unit of store.groupUnits) {
        unit.state = 'SERVING';
      }
    });
  const readyValidation = Effect.fn('test.readyValidation')(function* readyValidation(
    revisionId: string,
    target: ConfigurationTarget,
  ) {
    const first = yield* validate(revisionId, target);
    if (first.outcome === 'READY') {
      return first;
    }
    yield* verifyLanes();
    return yield* validate(revisionId, target);
  });
  const establish = Effect.fn('test.establish')(function* establish(revisionId: RecordId, target: ConfigurationTarget) {
    const { validationId } = yield* readyValidation(revisionId, target);
    return yield* activate({ kind: 'ACTIVATE', revisionId, validationId }, target);
  });
  const since = (mark: number) => statements.slice(mark);
  return {
    activate,
    counters,
    establish,
    generation,
    inputs,
    interleave,
    readiness,
    readyValidation,
    refusedPromotions,
    registry,
    replaceStore: (next: Store) => {
      store = next;
    },
    run,
    save,
    since,
    statements,
    store: () => store,
    validate,
    verifyLanes,
  };
});

type OptionsPatch = typeof SearchOptionsPatchSchema.Encoded;
const tenantOptions = (options: OptionsPatch): SectionEdit => ({
  options: [decodeLayer({ kind: 'TENANT', options })],
  section: 'OPTIONS',
});
const summerOptions = (options: OptionsPatch): SectionEdit => ({
  options: [decodeLayer({ kind: 'STOREFRONT', options, storefrontAppId: summer })],
  section: 'OPTIONS',
});
/** Index-time: the profile fingerprint changes, so every affected slice needs a new lane. */
const profileChange = { fields: [{ key: { kind: 'PRODUCT_DESCRIPTION' }, typo: true }] } satisfies OptionsPatch;
const titleProfileChange = { fields: [{ key: { kind: 'PRODUCT_TITLE' }, typo: false }] } satisfies OptionsPatch;
/** Query-time only: no new lane. */
const queryChange = { wordPrefixEnabled: false } satisfies OptionsPatch;

const routineCalls = (statements: readonly Statement[], routine: string) =>
  statements.filter(({ sql }) => sql.includes(`"${routine}"(`));
const inserts = (statements: readonly Statement[], table: string) =>
  statements.filter(({ sql }) => sql.startsWith(`insert into "commerce_search"."${table}"`));
const lexicon = (id: string) => Schema.decodeUnknownSync(LexiconChangesSchema)([{ kind: 'SUPPRESS', ruleId: id }]);
const merchandising = (id: string) =>
  Schema.decodeUnknownSync(MerchandisingRulesSchema)([
    {
      id,
      kind: 'PIN',
      position: 1,
      priority: 0,
      revision: '1',
      selector: {
        kind: 'PRODUCT',
        ref: {
          moduleId: 'commerce.catalog',
          resourceId: sliceA1,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
      },
    },
  ]);

const storedSection = (store: Store, revisionId: string, fingerprint: string) => {
  const revision = store.rows.revisions.find((row) => row['revisionId'] === revisionId);
  return store.rows.sections.find((row) => row['fingerprint'] === revision?.[fingerprint])?.['body'];
};

const expectLockedResolution = (statements: readonly Statement[]) => {
  const lock = statements.findIndex(({ sql }) => sql.includes('"configuration_heads"') && sql.endsWith(' for update'));
  const lookup = statements.findIndex(
    ({ sql }) => sql.startsWith('select') && /"configuration_(?:revisions|activations|validations)"/u.test(sql),
  );
  expect(lock).toBeGreaterThanOrEqual(0);
  expect(lookup).toBeGreaterThan(lock);
};

const headUpdates = (statements: readonly Statement[]) =>
  statements.filter(({ sql }) =>
    sql.startsWith('update "commerce_search"."configuration_heads" set "active_generation"'),
  );
const promotions = (statements: readonly Statement[]) =>
  routineCalls(statements, 'commerce_search_promote_configuration_lane').map(({ params }) => params[1]);
const lastTransaction = (statements: readonly Statement[]) =>
  statements.slice(statements.findLastIndex(({ sql }) => sql === 'BEGIN'));

const strict = { onExcessProperty: 'error' } as const;
const laneSlice = (store: Store, laneId: Parameter | undefined) =>
  store.lanes.find((lane) => lane.laneId === laneId)?.sliceId;
const servingOf = (store: Store, sliceId: string) =>
  store.slices.find((slice) => slice.sliceId === sliceId)?.servingLaneId;
const activationRow = (store: Store, activationId: string) =>
  store.rows.activations.find((row) => row['activationId'] === activationId);

const priceLayout = (price: string) => ({ metricBindings: { price }, metrics: ['amount', 'other'] });

describe('configuration lifecycle commands', () => {
  it.effect('refuses stale drafts, generations, validations and readiness changed since validation', () =>
    Effect.gen(function* staleConflicts() {
      const h = yield* harness();
      const first = yield* h.save(tenantOptions({ autocompleteEnabled: true }), tenant);
      expect(first.draftVersion).toBe(1);
      expect(yield* Effect.flip(h.save(tenantOptions({}), tenant, 0))).toBeInstanceOf(StaleDraft);
      yield* h.establish(first.revisionId, tenant);
      expect(h.generation()).toBe(1);
      expect(yield* Effect.flip(h.validate(first.revisionId, tenant, { expectedGeneration: 0 }))).toBeInstanceOf(
        StaleGeneration,
      );
      const current = yield* h.validate(first.revisionId, tenant);
      const reactivate = {
        kind: 'ACTIVATE',
        revisionId: first.revisionId,
        validationId: current.validationId,
      } as const;
      expect(yield* Effect.flip(h.activate(reactivate, tenant, { expectedGeneration: 0 }))).toBeInstanceOf(
        StaleGeneration,
      );

      const summerDraft = yield* h.save(summerOptions(queryChange), summerTarget);
      const older = yield* h.readyValidation(summerDraft.revisionId, summerTarget);
      const latest = yield* h.readyValidation(summerDraft.revisionId, summerTarget);
      const notLatest = {
        kind: 'ACTIVATE',
        revisionId: summerDraft.revisionId,
        validationId: older.validationId,
      } as const;
      expect(yield* Effect.flip(h.activate(notLatest, summerTarget))).toBeInstanceOf(StaleValidation);
      yield* h.activate({ ...notLatest, validationId: latest.validationId }, summerTarget);

      const profile = yield* h.save(tenantOptions(profileChange), tenant);
      const ready = yield* h.readyValidation(profile.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      const verified = h.store().lanes.find(({ sliceId, state }) => sliceId === sliceA2 && state === 'VERIFIED');
      expect(verified).toBeDefined();
      Object.assign(verified ?? {}, { state: 'RETIRED' });
      const mark = h.statements.length;
      const changed = { kind: 'ACTIVATE', revisionId: profile.revisionId, validationId: ready.validationId } as const;
      expect(yield* Effect.flip(h.activate(changed, tenant))).toBeInstanceOf(StaleValidation);
      const attempt = h.since(mark);
      expect(routineCalls(attempt, INVENTORY)).toHaveLength(1);
      expect(routineCalls(attempt, REQUEST)).toEqual([]);
      expect(inserts(attempt, 'configuration_activations')).toEqual([]);
      expect(headUpdates(attempt)).toEqual([]);
      expect(promotions(attempt)).toEqual([]);
      expect(attempt.at(-1)?.sql).toBe('ROLLBACK');
      expect(h.generation()).toBe(2);
    }),
  );

  it.effect('requires fresh validation when a slice rebinds the default price sort within an unchanged profile', () =>
    Effect.gen(function* staleMetricMeaning() {
      const h = yield* harness();
      const initial = yield* h.save(tenantOptions(queryChange), tenant);
      yield* h.establish(initial.revisionId, tenant);
      // Only a default price order reads the shared lane metric; an explicit one orders a priced Retail answer.
      const { revisionId } = yield* h.save(
        tenantOptions({ allowedSorts: ['RELEVANCE', 'PRICE_ASC'], defaultSort: 'PRICE_ASC' }),
        tenant,
      );
      const validate = () =>
        h.run((commands) =>
          commands.validateWithLocalAssessment({
            actionInvocationId: crypto.randomUUID(),
            expectedGeneration: 1,
            revisionId,
            target: tenant,
          }),
        );
      const activate = (validationId: RecordId) =>
        h.run((commands) =>
          commands.activateWithLocalAssessment({
            actionInvocationId: crypto.randomUUID(),
            expectedGeneration: 1,
            operation: { kind: 'ACTIVATE', revisionId, validationId },
            target: tenant,
          }),
        );
      for (const slice of h.store().slices) {
        slice.metricLayout = priceLayout('amount');
      }
      expect((yield* validate()).problems).toEqual(['PROFILE_GENERATION_REQUIRED']);
      yield* h.verifyLanes();
      const ready = yield* validate();
      expect(ready.outcome).toBe('READY');
      for (const slice of h.store().slices) {
        if (slice.sliceId === sliceB1) {
          slice.metricLayout = priceLayout('other');
        }
      }
      expect(yield* Effect.flip(activate(ready.validationId))).toBeInstanceOf(StaleValidation);
      expect(h.generation()).toBe(1);
      expect(promotions(lastTransaction(h.statements))).toEqual([]);
      const current = yield* validate();
      expect(current.outcome).toBe('READY');
      expect(yield* activate(current.validationId)).toMatchObject({ generation: 2, revisionId });
    }).pipe(
      Effect.provide([
        SecureRandom.layerWebCrypto,
        commerceSearchCapabilitiesLayer(
          {
            ...commerceSearchCapabilityStates,
            'pricing.listing-price': { adapterRevision: 'test-price', kind: 'installed' },
          },
          [],
          catalogSearchSourceAttestation,
        ),
      ]),
    ),
  );

  it.effect('replays a recorded validation and a stored activation without reassessing', () =>
    Effect.gen(function* replays() {
      const h = yield* harness();
      const draft = yield* h.save(tenantOptions(queryChange), tenant);
      const invocation = crypto.randomUUID();
      const recorded = yield* h.validate(draft.revisionId, tenant, { actionInvocationId: invocation });
      expect(recorded.outcome).toBe('BLOCKED');
      const counters = { ...h.counters };
      const mark = h.statements.length;
      expect(yield* h.validate(draft.revisionId, tenant, { actionInvocationId: invocation })).toEqual(recorded);
      const replay = h.since(mark);
      expect(replay.filter(({ sql }) => /"configuration_(?:sections|activations|revisions)"/u.test(sql))).toEqual([]);
      expect(routineCalls(replay, INVENTORY)).toEqual([]);
      expect(routineCalls(replay, REQUEST)).toEqual([]);
      expect(inserts(replay, 'configuration_validations')).toEqual([]);
      expect(h.counters).toEqual(counters);

      yield* h.verifyLanes();
      const ready = yield* h.validate(draft.revisionId, tenant);
      const activationInvocation = crypto.randomUUID();
      const operation = { kind: 'ACTIVATE', revisionId: draft.revisionId, validationId: ready.validationId } as const;
      const activated = yield* h.activate(operation, tenant, { actionInvocationId: activationInvocation });
      expect(activated).toEqual({ activationId: expect.any(String), generation: 1, revisionId: draft.revisionId });
      const before = h.statements.length;
      const again = yield* h.activate(operation, tenant, {
        actionInvocationId: activationInvocation,
        expectedGeneration: 0,
      });
      expect(again).toEqual(activated);
      const second = h.since(before);
      expect(inserts(second, 'configuration_activations')).toEqual([]);
      expect(routineCalls(second, INVENTORY)).toEqual([]);
      expect(headUpdates(second)).toEqual([]);
      expect(h.generation()).toBe(1);
    }),
  );

  it.effect('reads whether a named revision can be activated now without recording or requesting anything', () =>
    Effect.gen(function* revisionReadiness() {
      const h = yield* harness();
      const read = Effect.fn('test.readReadiness')(function* read(revisionId: string, target: ConfigurationTarget) {
        const mark = h.statements.length;
        const lanes = structuredClone(h.store().lanes);
        const readiness = yield* h.readiness(revisionId, target);
        const statements = h.since(mark);
        expect(statements.filter(({ sql }) => /^(?:insert|update|delete)/u.test(sql))).toEqual([]);
        expect(routineCalls(statements, REQUEST)).toEqual([]);
        expect(promotions(statements)).toEqual([]);
        expect(h.store().lanes).toEqual(lanes);
        // No row lock: the share-locking inventory would hold up activation's lane switch and the runner.
        expect(routineCalls(statements, INVENTORY)).toEqual([]);
        expect(routineCalls(statements, SNAPSHOT)).toHaveLength(
          readiness.state === 'UNKNOWN' || readiness.state === 'INELIGIBLE' ? 0 : 1,
        );
        return readiness;
      });
      expect(yield* read(laneUuid(99), tenant)).toEqual({ state: 'UNKNOWN' });

      const draft = yield* h.save(tenantOptions(queryChange), tenant);
      const assessed = { activeGeneration: 0, revisionId: draft.revisionId, target: tenant };
      expect(yield* read(draft.revisionId, tenant)).toEqual({
        ...assessed,
        problems: ['PROFILE_GENERATION_REQUIRED'],
        state: 'BLOCKED',
        warnings: [],
      });
      expect(h.store().rows.validations).toEqual([]);
      expect(h.store().lanes.filter(({ state }) => state === 'REQUESTED')).toEqual([]);

      // Validation requests the lanes; once sealed, the blocked verdict it recorded no longer holds.
      expect((yield* h.validate(draft.revisionId, tenant)).outcome).toBe('BLOCKED');
      yield* h.verifyLanes();
      expect(yield* read(draft.revisionId, tenant)).toEqual({
        ...assessed,
        state: 'VALIDATION_REQUIRED',
        warnings: [],
      });
      const ready = yield* h.validate(draft.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      expect(yield* read(draft.revisionId, tenant)).toEqual({
        ...assessed,
        state: 'READY',
        validationId: ready.validationId,
        warnings: [],
      });
      // The Tenant change is outside a Storefront target: validation refuses it there, and so does readiness.
      expect(yield* read(draft.revisionId, summerTarget)).toEqual({
        ...assessed,
        state: 'INELIGIBLE',
        target: summerTarget,
      });
      expect(yield* Effect.flip(h.validate(draft.revisionId, summerTarget))).toBeInstanceOf(InvalidConfigurationWrite);

      // READY names exactly what activation accepts; afterwards that validation is of a past generation.
      const operation = { kind: 'ACTIVATE', revisionId: draft.revisionId, validationId: ready.validationId } as const;
      expect(yield* h.activate(operation, tenant, { expectedGeneration: 0 })).toMatchObject({ generation: 1 });
      expect(yield* read(draft.revisionId, tenant)).toEqual({
        ...assessed,
        activeGeneration: 1,
        state: 'VALIDATION_REQUIRED',
        warnings: [],
      });
    }),
  );

  it.effect('never answers READY at a generation an activation committed during the read has replaced', () =>
    Effect.gen(function* readinessAcrossActivation() {
      const h = yield* harness();
      const draft = yield* h.save(tenantOptions(queryChange), tenant);
      const ready = yield* h.readyValidation(draft.revisionId, tenant);
      const before = structuredClone(h.store());
      const operation = { kind: 'ACTIVATE', revisionId: draft.revisionId, validationId: ready.validationId } as const;
      yield* h.activate(operation, tenant, { expectedGeneration: 0 });
      const after = h.store();
      // The read starts before the activation commits; the commit lands just before it reads the validation.
      h.replaceStore(before);
      h.interleave.before = ({ sql }) => {
        if (sql.startsWith('select') && sql.includes('"configuration_validations"')) {
          h.replaceStore(after);
          h.interleave.before = null;
        }
      };
      expect(yield* h.readiness(draft.revisionId, tenant)).toEqual({
        activeGeneration: 1,
        revisionId: draft.revisionId,
        state: 'VALIDATION_REQUIRED',
        target: tenant,
        warnings: [],
      });
      expect(yield* Effect.flip(h.activate(operation, tenant, { expectedGeneration: 0 }))).toBeInstanceOf(
        StaleGeneration,
      );
    }),
  );

  it.effect('answers READY only for a revision ACTIVATE accepts, so not for other business defaults', () =>
    Effect.gen(function* readinessDefaultsPin() {
      const h = yield* harness();
      const first = yield* h.save(tenantOptions(queryChange), tenant);
      yield* h.establish(first.revisionId, tenant);
      const next = yield* h.save(tenantOptions(titleProfileChange), tenant);
      // The active revision was activated under an earlier defaults release than the one the draft pins.
      for (const row of h.store().rows.revisions.filter(({ revisionId }) => revisionId === first.revisionId)) {
        row['businessDefaultsVersion'] = 'ontos-commerce-search-defaults-v0';
      }
      const ready = yield* h.readyValidation(next.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      expect(yield* h.readiness(next.revisionId, tenant)).toEqual({
        activeGeneration: 1,
        revisionId: next.revisionId,
        state: 'INELIGIBLE',
        target: tenant,
      });
      const operation = { kind: 'ACTIVATE', revisionId: next.revisionId, validationId: ready.validationId } as const;
      expect(yield* Effect.flip(h.activate(operation, tenant))).toBeInstanceOf(InvalidConfigurationWrite);
    }),
  );

  it.effect('answers per target, per current capability facts and per named problem', () =>
    Effect.gen(function* readinessCases() {
      const h = yield* harness();
      yield* h.save({ changes: lexicon('summer-only'), section: 'LEXICON' }, summerTarget);
      // Removing the only layer again leaves a revision that changes nothing, eligible for every target.
      const neutral = yield* h.save({ changes: [], section: 'LEXICON' }, summerTarget);
      yield* h.readyValidation(neutral.revisionId, tenant);
      const summerReady = yield* h.validate(neutral.revisionId, summerTarget);
      expect(summerReady.outcome).toBe('READY');
      const assessed = { activeGeneration: 0, revisionId: neutral.revisionId };
      // The latest validation is for the Storefront: the Tenant target needs its own.
      expect(yield* h.readiness(neutral.revisionId, tenant)).toEqual({
        ...assessed,
        state: 'VALIDATION_REQUIRED',
        target: tenant,
        warnings: [],
      });
      expect(yield* h.readiness(neutral.revisionId, summerTarget)).toEqual({
        ...assessed,
        state: 'READY',
        target: summerTarget,
        validationId: summerReady.validationId,
        warnings: [],
      });

      // A new adapter revision changes the basis at the same generation: the recorded validation no longer holds.
      const upgraded = {
        ...h.registry,
        read: Effect.succeed({
          ...h.inputs.capabilities,
          'content.publication': { adapterRevision: 'v2', kind: 'installed' } as const,
        }),
      };
      expect(yield* h.readiness(neutral.revisionId, summerTarget, upgraded)).toEqual({
        ...assessed,
        state: 'VALIDATION_REQUIRED',
        target: summerTarget,
        warnings: [],
      });

      // Revoked Catalog uses block with their own code, as the validation would record it.
      const revoked = {
        ...h.registry,
        scopeEvidence: (requestedScope: Parameters<typeof h.inputs.scopeFacts>[0]) =>
          Option.map(h.inputs.scopeFacts(requestedScope), (facts) => ({
            ...facts,
            catalog: { grants: [], protectedIdentityTerms: [], revision: 'revoked' },
          })),
      };
      expect(yield* h.readiness(neutral.revisionId, summerTarget, revoked)).toEqual({
        ...assessed,
        problems: ['CATALOG_USE_NOT_GRANTED'],
        state: 'BLOCKED',
        target: summerTarget,
        warnings: [],
      });
      expect(h.generation()).toBe(0);
    }),
  );

  it.effect('answers a revision of another Tenant exactly as a missing one, statement for statement', () =>
    Effect.gen(function* readinessForeignRevision() {
      const h = yield* harness();
      const own = yield* h.save(tenantOptions(queryChange), tenant);
      const foreign = laneUuid(98);
      const missing = laneUuid(99);
      for (const row of h.store().rows.revisions.filter(({ revisionId }) => revisionId === own.revisionId)) {
        h.store().rows.revisions.push({
          ...row,
          revisionId: foreign,
          tenantId: '5e0f4bd5-3c4a-4c4e-9a43-1d3e0f8e2b6a',
        });
      }
      const answer = Effect.fn('test.foreignAnswer')(function* answer(revisionId: string) {
        const mark = h.statements.length;
        const readiness = yield* h.readiness(revisionId, tenant);
        return {
          readiness,
          statements: h
            .since(mark)
            .map(({ params, sql }) => ({ params: params.map((value) => (value === revisionId ? 'ID' : value)), sql })),
        };
      });
      const foreignAnswer = yield* answer(foreign);
      expect(foreignAnswer.readiness).toEqual({ state: 'UNKNOWN' });
      expect(foreignAnswer).toEqual(yield* answer(missing));
    }),
  );

  it.effect('replaces and removes only the addressed lexicon and merchandising layers', () =>
    Effect.gen(function* replaceAndClearLayers() {
      const h = yield* harness();
      yield* h.save(tenantOptions(queryChange), tenant);
      yield* h.save({ changes: lexicon('other'), section: 'LEXICON' }, winterTarget);
      yield* h.save({ changes: lexicon('old'), section: 'LEXICON' }, summerTarget);
      yield* h.save({ rules: merchandising('other'), section: 'MERCHANDISING' }, winterTarget);
      const seeded = yield* h.save({ rules: merchandising('old'), section: 'MERCHANDISING' }, summerTarget);
      const lexReplaced = yield* h.save({ changes: lexicon('new'), section: 'LEXICON' }, summerTarget);
      const lexRemoved = yield* h.save({ changes: [], section: 'LEXICON' }, summerTarget);
      const merchReplaced = yield* h.save({ rules: merchandising('new'), section: 'MERCHANDISING' }, summerTarget);
      const merchRemoved = yield* h.save({ rules: [], section: 'MERCHANDISING' }, summerTarget);
      const bodies = (revisionId: string) => ({
        lexicon: storedSection(h.store(), revisionId, 'lexiconFingerprint'),
        merchandising: storedSection(h.store(), revisionId, 'merchandisingFingerprint'),
        options: storedSection(h.store(), revisionId, 'optionsFingerprint'),
      });
      const initial = bodies(seeded.revisionId);
      const winterLex = { ...winterTarget, changes: lexicon('other') };
      const winterMerch = { ...winterTarget, rules: merchandising('other') };
      const clearedLex = { layers: [winterLex], schemaVersion: 1 };
      expect(initial.lexicon).toEqual({
        layers: [winterLex, { ...summerTarget, changes: lexicon('old') }],
        schemaVersion: 1,
      });
      expect(initial.merchandising).toEqual({
        layers: [winterMerch, { ...summerTarget, rules: merchandising('old') }],
        schemaVersion: 1,
      });
      expect(bodies(lexReplaced.revisionId)).toEqual({
        ...initial,
        lexicon: { layers: [winterLex, { ...summerTarget, changes: lexicon('new') }], schemaVersion: 1 },
      });
      expect(bodies(lexRemoved.revisionId)).toEqual({ ...initial, lexicon: clearedLex });
      expect(bodies(merchReplaced.revisionId)).toEqual({
        ...initial,
        lexicon: clearedLex,
        merchandising: { layers: [winterMerch, { ...summerTarget, rules: merchandising('new') }], schemaVersion: 1 },
      });
      expect(bodies(merchRemoved.revisionId)).toEqual({
        ...initial,
        lexicon: clearedLex,
        merchandising: { layers: [winterMerch], schemaVersion: 1 },
      });
    }),
  );

  it.effect('rejects unknown persisted metric bindings without recording validation', () =>
    Effect.gen(function* malformedInventory() {
      const h = yield* harness();
      const draft = yield* h.save(tenantOptions({}), tenant);
      const [slice] = h.store().slices;
      expect(slice).toBeDefined();
      if (!slice) {
        return;
      }
      const invoker = scopedRoutineInvokerFromTransaction(() => Effect.succeed(inventoryRows(h.store())), {
        legalEntityId: '00000000-0000-4000-8000-000000000002',
        tenantId,
      });
      expect((yield* readConfigurationLaneInventory(invoker))[0]?.metric_layout).toEqual(slice.metricLayout);
      slice.metricLayout = { metricBindings: { priceKey: 'amount' }, metrics: [] };
      const error = yield* Effect.flip(readConfigurationLaneInventory(invoker));
      expect(error.message).toContain('priceKey');
      expect(yield* Effect.flip(h.validate(draft.revisionId, tenant))).toBeInstanceOf(
        ConfigurationPersistenceUnavailable,
      );
      expect(h.store().rows.validations).toEqual([]);
    }),
  );

  it.effect('records a rejected draft without requesting projection work for ungranted uses', () =>
    Effect.gen(function* refusedPreparation() {
      const h = yield* harness();
      const draft = yield* h.save(tenantOptions(profileChange), tenant);
      const assessmentInputs: ConfigurationAssessmentInputs = {
        ...h.inputs,
        scopeFacts: (requestedScope) =>
          Option.map(h.inputs.scopeFacts(requestedScope), (facts) => ({
            ...facts,
            catalog: { grants: [], protectedIdentityTerms: [], revision: 'revoked' },
          })),
      };
      const blocked = yield* h.validate(draft.revisionId, tenant, { assessmentInputs });
      expect(blocked.outcome).toBe('BLOCKED');
      expect(blocked.problems).toContain('CATALOG_USE_NOT_GRANTED');
      expect(h.store().rows.validations).toHaveLength(1);
      expect(routineCalls(h.statements, REQUEST)).toEqual([]);
      expect(h.counters.lanes).toBe(0);
      expect(h.generation()).toBe(0);
    }),
  );

  it.effect('records a blocked assessment as a decodable result and requests one fresh lane per slice', () =>
    Effect.gen(function* blockedAssessment() {
      const h = yield* harness();
      const draft = yield* h.save(tenantOptions({}), tenant);
      const withoutWinterFacts: ConfigurationAssessmentInputs = {
        ...h.inputs,
        scopeFacts: (candidate) =>
          candidate.storefrontAppId === winter ? Option.none() : h.inputs.scopeFacts(candidate),
      };
      const missing = h.statements.length;
      expect(
        yield* Effect.flip(h.validate(draft.revisionId, tenant, { assessmentInputs: withoutWinterFacts })),
      ).toBeInstanceOf(ConfigurationPersistenceUnavailable);
      expect(inserts(h.since(missing), 'configuration_validations')).toEqual([]);
      expect(routineCalls(h.since(missing), REQUEST)).toEqual([]);

      const mark = h.statements.length;
      const result = yield* h.validate(draft.revisionId, tenant);
      expect(yield* Schema.decodeUnknownEffect(ValidateSearchConfigurationResultSchema, strict)(result)).toEqual(
        result,
      );
      expect(result).toEqual({
        observedGeneration: 0,
        outcome: 'BLOCKED',
        problems: ['PROFILE_GENERATION_REQUIRED'],
        revisionId: draft.revisionId,
        validationId: expect.any(String),
        warnings: [],
      });
      const [row] = h.store().rows.validations;
      expect(row).toMatchObject({ outcome: 'BLOCKED', problems: ['PROFILE_GENERATION_REQUIRED'], warnings: [] });
      const requests = routineCalls(h.since(mark), REQUEST).map(({ params }) => {
        const [scopeTenant, sliceId, laneId, profileFingerprint, bindings] = decodeRequest(params.map(unwrap));
        return { bindings, laneId, profileFingerprint, scopeTenant, sliceId };
      });
      expect(requests.map(({ scopeTenant, sliceId }) => [scopeTenant, sliceId])).toEqual([
        [tenantId, sliceA1],
        [tenantId, sliceA2],
        [tenantId, sliceB1],
      ]);
      expect(requests.map(({ laneId }) => laneId)).toEqual([laneUuid(1), laneUuid(2), laneUuid(3)]);
      expect(requests.every(({ profileFingerprint }) => profileFingerprint !== 'legacy-profile')).toBe(true);
      expect(requests.map(({ bindings }) => bindings)).toEqual([{}, {}, {}]);
      expect(h.store().lanes.filter(({ state }) => state === 'REQUESTED')).toHaveLength(3);
    }),
  );

  it.effect('activates a rollback as a new validated activation of the historical revision', () =>
    Effect.gen(function* historicalRollback() {
      const h = yield* harness();
      const r1 = yield* h.save(tenantOptions({}), tenant);
      const first = yield* h.establish(r1.revisionId, tenant);
      const r2 = yield* h.save(tenantOptions(profileChange), tenant);
      yield* h.establish(r2.revisionId, tenant);
      const superseded = yield* h.validate(r1.revisionId, tenant);
      expect(superseded.outcome).toBe('BLOCKED');
      yield* h.verifyLanes();
      const fresh = yield* h.validate(r1.revisionId, tenant);
      expect(fresh.outcome).toBe('READY');
      const rollback = {
        activationId: first.activationId,
        kind: 'ROLLBACK',
        validationId: fresh.validationId,
      } as const;
      expect(
        yield* Effect.flip(h.activate({ ...rollback, validationId: superseded.validationId }, tenant)),
      ).toBeInstanceOf(StaleValidation);
      const restored = yield* h.activate(rollback, tenant);
      expect(restored).toEqual({ activationId: expect.any(String), generation: 3, revisionId: r1.revisionId });
      expect(activationRow(h.store(), restored.activationId)).toMatchObject({
        generation: 3,
        operation: 'ROLLBACK',
        sourceActivationId: first.activationId,
        validationId: fresh.validationId,
      });
      expect([sliceA1, sliceA2, sliceB1].map((sliceId) => servingOf(h.store(), sliceId))).toEqual(
        [sliceA1, sliceA2, sliceB1].map(
          (sliceId) => h.store().lanes.find((lane) => lane.sliceId === sliceId && lane.state === 'SERVING')?.laneId,
        ),
      );
    }),
  );

  it.effect('activates a rollback of a client-prepared draft head over current non-target layers', () =>
    Effect.gen(function* preparedRollback() {
      const h = yield* harness();
      const base = yield* h.save(tenantOptions({}), tenant);
      yield* h.establish(base.revisionId, tenant);
      const original = yield* h.save(summerOptions(queryChange), summerTarget);
      const source = yield* h.establish(original.revisionId, summerTarget);
      const winterLayer = decodeLayer({ ...winterTarget, options: { autocompleteEnabled: false } });
      const newerWinter = yield* h.save({ options: [winterLayer], section: 'OPTIONS' }, winterTarget);
      yield* h.establish(newerWinter.revisionId, winterTarget);
      const winterPointer = servingOf(h.store(), sliceB1);
      const replaced = yield* h.save(summerOptions({ autocompleteEnabled: false }), summerTarget);
      yield* h.establish(replaced.revisionId, summerTarget);
      const prepared = yield* h.save(summerOptions(queryChange), summerTarget);
      const validation = yield* h.readyValidation(prepared.revisionId, summerTarget);
      const mark = h.statements.length;
      const restored = yield* h.activate(
        { activationId: source.activationId, kind: 'ROLLBACK', validationId: validation.validationId },
        summerTarget,
      );
      expect(restored).toEqual({ activationId: expect.any(String), generation: 5, revisionId: prepared.revisionId });
      expectLockedResolution(h.since(mark));
      const section = Schema.decodeUnknownSync(OptionsSectionSchema)(
        storedSection(h.store(), restored.revisionId, 'optionsFingerprint'),
      );
      const resolve = (storefrontAppId: string) =>
        resolveEffectivePolicy({
          businessDefaults: discoveryDefaultsV1,
          revisionId: restored.revisionId,
          scope: { languageTag: 'en', storefrontAppId, tenantId },
          section,
        });
      expect((yield* resolve(summer)).options).toMatchObject({ autocompleteEnabled: true, wordPrefixEnabled: false });
      expect((yield* resolve(winter)).options).toMatchObject({ autocompleteEnabled: false, wordPrefixEnabled: true });
      expect(servingOf(h.store(), sliceB1)).toBe(winterPointer);
      const revision = h.store().rows.revisions.find((row) => row['revisionId'] === restored.revisionId);
      const previous = h.store().rows.revisions.find((row) => row['revisionId'] === replaced.revisionId);
      expect(revision).toMatchObject({
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        lexiconFingerprint: previous?.['lexiconFingerprint'],
        merchandisingFingerprint: previous?.['merchandisingFingerprint'],
      });
      expect(section.layers).toContainEqual(winterLayer);
      expect(activationRow(h.store(), restored.activationId)).toMatchObject({
        operation: 'ROLLBACK',
        sourceActivationId: source.activationId,
        target: { kind: 'STOREFRONT', storefrontAppId: summer },
      });
    }),
  );

  it.effect('resets a target to its inherited configuration and keeps the pinned defaults', () =>
    Effect.gen(function* resetTarget() {
      const h = yield* harness();
      const base = yield* h.save(tenantOptions({}), tenant);
      yield* h.establish(base.revisionId, tenant);
      const custom = yield* h.save(summerOptions(queryChange), summerTarget);
      yield* h.establish(custom.revisionId, summerTarget);
      const historicalReset = yield* h.save({ options: [], section: 'OPTIONS' }, summerTarget);
      const unvalidated = yield* h.save({ options: [], section: 'OPTIONS' }, summerTarget);
      yield* h.readyValidation(historicalReset.revisionId, summerTarget);
      const markRejected = h.statements.length;
      expect(yield* Effect.flip(h.activate({ kind: 'RESET' }, summerTarget))).toBeInstanceOf(StaleValidation);
      const rejected = h.since(markRejected);
      expectLockedResolution(rejected);
      expect(inserts(rejected, 'configuration_activations')).toEqual([]);
      expect(inserts(rejected, 'lexicon_rule_retirements')).toEqual([]);
      expect(routineCalls(rejected, INVENTORY)).toEqual([]);
      expect(headUpdates(rejected)).toEqual([]);
      expect(h.generation()).toBe(2);
      yield* h.readyValidation(unvalidated.revisionId, summerTarget);
      const invocation = crypto.randomUUID();
      const firstReset = h.statements.length;
      const reset = yield* h.activate({ kind: 'RESET' }, summerTarget, { actionInvocationId: invocation });
      expectLockedResolution(h.since(firstReset));
      expect(reset).toEqual({ activationId: expect.any(String), generation: 3, revisionId: unvalidated.revisionId });
      expect(activationRow(h.store(), reset.activationId)).toMatchObject({ operation: 'RESET' });
      expect(h.store().rows.revisions.find((row) => row['revisionId'] === reset.revisionId)).toMatchObject({
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
      });

      const layered = yield* h.save(summerOptions(queryChange), summerTarget);
      yield* h.readyValidation(layered.revisionId, summerTarget);
      const mark = h.statements.length;
      expect(yield* Effect.flip(h.activate({ kind: 'RESET' }, summerTarget))).toBeInstanceOf(InvalidConfigurationWrite);
      expect(inserts(h.since(mark), 'configuration_activations')).toEqual([]);
      expect(headUpdates(h.since(mark))).toEqual([]);
      expect(h.generation()).toBe(3);
      yield* h.establish(layered.revisionId, summerTarget);
      const replayMark = h.statements.length;
      const replayOptions = { actionInvocationId: invocation, expectedGeneration: 2 };
      expect(yield* h.activate({ kind: 'RESET' }, summerTarget, replayOptions)).toEqual(reset);
      expectLockedResolution(h.since(replayMark));
      expect(routineCalls(h.since(replayMark), INVENTORY)).toEqual([]);
      expect(yield* Effect.flip(h.activate({ kind: 'RESET' }, winterTarget, replayOptions))).toBeInstanceOf(
        InvocationConflict,
      );
      expect(h.generation()).toBe(4);
    }),
  );

  it.effect('pins the current defaults for a new Tenant', () =>
    Effect.gen(function* newTenant() {
      const h = yield* harness(() => true, 'new');
      const draft = yield* h.save(tenantOptions({}), tenant);
      expect(h.store().rows.heads[0]).toMatchObject({ initialDefaultsVersion: BusinessDefaultsCatalog.currentVersion });
      expect(h.store().rows.revisions[0]).toMatchObject({
        businessDefaultsVersion: BusinessDefaultsCatalog.currentVersion,
        revisionId: draft.revisionId,
      });
    }),
  );
  it.effect('binds a defaults adoption to the pin of the validated draft head', () =>
    Effect.gen(function* adoptDefaults() {
      const h = yield* harness();
      const base = yield* h.save(summerOptions({ autocompleteEnabled: false }), summerTarget);
      yield* h.establish(base.revisionId, summerTarget);
      expect(h.store().rows.revisions[0]).toMatchObject({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION });
      const version = BusinessDefaultsCatalog.currentVersion;
      const adoption = yield* h.save({ section: 'DEFAULTS_ADOPTION', version }, tenant);
      expect(yield* h.run((commands) => commands.draftAuditEvidence(adoption.revisionId))).toMatchObject({
        businessDefaultsVersion: version,
        operation: 'DEFAULTS_ADOPTION',
        previousRevisionId: base.revisionId,
        target: tenant,
      });
      expect(storedSection(h.store(), adoption.revisionId, 'optionsFingerprint')).toEqual(
        storedSection(h.store(), base.revisionId, 'optionsFingerprint'),
      );
      const { validationId } = yield* h.readyValidation(adoption.revisionId, tenant);
      const other = 'unsupported';
      expect(
        yield* Effect.flip(h.activate({ kind: 'ADOPT_DEFAULTS', validationId, version: other }, tenant)),
      ).toBeInstanceOf(InvalidConfigurationWrite);
      const invocation = crypto.randomUUID();
      const adopt = { kind: 'ADOPT_DEFAULTS', validationId, version } as const;
      const mark = h.statements.length;
      const adopted = yield* h.activate(adopt, tenant, { actionInvocationId: invocation });
      expectLockedResolution(h.since(mark));
      expect(adopted).toEqual({ activationId: expect.any(String), generation: 2, revisionId: adoption.revisionId });
      expect(activationRow(h.store(), adopted.activationId)).toMatchObject({ operation: 'ADOPT_DEFAULTS' });
      expect(yield* h.activate(adopt, tenant, { actionInvocationId: invocation, expectedGeneration: 1 })).toEqual(
        adopted,
      );
      expect(
        yield* Effect.flip(
          h.activate({ ...adopt, version: other }, tenant, { actionInvocationId: invocation, expectedGeneration: 1 }),
        ),
      ).toBeInstanceOf(InvocationConflict);
      for (const rejected of [other, version, BUSINESS_DEFAULTS_VERSION]) {
        expect(yield* Effect.flip(h.save({ section: 'DEFAULTS_ADOPTION', version: rejected }, tenant))).toBeInstanceOf(
          InvalidConfigurationWrite,
        );
      }
    }),
  );

  it.effect('never lets a Storefront validation or activation change another scope', () =>
    Effect.gen(function* storefrontScope() {
      const h = yield* harness();
      const r1 = yield* h.save(tenantOptions({}), tenant);
      yield* h.establish(r1.revisionId, tenant);
      const r2 = yield* h.save(tenantOptions(profileChange), tenant);
      const r3 = yield* h.save(summerOptions(titleProfileChange), summerTarget);
      const refused = h.statements.length;
      expect(yield* Effect.flip(h.validate(r3.revisionId, summerTarget))).toBeInstanceOf(InvalidConfigurationWrite);
      expect(inserts(h.since(refused), 'configuration_validations')).toEqual([]);
      expect(routineCalls(h.since(refused), INVENTORY)).toEqual([]);
      expect(routineCalls(h.since(refused), REQUEST)).toEqual([]);

      yield* h.establish(r2.revisionId, tenant);
      const winterServing = servingOf(h.store(), sliceB1);
      const mark = h.statements.length;
      const activated = yield* h.establish(r3.revisionId, summerTarget);
      expect(activated.generation).toBe(3);
      const window = h.since(mark);
      expect(routineCalls(window, REQUEST).map(({ params }) => params[1])).toEqual([sliceA1, sliceA2]);
      expect(promotions(window).map((laneId) => laneSlice(h.store(), laneId))).toEqual([sliceA1, sliceA2]);
      expect(servingOf(h.store(), sliceB1)).toBe(winterServing);
    }),
  );

  it.effect('rolls back if an already-serving seal expires while the last promotion waits', () =>
    Effect.gen(function* expiredDuringSwitch() {
      const h = yield* harness(
        (lane, store) => lane.laneId !== laneUuid(1) || servingOf(store, sliceB1) !== laneUuid(3),
      );
      const { revisionId } = yield* h.save(tenantOptions({}), tenant);
      const { validationId } = yield* h.readyValidation(revisionId, tenant);
      // The runner already switched the first slice. Expiry hides its lane, not the serving pointer.
      expect(promoteLane(h.store(), [tenantId, laneUuid(1), {}], new Set())).toEqual([{ applied: true }]);
      const operation = { kind: 'ACTIVATE', revisionId, validationId } as const;
      expect(yield* Effect.flip(h.activate(operation, tenant))).toBeInstanceOf(StaleValidation);
      const attempt = lastTransaction(h.statements);
      expect(promotions(attempt)).toEqual([laneUuid(2), laneUuid(3)]);
      expect(attempt.at(-1)?.sql).toBe('ROLLBACK');
      expect(h.generation()).toBe(0);
      expect(h.store().rows.activations).toEqual([]);
      expect([sliceA1, sliceA2, sliceB1].map((sliceId) => servingOf(h.store(), sliceId))).toEqual([
        laneUuid(1),
        legacyLane(sliceA2),
        legacyLane(sliceB1),
      ]);
    }),
  );

  it.effect('rechecks serving seals after the head write even when no lane needs promotion', () =>
    Effect.gen(function* expiredWithoutSwitch() {
      const h = yield* harness((lane, store) => lane.sliceId !== sliceA2 || store.rows.activations.length < 2);
      const initial = yield* h.save(tenantOptions({}), tenant);
      yield* h.establish(initial.revisionId, tenant);
      const { revisionId } = yield* h.save(summerOptions(queryChange), summerTarget);
      const { outcome, validationId } = yield* h.validate(revisionId, summerTarget);
      expect(outcome).toBe('READY');
      const operation = { kind: 'ACTIVATE', revisionId, validationId } as const;
      expect(yield* Effect.flip(h.activate(operation, summerTarget))).toBeInstanceOf(StaleValidation);
      const attempt = lastTransaction(h.statements);
      expect(headUpdates(attempt)).toHaveLength(1);
      expect(promotions(attempt)).toEqual([]);
      expect(attempt.at(-1)?.sql).toBe('ROLLBACK');
      expect(h.generation()).toBe(1);
      expect(h.store().rows.activations).toHaveLength(1);
    }),
  );

  it.effect('switches lanes after the activation and head writes of the same transaction, or not at all', () =>
    Effect.gen(function* atomicActivation() {
      const h = yield* harness();
      const r1 = yield* h.save(tenantOptions({}), tenant);
      const ready = yield* h.readyValidation(r1.revisionId, tenant);
      yield* h.activate({ kind: 'ACTIVATE', revisionId: r1.revisionId, validationId: ready.validationId }, tenant);
      const committed = lastTransaction(h.statements);
      const position = (predicate: (statement: Statement) => boolean) => committed.findIndex(predicate);
      const lock = position(({ sql }) => sql.includes('"configuration_heads"') && sql.endsWith(' for update'));
      const inventory = position(({ sql }) => sql.includes(`"${INVENTORY}"(`));
      const insert = position(({ sql }) => sql.startsWith('insert into "commerce_search"."configuration_activations"'));
      const head = position((statement) => headUpdates([statement]).length === 1);
      const promoted = committed.flatMap(({ sql }, index) =>
        sql.includes('promote_configuration_lane') ? [index] : [],
      );
      expect(lock).toBeGreaterThan(0);
      expect([lock < inventory, inventory < insert, insert < head, promoted.every((index) => index > head)]).toEqual([
        true,
        true,
        true,
        true,
      ]);
      expect(promotions(committed).map((laneId) => laneSlice(h.store(), laneId))).toEqual([sliceA1, sliceA2, sliceB1]);
      expect(committed.at(-1)?.sql).toBe('COMMIT');

      const r2 = yield* h.save(tenantOptions(profileChange), tenant);
      const changed = yield* h.readyValidation(r2.revisionId, tenant);
      const refused = h.store().lanes.find(({ sliceId, state }) => sliceId === sliceA2 && state === 'VERIFIED');
      h.refusedPromotions.add(refused?.laneId ?? '');
      const servingBefore = [sliceA1, sliceA2, sliceB1].map((sliceId) => servingOf(h.store(), sliceId));
      const operation = { kind: 'ACTIVATE', revisionId: r2.revisionId, validationId: changed.validationId } as const;
      expect(yield* Effect.flip(h.activate(operation, tenant))).toBeInstanceOf(StaleValidation);
      const failed = lastTransaction(h.statements);
      expect(inserts(failed, 'configuration_activations')).toHaveLength(1);
      expect(headUpdates(failed)).toHaveLength(1);
      expect(promotions(failed).map((laneId) => laneSlice(h.store(), laneId))).toEqual([sliceA1, sliceA2]);
      expect(failed.at(-1)?.sql).toBe('ROLLBACK');
      expect(h.generation()).toBe(1);
      expect(h.store().rows.activations).toHaveLength(1);
      expect([sliceA1, sliceA2, sliceB1].map((sliceId) => servingOf(h.store(), sliceId))).toEqual(servingBefore);
    }),
  );

  it.effect('activates the fix of an active revision that activation now refuses', () =>
    Effect.gen(function* fixRefusedConfiguration() {
      const h = yield* harness();
      const initial = yield* h.save(tenantOptions({}), tenant);
      const live = yield* h.establish(initial.revisionId, tenant);
      const refused = yield* h.save(tenantOptions({ autocompleteLimits: { products: 25 } }), tenant);
      expect(yield* h.validate(refused.revisionId, tenant)).toMatchObject({
        outcome: 'BLOCKED',
        problems: ['UNSUPPORTED_LIMIT'],
      });
      // Activated before the bound existed: the active generation's activation names the refused revision.
      for (const row of h.store().rows.activations.filter(({ activationId }) => activationId === live.activationId)) {
        row['revisionId'] = refused.revisionId;
      }
      const fix = yield* h.save(tenantOptions({ autocompleteLimits: { products: 24 } }), tenant);
      expect(yield* h.establish(fix.revisionId, tenant)).toEqual({
        activationId: expect.any(String),
        generation: 2,
        revisionId: fix.revisionId,
      });
    }),
  );

  it.effect('reads back the revision before and after each save and activation as its audit evidence', () =>
    Effect.gen(function* auditEvidence() {
      const h = yield* harness();
      const first = yield* h.save(tenantOptions({}), tenant);
      const live = yield* h.establish(first.revisionId, tenant);
      const shop = yield* h.save(summerOptions(queryChange), summerTarget);
      const shopLive = yield* h.establish(shop.revisionId, summerTarget);
      const evidence = yield* h.run((commands) =>
        Effect.all(
          [
            commands.draftAuditEvidence(first.revisionId),
            commands.activationAuditEvidence(live.activationId),
            commands.draftAuditEvidence(shop.revisionId),
            commands.activationAuditEvidence(shopLive.activationId),
          ],
          { concurrency: 1 },
        ),
      );
      expect(evidence).toStrictEqual([
        { operation: 'OPTIONS', revisionId: first.revisionId, target: tenant },
        { operation: 'ACTIVATE', revisionId: first.revisionId, target: tenant },
        {
          operation: 'OPTIONS',
          previousRevisionId: first.revisionId,
          revisionId: shop.revisionId,
          target: summerTarget,
        },
        {
          operation: 'ACTIVATE',
          previousRevisionId: first.revisionId,
          revisionId: shop.revisionId,
          target: summerTarget,
        },
      ]);
      const unknownRevision = yield* Effect.flip(h.run((commands) => commands.draftAuditEvidence(crypto.randomUUID())));
      expect(unknownRevision).toBeInstanceOf(ConfigurationPersistenceUnavailable);
    }),
  );
});

const functionSql = (name: string) =>
  CONFIGURATION_LANE_ROUTINE_SQL.split(`CREATE FUNCTION commerce_search.${name}(`)[1]?.split('REVOKE ALL')[0] ?? '';
const returnedQuery = (body: string) => body.slice(body.indexOf('RETURN QUERY'), body.indexOf('END;'));
const tenantOnlyGuard =
  "IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;";

const pointers = (store: Store) =>
  store.slices.map(({ categoryUnitId = null, contentUnitId = null, sliceId }) => ({
    categoryUnitId,
    contentUnitId,
    sliceId,
  }));
const servingUnit = (store: Store, storefrontAppId: string, group: string, profileFingerprint?: string) =>
  store.groupUnits.find(
    (unit) =>
      unit.storefrontAppId === storefrontAppId &&
      unit.group === group &&
      unit.state === 'SERVING' &&
      (profileFingerprint === undefined || unit.profileFingerprint === profileFingerprint),
  )?.unitId ?? null;

/*
 * D26 design section 4: a validated candidate requests and holds the group units it needs, and its activation points
 * every assessed slice at exactly the serving units its readiness named, also when only a group profile changed.
 */
describe('configuration group units', () => {
  it.effect('waits for a new group profile to serve, then switches the pointers with the activation', () =>
    Effect.gen(function* switchesGroupPointers() {
      const h = yield* harness();
      const initial = yield* h.save(tenantOptions(queryChange), tenant);
      yield* h.establish(initial.revisionId, tenant);
      const [summerCategories, summerContent, winterContent] = [
        servingUnit(h.store(), summer, 'CATEGORIES'),
        servingUnit(h.store(), summer, 'CONTENT'),
        servingUnit(h.store(), winter, 'CONTENT'),
      ];
      expect(pointers(h.store())).toEqual([
        { categoryUnitId: summerCategories, contentUnitId: summerContent, sliceId: sliceA1 },
        { categoryUnitId: summerCategories, contentUnitId: summerContent, sliceId: sliceA2 },
        {
          categoryUnitId: servingUnit(h.store(), winter, 'CATEGORIES'),
          contentUnitId: winterContent,
          sliceId: sliceB1,
        },
      ]);

      // A Content title typo change is a new Content profile only: its units are requested and the draft waits.
      const retyped = yield* h.save(
        tenantOptions({ fields: [{ key: { kind: 'CONTENT_TITLE' }, typo: false }] }),
        tenant,
      );
      const mark = h.statements.length;
      const blocked = yield* h.validate(retyped.revisionId, tenant);
      expect([blocked.outcome, blocked.problems]).toEqual(['BLOCKED', ['GROUP_GENERATION_REQUIRED']]);
      expect(routineCalls(h.since(mark), REQUEST)).toEqual([]);
      expect(routineCalls(h.since(mark), REQUEST_GROUP_UNIT)).toHaveLength(6);
      const requested = h.store().groupUnits.filter(({ state }) => state === 'REQUESTED');
      expect(requested.map(({ group, storefrontAppId }) => `${storefrontAppId}:${group}`)).toEqual([
        `${summer}:CONTENT`,
        `${winter}:CONTENT`,
      ]);
      yield* h.verifyLanes();
      const ready = yield* h.validate(retyped.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      // Nothing moves before the activation.
      expect(pointers(h.store())[0]).toEqual({
        categoryUnitId: summerCategories,
        contentUnitId: summerContent,
        sliceId: sliceA1,
      });
      yield* h.activate({ kind: 'ACTIVATE', revisionId: retyped.revisionId, validationId: ready.validationId }, tenant);
      const [newSummer, newWinter] = requested.map(({ unitId }) => unitId);
      expect(pointers(h.store())).toEqual([
        { categoryUnitId: summerCategories, contentUnitId: newSummer, sliceId: sliceA1 },
        { categoryUnitId: summerCategories, contentUnitId: newSummer, sliceId: sliceA2 },
        { categoryUnitId: servingUnit(h.store(), winter, 'CATEGORIES'), contentUnitId: newWinter, sliceId: sliceB1 },
      ]);

      // A group the candidate no longer answers loses its pointer at the activation.
      const off = yield* h.save(
        tenantOptions({ autocompleteLimits: { content: 0 }, fullSearch: { content: false } }),
        tenant,
      );
      yield* h.establish(off.revisionId, tenant);
      expect(pointers(h.store()).map(({ contentUnitId }) => contentUnitId)).toEqual([null, null, null]);
    }),
  );

  it.effect('adopts newer defaults only once the units they change serve, keeping every override as it was', () =>
    Effect.gen(function* adoptWithRebuild() {
      const h = yield* harness();
      const initial = yield* h.save(tenantOptions({}), tenant);
      yield* h.establish(initial.revisionId, tenant);
      // Summer states the v1 Content text default explicitly and overrides autocomplete; winter inherits everything.
      const contentTextOff = { enabled: false, key: { kind: 'CONTENT_TEXT' } } as const;
      const shop = yield* h.save(summerOptions({ autocompleteEnabled: false, fields: [contentTextOff] }), summerTarget);
      yield* h.establish(shop.revisionId, summerTarget);
      const [summerContent, winterContent] = [
        servingUnit(h.store(), summer, 'CONTENT'),
        servingUnit(h.store(), winter, 'CONTENT'),
      ];
      const version = BusinessDefaultsCatalog.currentVersion;
      const adoption = yield* h.save({ section: 'DEFAULTS_ADOPTION', version }, tenant);

      // Only winter's Content profile changes (its text joins): its unit is requested, no Product lane is, and the
      // adoption waits while the old units keep answering.
      const mark = h.statements.length;
      const blocked = yield* h.validate(adoption.revisionId, tenant);
      expect([blocked.outcome, blocked.problems]).toEqual(['BLOCKED', ['GROUP_GENERATION_REQUIRED']]);
      expect(routineCalls(h.since(mark), REQUEST)).toEqual([]);
      const requested = h.store().groupUnits.filter(({ state }) => state === 'REQUESTED');
      expect(requested.map(({ group, storefrontAppId }) => `${storefrontAppId}:${group}`)).toEqual([
        `${winter}:CONTENT`,
      ]);
      expect(
        yield* Effect.flip(h.activate({ kind: 'ADOPT_DEFAULTS', validationId: blocked.validationId, version }, tenant)),
      ).toBeInstanceOf(StaleValidation);
      expect(h.generation()).toBe(2);

      yield* h.verifyLanes();
      const ready = yield* h.validate(adoption.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      yield* h.activate({ kind: 'ADOPT_DEFAULTS', validationId: ready.validationId, version }, tenant);
      expect(h.generation()).toBe(3);
      const contentPointer = (sliceId: string) =>
        pointers(h.store()).find((pointer) => pointer.sliceId === sliceId)?.contentUnitId;
      expect([contentPointer(sliceA1), contentPointer(sliceB1)]).toEqual([summerContent, requested[0]?.unitId]);
      expect(contentPointer(sliceB1)).not.toBe(winterContent);

      // The adopted revision resolves the new pin over the very layers the Tenant had.
      const section = Schema.decodeUnknownSync(OptionsSectionSchema)(
        storedSection(h.store(), adoption.revisionId, 'optionsFingerprint'),
      );
      const effective = (storefrontAppId: string) =>
        resolveEffectivePolicy({
          businessDefaults: discoveryDefaultsV2,
          revisionId: adoption.revisionId,
          scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({ languageTag: 'en', storefrontAppId, tenantId }),
          section,
        }).pipe(
          Effect.map(({ options }) => ({
            autocomplete: options.autocompleteEnabled,
            contentText: options.fields.find(({ key }) => key.kind === 'CONTENT_TEXT')?.enabled,
          })),
        );
      expect(yield* effective(summer)).toEqual({ autocomplete: false, contentText: false });
      expect(yield* effective(winter)).toEqual({ autocomplete: true, contentText: true });
    }),
  );

  it.effect('refuses an activation whose validated unit no longer serves, and points at nothing', () =>
    Effect.gen(function* refusesRetiredUnit() {
      const h = yield* harness();
      const initial = yield* h.save(tenantOptions(queryChange), tenant);
      yield* h.establish(initial.revisionId, tenant);
      const before = pointers(h.store());
      const retyped = yield* h.save(
        tenantOptions({ fields: [{ key: { kind: 'CONTENT_TITLE' }, typo: false }] }),
        tenant,
      );
      const ready = yield* h.readyValidation(retyped.revisionId, tenant);
      expect(ready.outcome).toBe('READY');
      // The runner retired one of the validated units after the validation.
      const store = h.store();
      store.groupUnits = store.groupUnits.filter(
        ({ state, storefrontAppId, unitId }) =>
          storefrontAppId !== winter || state !== 'SERVING' || unitId === servingUnit(store, winter, 'CATEGORIES'),
      );
      const mark = h.statements.length;
      const activation = {
        kind: 'ACTIVATE',
        revisionId: retyped.revisionId,
        validationId: ready.validationId,
      } as const;
      expect(yield* Effect.flip(h.activate(activation, tenant))).toBeInstanceOf(StaleValidation);
      expect(routineCalls(h.since(mark), POINT_GROUP_UNITS)).toEqual([]);
      expect(h.since(mark).at(-1)?.sql).toBe('ROLLBACK');
      expect(pointers(h.store())).toEqual(before);
    }),
  );
});

describe('configuration lane routines', () => {
  const signatures = {
    [configurationLaneRoutines.inventory.name]: 'uuid',
    [configurationLaneRoutines.promote.name]: 'uuid, uuid, jsonb',
    [configurationLaneRoutines.request.name]: 'uuid, uuid, uuid, text, jsonb',
    [configurationLaneRoutines.snapshot.name]: 'uuid',
  };

  it('renders tenant-only SECURITY DEFINER routines without a seller predicate', () => {
    for (const [name, types] of Object.entries(signatures)) {
      const body = functionSql(name);
      const signature = `commerce_search.${name}(${types})`;
      expect(body).toContain(tenantOnlyGuard);
      expect(body).toContain('LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
      expect(body).not.toContain('selling_legal_entity_id');
      expect(CONFIGURATION_LANE_ROUTINE_SQL).toContain(`CREATE FUNCTION ${signature}\n`);
      expect(CONFIGURATION_LANE_ROUTINE_SQL).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
      expect(CONFIGURATION_LANE_ROUTINE_SQL).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`);
    }
    expect(CONFIGURATION_LANE_ROUTINE_SQL.split('--> statement-breakpoint')).toHaveLength(21);
    // The group unit routines take the seller, storefront and language only from the live slice they name.
    const groupSignatures = {
      [configurationLaneRoutines.groupUnits.name]: 'uuid',
      [configurationLaneRoutines.pointGroupUnits.name]: 'uuid, uuid, uuid, uuid',
      [configurationLaneRoutines.requestGroupUnit.name]: 'uuid, uuid, uuid, text, text, jsonb, text',
    };
    for (const [name, types] of Object.entries(groupSignatures)) {
      const body = functionSql(name);
      const signature = `commerce_search.${name}(${types})`;
      expect(body).toContain(tenantOnlyGuard);
      expect(body).toContain('LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
      expect(body).not.toMatch(/selling_legal_entity_id = \$/u);
      expect(CONFIGURATION_LANE_ROUTINE_SQL).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
      expect(CONFIGURATION_LANE_ROUTINE_SQL).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`);
    }
    // A pointer names only a serving unit of its group, and the pointed units are held on their own rows.
    const point = functionSql(configurationLaneRoutines.pointGroupUnits.name);
    expect(point).toContain("u.group_kind = 'CATEGORIES' AND u.state = 'SERVING'");
    expect(point).toContain("u.group_kind = 'CONTENT' AND u.state = 'SERVING'");
    expect(point).toMatch(/held AS \(\s+UPDATE commerce_search\.discovery_group_units u SET held_until = /u);
    expect(point).toContain('AND ($3 IS NULL OR EXISTS (SELECT 1 FROM held h WHERE h.unit_id = $3))');
    expect(functionSql(configurationLaneRoutines.requestGroupUnit.name)).toContain(
      "'REQUESTED', '{}'::jsonb, clock_timestamp() + interval '1 day'",
    );
    const inventory = functionSql(configurationLaneRoutines.inventory.name);
    expect(inventory).toContain(
      'RETURNS TABLE (slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb)',
    );
    expect(inventory).toContain(
      "LEFT JOIN commerce_search.slice_lanes l\n      ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'",
    );
    expect(inventory).toContain("WHERE s.tenant_id = $1 AND s.state <> 'RETIRED'");
    expect(inventory).toContain('FOR SHARE OF s');
    // The snapshot returns the inventory's rows from the same query and takes no row lock at all.
    const snapshot = functionSql(configurationLaneRoutines.snapshot.name);
    expect(returnedQuery(snapshot)).toBe(returnedQuery(inventory));
    expect(snapshot.slice(0, snapshot.indexOf('$routine$'))).toBe(inventory.slice(0, inventory.indexOf('$routine$')));
    expect(snapshot).not.toMatch(/\bFOR (?:SHARE|UPDATE|NO KEY UPDATE|KEY SHARE)\b|PERFORM/u);
    const promote = functionSql(configurationLaneRoutines.promote.name);
    expect(promote).toContain("l.lane_id = $2 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $3");
    expect(promote).toContain('FOR UPDATE OF s;');
    expect(promote).toContain("SET serving_lane_id = p.lane_id, state = 'ACTIVE'");
    expect(promote).toContain("SET state = 'RETIRED'");
    const request = functionSql(configurationLaneRoutines.request.name);
    expect(request).toContain("SELECT $1, s.slice_id, $3, $4, 'REQUESTED', $5");
    expect(request).toContain('s.slice_id = $2\n    FOR UPDATE OF s;');
    expect(request).toContain('ON CONFLICT DO NOTHING\n    RETURNING true');
  });

  it.effect('passes only the verified Tenant and the inputs in declaration order', () =>
    Effect.gen(function* bindings() {
      const dialect = new PgDialect();
      const rendered: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const invoker = scopedRoutineInvokerFromTransaction(
        (statement) => {
          rendered.push(dialect.sqlToQuery(statement));
          return Effect.succeed([]);
        },
        { legalEntityId: '00000000-0000-4000-8000-000000000002', tenantId },
      );
      const binding = { 'a.123456789abc': '10000000-0000-4000-8000-000000000001' };
      const laneId = laneUuid(7);
      expect(yield* readConfigurationLaneInventory(invoker)).toEqual([]);
      yield* requestConfigurationLane(invoker, {
        attributeRoleBindings: binding,
        laneId,
        profileFingerprint: 'profile',
        sliceId: sliceA1,
      });
      yield* promoteConfigurationLane(invoker, { attributeRoleBindings: binding, laneId });
      const boundJson = expect.objectContaining({ oid: 3802, value: binding });
      expect(rendered).toEqual([
        { params: [tenantId], sql: `select * from "commerce_search"."${INVENTORY}"($1::uuid)` },
        {
          params: [tenantId, sliceA1, laneId, 'profile', boundJson],
          sql: `select * from "commerce_search"."${REQUEST}"($1::uuid, $2::uuid, $3::uuid, $4::text, $5::jsonb)`,
        },
        {
          params: [tenantId, laneId, boundJson],
          sql: 'select * from "commerce_search"."commerce_search_promote_configuration_lane"($1::uuid, $2::uuid, $3::jsonb)',
        },
      ]);
    }),
  );
});
