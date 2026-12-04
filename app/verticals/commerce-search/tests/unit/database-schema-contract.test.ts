import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Array as EffectArray, Effect, Option, Order, Schema } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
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
  discoverySlices,
  gatewayAssertionRedemptions,
  lexiconRuleRetirements,
  projectionRunners,
  sliceLanes,
  sliceRunPages,
  sliceRuns,
} from '../../src/database/schema.ts';
import { CONFIGURATION_LANE_ROUTINE_SQL } from '../../src/configuration/lifecycle/lane-routines.ts';
import { COMMERCE_SEARCH_ROUTINE_SQL } from '../../src/projection/run/routines.sql.ts';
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
const bindingKey = (bindings: Readonly<Record<string, string>>) =>
  EffectArray.sort(Object.keys(bindings), Order.String)
    .map((key) => `${key}=${bindings[key]}`)
    .join(',');

const withoutTerminalNewline = (sql: string) => sql.replace(/\n$/u, '');
const migrationRoot = new URL('../../drizzle/', import.meta.url);
const migrationFolders = () => EffectArray.sort(readdirSync(migrationRoot), Order.String);
const migrationStatements = () =>
  migrationFolders()
    .flatMap((folder) =>
      readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8').split('--> statement-breakpoint'),
    )
    .map((statement) => statement.trim());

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
const targetCheck = (column: string) =>
  `CHECK (("${column}" = '{"kind":"TENANT"}'::jsonb or ("${column}" = jsonb_build_object('kind', 'STOREFRONT', 'storefrontAppId', "${column}"->>'storefrontAppId') and "${column}"->>'storefrontAppId' ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("${column}"->>'storefrontAppId') <= 100)) is true)`;
const columnTypes = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table).columns.map((column) => `${column.name}:${column.getSQLType()}:${column.notNull}`);

const relation = (name: string) => `"commerce_search"."${name}"`;
const column = (name: string, key: string) => `${relation(name)}."${key}"`;
const tenant = (name: string) => column(name, 'tenant_id');
const direct = (name: string) =>
  `${column(name, 'selling_legal_entity_id')} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
const ancestor = (child: string, parent: string, key: string) =>
  `exists (select 1 from ${relation(parent)} where ${tenant(parent)} = ${tenant(child)} and ${column(parent, key)} = ${column(child, key)})`;
const projectionPolicy = (name: string, predicate: string) =>
  `CREATE POLICY "commerce_search_${name}_seller_select" ON ${relation(name)} AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING (${tenant(name)} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${predicate});`;
const stripComments = (statement: string) => {
  const tokenPattern = /"(?:[^"]|"")*"|--[^\r\n]*|\/\*|[\s\S]/uy;
  const blockMarker = /\/\*|\*\//gu;
  let sql = '';
  let token = tokenPattern.exec(statement);
  while (token !== null) {
    const [text] = token;
    if (text === '/*') {
      blockMarker.lastIndex = tokenPattern.lastIndex;
      let depth = 1;
      while (depth > 0) {
        const marker = blockMarker.exec(statement);
        if (marker === null) {
          blockMarker.lastIndex = statement.length;
          break;
        }
        depth += marker[0] === '/*' ? 1 : -1;
      }
      tokenPattern.lastIndex = blockMarker.lastIndex;
      sql += ' ';
    } else {
      sql += text.startsWith('--') ? ' ' : text;
    }
    token = tokenPattern.exec(statement);
  }
  return sql;
};

const policyIdentifier = (token: string) => (token.startsWith('"') ? token.slice(1, -1) : token.toLowerCase());
const projectionTables = [discoverySlices, projectionRunners, sliceLanes, sliceRunPages, sliceRuns] as const;

describe('Commerce Search database contract', () => {
  it('owns the configuration and projection tables under tenant RLS for the runtime role', () => {
    expect(COMMERCE_SEARCH_SCHEMA_NAME).toBe('commerce_search');
    expect(COMMERCE_SEARCH_TENANT_TABLES.map((table) => getTableConfig(table).name)).toEqual([
      'configuration_activations',
      'configuration_heads',
      'configuration_revisions',
      'configuration_sections',
      'configuration_validations',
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

  it('forces RLS on every tenant table in the migration, so the owner cannot bypass the tenant predicate', () => {
    const statements = migrationStatements();
    for (const table of COMMERCE_SEARCH_TENANT_TABLES) {
      const qualified = `"commerce_search"."${getTableConfig(table).name}"`;
      expect(statements).toContain(`ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY;`);
      expect(statements).toContain(`ALTER TABLE ${qualified} FORCE ROW LEVEL SECURITY;`);
    }
  });

  it('keeps the pre-scope assertion replay table without RLS', () => {
    const config = getTableConfig(gatewayAssertionRedemptions);
    expect(config.name).toBe('gateway_assertion_redemptions');
    expect(config.enableRLS).toBe(false);
    expect(config.policies).toEqual([]);
    expect(config.columns.map(({ name }) => name)).toEqual(['audience', 'expires_at', 'issuer', 'jti']);
    expect(migrationStatements().filter((statement) => statement.includes('gateway_assertion_redemptions" '))).toEqual(
      expect.not.arrayContaining([expect.stringContaining('ROW LEVEL SECURITY')]),
    );
  });

  it('probes effective table and column grant options for every runtime table, including replay', () => {
    const verifier = readFileSync(new URL('../../scripts/verify-db-schema.mts', import.meta.url), 'utf-8');
    expect(verifier).toContain(
      "array['DELETE', 'INSERT', 'MAINTAIN', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'] as table_ops",
    );
    expect(verifier).toContain("array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as column_ops");
    expect(verifier).toMatch(
      /has_any_column_privilege\('ontos_runtime', relation\.oid, 'INSERT'\) = \(\$\{expected\} like '%INSERT%'\)/u,
    );
    expect(verifier).toMatch(
      /and not exists \(\s*select from unnest\(privilege_sets\.table_ops\) as operation\s*where has_table_privilege\('ontos_runtime', relation\.oid, operation \|\| ' WITH GRANT OPTION'\)/u,
    );
    expect(verifier).toMatch(
      /and not exists \(\s*select from unnest\(privilege_sets\.column_ops\) as operation\s*where has_any_column_privilege\('ontos_runtime', relation\.oid, operation \|\| ' WITH GRANT OPTION'\)/u,
    );
    expect(verifier).toMatch(
      /Effect\.forEach\(\s*COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES,\s*\(\{ privileges, table \}\) => verifyRuntimePrivileges\(table, privileges\)/u,
    );
    expect(COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES.map(({ table }) => table)).toContain(
      getTableConfig(gatewayAssertionRedemptions).name,
    );
  });

  it('grants every table by name: immutable history has no UPDATE and no business table has DELETE', () => {
    expect(COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES).toEqual([
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_activations' },
      { privileges: ['SELECT', 'INSERT', 'UPDATE'], table: 'configuration_heads' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_revisions' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_sections' },
      { privileges: ['SELECT', 'INSERT'], table: 'configuration_validations' },
      { privileges: ['SELECT'], table: 'discovery_slices' },
      { privileges: ['SELECT', 'INSERT', 'DELETE'], table: 'gateway_assertion_redemptions' },
      { privileges: ['SELECT', 'INSERT'], table: 'lexicon_rule_retirements' },
      { privileges: ['SELECT'], table: 'projection_runners' },
      { privileges: ['SELECT'], table: 'slice_lanes' },
      { privileges: ['SELECT'], table: 'slice_run_pages' },
      { privileges: ['SELECT'], table: 'slice_runs' },
    ]);
    const statements = migrationStatements();
    const declared = COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES.map(
      ({ privileges, table }) =>
        `GRANT ${privileges.join(', ')} ON TABLE "commerce_search"."${table}" TO ontos_runtime;`,
    );
    const granting = statements.filter((statement) => /\b(?:GRANT|DEFAULT PRIVILEGES)\b/iu.test(statement));
    const routineGrants = granting.filter((statement) => /^GRANT EXECUTE ON FUNCTION /iu.test(statement));
    const expectedRoutines = [
      'claim_runner_lease(uuid, uuid, text, integer)',
      'claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer)',
      'configuration_lane_inventory(uuid)',
      'finish_run(uuid, uuid, uuid, text, text)',
      'next_slice_version(uuid, uuid, uuid)',
      'promote_configuration_lane(uuid, uuid, jsonb)',
      'promote_lane(uuid, uuid, uuid, jsonb)',
      'record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text)',
      'request_configuration_lane(uuid, uuid, uuid, text, jsonb)',
      'request_lane(uuid, uuid, uuid, uuid, text, jsonb)',
      'retire_slice(uuid, uuid, uuid)',
      'seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb)',
      'upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb)',
    ].map((signature) => `GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_${signature} TO ontos_runtime;`);
    expect(routineGrants).toHaveLength(13);
    expect(EffectArray.sort(routineGrants, Order.String)).toEqual(EffectArray.sort(expectedRoutines, Order.String));
    expect(
      EffectArray.sort(
        granting.filter((statement) => !routineGrants.includes(statement)),
        Order.String,
      ),
    ).toEqual(
      EffectArray.sort([...declared, 'GRANT USAGE ON SCHEMA "commerce_search" TO ontos_runtime;'], Order.String),
    );
    for (const { table } of COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES) {
      const revoke = `REVOKE ALL ON TABLE "commerce_search"."${table}" FROM PUBLIC, ontos_runtime;`;
      const grant = declared.find((statement) => statement.includes(`"${table}"`)) ?? '';
      expect(statements).toContain(revoke);
      expect(statements.indexOf(revoke), table).toBeLessThan(statements.indexOf(grant));
    }
    expect(statements.filter((statement) => /\bPUBLIC\b/u.test(statement) && !statement.startsWith('REVOKE '))).toEqual(
      [],
    );
  });

  it('installs exactly the rendered projection routines', () => {
    const folder = migrationFolders().find((name) => name.endsWith('_discovery_projection_routines'));
    expect(folder).toBeDefined();
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(withoutTerminalNewline(installed)).toBe(withoutTerminalNewline(COMMERCE_SEARCH_ROUTINE_SQL));
  });

  it('installs exactly the rendered Tenant-wide configuration lane routines', () => {
    const folders = migrationFolders().filter((name) => name.endsWith('_configuration_lane_routines'));
    expect(folders).toHaveLength(1);
    const installed = readFileSync(new URL(`${folders[0]}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toBe(`${CONFIGURATION_LANE_ROUTINE_SQL}\n`);
    const verifier = readFileSync(new URL('../../scripts/verify-db-schema.mts', import.meta.url), 'utf-8');
    expect(verifier).toContain('[...Object.values(runRoutines), ...Object.values(configurationLaneRoutines)]');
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

  it('constrains the activation generation chain: generation 1 has no predecessor, later ones the generation before', () => {
    expect(primaryKeyColumns(configurationActivations)).toEqual([['tenant_id', 'activation_id']]);
    expect(uniqueColumns(configurationActivations)).toEqual([
      ['tenant_id', 'generation'],
      ['tenant_id', 'action_invocation_id'],
      ['tenant_id', 'activation_id', 'generation'],
      ['tenant_id', 'activation_id', 'action_invocation_id'],
    ]);
    const table = migrationStatements().find((statement) =>
      statement.startsWith('CREATE TABLE "commerce_search"."configuration_activations"'),
    );
    expect(table).toContain(
      'CONSTRAINT "commerce_search_configuration_activations_chain_ck" CHECK ("generation" > 0 and (("generation" = 1 and "previous_activation_id" is null and "previous_generation" is null) or ("generation" > 1 and "previous_activation_id" is not null and "previous_generation" is not null and "previous_generation" = "generation" - 1))),',
    );
    expect(table).toContain(
      'CONSTRAINT "commerce_search_configuration_activations_source_ck" CHECK (("operation" = \'ROLLBACK\' and "source_activation_id" is not null and "source_generation" is not null and "source_generation" < "generation") or ("operation" <> \'ROLLBACK\' and "source_activation_id" is null and "source_generation" is null)),',
    );
    expect(table).toContain(`CHECK ("operation" in ('ACTIVATE', 'ROLLBACK', 'RESET', 'ADOPT_DEFAULTS'))`);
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

  it('activates only a READY validation of the same revision, and binds a validation to the revision fingerprint', () => {
    const statements = migrationStatements();
    expect(statements.find((statement) => statement.includes('"configuration_activations" ('))).toContain(
      `"validation_outcome" text GENERATED ALWAYS AS ('READY') STORED NOT NULL,`,
    );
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

  it('orders the validations of a revision by insert instant, then by validation id', () => {
    const statements = migrationStatements();
    expect(statements.find((statement) => statement.includes('"configuration_validations" ('))).toContain(
      '"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,',
    );
    expect(statements).toContain(
      'CREATE INDEX "commerce_search_configuration_validations_revision_idx" ON "commerce_search"."configuration_validations" ("tenant_id","revision_id","recorded_at","validation_id");',
    );
  });

  it('addresses sections by kind and content, so a revision slot cannot reference a section of another kind', () => {
    expect(primaryKeyColumns(configurationSections)).toEqual([['tenant_id', 'kind', 'fingerprint']]);
    expect(getTableConfig(configurationSections).checks.map(({ name }) => name)).toEqual([
      'commerce_search_configuration_sections_body_ck',
      'commerce_search_configuration_sections_fingerprint_ck',
      'commerce_search_configuration_sections_kind_ck',
    ]);
    const revisions = migrationStatements().find((statement) => statement.includes('"configuration_revisions" ('));
    for (const section of ['lexicon', 'merchandising', 'options']) {
      expect(revisions).toContain(
        `"${section}_kind" text GENERATED ALWAYS AS ('${section.toUpperCase()}') STORED NOT NULL,`,
      );
    }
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

  it('stores only an exact Tenant target or a Storefront target with a Storefront Registry ID', () => {
    const statements = migrationStatements();
    expect(statements.find((statement) => statement.includes('"configuration_activations" ('))).toContain(
      `CONSTRAINT "commerce_search_configuration_activations_target_ck" ${targetCheck('target')}`,
    );
    expect(statements.find((statement) => statement.includes('"configuration_revisions" ('))).toContain(
      `CONSTRAINT "commerce_search_configuration_revisions_target_ck" ${targetCheck('edited_target')}`,
    );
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
    const table = migrationStatements().find((statement) =>
      statement.startsWith('CREATE TABLE "commerce_search"."configuration_heads"'),
    );
    expect(table).toContain(
      'CONSTRAINT "commerce_search_configuration_heads_counters_ck" CHECK ("active_generation" >= 0 and "draft_version" >= 0)',
    );
  });

  it('adds the configuration tables in one migration after the replay table, without recreating the schema', () => {
    expect(migrationFolders().slice(0, 2)).toEqual([
      '20261202184428_gateway_assertion_redemptions',
      '20261204053305_search_configuration',
    ]);
    expect(migrationStatements().filter((statement) => statement.startsWith('CREATE SCHEMA'))).toEqual([
      'CREATE SCHEMA "commerce_search";',
    ]);
  });
});

describe('Commerce Search projection schema', () => {
  it('keeps one slice for the complete tenant-qualified discovery tuple', () => {
    expect(uniqueColumns(discoverySlices)).toEqual([
      [
        'tenant_id',
        'storefront_app_id',
        'market_id',
        'channel',
        'selling_legal_entity_id',
        'language_tag',
        'subject_class',
      ],
    ]);
    expect(migrationStatements()).toContainEqual(
      expect.stringContaining(
        'UNIQUE("tenant_id","storefront_app_id","market_id","channel","selling_legal_entity_id","language_tag","subject_class")',
      ),
    );
  });

  it('limits live profile lanes and running jobs without blocking retired lanes or finished runs', () => {
    expect(migrationStatements()).toEqual(
      expect.arrayContaining([
        `CREATE UNIQUE INDEX "commerce_search_slice_lanes_non_retired_uk" ON "commerce_search"."slice_lanes" ("tenant_id","slice_id","profile_fingerprint","attribute_role_bindings") WHERE "state" <> 'RETIRED';`,
        `CREATE UNIQUE INDEX "commerce_search_slice_runs_running_uk" ON "commerce_search"."slice_runs" ("tenant_id","lane_id") WHERE "status" = 'RUNNING';`,
      ]),
    );
  });

  it('binds serving lanes to their own slice and isolates runner leases by tenant and seller', () => {
    expect(foreignKeys(discoverySlices)).toEqual([
      {
        columns: ['tenant_id', 'slice_id', 'serving_lane_id'],
        foreignColumns: ['tenant_id', 'slice_id', 'lane_id'],
        foreignTable: 'slice_lanes',
        name: 'commerce_search_discovery_slices_serving_fk',
      },
    ]);
    expect(migrationStatements()).toContainEqual(
      expect.stringContaining(
        'FOREIGN KEY ("tenant_id","slice_id","serving_lane_id") REFERENCES "commerce_search"."slice_lanes"("tenant_id","slice_id","lane_id")',
      ),
    );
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
        'channel:text:true',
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
        'heartbeat_at:timestamp with time zone:true',
        'lease_expires_at:timestamp with time zone:true',
        'lease_owner:text:true',
        'next_reconcile_at:timestamp with time zone:false',
        'requested:jsonb:true',
        'selling_legal_entity_id:uuid:true',
        'tenant_id:uuid:true',
      ],
      [
        'analyzer_identity:text:false',
        'attribute_role_bindings:jsonb:true',
        'catalog_basis:jsonb:false',
        'classification_basis:text:false',
        'coverage_digest:text:false',
        'coverage_set_id:uuid:false',
        'lane_id:uuid:true',
        'policy_epoch:text:false',
        'profile_fingerprint:text:true',
        'seal_revision:bigint:true',
        'slice_basis_key:text:false',
        'slice_id:uuid:true',
        'state:text:true',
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
        'run_id:uuid:true',
        'started_at:timestamp with time zone:true',
        'status:text:true',
        'tenant_id:uuid:true',
        'updated_at:timestamp with time zone:true',
      ],
    ]);
    expect(primaryKeyColumns(sliceRuns)).toEqual([['tenant_id', 'run_id']]);
  });

  it('enforces slice state and stored enrollment tuple shape', () => {
    const statements = migrationStatements();
    expect(statements).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`CHECK (not ("state" in ('ACTIVE')) or "serving_lane_id" is not null)`),
        expect.stringContaining(`CHECK ("state" <> 'RETIRED' or "serving_lane_id" is null)`),
        expect.stringContaining(`CHECK (("state" in ('RETIRED')) = ("retired_at" is not null))`),
        expect.stringContaining(
          `CHECK ("storefront_app_id" ~ '${STOREFRONT_APP_ID_SQL_PATTERN}' and length("storefront_app_id") <= ${STOREFRONT_APP_ID_MAX_LENGTH})`,
        ),
        expect.stringContaining(
          `CHECK (length("language_tag") between 2 and 35 and "language_tag" = btrim("language_tag",`,
        ),
        expect.stringContaining(
          String.raw`CHECK (length("market_id") + regexp_count("market_id", U&'[\+010000-\+10ffff]') between 1 and 300 and "market_id" = btrim("market_id",`,
        ),
      ]),
    );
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

  it.effect('distinguishes colliding role bindings, ignores object order, and reuses a retired binding', () =>
    Effect.gen(function* checkLaneBindings() {
      const a = yield* admitBindingProfile('222222222222');
      const b = yield* admitBindingProfile('333333333333');
      expect(a.fingerprint).toBe(b.fingerprint);
      const mapA = Object.fromEntries(a.entries);
      const mapB = Object.fromEntries(b.entries);
      const reorderedA = Object.fromEntries(a.entries.toReversed());
      expect(mapA).not.toEqual(mapB);

      // Model the pinned partial index for one tenant, slice and profile. PostgreSQL INSERTs are covered in W3.
      const lanes = [
        { bindings: mapA, id: 'lane-a', state: 'REQUESTED' },
        { bindings: mapB, id: 'lane-b', state: 'SERVING' },
      ];
      const conflicts = (bindings: Readonly<Record<string, string>>) =>
        lanes.filter((lane) => lane.state !== 'RETIRED' && bindingKey(lane.bindings) === bindingKey(bindings));

      expect(Object.keys(mapA)).toHaveLength(32);
      expect(Object.keys(reorderedA)).not.toEqual(Object.keys(mapA));
      expect(conflicts(mapA).map(({ id }) => id)).toEqual(['lane-a']);
      expect(conflicts(mapB).map(({ id }) => id)).toEqual(['lane-b']);
      expect(conflicts(reorderedA).map(({ id }) => id)).toEqual(['lane-a']);
      const laneA = lanes.find(({ id }) => id === 'lane-a');
      if (laneA !== undefined) {
        laneA.state = 'RETIRED';
      }
      expect(conflicts(reorderedA)).toEqual([]);
      lanes.push({ bindings: reorderedA, id: 'lane-fresh', state: 'REQUESTED' });
      expect(conflicts(mapA).map(({ id }) => id)).toEqual(['lane-fresh']);
    }),
  );

  it('requires an explicit, bounded object of short roles and canonical definition IDs', () => {
    const migration = migrationStatements().find((statement) =>
      statement.includes('CREATE TABLE "commerce_search"."slice_lanes"'),
    );
    expect(migration).toContain('"attribute_role_bindings" jsonb NOT NULL');
    expect(migration).not.toMatch(/"attribute_role_bindings" jsonb[^,]*DEFAULT/u);
    expect(migration).toContain(`case when jsonb_typeof("attribute_role_bindings") = 'object' then`);
    expect(migration).toContain(
      `jsonb_array_length(jsonb_path_query_array("attribute_role_bindings", '$.keyvalue()')) <= 32`,
    );
    expect(migration).toContain(`@.key like_regex "^a[.][0-9a-f]{12}$"`);
    expect(migration).toContain(`@.value.type() != "string"`);
    expect(migration).toContain(`@.value like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"`);
    expect(migration).toContain('else false end');
  });

  it('scopes every projection read to the seller through tenant-qualified ancestry only', () => {
    const projectionRelations = new Set(projectionTables.map((table) => getTableConfig(table).name));
    const collect = (statements: readonly string[]) =>
      statements.filter((statement) => {
        const sql = stripComments(statement).trimStart();
        const prefix = /^CREATE\s+POLICY\s+(?:"(?:[^"]|"")*"|[\w$]+)\s+ON\s+/iu;
        const target = prefix.exec(sql);
        if (target === null) {
          return false;
        }
        const qualified = /^(?<schema>"?\w+"?)\s*\.\s*(?<table>"?\w+"?)(?=\s|;|$)/u.exec(sql.slice(target[0].length));
        const { schema, table } = qualified?.groups ?? {};
        return (
          schema !== undefined &&
          table !== undefined &&
          policyIdentifier(schema) === COMMERCE_SEARCH_SCHEMA_NAME &&
          projectionRelations.has(policyIdentifier(table))
        );
      });
    const expected = [
      projectionPolicy('discovery_slices', direct('discovery_slices')),
      projectionPolicy('projection_runners', direct('projection_runners')),
      projectionPolicy('slice_lanes', ancestor('slice_lanes', 'discovery_slices', 'slice_id')),
      projectionPolicy('slice_run_pages', ancestor('slice_run_pages', 'slice_runs', 'run_id')),
      projectionPolicy('slice_runs', ancestor('slice_runs', 'slice_lanes', 'lane_id')),
    ];
    const statements = migrationStatements();
    expect(collect(statements)).toEqual(expected);

    const legacy = `CREATE POLICY legacy_read ON commerce_search.discovery_slices FOR ALL TO PUBLIC USING (true);`;
    const commentedLegacy = `-- Legacy policy retained during a migration\n/* Policy inventory must still detect it. */\n${legacy}`;
    expect(collect([...statements, legacy])).toEqual([...expected, legacy]);
    const withCommentedLegacy = collect([...statements, commentedLegacy]);
    expect(withCommentedLegacy).toEqual([...expected, commentedLegacy]);
    expect(withCommentedLegacy).not.toEqual(expected);

    const interleavedLegacy = legacy
      .replace('CREATE POLICY legacy_read ON ', 'CREATE/* header */POLICY "legacy/* read */--" ON/* target */')
      .replace('commerce_search.discovery_slices', 'commerce_search-- qualification\n./* relation */discovery_slices');
    expect(collect([...statements, interleavedLegacy])).toEqual([...expected, interleavedLegacy]);

    const nestedCommentLegacy = legacy.replace('ON ', 'ON/* outer /* inner */ outer */');
    expect(collect([...statements, nestedCommentLegacy])).toEqual([...expected, nestedCommentLegacy]);

    const unrelatedLegacy = legacy.replace('commerce_search.discovery_slices', '"commerce_search--".discovery_slices');
    expect(collect([...statements, unrelatedLegacy])).toEqual(expected);
  });
});
