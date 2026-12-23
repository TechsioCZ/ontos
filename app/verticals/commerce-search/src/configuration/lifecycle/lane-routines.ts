import { groupOfSlice, registrationPattern } from '../../projection/groups/page-choice.sql.ts';
import { defineScopedRoutine } from '@app/core-runtime';
import type { CoreSearchStructuredProfile, ScopedRoutineInvoker, ScopedRoutineParameter } from '@app/core-runtime';
import {
  compareCoreSearchText,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Option, Schema } from 'effect';

import { SearchLanguageTagSchema } from '../../../shared/configuration/policy.ts';
import { contentPageChoice, ContentPageChoiceSchema } from '../../projection/groups/page-choice.ts';
import type { ContentPageChoice } from '../../projection/groups/page-choice.ts';
import {
  ReadinessGroupUnitIdSchema,
  ReadinessLaneIdSchema,
  ReadinessSliceIdSchema,
  ReadinessSliceStateSchema,
} from './contracts.ts';

/**
 * Configuration actions run in a Tenant-wide session (no seller), while the runner routines are
 * seller-scoped. These routines are callable only from a Tenant-wide session and cover the
 * slices of every seller of the Tenant.
 */
const SCHEMA = 'commerce_search';
const tenant = { source: 'tenantId', type: 'uuid' } as const;
const uuid = { source: 'input', type: 'uuid' } as const;
const text = { source: 'input', type: 'text' } as const;
const json = { source: 'input', type: 'jsonb' } as const;
const applied = 'applied boolean';

const tenantOnlyGuard =
  "IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;";

const routine = <const Inputs extends readonly ScopedRoutineParameter[]>(
  key: string,
  inputs: Inputs,
  result: string,
  body: string,
  beforeQuery: string,
) => ({
  name: `commerce_search_${key}`,
  parameters: [tenant, ...inputs] as const,
  result,
  routineKey: `configuration.${key}`,
  source: `
BEGIN
  ${tenantOnlyGuard}${beforeQuery}
  RETURN QUERY${body};
END;
`,
});

const liveSlice = "s.tenant_id = $1 AND s.state <> 'RETIRED'";
const sliceById = 's.slice_id = $2';
const sliceByLane = `EXISTS (
      SELECT 1 FROM ${SCHEMA}.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $2
    )`;

// A separate statement gives the mutation a fresh snapshot after waiting for the parent.
const lockLiveSlice = (target: string) => `
    PERFORM 1 FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} AND ${target}
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;`;

// Only the owner seal authorizes preparation. Its end and any additional release edge are exclusive.
const sealCut = '(SELECT clock_timestamp() AS checked_at) cut';
const currentSeal = `l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)`;

const uuidOrNull = { ...uuid, nullable: true } as const;
const groupUnits = `${SCHEMA}.discovery_group_units`;
// How long a validation or an activation holds a group unit that the active configuration does not ask for: the seller
// runner retires such a unit only once no slice points at it and its hold has passed.
const groupUnitHold = "interval '1 day'";
const holdUntil = `greatest(coalesce(u.held_until, '-infinity'::timestamptz), clock_timestamp() + ${groupUnitHold})`;
// The live unit of the seller, storefront and language of slice s for group $4 and profile $5.
const sliceGroupUnit = `u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
        AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag
        AND u.group_kind = $4 AND u.profile_fingerprint = $5 AND u.state <> 'RETIRED' AND ${groupOfSlice}`;
// A unit $n may be pointed at from slice s: it serves the group of its column for the slice's seller, storefront and
// language.
const pointable = (parameter: string, group: string) => `u.tenant_id = s.tenant_id AND u.unit_id = ${parameter}
          AND u.selling_legal_entity_id = s.selling_legal_entity_id AND u.storefront_app_id = s.storefront_app_id
          AND u.language_tag = s.language_tag AND u.group_kind = '${group}' AND u.state = 'SERVING' AND ${groupOfSlice}`;

const inventoryResult =
  'slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb';
const inventoryQuery = `
    SELECT s.slice_id, s.storefront_app_id, s.language_tag, s.state, s.serving_lane_id,
           l.lane_id, l.profile_fingerprint, l.state, l.attribute_role_bindings, s.planned_from -> 'metricLayout'
    FROM ${SCHEMA}.discovery_slices s CROSS JOIN ${sealCut}
    LEFT JOIN ${SCHEMA}.slice_lanes l
      ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
      AND (l.state = 'REQUESTED' OR (${currentSeal}))
    WHERE ${liveSlice}
    ORDER BY s.slice_id, l.lane_id`;

export const configurationLaneRoutines = {
  // Every live slice, with its channel and the registration its owner basis names, and the live group units of its
  // seller, storefront and language (none: one row of nulls). Called after the lane inventory, which already
  // share-locked the slices.
  groupUnits: routine(
    'configuration_group_units',
    [],
    'slice_id uuid, channel text, storefront_application_id text, unit_id uuid, group_kind text, profile_fingerprint text, unit_state text',
    `
    SELECT s.slice_id, s.channel, s.planned_from->>'storefrontApplicationId', u.unit_id, u.group_kind,
      u.profile_fingerprint, u.state
    FROM ${SCHEMA}.discovery_slices s
    LEFT JOIN ${groupUnits} u
      ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
      AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag AND u.state <> 'RETIRED' AND ${groupOfSlice}
    WHERE ${liveSlice}
    ORDER BY s.slice_id, u.unit_id`,
    '',
  ),
  // Point a live slice at exactly the named serving units ($3 Categories, $4 Content; null: no unit) in the
  // activation's transaction, and hold them: the hold is written on each unit row, so a runner retiring one of them
  // either commits first (and this points at nothing) or rechecks the held row and keeps it.
  inventory: routine(
    'configuration_lane_inventory',
    [],
    inventoryResult,
    inventoryQuery,
    // Take the clock sample and read the child rows only after waiting for all slice writers.
    `
    PERFORM 1 FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} ORDER BY s.slice_id FOR SHARE OF s;`,
  ),
  pointGroupUnits: routine(
    'point_configuration_group_units',
    [uuid, uuidOrNull, uuidOrNull],
    applied,
    `
    WITH slice AS (
      SELECT s.tenant_id, s.slice_id, s.selling_legal_entity_id, s.storefront_app_id, s.language_tag, s.channel, s.planned_from
      FROM ${SCHEMA}.discovery_slices s WHERE ${liveSlice} AND ${sliceById}
    ), held AS (
      UPDATE ${groupUnits} u SET held_until = ${holdUntil}
      FROM slice s
      WHERE (${pointable('$3', 'CATEGORIES')}) OR (${pointable('$4', 'CONTENT')})
      RETURNING u.unit_id
    )
    UPDATE ${SCHEMA}.discovery_slices s SET category_unit_id = $3, content_unit_id = $4
    WHERE ${liveSlice} AND ${sliceById}
      AND ($3 IS NULL OR EXISTS (SELECT 1 FROM held h WHERE h.unit_id = $3))
      AND ($4 IS NULL OR EXISTS (SELECT 1 FROM held h WHERE h.unit_id = $4))
    RETURNING true`,
    lockLiveSlice(sliceById),
  ),
  promote: routine(
    'promote_configuration_lane',
    [uuid, json],
    applied,
    `
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM ${SCHEMA}.discovery_slices s
      JOIN ${SCHEMA}.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      CROSS JOIN ${sealCut}
      WHERE ${liveSlice} AND l.lane_id = $2 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $3
        AND ${currentSeal}
    ), retired AS (
      UPDATE ${SCHEMA}.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE ${SCHEMA}.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE ${SCHEMA}.discovery_slices s SET serving_lane_id = p.lane_id, state = 'ACTIVE'
    FROM promoted p WHERE ${liveSlice} AND s.slice_id = p.slice_id
    RETURNING true`,
    `${lockLiveSlice(sliceByLane)}
    PERFORM 1 FROM ${SCHEMA}.slice_lanes l
    WHERE l.tenant_id = $1 AND l.lane_id = $2 FOR UPDATE OF l;
    IF NOT FOUND THEN RETURN; END IF;`,
  ),
  request: routine(
    'request_configuration_lane',
    [uuid, uuid, text, json],
    applied,
    `
    INSERT INTO ${SCHEMA}.slice_lanes (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
    SELECT $1, s.slice_id, $3, $4, 'REQUESTED', $5
    FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} AND ${sliceById}
    ON CONFLICT DO NOTHING
    RETURNING true`,
    // The runner reseals SERVING in place on expiry. VERIFIED is not claimable: release its live key
    // for a new run, without transferring any of the retired lane's coverage or staged successor.
    `${lockLiveSlice(sliceById)}
    IF EXISTS (
      SELECT 1 FROM ${SCHEMA}.slice_lanes l WHERE l.tenant_id = $1 AND l.lane_id = $3
    ) THEN RETURN; END IF;
    UPDATE ${SCHEMA}.slice_lanes l SET state = 'RETIRED'
    FROM ${sealCut}
    WHERE l.tenant_id = $1 AND l.slice_id = $2 AND l.profile_fingerprint = $4
      AND l.attribute_role_bindings = $5 AND l.state = 'VERIFIED'
      AND (${currentSeal}) IS NOT TRUE;`,
  ),
  // The unit a candidate configuration needs for the seller, storefront and language of slice $2: the live one of
  // group $4 and shape $5 is held, or a new one ($3) is requested and held for the seller's runner to build. A Content
  // unit is requested for the slice's page choice (its channel and the registration its basis names) and never for a
  // slice whose registration is not recorded.
  requestGroupUnit: routine(
    'request_configuration_group_unit',
    [uuid, uuid, text, text, json, text],
    '"unitId" uuid',
    `
    SELECT u.unit_id FROM ${SCHEMA}.discovery_slices s JOIN ${groupUnits} u ON ${sliceGroupUnit}
    WHERE ${liveSlice} AND ${sliceById}`,
    `
    PERFORM 1 FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} AND ${sliceById} FOR SHARE OF s;
    IF NOT FOUND OR ($3 IS NOT NULL AND $4 IN ('CATEGORIES', 'CONTENT') AND $5 IS NOT NULL AND $7 IS NOT NULL
      AND jsonb_typeof($6) = 'object') IS NOT TRUE THEN RETURN; END IF;
    UPDATE ${groupUnits} u SET held_until = ${holdUntil}
    FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} AND ${sliceById} AND ${sliceGroupUnit};
    IF NOT FOUND THEN
      INSERT INTO ${groupUnits} (
        tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
        profile, analyzer_identity, state, build, held_until, channel, storefront_application_id
      )
      SELECT s.tenant_id, s.selling_legal_entity_id, $3, s.storefront_app_id, s.language_tag, $4, $5, $6, $7,
        'REQUESTED', '{}'::jsonb, clock_timestamp() + ${groupUnitHold},
        CASE WHEN $4 = 'CONTENT' THEN s.channel END,
        CASE WHEN $4 = 'CONTENT' THEN (s.planned_from->>'storefrontApplicationId')::uuid END
      FROM ${SCHEMA}.discovery_slices s
      WHERE ${liveSlice} AND ${sliceById} AND ($4 <> 'CONTENT' OR s.planned_from->>'storefrontApplicationId' ~* '${registrationPattern}')
      ON CONFLICT DO NOTHING;
    END IF;`,
  ),
  /**
   * The same rows from one statement snapshot, locking nothing: a staff read never makes activation's lane switch
   * or a runner's slice write wait. Only advisory answers use it; validation and activation keep the locked one.
   */
  snapshot: routine('configuration_lane_snapshot', [], inventoryResult, inventoryQuery, ''),
} as const;

type ConfigurationRoutine = (typeof configurationLaneRoutines)[keyof typeof configurationLaneRoutines];
const renderRoutines = (
  mode: 'create' | 'replace',
  definitions: readonly ConfigurationRoutine[] = Object.values(configurationLaneRoutines),
) =>
  definitions
    .map((definition) => {
      const types = definition.parameters.map(({ type }) => type).join(', ');
      const signature = `${SCHEMA}.${definition.name}(${types})`;
      const sql = `CREATE${mode === 'replace' ? ' OR REPLACE' : ''} FUNCTION ${signature}
RETURNS TABLE (${definition.result})
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$${definition.source}$routine$;`;
      if (mode === 'replace') {
        return sql;
      }
      return `${sql}
--> statement-breakpoint
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`;
    })
    .join('\n--> statement-breakpoint\n');

const {
  groupUnits: readGroupUnits,
  inventory,
  pointGroupUnits,
  promote,
  request,
  requestGroupUnit,
  snapshot,
} = configurationLaneRoutines;
/** Every configuration routine as it is installed now. */
export const CONFIGURATION_LANE_ROUTINE_SQL = renderRoutines('create');
/** The lane routines as the configuration lane freshness migration replaced them. */
export const CONFIGURATION_LANE_REPLACEMENT_SQL = renderRoutines('replace', [inventory, promote, request]);
/** The unlocked inventory, created once after the group pointer generation migration. */
export const CONFIGURATION_LANE_SNAPSHOT_SQL = renderRoutines('create', [snapshot]);
export const CONFIGURATION_CHOICE_FENCES_SQL = renderRoutines('replace', [
  readGroupUnits,
  pointGroupUnits,
  requestGroupUnit,
]);

const define = <
  Row extends Schema.ConstraintDecoder<object>,
  const Parameters extends readonly ScopedRoutineParameter[],
>(
  definition: { readonly name: string; readonly parameters: Parameters; readonly routineKey: string },
  resultSchema: Row,
) =>
  defineScopedRoutine({
    name: definition.name,
    ownerModuleKey: 'commerce.search',
    parameters: definition.parameters,
    resultSchema,
    routineKey: definition.routineKey,
    schema: SCHEMA,
  });

const AttributeRoleBindingsSchema = Schema.Record(Schema.String, Schema.String);
const LiveLaneStateSchema = Schema.Literals(['REQUESTED', 'VERIFIED', 'SERVING']);
export const SliceMetricLayoutSchema = Schema.Struct({
  metricBindings: Schema.Struct({
    availability: Schema.optionalKey(Schema.String),
    price: Schema.optionalKey(Schema.String),
  }),
  metrics: CoreSearchStructuredProfileSchema.fields.metrics,
}).check(
  Schema.makeFilter(({ metricBindings, metrics }) => {
    const keys = new Set(metrics);
    return Object.values(metricBindings).every((key) => keys.has(key));
  }),
);
export type SliceMetricLayout = typeof SliceMetricLayoutSchema.Type;

/** One inventory row; the lane columns are absent together without a pending or currently sealed lane. */
export const ConfigurationLaneInventoryRowSchema = Schema.Struct({
  attribute_role_bindings: Schema.OptionFromNullOr(AttributeRoleBindingsSchema),
  lane_id: Schema.OptionFromNullOr(ReadinessLaneIdSchema),
  lane_state: Schema.OptionFromNullOr(LiveLaneStateSchema),
  language_tag: SearchLanguageTagSchema,
  metric_layout: SliceMetricLayoutSchema,
  profile_fingerprint: Schema.OptionFromNullOr(Schema.String),
  serving_lane_id: Schema.OptionFromNullOr(ReadinessLaneIdSchema),
  slice_id: ReadinessSliceIdSchema,
  slice_state: ReadinessSliceStateSchema,
  storefront_app_id: StorefrontApplicationIdSchema,
});
export type ConfigurationLaneInventoryRow = typeof ConfigurationLaneInventoryRowSchema.Type;
const decodeInventory = Schema.decodeUnknownEffect(Schema.Array(ConfigurationLaneInventoryRowSchema), {
  onExcessProperty: 'error',
});
const InventoryWireRowSchema = Schema.toEncoded(
  ConfigurationLaneInventoryRowSchema.mapFields((fields) => ({ ...fields, metric_layout: Schema.Json })),
);
const AppliedSchema = Schema.Struct({ applied: Schema.Literal(true) });
const GroupKindSchema = Schema.Literals(['CATEGORIES', 'CONTENT']);
/** One live slice with one live group unit of its seller, storefront and language; the unit columns absent together. */
const ConfigurationGroupUnitRowSchema = Schema.Struct({
  channel: ContentPageChoiceSchema.fields.channel,
  group_kind: Schema.OptionFromNullOr(GroupKindSchema),
  profile_fingerprint: Schema.OptionFromNullOr(Schema.String),
  slice_id: ReadinessSliceIdSchema,
  storefront_application_id: Schema.OptionFromNullOr(Schema.String),
  unit_id: Schema.OptionFromNullOr(ReadinessGroupUnitIdSchema),
  unit_state: Schema.OptionFromNullOr(Schema.Literals(['REQUESTED', 'SERVING'])),
});
const decodeGroupUnits = Schema.decodeUnknownEffect(Schema.Array(ConfigurationGroupUnitRowSchema), {
  onExcessProperty: 'error',
});

const definitions = {
  groupUnits: define(configurationLaneRoutines.groupUnits, Schema.toEncoded(ConfigurationGroupUnitRowSchema)),
  inventory: define(configurationLaneRoutines.inventory, InventoryWireRowSchema),
  pointGroupUnits: define(configurationLaneRoutines.pointGroupUnits, AppliedSchema),
  promote: define(configurationLaneRoutines.promote, AppliedSchema),
  request: define(configurationLaneRoutines.request, AppliedSchema),
  requestGroupUnit: define(
    configurationLaneRoutines.requestGroupUnit,
    Schema.Struct({ unitId: Schema.toEncoded(ReadinessGroupUnitIdSchema) }),
  ),
  snapshot: define(configurationLaneRoutines.snapshot, InventoryWireRowSchema),
};

/** One live group unit as the configuration assessment sees it. */
export interface ConfigurationGroupUnit {
  readonly group: typeof GroupKindSchema.Type;
  readonly profileFingerprint: string;
  readonly state: 'REQUESTED' | 'SERVING';
  readonly unitId: typeof ReadinessGroupUnitIdSchema.Type;
}

/** What a candidate's group units are decided by for one slice: its Content page choice and the live units. */
export interface SliceGroupUnitEvidence {
  readonly pageChoice: Option.Option<ContentPageChoice>;
  readonly units: readonly ConfigurationGroupUnit[];
}

/** The page choice and the live group units of each live slice's seller, storefront and language, by slice. */
export const readConfigurationGroupUnits = (invoker: ScopedRoutineInvoker) =>
  invoker.invoke(definitions.groupUnits, []).pipe(
    Effect.flatMap(decodeGroupUnits),
    Effect.map((rows) => {
      const bySlice = new Map<
        string,
        { readonly pageChoice: Option.Option<ContentPageChoice>; readonly units: ConfigurationGroupUnit[] }
      >();
      for (const row of rows) {
        const entry = bySlice.get(row.slice_id) ?? {
          pageChoice: contentPageChoice(row.channel, Option.getOrUndefined(row.storefront_application_id)),
          units: [],
        };
        bySlice.set(row.slice_id, entry);
        const { units } = entry;
        const unit = Option.all({
          group: row.group_kind,
          profileFingerprint: row.profile_fingerprint,
          state: row.unit_state,
          unitId: row.unit_id,
        });
        if (Option.isSome(unit)) {
          units.push(unit.value);
        }
      }
      return (sliceId: string): SliceGroupUnitEvidence =>
        bySlice.get(sliceId) ?? { pageChoice: Option.none(), units: [] };
    }),
  );

/** The unit a candidate needs for the seller, storefront and language of a slice, requested if none lives; held. */
export const requestConfigurationGroupUnit = (
  invoker: ScopedRoutineInvoker,
  input: {
    readonly analyzerIdentity: string;
    readonly group: typeof GroupKindSchema.Type;
    readonly profile: CoreSearchStructuredProfile;
    readonly profileFingerprint: string;
    readonly sliceId: string;
    readonly unitId: string;
  },
) =>
  invoker.invoke(definitions.requestGroupUnit, [
    input.sliceId,
    input.unitId,
    input.group,
    input.profileFingerprint,
    input.profile,
    input.analyzerIdentity,
  ]);

/** Zero rows: the slice is retired, or a named unit is not a serving unit of its group for the slice. */
export const pointConfigurationGroupUnits = (
  invoker: ScopedRoutineInvoker,
  input: {
    readonly categoryUnitId: string | null;
    readonly contentUnitId: string | null;
    readonly sliceId: string;
  },
) => invoker.invoke(definitions.pointGroupUnits, [input.sliceId, input.categoryUnitId, input.contentUnitId]);

/** Every share-locked live slice with its pending requests and currently sealed lanes. */
export const readConfigurationLaneInventory = (invoker: ScopedRoutineInvoker) =>
  invoker.invoke(definitions.inventory, []).pipe(Effect.flatMap(decodeInventory));

/** The same rows as the inventory from one statement snapshot, without taking any row lock. */
export const readConfigurationLaneSnapshot = (invoker: ScopedRoutineInvoker) =>
  invoker.invoke(definitions.snapshot, []).pipe(Effect.flatMap(decodeInventory));

/** How an assessment reads the lane inventory: share-locked to decide, or unlocked to advise. */
export type ConfigurationLaneInventoryReader = typeof readConfigurationLaneInventory;

/** Zero rows: the slice is retired or this key is already pending, current or serving. */
export const requestConfigurationLane = (
  invoker: ScopedRoutineInvoker,
  input: {
    readonly attributeRoleBindings: Readonly<Record<string, string>>;
    readonly laneId: string;
    readonly profileFingerprint: string;
    readonly sliceId: string;
  },
) =>
  invoker.invoke(definitions.request, [
    input.sliceId,
    input.laneId,
    input.profileFingerprint,
    input.attributeRoleBindings,
  ]);

/** Zero rows: the lane is not currently sealed and VERIFIED with this binding on a live slice. */
export const promoteConfigurationLane = (
  invoker: ScopedRoutineInvoker,
  input: { readonly attributeRoleBindings: Readonly<Record<string, string>>; readonly laneId: string },
) => invoker.invoke(definitions.promote, [input.laneId, input.attributeRoleBindings]);

export interface ConfigurationLane {
  readonly attributeRoleBindings: Readonly<Record<string, string>>;
  readonly laneId: typeof ReadinessLaneIdSchema.Type;
  readonly profileFingerprint: string;
  readonly state: typeof LiveLaneStateSchema.Type;
}
export interface ConfigurationLaneSlice {
  readonly lanes: readonly ConfigurationLane[];
  readonly languageTag: ConfigurationLaneInventoryRow['language_tag'];
  readonly metricLayout: SliceMetricLayout;
  readonly servingLaneId: ConfigurationLaneInventoryRow['serving_lane_id'];
  readonly sliceId: ConfigurationLaneInventoryRow['slice_id'];
  readonly state: ConfigurationLaneInventoryRow['slice_state'];
  readonly storefrontAppId: ConfigurationLaneInventoryRow['storefront_app_id'];
}

const laneOf = (row: ConfigurationLaneInventoryRow): readonly ConfigurationLane[] =>
  Option.toArray(
    Option.all({
      attributeRoleBindings: row.attribute_role_bindings,
      laneId: row.lane_id,
      profileFingerprint: row.profile_fingerprint,
      state: row.lane_state,
    }),
  );

/** One entry per slice in slice-id order; lane order follows lane IDs. */
export const configurationLaneSlices = (
  rows: readonly ConfigurationLaneInventoryRow[],
): readonly ConfigurationLaneSlice[] =>
  [...new Set(rows.map(({ slice_id }) => slice_id))].toSorted(compareCoreSearchText).flatMap((sliceId) => {
    const sliceRows = rows.filter((row) => row.slice_id === sliceId);
    const [first] = sliceRows;
    return first === undefined
      ? []
      : [
          {
            lanes: sliceRows
              .flatMap(laneOf)
              .toSorted((left, right) => compareCoreSearchText(left.laneId, right.laneId)),
            languageTag: first.language_tag,
            metricLayout: first.metric_layout,
            servingLaneId: first.serving_lane_id,
            sliceId,
            state: first.slice_state,
            storefrontAppId: first.storefront_app_id,
          },
        ];
  });
