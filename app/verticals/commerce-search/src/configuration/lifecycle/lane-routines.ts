import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker, ScopedRoutineParameter } from '@app/core-runtime';
import {
  compareCoreSearchText,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Option, Schema } from 'effect';

import { SearchLanguageTagSchema } from '../../../shared/configuration/policy.ts';
import { ReadinessLaneIdSchema, ReadinessSliceIdSchema, ReadinessSliceStateSchema } from './contracts.ts';

/**
 * Configuration actions run in a Tenant-wide session (no seller), while the runner routines are
 * seller-scoped. These three routines are callable only from a Tenant-wide session and cover the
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

export const configurationLaneRoutines = {
  inventory: routine(
    'configuration_lane_inventory',
    [],
    'slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb',
    `
    SELECT s.slice_id, s.storefront_app_id, s.language_tag, s.state, s.serving_lane_id,
           l.lane_id, l.profile_fingerprint, l.state, l.attribute_role_bindings, s.planned_from -> 'metricLayout'
    FROM ${SCHEMA}.discovery_slices s CROSS JOIN ${sealCut}
    LEFT JOIN ${SCHEMA}.slice_lanes l
      ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
      AND (l.state = 'REQUESTED' OR (${currentSeal}))
    WHERE ${liveSlice}
    ORDER BY s.slice_id, l.lane_id`,
    // Take the clock sample and read the child rows only after waiting for all slice writers.
    `
    PERFORM 1 FROM ${SCHEMA}.discovery_slices s
    WHERE ${liveSlice} ORDER BY s.slice_id FOR SHARE OF s;`,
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
} as const;

const renderRoutines = (mode: 'create' | 'replace') =>
  Object.values(configurationLaneRoutines)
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

export const CONFIGURATION_LANE_ROUTINE_SQL = renderRoutines('create');
export const CONFIGURATION_LANE_REPLACEMENT_SQL = renderRoutines('replace');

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

const definitions = {
  inventory: define(configurationLaneRoutines.inventory, InventoryWireRowSchema),
  promote: define(configurationLaneRoutines.promote, AppliedSchema),
  request: define(configurationLaneRoutines.request, AppliedSchema),
};

/** Every share-locked live slice with its pending requests and currently sealed lanes. */
export const readConfigurationLaneInventory = (invoker: ScopedRoutineInvoker) =>
  invoker.invoke(definitions.inventory, []).pipe(Effect.flatMap(decodeInventory));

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
