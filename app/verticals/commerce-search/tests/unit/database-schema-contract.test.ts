import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Array as EffectArray, Order, Schema } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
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
  gatewayAssertionRedemptions,
  lexiconRuleRetirements,
} from '../../src/database/schema.ts';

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

describe('Commerce Search database contract', () => {
  it('owns the six configuration tables under tenant RLS for the runtime role', () => {
    expect(COMMERCE_SEARCH_SCHEMA_NAME).toBe('commerce_search');
    expect(COMMERCE_SEARCH_TENANT_TABLES.map((table) => getTableConfig(table).name)).toEqual([
      'configuration_activations',
      'configuration_heads',
      'configuration_revisions',
      'configuration_sections',
      'configuration_validations',
      'lexicon_rule_retirements',
    ]);
    for (const table of COMMERCE_SEARCH_TENANT_TABLES) {
      const config = getTableConfig(table);
      expect(config.schema, config.name).toBe('commerce_search');
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(
        config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull),
        config.name,
      ).toBe(true);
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
      { privileges: ['SELECT', 'INSERT', 'DELETE'], table: 'gateway_assertion_redemptions' },
      { privileges: ['SELECT', 'INSERT'], table: 'lexicon_rule_retirements' },
    ]);
    const statements = migrationStatements();
    const declared = COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES.map(
      ({ privileges, table }) =>
        `GRANT ${privileges.join(', ')} ON TABLE "commerce_search"."${table}" TO ontos_runtime;`,
    );
    const granting = statements.filter((statement) => /\b(?:GRANT|DEFAULT PRIVILEGES)\b/iu.test(statement));
    expect(EffectArray.sort(granting, Order.String)).toEqual(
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
        COMMERCE_SEARCH_TENANT_TABLES.map((table) => [getTableConfig(table).name, columnTypes(table)]),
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
