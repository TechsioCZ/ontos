import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Array as EffectArray, Effect, Option, Order, Schema } from 'effect';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
  BUSINESS_DEFAULTS_VERSION,
  BusinessDefaultsCatalog,
  discoveryDefaultsV1,
} from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import {
  COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES,
  COMMERCE_SEARCH_SCHEMA_NAME,
  COMMERCE_SEARCH_TENANT_TABLES,
  STOREFRONT_APP_ID_MAX_LENGTH,
  STOREFRONT_APP_ID_SQL_PATTERN,
  configurationActivations,
  configurationHeads,
  configurationRevisions,
  configurationSections,
  configurationValidations,
  discoveryGroupUnits,
  discoverySlices,
  gatewayAssertionRedemptions,
  lexiconRuleRetirements,
  projectionRunners,
  sliceLanes,
  sliceRunPages,
  sliceRuns,
} from '../../src/database/schema.ts';
import { CONFIGURATION_CHOICE_FENCES_SQL } from '../../src/configuration/lifecycle/lane-routines.ts';
import { RETIRE_LEGACY_CONTENT_SQL, RUN_STALL_SQL, runRoutines } from '../../src/projection/run/routines.sql.ts';
import { DiscoverySliceKeySchema } from '../../src/projection/slice/identity.ts';

const attributeFields = (suffix: string) =>
  Array.from({ length: 32 }, (_, ordinal) => ({
    enabled: true,
    key: {
      definitionRef: {
        moduleId: 'commerce.catalog',
        resourceId: `11111111-${ordinal.toString(16).padStart(4, '0')}-4111-8111-${ordinal === 0 ? suffix : '111111111111'}`,
        resourceType: 'commerce.catalog.attribute-definition',
        tenantId: '11111111-1111-4111-8111-111111111111',
      },
      kind: 'ATTRIBUTE',
    },
    typo: false,
    weightClass: 'C',
  }));
const admitBindingProfile = (suffix: string) =>
  Effect.gen(function* admitProfile() {
    const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)({
      ...discoveryDefaultsV1.options,
      fields: [
        ...discoveryDefaultsV1.options.fields.map((field) => ({ ...field, enabled: false })),
        ...attributeFields(suffix),
      ],
    });
    const profile = yield* discoveryStructuredProfile({
      analyzer: { kind: 'none' },
      group: 'PRODUCTS',
      language: 'en',
      metrics: [],
      options,
    });
    const roles = profile.roles.map(({ key }) => key);
    expect(roles).toHaveLength(32);
    expect(new Set(roles).size).toBe(32);
    const entries = options.fields.flatMap(({ enabled, key }) =>
      enabled && key.kind === 'ATTRIBUTE' ? [[discoveryFieldRole(key), key.definitionRef.resourceId] as const] : [],
    );
    expect(new Set(entries.map(([role]) => role))).toEqual(new Set(roles));
    return { entries, fingerprint: coreSearchStructuredProfileFingerprint(profile) };
  });
const partialKeys = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table)
    .indexes.filter(({ config }) => config.unique && config.where !== undefined)
    .map(({ config }) => config.columns.map((column) => ('name' in column ? column.name : undefined)));
const migrationRoot = new URL('../../drizzle/', import.meta.url);
const snapshotId = Schema.String.pipe(Schema.brand('DrizzleSnapshotId'));
const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ddl: Schema.Array(
        Schema.StructWithRest(Schema.Struct({ name: Schema.optionalKey(Schema.String) }), [
          Schema.Record(Schema.String, Schema.Unknown),
        ]),
      ),
      id: snapshotId,
      prevIds: Schema.Array(snapshotId),
    }),
  ),
);
const snapshot = (name: string | undefined) => readFileSync(new URL(`${name}/snapshot.json`, migrationRoot), 'utf-8');
/**
 * A migration whose routines a later migration replaced is no longer what the code renders, and it must never change:
 * its SQL is pinned byte for byte as applied.
 */
const expectApplied = (folder: string | undefined, sqlDigest: string) =>
  expect(
    createHash('sha256')
      .update(readFileSync(new URL(`${folder}/migration.sql`, migrationRoot)))
      .digest('hex'),
  ).toBe(sqlDigest);
const migrationFolders = () => EffectArray.sort(readdirSync(migrationRoot), Order.String);
const uniqueColumns = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).uniqueConstraints.map(({ columns }) => columns.map((column) => column.name));
const primaryKeyColumns = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).primaryKeys.map(({ columns }) => columns.map((column) => column.name));
const foreignKeys = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).foreignKeys.map((foreignKey) => {
    const reference = foreignKey.reference();
    return {
      columns: reference.columns.map((column) => column.name),
      foreignColumns: reference.foreignColumns.map((column) => column.name),
      foreignTable: getTableConfig(reference.foreignTable).name,
      name: foreignKey.getName(),
    };
  });
const columnTypes = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).columns.map((column) => `${column.name}:${column.getSQLType()}:${column.notNull}`);

const projectionTables = [
  discoveryGroupUnits,
  discoverySlices,
  projectionRunners,
  sliceLanes,
  sliceRunPages,
  sliceRuns,
] as const;

describe('Commerce Search database contract', () => {
  it('owns the configuration and projection tables under tenant RLS for the runtime role', () => {
    expect(COMMERCE_SEARCH_SCHEMA_NAME).toBe('commerce_search');
    expect(COMMERCE_SEARCH_TENANT_TABLES.map((table) => getTableConfig(table).name)).toEqual([
      'configuration_activations',
      'configuration_heads',
      'configuration_revisions',
      'configuration_sections',
      'configuration_validations',
      'discovery_group_units',
      'discovery_slices',
      'lexicon_rule_retirements',
      'projection_runners',
      'slice_lanes',
      'slice_run_pages',
      'slice_runs',
    ]);
    for (const table of COMMERCE_SEARCH_TENANT_TABLES) {
      const config = getTableConfig(table);
      expect(config.schema, config.name).toBe('commerce_search');
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(
        config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull),
        config.name,
      ).toBe(true);
      if (projectionTables.some((projectionTable) => projectionTable === table)) {
        expect(
          config.policies.map(({ for: command, name, to, withCheck }) => ({
            command,
            name,
            to,
            writes: withCheck !== undefined,
          })),
        ).toEqual([
          {
            command: 'select',
            name: `commerce_search_${config.name}_seller_select`,
            to: 'ontos_runtime',
            writes: false,
          },
        ]);
        continue;
      }
      expect(config.policies.map((policy) => policy.name)).toEqual(
        ['select', 'insert', 'update', 'delete'].map(
          (operation) => `commerce_search_${config.name}_tenant_${operation}`,
        ),
      );
      expect(config.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete']);
      expect(config.policies.every((policy) => policy.to === 'ontos_runtime')).toBe(true);
    }
  });

  it('keeps the pre-scope assertion replay table without RLS', () => {
    const config = getTableConfig(gatewayAssertionRedemptions);
    expect(config.name).toBe('gateway_assertion_redemptions');
    expect(config.enableRLS).toBe(false);
    expect(config.policies).toEqual([]);
    expect(config.columns.map(({ name }) => name)).toEqual(['audience', 'expires_at', 'issuer', 'jti']);
  });

  it('grants every table by name: immutable history has no UPDATE and no business table has DELETE', () => {
    expect(COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES).toEqual([
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_activations' },
      { privileges: ['SELECT', 'INSERT', 'UPDATE'], table: 'configuration_heads' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_revisions' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_sections' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_validations' },
      { privileges: ['SELECT'], table: 'discovery_group_units' },
      { privileges: ['SELECT'], table: 'discovery_slices' },
      { privileges: ['SELECT', 'INSERT', 'DELETE'], table: 'gateway_assertion_redemptions' },
      { privileges: ['SELECT', 'INSERT'], table: 'lexicon_rule_retirements' },
      { privileges: ['SELECT'], table: 'projection_runners' },
      { privileges: ['SELECT'], table: 'slice_lanes' },
      { privileges: ['SELECT'], table: 'slice_run_pages' },
      { privileges: ['SELECT'], table: 'slice_runs' },
    ]);
  });

  it('qualifies slice pointers by tenant and group unit', () => {
    expect(foreignKeys(discoverySlices).filter(({ foreignTable }) => foreignTable === 'discovery_group_units')).toEqual(
      [
        {
          columns: ['tenant_id', 'category_unit_id'],
          foreignColumns: ['tenant_id', 'unit_id'],
          foreignTable: 'discovery_group_units',
          name: 'commerce_search_discovery_slices_category_unit_fk',
        },
        {
          columns: ['tenant_id', 'content_unit_id'],
          foreignColumns: ['tenant_id', 'unit_id'],
          foreignTable: 'discovery_group_units',
          name: 'commerce_search_discovery_slices_content_unit_fk',
        },
      ],
    );
    expect(primaryKeyColumns(discoveryGroupUnits)).toEqual([['tenant_id', 'unit_id']]);
  });

  it('pins existing heads to v1 and initializes new heads under the runner lock', () => {
    const folder = '20261220033236_initial_defaults_pin';
    // The run stall migration replaced its retirement and recovery routines, so it is pinned byte for byte as applied.
    expectApplied(folder, 'e476a7e0550eee8bc27a66d6d4f6999e90d3bd10cad24754a67682082999a2ea');
    expect(readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8')).toContain(
      `ADD COLUMN "initial_defaults_version" text DEFAULT '${BUSINESS_DEFAULTS_VERSION}' NOT NULL;`,
    );
    // A head the runner creates pins a new Tenant to the version a first configuration save pins, never a literal of
    // its own: a later defaults version moves both together.
    const creating = Object.values(runRoutines).filter(({ source }) =>
      source.includes('INSERT INTO commerce_search.configuration_heads'),
    );
    expect(creating.map(({ name }) => name).toSorted()).toEqual(
      [
        runRoutines.attachGroupUnits,
        runRoutines.promoteLane,
        runRoutines.recoverSeller,
        runRoutines.retireGroupUnits,
        runRoutines.retireSlice,
        runRoutines.upsertSlicePlan,
      ]
        .map(({ name }) => name)
        .toSorted(),
    );
    for (const { source } of creating) {
      expect(source).toContain(
        `(tenant_id, initial_defaults_version) VALUES ($1, '${BusinessDefaultsCatalog.currentVersion}')`,
      );
    }
  });
  it('adds the run stall columns after the defaults pin, written and cleared only by the run routines it recreates', () => {
    const folders = migrationFolders();
    const index = folders.findIndex((name) => /^\d{14}_run_stall$/u.test(name));
    const [predecessorFolder, folder] = folders.slice(index - 1, index + 1);
    expect(predecessorFolder).toBe('20261220033236_initial_defaults_pin');
    expect(folder).toMatch(/^\d{14}_run_stall$/u);
    const columns = [
      'ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_attempts" integer;',
      'ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_code" text;',
      'ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_owner" text;',
      'ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stalled_at" timestamp with time zone;',
    ];
    const check =
      `ALTER TABLE "commerce_search"."slice_runs" ADD CONSTRAINT "commerce_search_slice_runs_stall_ck" CHECK (("stall_attempts" is null and "stall_code" is null and "stall_owner" is null\n` +
      `        and "stalled_at" is null) or ("status" = 'RUNNING' and "stall_attempts" > 0\n` +
      `        and "stall_code" in ('CONFLICT', 'INTERNAL', 'INVALID', 'NOT_FOUND', 'REFUSED', 'TIMEOUT', 'UNAVAILABLE', 'UNKNOWN') and "stalled_at" is not null\n` +
      `        and ("stall_owner" is null or "stall_owner" in ('assortment', 'catalog', 'commerce-customer-context'))));`;
    // Only nullable columns are added: the release before ignores them, and no existing row changes.
    expect(readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8')).toBe(
      `${columns.join('--> statement-breakpoint\n')}--> statement-breakpoint\n${check}\n--> statement-breakpoint\n${RUN_STALL_SQL}\n`,
    );
    // Its own routines are created with their grants; every page and every end of a run clears the stall.
    expect(RUN_STALL_SQL).toContain(`CREATE FUNCTION commerce_search.${runRoutines.recordRunStall.name}(`);
    expect(RUN_STALL_SQL).toContain(`CREATE FUNCTION commerce_search.${runRoutines.readRunStall.name}(`);
    for (const routine of [
      runRoutines.recordRunPage,
      runRoutines.finishRun,
      runRoutines.retireSlice,
      runRoutines.recoverSeller,
    ]) {
      expect(RUN_STALL_SQL).toContain(`CREATE OR REPLACE FUNCTION commerce_search.${routine.name}(`);
      expect(routine.source).toContain(
        'stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL',
      );
    }
    // No other routine writes the stall, and none writes it into the run's records.
    const writers = Object.values(runRoutines).filter(({ source }) => /stall_\w+ =/u.test(source));
    expect(writers.map(({ name }) => name).toSorted()).toEqual(
      [
        runRoutines.finishRun,
        runRoutines.recordRunPage,
        runRoutines.recordRunStall,
        runRoutines.recoverSeller,
        runRoutines.retireSlice,
      ]
        .map(({ name }) => name)
        .toSorted(),
    );
    // The stall routine sets the stall columns alone: never the records, the pages or the lease.
    expect(runRoutines.recordRunStall.source).toMatch(
      /SET stall_attempts = coalesce\(\$5, 0\) \+ 1, stall_code = \$6, stall_owner = \$7, stalled_at = statement_timestamp\(\)\n\s+FROM/u,
    );
    const predecessor = decodeSnapshot(snapshot(predecessorFolder));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toHaveLength(predecessor.ddl.length + 5);
    expect(current.ddl).toEqual(
      expect.arrayContaining([
        ...['stall_attempts', 'stall_code', 'stall_owner', 'stalled_at'].map((name) =>
          expect.objectContaining({ entityType: 'columns', name, notNull: false, table: 'slice_runs' }),
        ),
        expect.objectContaining({ name: 'commerce_search_slice_runs_stall_ck', table: 'slice_runs' }),
      ]),
    );
  });

  it('records the page choice of a Content unit with additions only', () => {
    const folders = migrationFolders();
    const folder = folders.find((name) => name.endsWith('_content_page_choice'));
    const predecessorFolder = folders.find((name) => name.endsWith('_run_stall'));
    expect(predecessorFolder).toMatch(/_run_stall$/u);
    expect(folder).toMatch(/_content_page_choice$/u);
    expectApplied(folder, '0f2a7c564cdaad6fb67127ecfd6f4b982ad0de4bff5fb1169e26c642819ea8d2');
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed.match(/DROP FUNCTION/gu)).toHaveLength(2);
    const predecessor = decodeSnapshot(snapshot(predecessorFolder));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toHaveLength(predecessor.ddl.length + 3);
  });

  it('fences Content choices by replacing only routines, preserving grants and data', () => {
    const folders = migrationFolders();
    const index = folders.findIndex((name) => name.endsWith('_content_choice_fences'));
    const [previous, folder, retirement] = folders.slice(index - 1, index + 2);
    expect(previous).toMatch(/_content_page_choice$/u);
    expect(folder).toMatch(/_content_choice_fences$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expectApplied(folder, '6869d8c4838f8f8dd499609ca0f2568cb9e8e6cd246cc7542ade37b79024d18e');
    expect(installed.endsWith(`${CONFIGURATION_CHOICE_FENCES_SQL}\n`)).toBe(true);
    expect(retirement).toMatch(/_retire_legacy_content$/u);
    expect(readFileSync(new URL(`${retirement}/migration.sql`, migrationRoot), 'utf-8')).toBe(
      `${RETIRE_LEGACY_CONTENT_SQL}\n`,
    );
    const last = decodeSnapshot(snapshot(retirement));
    const fences = decodeSnapshot(snapshot(folder));
    expect(last.prevIds).toEqual([fences.id]);
    expect(last.ddl).toEqual(fences.ddl);
    for (const statement of installed.split('--> statement-breakpoint')) {
      expect(statement.trim()).toMatch(/^CREATE OR REPLACE FUNCTION /u);
    }
    const predecessor = decodeSnapshot(snapshot(previous));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('joins the runner hand-over and Content ancestry without changing the serving schema', () => {
    const handover = decodeSnapshot(snapshot('20261220061543_runner_claim_fence'));
    const retired = decodeSnapshot(snapshot('20261220131128_retire_legacy_content'));
    const joined = decodeSnapshot(snapshot('20261223170000_search_runner_content_convergence'));
    expect(joined.prevIds).toEqual([handover.id, retired.id]);
    expect(joined.ddl).toEqual(retired.ddl);
  });

  it('makes every governed write replay-safe with unique (tenant_id, action_invocation_id)', () => {
    for (const table of [configurationActivations, configurationRevisions, configurationValidations]) {
      expect(uniqueColumns(table), getTableConfig(table).name).toContainEqual(['tenant_id', 'action_invocation_id']);
    }
    expect(uniqueColumns(configurationRevisions)).toContainEqual(['tenant_id', 'revision_number']);
    expect(primaryKeyColumns(configurationRevisions)).toEqual([['tenant_id', 'revision_id']]);
    expect(primaryKeyColumns(configurationValidations)).toEqual([['tenant_id', 'validation_id']]);
  });

  it('retires each Lexicon rule once, under the invocation of the one activation that retired it', () => {
    expect(primaryKeyColumns(lexiconRuleRetirements)).toEqual([['tenant_id', 'rule_id']]);
    expect(uniqueColumns(configurationActivations)).toContainEqual([
      'tenant_id',
      'activation_id',
      'action_invocation_id',
    ]);
    expect(foreignKeys(lexiconRuleRetirements)).toEqual([
      {
        columns: ['tenant_id', 'retired_in_activation_id', 'action_invocation_id'],
        foreignColumns: ['tenant_id', 'activation_id', 'action_invocation_id'],
        foreignTable: 'configuration_activations',
        name: 'commerce_search_lexicon_rule_retirements_activation_fk',
      },
    ]);
    expect(
      getTableConfig(lexiconRuleRetirements)
        .columns.filter(({ notNull }) => !notNull)
        .map(({ name }) => name),
    ).toEqual([]);
  });

  it('binds activation predecessors and validation outcomes by tenant', () => {
    expect(primaryKeyColumns(configurationActivations)).toEqual([['tenant_id', 'activation_id']]);
    expect(uniqueColumns(configurationActivations)).toEqual([
      ['tenant_id', 'generation'],
      ['tenant_id', 'action_invocation_id'],
      ['tenant_id', 'activation_id', 'generation'],
      ['tenant_id', 'activation_id', 'action_invocation_id'],
    ]);
    expect(
      foreignKeys(configurationActivations).map(({ columns, foreignColumns, foreignTable }) => ({
        columns,
        foreignColumns,
        foreignTable,
      })),
    ).toEqual([
      {
        columns: ['tenant_id', 'previous_activation_id', 'previous_generation'],
        foreignColumns: ['tenant_id', 'activation_id', 'generation'],
        foreignTable: 'configuration_activations',
      },
      {
        columns: ['tenant_id', 'source_activation_id', 'source_generation'],
        foreignColumns: ['tenant_id', 'activation_id', 'generation'],
        foreignTable: 'configuration_activations',
      },
      {
        columns: ['tenant_id', 'validation_id', 'revision_id', 'validation_outcome'],
        foreignColumns: ['tenant_id', 'validation_id', 'revision_id', 'outcome'],
        foreignTable: 'configuration_validations',
      },
    ]);
  });

  it('binds a validation to the revision fingerprint', () => {
    expect(uniqueColumns(configurationValidations)).toContainEqual([
      'tenant_id',
      'validation_id',
      'revision_id',
      'outcome',
    ]);
    expect(uniqueColumns(configurationRevisions)).toContainEqual(['tenant_id', 'revision_id', 'fingerprint']);
    expect(foreignKeys(configurationValidations)).toEqual([
      {
        columns: ['tenant_id', 'revision_id', 'revision_fingerprint'],
        foreignColumns: ['tenant_id', 'revision_id', 'fingerprint'],
        foreignTable: 'configuration_revisions',
        name: 'commerce_search_configuration_validations_revision_fk',
      },
    ]);
  });

  it('addresses sections by kind and content, so a revision slot cannot reference a section of another kind', () => {
    expect(primaryKeyColumns(configurationSections)).toEqual([['tenant_id', 'kind', 'fingerprint']]);
    expect(getTableConfig(configurationSections).checks.map(({ name }) => name)).toEqual([
      'commerce_search_configuration_sections_body_ck',
      'commerce_search_configuration_sections_fingerprint_ck',
      'commerce_search_configuration_sections_kind_ck',
    ]);
    expect(
      foreignKeys(configurationRevisions).filter(({ foreignTable }) => foreignTable === 'configuration_sections'),
    ).toEqual(
      ['lexicon', 'merchandising', 'options'].map((section) => ({
        columns: ['tenant_id', `${section}_kind`, `${section}_fingerprint`],
        foreignColumns: ['tenant_id', 'kind', 'fingerprint'],
        foreignTable: 'configuration_sections',
        name: `commerce_search_configuration_revisions_${section}_fk`,
      })),
    );
  });

  it('accepts the same storefront identifiers as the registry', () => {
    const storedPattern = new RegExp(STOREFRONT_APP_ID_SQL_PATTERN, 'u');
    const stores = (id: string) => storedPattern.test(id) && id.length <= STOREFRONT_APP_ID_MAX_LENGTH;
    const registryAccepts = Schema.is(StorefrontApplicationIdSchema);
    const ids = [
      'main-shop',
      'shop2',
      'a',
      'a'.repeat(100),
      'a'.repeat(101),
      '',
      ' shop',
      'shop ',
      'Shop',
      'shop--eu',
      '-shop',
      'shop-',
      'shop_eu',
      'shop\n',
      '3f2c1b9e-8a4d-4c1e-9b7a-2d5e6f708192',
    ];
    expect(ids.map(stores)).toEqual(ids.map((id) => registryAccepts(id)));
    expect(ids.filter(stores)).toEqual([
      'main-shop',
      'shop2',
      'a',
      'a'.repeat(100),
      '3f2c1b9e-8a4d-4c1e-9b7a-2d5e6f708192',
    ]);
  });

  it('declares the stored type of every configuration column', () => {
    const expected = {
      configuration_activations: [
        'action_invocation_id:uuid:true',
        'activation_id:uuid:true',
        'basis_fingerprint:text:true',
        'generation:integer:true',
        'operation:text:true',
        'previous_activation_id:uuid:false',
        'previous_generation:integer:false',
        'principal_id:uuid:true',
        'recorded_at:timestamp with time zone:true',
        'revision_id:uuid:true',
        'source_activation_id:uuid:false',
        'source_generation:integer:false',
        'target:jsonb:true',
        'tenant_id:uuid:true',
        'validation_id:uuid:true',
        'validation_outcome:text:true',
      ],
      configuration_heads: [
        'active_generation:integer:true',
        'draft_version:integer:true',
        'initial_defaults_version:text:true',
        'tenant_id:uuid:true',
        'updated_at:timestamp with time zone:true',
      ],
      configuration_revisions: [
        'action_invocation_id:uuid:true',
        'based_on_revision_id:uuid:false',
        'business_defaults_version:text:true',
        'edited_section:text:true',
        'edited_target:jsonb:true',
        'fingerprint:text:true',
        'lexicon_fingerprint:text:true',
        'lexicon_kind:text:true',
        'merchandising_fingerprint:text:true',
        'merchandising_kind:text:true',
        'options_fingerprint:text:true',
        'options_kind:text:true',
        'principal_id:uuid:true',
        'recorded_at:timestamp with time zone:true',
        'revision_id:uuid:true',
        'revision_number:integer:true',
        'tenant_id:uuid:true',
      ],
      configuration_sections: [
        'body:jsonb:true',
        'fingerprint:text:true',
        'kind:text:true',
        'recorded_at:timestamp with time zone:true',
        'tenant_id:uuid:true',
      ],
      configuration_validations: [
        'action_invocation_id:uuid:true',
        'basis:jsonb:true',
        'basis_fingerprint:text:true',
        'observed_generation:integer:true',
        'outcome:text:true',
        'principal_id:uuid:true',
        'problems:jsonb:true',
        'recorded_at:timestamp with time zone:true',
        'revision_fingerprint:text:true',
        'revision_id:uuid:true',
        'tenant_id:uuid:true',
        'validation_id:uuid:true',
        'warnings:jsonb:true',
      ],
      lexicon_rule_retirements: [
        'action_invocation_id:uuid:true',
        'principal_id:uuid:true',
        'recorded_at:timestamp with time zone:true',
        'retired_in_activation_id:uuid:true',
        'rule_id:text:true',
        'tenant_id:uuid:true',
      ],
    };
    expect(
      Object.fromEntries(
        COMMERCE_SEARCH_TENANT_TABLES.filter(
          (table) => !projectionTables.some((projectionTable) => projectionTable === table),
        ).map((table) => [getTableConfig(table).name, columnTypes(table)]),
      ),
    ).toEqual(expected);
  });

  it('keeps one head row per Tenant with non-negative compare-and-set counters starting at zero', () => {
    const config = getTableConfig(configurationHeads);
    expect(config.columns.filter(({ primary }) => primary).map(({ name }) => name)).toEqual(['tenant_id']);
    expect(config.columns.map(({ default: value, name }) => ({ name, value }))).toEqual(
      expect.arrayContaining([
        { name: 'active_generation', value: 0 },
        { name: 'draft_version', value: 0 },
      ]),
    );
    expect(config.checks.map(({ name }) => name)).toEqual(['commerce_search_configuration_heads_counters_ck']);
  });
});

describe('Commerce Search projection schema', () => {
  it('keeps one slice for the complete tenant-qualified discovery tuple and its one company', () => {
    expect(uniqueColumns(discoverySlices)).toEqual([
      [
        'tenant_id',
        'storefront_app_id',
        'market_id',
        'channel',
        'selling_legal_entity_id',
        'language_tag',
        'subject_class',
        'counterparty_id',
      ],
    ]);
    // A NULL company is one value: the Guest slice of a tuple stays unique.
    expect(getTableConfig(discoverySlices).uniqueConstraints[0]?.nullsNotDistinct).toBe(true);
  });

  it('scopes partial uniqueness to the tenant and the full lane, run or group identity', () => {
    expect(partialKeys(sliceLanes)).toEqual([
      ['tenant_id', 'slice_id', 'profile_fingerprint', 'attribute_role_bindings'],
    ]);
    expect(partialKeys(sliceRuns)).toEqual([['tenant_id', 'lane_id']]);
    expect(partialKeys(discoveryGroupUnits)).toEqual([
      [
        'tenant_id',
        'selling_legal_entity_id',
        'storefront_app_id',
        'language_tag',
        'group_kind',
        'profile_fingerprint',
      ],
    ]);
  });

  it('binds serving lanes to their own slice and isolates runner leases by tenant and seller', () => {
    expect(foreignKeys(discoverySlices).filter(({ foreignTable }) => foreignTable === 'slice_lanes')).toEqual([
      {
        columns: ['tenant_id', 'slice_id', 'serving_lane_id'],
        foreignColumns: ['tenant_id', 'slice_id', 'lane_id'],
        foreignTable: 'slice_lanes',
        name: 'commerce_search_discovery_slices_serving_fk',
      },
    ]);
    expect(primaryKeyColumns(projectionRunners)).toEqual([['tenant_id', 'selling_legal_entity_id']]);
    expect(primaryKeyColumns(sliceRunPages)).toEqual([['tenant_id', 'run_id', 'page_index']]);
  });

  it('does not define retention columns for queries, hashes or restrictions on any search table', () => {
    for (const table of [...COMMERCE_SEARCH_TENANT_TABLES, gatewayAssertionRedemptions]) {
      expect(
        getTableConfig(table)
          .columns.map(({ name }) => name)
          .filter((name) => /query|hash|restriction/u.test(name)),
      ).toEqual([]);
    }
  });

  it('declares every projection column, in order, with its SQL type and nullability', () => {
    expect(projectionTables.map(columnTypes)).toEqual([
      [
        'analyzer_identity:text:true',
        'build:jsonb:false',
        'channel:text:false',
        'core_active_revision:bigint:false',
        'core_invalidation_revision:bigint:false',
        'covered_at:timestamp with time zone:false',
        'covered_position:bigint:false',
        'group_kind:text:true',
        'held_until:timestamp with time zone:false',
        'incarnation:text:false',
        'language_tag:text:true',
        'next_edge:timestamp with time zone:false',
        'profile:jsonb:true',
        'profile_fingerprint:text:true',
        'selling_legal_entity_id:uuid:true',
        'skipped_count:integer:true',
        'state:text:true',
        'storefront_app_id:text:true',
        'storefront_application_id:uuid:false',
        'tenant_id:uuid:true',
        'unit_id:uuid:true',
        'updated_at:timestamp with time zone:true',
      ],
      [
        'category_unit_id:uuid:false',
        'channel:text:true',
        'content_unit_id:uuid:false',
        'counterparty_id:uuid:false',
        'language_tag:text:true',
        'market_id:text:true',
        'planned_from:jsonb:true',
        'retired_at:timestamp with time zone:false',
        'selling_legal_entity_id:uuid:true',
        'serving_lane_id:uuid:false',
        'slice_id:uuid:true',
        'state:text:true',
        'storefront_app_id:text:true',
        'subject_class:text:true',
        'tenant_id:uuid:true',
        'updated_at:timestamp with time zone:true',
        'version_counter:bigint:true',
      ],
      [
        'discovery_tuples:jsonb:true',
        'heartbeat_at:timestamp with time zone:true',
        'lease_expires_at:timestamp with time zone:true',
        'lease_owner:text:true',
        'next_reconcile_at:timestamp with time zone:false',
        'notice_generation:bigint:true',
        'reconcile_pass:jsonb:false',
        'recovery_epoch:bigint:true',
        'requested:jsonb:true',
        'selling_legal_entity_id:uuid:true',
        'tenant_id:uuid:true',
      ],
      [
        'analyzer_identity:text:false',
        'attribute_role_bindings:jsonb:true',
        'catalog_basis:jsonb:false',
        'classification_basis:text:false',
        'core_active_revision:bigint:false',
        'core_invalidation_revision:bigint:false',
        'coverage_digest:text:false',
        'coverage_set_id:uuid:false',
        'lane_id:uuid:true',
        'policy_epoch:text:false',
        'profile_fingerprint:text:true',
        'reclaim_failed_attempts:integer:true',
        'reclaim_failure:text:false',
        'reclaim_retry_at:timestamp with time zone:false',
        'reclamation:jsonb:false',
        'release_deadline:timestamp with time zone:false',
        'seal_revision:bigint:true',
        'slice_basis_key:text:false',
        'slice_id:uuid:true',
        'state:text:true',
        'successor:jsonb:false',
        'tenant_id:uuid:true',
        'valid_from:timestamp with time zone:false',
        'valid_until:timestamp with time zone:false',
      ],
      [
        'cursor_after:jsonb:false',
        'document_count:integer:true',
        'fingerprint:text:true',
        'page_index:integer:true',
        'run_id:uuid:true',
        'tenant_id:uuid:true',
      ],
      [
        'documents_staged:integer:true',
        'generation_key:uuid:true',
        'lane_id:uuid:true',
        'lease_expires_at:timestamp with time zone:true',
        'lease_owner:text:true',
        'owner_cursor:jsonb:false',
        'pages_staged:integer:true',
        'rebuild_version:bigint:true',
        'recovery_epoch:bigint:true',
        'run_id:uuid:true',
        'stall_attempts:integer:false',
        'stall_code:text:false',
        'stalled_at:timestamp with time zone:false',
        'stall_owner:text:false',
        'started_at:timestamp with time zone:true',
        'status:text:true',
        'tenant_id:uuid:true',
        'updated_at:timestamp with time zone:true',
      ],
    ]);
    expect(primaryKeyColumns(sliceRuns)).toEqual([['tenant_id', 'run_id']]);
  });

  it('uses the wire length boundary for opaque Market IDs with supplementary characters', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const marketId = '\u{1F600}'.repeat(150);
    const key = {
      channel: 'B2C',
      languageTag: 'en',
      marketId,
      sellingLegalEntityId: uuid,
      storefrontAppId: 'demo',
      subjectClass: 'GUEST',
      tenantId: uuid,
    };
    const decode = Schema.decodeUnknownOption(DiscoverySliceKeySchema);
    expect(decode(key)).toMatchObject({ value: { marketId } });
    expect(Option.isNone(decode({ ...key, marketId: `${marketId}\u{1F600}` }))).toBe(true);
  });

  it.effect('distinguishes role bindings with the same profile fingerprint', () =>
    Effect.gen(function* checkLaneBindings() {
      const a = yield* admitBindingProfile('222222222222');
      const b = yield* admitBindingProfile('333333333333');
      expect(a.fingerprint).toBe(b.fingerprint);
      const mapA = Object.fromEntries(a.entries);
      const mapB = Object.fromEntries(b.entries);
      expect(mapA).not.toEqual(mapB);
    }),
  );
});
