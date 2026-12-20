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
import {
  CONFIGURATION_LANE_REPLACEMENT_SQL,
  CONFIGURATION_LANE_ROUTINE_SQL,
  CONFIGURATION_LANE_SNAPSHOT_SQL,
  CONFIGURATION_CHOICE_FENCES_SQL,
} from '../../src/configuration/lifecycle/lane-routines.ts';
import {
  CLAIM_SLICE_RUN_REPLACEMENT_SQL,
  COMMERCE_SEARCH_ROUTINE_SQL,
  CONTENT_CHOICE_FENCES_SQL,
  RETIRE_LEGACY_CONTENT_SQL,
  DISCOVERY_TUPLE_ROUTINE_SQL,
  LANE_SUCCESSOR_ROUTINE_SQL,
  RUN_STALL_SQL,
  LANE_WORK_MERCHANDISING_SQL,
  RUNNER_CLAIM_FENCE_SQL,
  runRoutines,
  SEAL_LANE_TRANSITION_SQL,
} from '../../src/projection/run/routines.sql.ts';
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

const migrationRoot = new URL('../../drizzle/', import.meta.url);
const oldSealSignature =
  'commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb)';
const intermediateSealSignature = `${oldSealSignature.slice(0, -1)}, bigint, bigint)`;
const oldPromoteSignature = 'commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb)';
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
const migrationStatements = () =>
  migrationFolders()
    .flatMap((folder) =>
      readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8').split('--> statement-breakpoint'),
    )
    .map((statement) => statement.trim());

interface RoutineAcl {
  publicRevoked: boolean;
  runtimeGranted: boolean;
}

const applyRoutineAcl = (acl: RoutineAcl, verb: string, statement: string) => {
  if (verb.startsWith('REVOKE ')) {
    const roles = statement.split(' FROM ')[1]?.replace(/;$/u, '').split(/,\s*/u) ?? [];
    if (roles.includes('PUBLIC')) {
      acl.publicRevoked = true;
    }
    if (roles.includes('ontos_runtime')) {
      acl.runtimeGranted = false;
    }
  }
  if (verb === 'GRANT EXECUTE ON FUNCTION' && statement.endsWith(' TO ontos_runtime;')) {
    acl.runtimeGranted = true;
  }
};

const effectiveRoutines = (statements: readonly string[]) => {
  const routines = new Map<string, RoutineAcl & { definition: string }>();
  for (const statement of statements) {
    const routine =
      /^(?<verb>CREATE(?: OR REPLACE)? FUNCTION|DROP FUNCTION|REVOKE (?:ALL|EXECUTE) ON FUNCTION|GRANT EXECUTE ON FUNCTION) (?<signature>commerce_search\.[^(]+\([^)]*\))/u.exec(
        statement,
      )?.groups;
    if (routine?.['signature'] === undefined) {
      continue;
    }
    const { signature, verb } = routine;
    const previous = routines.get(signature);
    if (verb === 'CREATE FUNCTION' || verb === 'CREATE OR REPLACE FUNCTION') {
      if (verb === 'CREATE FUNCTION') {
        expect(previous, signature).toBeUndefined();
      }
      routines.set(signature, {
        definition: statement.replace(verb, 'CREATE FUNCTION'),
        publicRevoked: previous?.publicRevoked ?? false,
        runtimeGranted: previous?.runtimeGranted ?? false,
      });
    } else if (verb === 'DROP FUNCTION') {
      routines.delete(signature);
    } else if (previous !== undefined && verb !== undefined) {
      applyRoutineAcl(previous, verb, statement);
    }
  }
  return Object.fromEntries(routines);
};

const partialKeys = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table)
    .indexes.filter(({ config }) => config.unique && config.where !== undefined)
    .map(({ config }) => config.columns.map((column) => ('name' in column ? column.name : undefined)));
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
      { privileges: ['SELECT'], table: 'discovery_group_units' },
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
    const routineGrants = new Set(granting.filter((statement) => /^GRANT EXECUTE ON FUNCTION /iu.test(statement)));
    const expectedRoutines = [
      'acknowledge_requests(uuid, uuid, text, uuid[])',
      'acquire_runner_lease(uuid, uuid, text, integer)',
      'claim_runner_lease(uuid, uuid, text, integer)',
      'claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer)',
      'configuration_group_units(uuid)',
      'configuration_lane_inventory(uuid)',
      'configuration_lane_snapshot(uuid)',
      'enqueue_request(uuid, uuid, uuid, jsonb)',
      'finish_run(uuid, uuid, uuid, text, text)',
      'next_slice_version(uuid, uuid, uuid)',
      'note_runner_wake(uuid, uuid)',
      'promote_configuration_lane(uuid, uuid, jsonb)',
      'point_configuration_group_units(uuid, uuid, uuid, uuid)',
      'promote_lane(uuid, uuid, uuid, jsonb, integer, text, jsonb)',
      'read_claim_status(uuid, uuid, uuid, uuid)',
      'read_discovery_tuples(uuid, uuid)',
      'attach_group_units(uuid, uuid, text, jsonb, integer)',
      'read_group_units(uuid, uuid)',
      'rebuild_group_units(uuid, uuid, text)',
      'retire_group_units(uuid, uuid, text, jsonb)',
      'record_group_build(uuid, uuid, text, uuid, jsonb)',
      'record_group_catch_up(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, integer)',
      'request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text, text, uuid)',
      'serve_group_unit(uuid, uuid, text, uuid, bigint, bigint, bigint, timestamptz, timestamptz, text, integer)',
      'read_lane_slice(uuid, uuid, uuid)',
      'read_lane_work(uuid, uuid)',
      'read_pending_slices(uuid, uuid)',
      'read_reconcile_lanes(uuid, uuid)',
      'read_reconcile_schedule(uuid, uuid, text)',
      'read_requests(uuid, uuid, text)',
      'read_retired_lanes(uuid, uuid, text, integer)',
      'read_run_pages(uuid, uuid, uuid)',
      'read_run_record(uuid, uuid, uuid)',
      'read_run_stall(uuid, uuid, uuid)',
      'read_slices(uuid, uuid)',
      'record_discovery_tuple(uuid, uuid, text, text, text)',
      'record_lane_reclamation_attempt(uuid, uuid, text, uuid, text, integer)',
      'record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text)',
      'record_run_stall(uuid, uuid, text, uuid, integer, text, text)',
      'recover_seller(uuid, uuid, text, uuid)',
      'release_runner_lease(uuid, uuid, text)',
      'request_configuration_group_unit(uuid, uuid, uuid, text, text, jsonb, text)',
      'request_configuration_lane(uuid, uuid, uuid, text, jsonb)',
      'request_lane(uuid, uuid, uuid, uuid, text, jsonb)',
      'request_lane_rebuild(uuid, uuid, text, uuid, text)',
      'retire_slice(uuid, uuid, uuid)',
      'rotate_requests(uuid, uuid, text, uuid[])',
      'seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb, bigint, bigint, timestamptz)',
      'stage_lane_successor(uuid, uuid, uuid, jsonb, bigint, text)',
      'upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb, uuid)',
      'write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb)',
      'write_reconcile_pass(uuid, uuid, text, jsonb, bigint, bigint)',
      'write_run_record(uuid, uuid, text, uuid, text, jsonb, jsonb)',
    ].map((signature) => `GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_${signature} TO ontos_runtime;`);
    for (const signature of [oldPromoteSignature, oldSealSignature]) {
      const grant = `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`;
      expect(statements.indexOf(grant)).toBeGreaterThanOrEqual(0);
      expect(statements.indexOf(`DROP FUNCTION ${signature};`)).toBeGreaterThan(statements.indexOf(grant));
    }
    const effectiveGrants = Object.entries(effectiveRoutines(statements))
      .filter(([, { runtimeGranted }]) => runtimeGranted)
      .map(([signature]) => `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`);
    expect(EffectArray.sort(effectiveGrants, Order.String)).toEqual(EffectArray.sort(expectedRoutines, Order.String));
    expect(
      EffectArray.sort(
        granting.filter((statement) => !routineGrants.has(statement)),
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

  const historicalRoutineFolder = '20261204142007_discovery_projection_routines';

  it('preserves the historical migrations and snapshots byte for byte', () => {
    const historical = [
      [
        '20261202184428_gateway_assertion_redemptions',
        '3c3794e8fa0b80e1c2b94c1956024c114b1dbb23f8833684e16ad0856daa2a7e',
        'c965c84d41ebecb7f16680144b0603b4f2fc2bb931a30d0a1728f707b81ad983',
      ],
      [
        '20261204053305_search_configuration',
        'cdf7b9c6dd1affdc00a5a6a6c71b9803e4000a2739e535b2e5d9090833290a47',
        '1eb728789c56faf515b9396714905ccdc73139688b3daf1b04f2128fc6f2c902',
      ],
      [
        '20261204120424_discovery_projection',
        '68f1a27ebe16b36e1df24a9adefbdaaecb49b537f5c40a5d2e9286b1f83d7222',
        '5b21b6b9753db3923c761f9a97fca2470f27462fa51566213fc07031228462ff',
      ],
      [
        historicalRoutineFolder,
        '83dde4b696ba0c59862cf0b8ebe068b93ad45ece52864c0ba65033f328cb0d35',
        '4039b5940cbddb493e14d8c889b51bb6f979c13bad0336c4369df3fa220be8f6',
      ],
      [
        '20261205000649_configuration_lane_routines',
        'f4dbf544d9876dcc15042974ae063591bdd41938b4ead30ea007a310e67d687a',
        'cf69505076f2c1055ddf879ef5cb07c0a70ffe48ad0d4f64ee7b49b4754df24e',
      ],
      [
        '20261205040230_lane_core_basis',
        '76bfc208506cef4543539a6df8b0e4d48accba5b864b117f819b332a73ac7ff5',
        '514bde5cd75dc3a36f79fc16ea409d8f7676a9d826df2c5baf450e19b4958ad8',
      ],
      [
        '20261209151410_runner_wiring',
        'daa8ffd8dba6d7c85d2a22492e1dc79bcc58aebd048d3888607c88a93666f5ce',
        '8b231ce285098586e0d049d998c2fdda06980cb75d59dd918ec1a5240116228e',
      ],
      [
        '20261209175622_lane_build',
        '2a922c20bb85caf316bf3f7151b2e83eb9506c45874f9787e1351b4a5288d949',
        '3888e07cc1b1ae099196767b0c4a1de8bb3b3a1b4f98efbcd2633d59b4432ab1',
      ],
    ] as const;
    expect(migrationFolders().slice(0, historical.length)).toEqual(historical.map(([folder]) => folder));
    for (const [folder, sqlDigest, snapshotDigest] of historical) {
      const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot));
      expect(createHash('sha256').update(installed).digest('hex')).toBe(sqlDigest);
      expect(createHash('sha256').update(snapshot(folder)).digest('hex')).toBe(snapshotDigest);
    }
  });

  it('installs exactly one configuration and seller-fence migration after the historical projection routines', () => {
    const folders = migrationFolders();
    const configurationFolders = folders.filter((name) => name.endsWith('_configuration_lane_routines'));
    expect(configurationFolders).toHaveLength(1);
    const [folder] = configurationFolders;
    expect(folders[folders.indexOf(historicalRoutineFolder) + 1]).toBe(folder);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toContain(`DROP FUNCTION ${oldPromoteSignature};`);
    const configurationSnapshot = decodeSnapshot(snapshot(folder));
    const predecessor = decodeSnapshot(snapshot(historicalRoutineFolder));
    expect(configurationSnapshot.prevIds).toEqual([predecessor.id]);
    expect(configurationSnapshot.ddl).toEqual(predecessor.ddl);
  });

  it('installs the lane Core basis once after configuration', () => {
    const folders = migrationFolders();
    const [configuration, folder] = folders.slice(4, 6);
    expect(configuration).toBe('20261205000649_configuration_lane_routines');
    expect(folder).toMatch(/_lane_core_basis$/u);
    const finalSnapshot = decodeSnapshot(snapshot(folder));
    const predecessor = decodeSnapshot(snapshot(configuration));
    expect(finalSnapshot.prevIds).toEqual([predecessor.id]);
    expect(finalSnapshot.ddl).toEqual(
      expect.arrayContaining(
        predecessor.ddl.filter((entry) => entry.name !== 'commerce_search_slice_lanes_serving_stamps_ck'),
      ),
    );
    expect(finalSnapshot.ddl).toHaveLength(predecessor.ddl.length + 5);
    expect(finalSnapshot.ddl).toEqual(
      expect.arrayContaining([
        ...[
          { default: '0', table: 'projection_runners' },
          { default: null, table: 'slice_runs' },
        ].map((entry) =>
          expect.objectContaining({
            ...entry,
            entityType: 'columns',
            name: 'recovery_epoch',
            notNull: true,
            type: 'bigint',
          }),
        ),
        expect.objectContaining({
          entityType: 'columns',
          name: 'core_active_revision',
          notNull: false,
          table: 'slice_lanes',
          type: 'bigint',
        }),
        expect.objectContaining({
          entityType: 'columns',
          name: 'core_invalidation_revision',
          notNull: false,
          table: 'slice_lanes',
          type: 'bigint',
        }),
        expect.objectContaining({
          entityType: 'columns',
          name: 'release_deadline',
          notNull: false,
          table: 'slice_lanes',
          type: 'timestamp with time zone',
        }),
        expect.objectContaining({
          name: 'commerce_search_slice_lanes_serving_stamps_ck',
          table: 'slice_lanes',
          value: expect.stringContaining('"core_invalidation_revision" >= 0'),
        }),
      ]),
    );
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toContain(
      `${SEAL_LANE_TRANSITION_SQL}\n--> statement-breakpoint\n${CLAIM_SLICE_RUN_REPLACEMENT_SQL}`,
    );
    // The run stall migration replaced its recovery routine, so the applied file is pinned byte for byte.
    expectApplied(folder, '76bfc208506cef4543539a6df8b0e4d48accba5b864b117f819b332a73ac7ff5');
    const ddl = installed.slice(0, installed.indexOf(SEAL_LANE_TRANSITION_SQL));
    expect(ddl.match(/ALTER TABLE /gu)).toHaveLength(6);
    expect(ddl).toContain('"projection_runners" ADD COLUMN "recovery_epoch" bigint DEFAULT 0 NOT NULL;');
    expect(ddl).toContain('"slice_runs" ADD COLUMN "recovery_epoch" bigint NOT NULL;');
    expect(ddl).toContain('ADD COLUMN "core_active_revision" bigint;');
    expect(ddl).toContain('ADD COLUMN "core_invalidation_revision" bigint;');
    expect(ddl).toContain('ADD COLUMN "release_deadline" timestamp with time zone;');
    expect(ddl).toContain('"release_deadline" is null');
    expect(ddl).toContain('ADD CONSTRAINT "commerce_search_slice_lanes_serving_stamps_ck"');
  });

  it('installs the runner wiring routines, the reconcile pass and the notice generation after the lane Core basis', () => {
    const folders = migrationFolders();
    const [laneCoreBasis, folder] = folders.slice(5, 7);
    expect(laneCoreBasis).toMatch(/_lane_core_basis$/u);
    expect(folder).toMatch(/_runner_wiring$/u);
    const finalSnapshot = decodeSnapshot(snapshot(folder));
    const predecessor = decodeSnapshot(snapshot(laneCoreBasis));
    expect(finalSnapshot.prevIds).toEqual([predecessor.id]);
    expect(finalSnapshot.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(finalSnapshot.ddl).toHaveLength(predecessor.ddl.length + 2);
    expect(finalSnapshot.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'notice_generation',
        notNull: true,
        table: 'projection_runners',
        type: 'bigint',
      }),
    );
    expect(finalSnapshot.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'reconcile_pass',
        notNull: false,
        table: 'projection_runners',
        type: 'jsonb',
      }),
    );
  });

  it('installs the lane work read after the runner wiring, without schema changes', () => {
    const [runnerWiring, folder] = migrationFolders().slice(6, 8);
    expect(runnerWiring).toMatch(/_runner_wiring$/u);
    expect(folder).toMatch(/_lane_build$/u);
    const finalSnapshot = decodeSnapshot(snapshot(folder));
    const predecessor = decodeSnapshot(snapshot(runnerWiring));
    expect(finalSnapshot.prevIds).toEqual([predecessor.id]);
    expect(finalSnapshot.ddl).toEqual(predecessor.ddl);
  });

  it('installs the lane successor column and its staging routine after the lane build', () => {
    const [laneBuild, folder] = migrationFolders().slice(7, 9);
    expect(laneBuild).toMatch(/_lane_build$/u);
    expect(folder).toMatch(/_lane_successor$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toBe(
      `ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "successor" jsonb;\n--> statement-breakpoint\n${LANE_SUCCESSOR_ROUTINE_SQL}\n`,
    );
    const finalSnapshot = decodeSnapshot(snapshot(folder));
    const predecessor = decodeSnapshot(snapshot(laneBuild));
    expect(finalSnapshot.prevIds).toEqual([predecessor.id]);
    expect(finalSnapshot.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(finalSnapshot.ddl).toHaveLength(predecessor.ddl.length + 1);
    expect(finalSnapshot.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'successor',
        notNull: false,
        table: 'slice_lanes',
        type: 'jsonb',
      }),
    );
  });

  it('replaces the configuration routines after the lane successor without changing tables or grants', () => {
    const folders = migrationFolders();
    const [successor, folder] = folders.slice(8, 10);
    expect(successor).toMatch(/_lane_successor$/u);
    expect(folder).toMatch(/_configuration_lane_freshness$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toBe(`${CONFIGURATION_LANE_REPLACEMENT_SQL}\n`);
    const predecessor = decodeSnapshot(snapshot(successor));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('replaces seller promotion and request after configuration freshness without changing tables or grants', () => {
    const folders = migrationFolders();
    const [configuration, folder] = folders.slice(9, 11);
    expect(configuration).toBe('20261215070000_configuration_lane_freshness');
    expect(folder).toMatch(/_seller_lane_freshness$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    // The promotion it replaced was later recreated with its group units (group unit gates), so the code no longer
    // renders this file: it is pinned byte for byte as applied. The request is still the current one.
    expectApplied(folder, 'c7678234a8bfd0d34987dada4b16085dabfc742852ec5e24a06f31544c9ab25f');
    const [promotion, request, ...rest] = installed.trimEnd().split('\n--> statement-breakpoint\n');
    expect(promotion).toMatch(
      /^CREATE OR REPLACE FUNCTION commerce_search\.commerce_search_promote_lane\(uuid, uuid, uuid, jsonb, integer, text\)\n/u,
    );
    expect(request).toBe(
      `CREATE OR REPLACE FUNCTION commerce_search.${runRoutines.requestLane.name}(${
        COMMERCE_SEARCH_ROUTINE_SQL.split(`CREATE FUNCTION commerce_search.${runRoutines.requestLane.name}(`)[1]?.split(
          '\n--> statement-breakpoint',
        )[0]
      }`,
    );
    expect(rest).toEqual([]);
    const predecessor = decodeSnapshot(snapshot(configuration));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('adds the company of a B2B slice after the seller lane freshness and recreates the routines that carry it', () => {
    const folders = migrationFolders();
    const [sellerFreshness, folder] = folders.slice(10, 12);
    expect(sellerFreshness).toMatch(/_seller_lane_freshness$/u);
    expect(folder).toMatch(/_counterparty_slices$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    // A later migration replaces read_lane_work, so this applied migration is pinned byte for byte.
    expect(createHash('sha256').update(installed).digest('hex')).toBe(
      '87b834bd3053736218e2f38f09178a025cff02db80eabefd0ae09a0b8291efe6',
    );
    const ddl = installed.slice(0, installed.indexOf('--> statement-breakpoint\nDROP FUNCTION'));
    expect(ddl).toContain('"discovery_slices" ADD COLUMN "counterparty_id" uuid;');
    expect(ddl).toContain(`CHECK ("channel" in ('B2C', 'B2B'))`);
    expect(ddl).toContain(`CHECK ("subject_class" in ('GUEST', 'COUNTERPARTY'))`);
    expect(ddl).toContain(`("channel" = 'B2C' and "subject_class" = 'GUEST' and "counterparty_id" is null)`);
    expect(ddl).toContain(`("channel" = 'B2B' and "subject_class" = 'COUNTERPARTY' and "counterparty_id" is not null)`);
    const predecessor = decodeSnapshot(snapshot(sellerFreshness));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toContainEqual(
      expect.objectContaining({ entityType: 'columns', name: 'counterparty_id', notNull: false, type: 'uuid' }),
    );
  });

  it('records the enrolled tuples of each seller after the company slices, seeded from the stored slices', () => {
    const folders = migrationFolders();
    const [companySlices, folder] = folders.slice(11, 13);
    expect(companySlices).toMatch(/_counterparty_slices$/u);
    expect(folder).toMatch(/_discovery_tuples$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toBe(
      `ALTER TABLE "commerce_search"."projection_runners" ADD COLUMN "discovery_tuples" jsonb DEFAULT '[]' NOT NULL;\n--> statement-breakpoint\n${DISCOVERY_TUPLE_ROUTINE_SQL}\n`,
    );
    const predecessor = decodeSnapshot(snapshot(companySlices));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toHaveLength(predecessor.ddl.length + 1);
    expect(current.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'discovery_tuples',
        notNull: true,
        table: 'projection_runners',
        type: 'jsonb',
      }),
    );
  });

  it('adds the seller group units and the slice pointers after the enrolled tuples, written by runner routines alone', () => {
    const folders = migrationFolders();
    const [tuples, folder] = folders.slice(12, 14);
    expect(tuples).toMatch(/_discovery_tuples$/u);
    expect(folder).toMatch(/_discovery_group_units$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    const table = '"commerce_search"."discovery_group_units"';
    expect(installed).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(installed).toContain(
      `ALTER TABLE "commerce_search"."discovery_slices" ADD COLUMN "category_unit_id" uuid;--> statement-breakpoint\nALTER TABLE "commerce_search"."discovery_slices" ADD COLUMN "content_unit_id" uuid;`,
    );
    expectApplied(folder, '1b9356ef69d5eb3942b366d468eb475743e103f05bfadcbe041752343a8e06f9');
    const predecessor = decodeSnapshot(snapshot(tuples));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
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

  it('adds the routines that point slices at serving group units, retire and rebuild them, without schema changes', () => {
    const folders = migrationFolders();
    const [units, folder] = folders.slice(13, 15);
    expect(units).toMatch(/_discovery_group_units$/u);
    expect(folder).toMatch(/_group_unit_pointers$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    // Attach and retirement were replaced by later migrations, so the code no longer renders this file: it is pinned
    // byte for byte as applied.
    expectApplied(folder, '7995df2556a5f92b7ec662656c1f4819d560ea7392db3c4ab0ca968b2e172951');
    expect(installed.split('\n--> statement-breakpoint\n').map((statement) => statement.split('\n')[0])).toEqual(
      [
        `${runRoutines.attachGroupUnits.name}(uuid, uuid, text, jsonb)`,
        `${runRoutines.retireGroupUnits.name}(uuid, uuid, text, jsonb)`,
        `${runRoutines.rebuildGroupUnits.name}(uuid, uuid, text)`,
      ].flatMap((routine) => {
        const signature = `commerce_search.${routine}`;
        return [
          `CREATE FUNCTION ${signature}`,
          `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`,
          `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`,
        ];
      }),
    );
    expect(CONTENT_CHOICE_FENCES_SQL).toContain(runRoutines.rebuildGroupUnits.source);
    const predecessor = decodeSnapshot(snapshot(units));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('keeps group pointers on serving units: a retired slice clears its own, attach keeps only a serving one', () => {
    const folders = migrationFolders();
    const [pointers, folder] = folders.slice(14, 16);
    expect(pointers).toMatch(/_group_unit_pointers$/u);
    expect(folder).toMatch(/_group_pointer_serving$/u);
    // Attach and the slice retirement were both replaced by later migrations (group_pointer_generation and
    // lane_reclamation_fences), so the code no longer renders this file: it is pinned byte for byte as applied.
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expectApplied(folder, 'd240317b1470198011cfac2479c27c06d2d203aabad00e43056633145088b7e4');
    expect(installed.split('\n--> statement-breakpoint\n').map((statement) => statement.split('\n')[0])).toEqual([
      `CREATE OR REPLACE FUNCTION commerce_search.${runRoutines.attachGroupUnits.name}(uuid, uuid, text, jsonb)`,
      `CREATE OR REPLACE FUNCTION commerce_search.${runRoutines.retireSlice.name}(uuid, uuid, uuid)`,
    ]);
    const predecessor = decodeSnapshot(snapshot(pointers));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('gates group pointers: the hold column, the promotion with its units, attach, retire and the activation routines', () => {
    const folders = migrationFolders();
    const [serving, folder] = folders.slice(15, 17);
    expect(serving).toMatch(/_group_pointer_serving$/u);
    expect(folder).toMatch(/_group_unit_gates$/u);
    expectApplied(folder, 'b8744874ad929ab461cd3bf148dea9ac0864015e2676bf9ecdf5b792114a31b6');
    const predecessor = decodeSnapshot(snapshot(serving));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toHaveLength(predecessor.ddl.length + 1);
    expect(current.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'held_until',
        notNull: false,
        table: 'discovery_group_units',
        type: 'timestamp with time zone',
      }),
    );
  });

  it('adds the reclamation of retired lanes after the group unit gates, written by runner routines alone', () => {
    const folders = migrationFolders();
    const [gates, folder] = folders.slice(16, 18);
    expect(gates).toMatch(/_group_unit_gates$/u);
    expect(folder).toMatch(/_lane_reclamation$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(
      installed.startsWith(
        `ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "reclamation" jsonb;--> statement-breakpoint\n` +
          `CREATE INDEX "commerce_search_slice_lanes_reclaim_idx" ON "commerce_search"."slice_lanes" ("tenant_id","slice_id") WHERE "state" = 'RETIRED' and ("reclamation" ->> 'state') is distinct from 'RECLAIMED';--> statement-breakpoint\n` +
          `ALTER TABLE "commerce_search"."slice_lanes" ADD CONSTRAINT "commerce_search_slice_lanes_reclamation_ck" CHECK ("reclamation" is null or ("state" = 'RETIRED' and jsonb_typeof("reclamation") = 'object'));\n` +
          `--> statement-breakpoint\n`,
      ),
    ).toBe(true);
    // Both routines were replaced by the lane reclamation fences, the read with a new signature.
    expect(installed).toContain(
      'CREATE FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text)\n',
    );
    expect(installed).toContain(
      'CREATE FUNCTION commerce_search.commerce_search_write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb)\n',
    );
    const predecessor = decodeSnapshot(snapshot(gates));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toContainEqual(
      expect.objectContaining({
        entityType: 'columns',
        name: 'reclamation',
        notNull: false,
        table: 'slice_lanes',
        type: 'jsonb',
      }),
    );
  });

  it('fences and backs off the reclamation of retired lanes after it, recording each lane failure on the lane', () => {
    const folders = migrationFolders();
    const [reclamation, folder] = folders.slice(17, 19);
    expect(reclamation).toMatch(/_lane_reclamation$/u);
    expect(folder).toMatch(/_lane_reclamation_fences$/u);
    // The run stall migration replaced the page, finish and retirement routines it recreated: pinned as applied.
    expectApplied(folder, '65ac63bf1400416a5b730cf2be99ab23f79ea7585c81e735cfc4acee1cb8754c');
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expect(installed).toContain(
      `ALTER TABLE "commerce_search"."slice_lanes" ADD CONSTRAINT "commerce_search_slice_lanes_reclaim_attempts_ck" CHECK (("reclaim_failed_attempts" = 0 and "reclaim_failure" is null and "reclaim_retry_at" is null) or (\n` +
        `        "reclaim_failed_attempts" > 0 and "reclaim_failure" in ('CORE_REFUSED', 'MALFORMED_RECORD', 'UNAVAILABLE')\n` +
        `        and "reclaim_retry_at" is not null and "state" = 'RETIRED'));\n`,
    );
    // The batch size is the runner's: the read takes it as a parameter and writes no literal limit.
    expect(installed).toContain('LIMIT $4');
    // Retiring a slice abandons its running runs; a run of a retired lane or slice records no page or activation.
    expect(installed).toContain(`abandoned AS (\n      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED'`);
    const predecessor = decodeSnapshot(snapshot(reclamation));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(expect.arrayContaining([...predecessor.ddl]));
    expect(current.ddl).toHaveLength(predecessor.ddl.length + 4);
    expect(current.ddl).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          default: '0',
          entityType: 'columns',
          name: 'reclaim_failed_attempts',
          notNull: true,
          table: 'slice_lanes',
          type: 'integer',
        }),
        expect.objectContaining({
          entityType: 'columns',
          name: 'reclaim_failure',
          notNull: false,
          table: 'slice_lanes',
          type: 'text',
        }),
        expect.objectContaining({
          entityType: 'columns',
          name: 'reclaim_retry_at',
          notNull: false,
          table: 'slice_lanes',
          type: 'timestamp with time zone',
        }),
        expect.objectContaining({ name: 'commerce_search_slice_lanes_reclaim_attempts_ck', table: 'slice_lanes' }),
      ]),
    );
  });

  it('recreates the runner attach with its configuration generation after the reclamation fences, without schema changes', () => {
    const folders = migrationFolders();
    const [fences, folder] = folders.slice(18, 20);
    expect(fences).toMatch(/_lane_reclamation_fences$/u);
    expect(folder).toMatch(/_group_pointer_generation$/u);
    expectApplied(folder, '0590cfffa56fbab31d68b0a4a1c20afc8c0966a538b8a2313a16c6b4a91bf544');
    const predecessor = decodeSnapshot(snapshot(fences));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('creates the unlocked configuration lane snapshot once, after the group pointer generation, without schema changes', () => {
    const folders = migrationFolders();
    expect(folders).toHaveLength(29);
    const index = folders.indexOf('20261218010000_configuration_lane_snapshot');
    expect(index).toBeGreaterThan(0);
    const [predecessorFolder, folder] = folders.slice(index - 1, index + 1);
    expect(predecessorFolder).toMatch(/_group_pointer_generation$/u);
    expect(readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8')).toBe(
      `${CONFIGURATION_LANE_SNAPSHOT_SQL}\n`,
    );
    expect(CONFIGURATION_LANE_SNAPSHOT_SQL).not.toMatch(/\bFOR (?:SHARE|UPDATE|NO KEY UPDATE|KEY SHARE)\b/u);
    const predecessor = decodeSnapshot(snapshot(predecessorFolder));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('pins existing heads to v1 and initializes new heads under the runner lock', () => {
    const [folder] = migrationFolders().slice(23, 24);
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
  it('replaces the lane work read with the active merchandising section after the configuration snapshot', () => {
    const folders = migrationFolders();
    const index = folders.indexOf('20261218020000_lane_work_merchandising');
    expect(index).toBeGreaterThan(0);
    const [predecessorFolder, folder] = folders.slice(index - 1, index + 1);
    expect(predecessorFolder).toBe('20261218010000_configuration_lane_snapshot');
    expect(folder).toBe('20261218020000_lane_work_merchandising');
    expectApplied(folder, '5b19097a9d6dbf292838d61a76b6a02f683e1670d3e8f84df6ce53072871ad9d');
    expect(LANE_WORK_MERCHANDISING_SQL).toContain("'merchandising', (");
    const predecessor = decodeSnapshot(snapshot(predecessorFolder));
    const current = decodeSnapshot(snapshot(folder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('adds the run stall columns after the defaults pin, written and cleared only by the run routines it recreates', () => {
    const folders = migrationFolders();
    const index = folders.findIndex((name) => /^\d{14}_run_stall$/u.test(name));
    const [predecessorFolder, folder] = folders.slice(index - 1, index + 1);
    expect(predecessorFolder).toBe('20261220061544_initial_defaults_pin');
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
    const folder = folders.at(-4) ?? '';
    const predecessorFolder = folders.at(-5) ?? '';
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

  const fenceFolder = '20261220061543_runner_claim_fence';

  it('fences Content choices by replacing only routines, preserving grants and data', () => {
    const [previous, folder] = migrationFolders().slice(-4, -2);
    expect(previous).toMatch(/_content_page_choice$/u);
    expect(folder).toMatch(/_content_choice_fences$/u);
    const installed = readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8');
    expectApplied(folder, '6869d8c4838f8f8dd499609ca0f2568cb9e8e6cd246cc7542ade37b79024d18e');
    expect(installed.endsWith(`${CONFIGURATION_CHOICE_FENCES_SQL}\n`)).toBe(true);
    const retirement = migrationFolders().at(-2);
    expect(retirement).toMatch(/_retire_legacy_content$/u);
    expect(readFileSync(new URL(`${retirement}/migration.sql`, migrationRoot), 'utf-8')).toBe(
      `${RETIRE_LEGACY_CONTENT_SQL}\n`,
    );
    const last = decodeSnapshot(snapshot(retirement));
    const join = migrationFolders().at(-1);
    expect(join).toMatch(/_main_search_convergence$/u);
    const joined = decodeSnapshot(snapshot(join));
    expect(joined.prevIds.toSorted()).toEqual([last.id, decodeSnapshot(snapshot(fenceFolder)).id].toSorted());
    expect(joined.ddl).toHaveLength(last.ddl.length);
    expect(joined.ddl).toEqual(expect.arrayContaining([...last.ddl]));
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

  const retiredClaimSignature = 'commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer)';
  /**
   * The sales-stable release whose install applied the claim fence on every environment (STABLE and DEV): whoever drops
   * the retired claim names it here. Dropped in the release that fences it, the drop would commit in the same migrator
   * batch as the fence wherever that release is the first to install it, and the previous release's runner, still
   * serving, would call a routine that no longer exists on every turn until its delivery is dead.
   */
  const fenceInstalledEverywhereBy: string | null = null;

  it('fences the retired runner claim after the lane work read, and claims through a routine of its own', () => {
    const folders = migrationFolders();
    const index = folders.indexOf(fenceFolder);
    expect(folders.slice(index - 1, index + 1)).toEqual(['20261218020000_lane_work_merchandising', fenceFolder]);
    expect(readFileSync(new URL(`${fenceFolder}/migration.sql`, migrationRoot), 'utf-8')).toBe(
      `${RUNNER_CLAIM_FENCE_SQL}\n`,
    );
    const statements = RUNNER_CLAIM_FENCE_SQL.split('--> statement-breakpoint').map((statement) => statement.trim());
    // The retired claim keeps its signature, result and grants (replaced in place, never revoked or dropped here).
    expect(
      statements[0]?.startsWith(
        `CREATE OR REPLACE FUNCTION ${retiredClaimSignature}\nRETURNS TABLE (applied boolean)\n`,
      ),
    ).toBe(true);
    expect(statements.filter((statement) => statement.includes(retiredClaimSignature))).toHaveLength(1);
    // This release claims through exactly the body the retired name held before the fence, under a new name.
    const before = effectiveRoutines(
      folders
        .slice(0, index)
        .flatMap((name) =>
          readFileSync(new URL(`${name}/migration.sql`, migrationRoot), 'utf-8').split('--> statement-breakpoint'),
        )
        .map((statement) => statement.trim()),
    );
    const acquireSignature = 'commerce_search.commerce_search_acquire_runner_lease(uuid, uuid, text, integer)';
    expect(before[acquireSignature]).toBeUndefined();
    expect(before[retiredClaimSignature]?.definition).toContain('RETURNING true');
    expect(statements[1]).toBe(
      before[retiredClaimSignature]?.definition.replace(
        'commerce_search_claim_runner_lease(',
        'commerce_search_acquire_runner_lease(',
      ),
    );
    // No lease a retiring turn left behind keeps this release's runner out: every lease is released with the fence.
    expect(statements.at(-1)).toMatch(
      /\nUPDATE commerce_search\.projection_runners SET lease_expires_at = '-infinity'::timestamptz\nWHERE lease_expires_at <> '-infinity'::timestamptz;$/u,
    );
    const predecessor = decodeSnapshot(snapshot(folders[index - 1]));
    const current = decodeSnapshot(snapshot(fenceFolder));
    expect(current.prevIds).toEqual([predecessor.id]);
    expect(current.ddl).toEqual(predecessor.ddl);
  });

  it('drops the retired runner claim only in a release after the one that installed its fence everywhere', () => {
    const dropped = migrationStatements().includes(`DROP FUNCTION ${retiredClaimSignature};`);
    expect(
      { dropped, fenceInstalledEverywhereBy },
      'name the release that installed the claim fence on every environment before dropping claim_runner_lease',
    ).not.toEqual({ dropped: true, fenceInstalledEverywhereBy: null });
    expect(effectiveRoutines(migrationStatements())[retiredClaimSignature] === undefined).toBe(dropped);
  });

  it('restricts the effective scoped routines and drops obsolete overloads', () => {
    const installed = effectiveRoutines(migrationStatements());
    expect(installed[oldPromoteSignature]).toBeUndefined();
    expect(installed[oldSealSignature]).toBeUndefined();
    expect(installed[intermediateSealSignature]).toBeUndefined();
    const expected = effectiveRoutines(
      [COMMERCE_SEARCH_ROUTINE_SQL, CONFIGURATION_LANE_ROUTINE_SQL]
        .flatMap((sql) => sql.split('--> statement-breakpoint'))
        .map((statement) => statement.trim()),
    );
    expect(installed).toEqual(expected);
    for (const [signature, routine] of Object.entries(installed)) {
      expect(routine.publicRevoked, signature).toBe(true);
      expect(routine.runtimeGranted, signature).toBe(true);
    }
  });

  it('verifies both routine families against PostgreSQL', () => {
    const verifier = readFileSync(new URL('../../scripts/verify-db-schema.mts', import.meta.url), 'utf-8');
    expect(verifier).toContain('[...Object.values(runRoutines), ...Object.values(configurationLaneRoutines)]');
    expect(verifier).toMatch(/and p\.prosrc = \$\{routine\.source\}/u);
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
    expect(migrationStatements()).toContainEqual(
      expect.stringContaining(
        'UNIQUE NULLS NOT DISTINCT("tenant_id","storefront_app_id","market_id","channel","selling_legal_entity_id","language_tag","subject_class","counterparty_id")',
      ),
    );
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

  it('limits live profile lanes and running jobs without blocking retired lanes or finished runs', () => {
    expect(migrationStatements()).toEqual(
      expect.arrayContaining([
        `CREATE UNIQUE INDEX "commerce_search_slice_lanes_non_retired_uk" ON "commerce_search"."slice_lanes" ("tenant_id","slice_id","profile_fingerprint","attribute_role_bindings") WHERE "state" <> 'RETIRED';`,
        `CREATE UNIQUE INDEX "commerce_search_slice_runs_running_uk" ON "commerce_search"."slice_runs" ("tenant_id","lane_id") WHERE "status" = 'RUNNING';`,
      ]),
    );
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
      projectionPolicy('discovery_group_units', direct('discovery_group_units')),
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
