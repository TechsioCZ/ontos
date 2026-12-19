import { readFileSync } from 'node:fs';

import { CatalogSearchIncarnationSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CATALOG_TABLES } from '../../src/database/schema.ts';
import {
  CATALOG_DISCOVERY_FENCE_DEPENDENCIES,
  CATALOG_DISCOVERY_FENCE_FAMILY,
} from '../../src/persistence/discovery-fence-dependencies.ts';
import {
  CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
  CATALOG_DISCOVERY_FENCE_KEYED_TABLES,
  catalogDiscoveryFenceDraftInsertMigrationSql,
  catalogDiscoveryFenceFunctionName,
  catalogDiscoveryFenceMigrationSql,
  catalogDiscoveryFenceStatements,
  catalogDiscoveryFenceTriggerName,
} from '../../src/persistence/discovery-fence-sql.ts';

const statements = catalogDiscoveryFenceStatements();
const tablesOf = (family: string) =>
  CATALOG_DISCOVERY_FENCE_DEPENDENCIES.filter((dependency) => dependency.family === family).map(
    (dependency) => dependency.table,
  );
const functionOf = (table: string) =>
  statements.find((statement) =>
    statement.startsWith(`CREATE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName(table)}"()`),
  ) ?? '';
const dependencyOf = (table: string) =>
  CATALOG_DISCOVERY_FENCE_DEPENDENCIES.find((dependency) => dependency.table === table);
const created = (name: string) =>
  statements.find((statement) => statement.includes(`CREATE FUNCTION "catalog"."${name}"(`)) ?? '';
/** The three branches of one statement function: inserted, deleted and updated rows. */
const branchesOf = (table: string) => {
  const [, inserted = '', deleted = '', updated = ''] = functionOf(table).split(
    /TG_OP = 'INSERT' THEN|ELSIF TG_OP = 'DELETE' THEN|\n {2}ELSE\n/u,
  );
  return { deleted, inserted, updated };
};
const schemaColumns = new Map(
  CATALOG_TABLES.map((table) => {
    const config = getTableConfig(table);
    return [config.name, config.columns.map((column) => column.name)] as const;
  }),
);
const columnsOf = (table: string) => schemaColumns.get(table);
const edgeOf = (table: string, column: string) =>
  `SELECT min(src."${column}") AS "edge" FROM "catalog"."${table}" AS src\n    WHERE src."tenant_id" = p_tenant_id AND src."${column}" > p_after`;

const factImage = (alias: string) => `(to_jsonb(${alias}) - ARRAY['updated_at']::text[])`;
const lockOf = (transitions: readonly string[]) =>
  `PERFORM 1 FROM "catalog"."attribute_value_sets" AS head\n  WHERE ${transitions
    .map(
      (transition) =>
        `EXISTS (SELECT 1 FROM ${transition} AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")`,
    )
    .join(
      '\n    OR ',
    )}\n  ORDER BY head."tenant_id", head."attribute_value_set_id"\n  FOR SHARE OF head;\n  INSERT INTO`;
const CLASSIFICATION_STAMP = ['tenant_id', 'hierarchy_revision', 'assignment_revision'];
const PRODUCT_IMAGE = [
  'tenant_id',
  'product_id',
  'lifecycle_state',
  'current_revision',
  'name',
  'description',
  'retired_effective_at',
];
const imageOf = (columns: readonly string[], alias: string) => {
  const list = columns.map((column) => `${alias}."${column}"`).join(', ');
  return `jsonb_build_array(${list})`;
};

it('maps every discovery source family to its Catalog tables', () => {
  const family = CATALOG_DISCOVERY_FENCE_FAMILY;
  expect(tablesOf(family.product)).toEqual(['products']);
  expect(tablesOf(family.productLocalized)).toEqual(['product_localized_fact_revisions', 'product_localized_facts']);
  expect(tablesOf(family.variantLocalized)).toEqual(['variant_localized_fact_revisions', 'variant_localized_facts']);
  expect(tablesOf(family.brand)).toEqual(['brand_revisions', 'brands']);
  expect(tablesOf(family.brandAssignment)).toEqual(['product_brand_assignment_revisions', 'product_brand_assignments']);
  expect(tablesOf(family.categoryHierarchy)).toEqual(['product_categories', 'product_category_hierarchy_revisions']);
  expect(tablesOf(family.categoryAssignment)).toEqual(['product_category_assignments']);
  expect(tablesOf(family.variantLifecycle)).toEqual(['product_variant_revisions', 'product_variants']);
  // The event tables select the current set: an empty replacement writes no axis or value row.
  expect(tablesOf(family.variantAxes)).toEqual(['product_variant_axes', 'product_variant_axis_events']);
  expect(tablesOf(family.variantAxisAllowances)).toEqual([
    'product_variant_axis_allowance_events',
    'product_variant_axis_allowed_values',
  ]);
  expect(tablesOf(family.sku)).toEqual(['commercial_sku_assignment_revisions', 'commercial_sku_reservations']);
  expect(tablesOf(family.gtin)).toEqual(['commercial_gtin_assignment_revisions', 'commercial_gtin_assignments']);
  expect(tablesOf(family.packageDefinition)).toEqual(['package_content_revisions', 'package_definitions']);
  expect(tablesOf(family.packageOptionRole)).toEqual(['package_option_role_revisions', 'product_units']);
  expect(tablesOf(family.attributeDefinition)).toEqual(['attribute_definition_revisions', 'attribute_definitions']);
  expect(tablesOf(family.attributeApplicability)).toEqual([
    'product_attribute_applicability',
    'product_attribute_applicability_revisions',
  ]);
  expect(tablesOf(family.attributeValues)).toEqual([
    'attribute_value_items',
    'attribute_value_revisions',
    'attribute_value_sets',
  ]);
  expect(tablesOf(family.sourceOverride)).toEqual(['catalog_local_override_heads', 'catalog_local_override_revisions']);
  expect(tablesOf(family.productType)).toEqual([
    'product_type_assignments',
    'product_type_revision_attributes',
    'product_type_revisions',
    'product_types',
  ]);
  expect(tablesOf(family.controlledValue)).toEqual([
    'controlled_attribute_value_revisions',
    'controlled_attribute_values',
  ]);
  expect(tablesOf(family.fieldGrant)).toEqual(['discovery_field_grant_revisions', 'discovery_field_grants']);
  expect(tablesOf(family.localizedLabel)).toEqual(['discovery_localized_labels']);
  expect(tablesOf(family.unitBinding)).toEqual(['discovery_unit_bindings']);
  expect(tablesOf(family.measurementUnit)).toEqual(['configuration_unit_revisions']);

  const mapped = new Set<string>(CATALOG_DISCOVERY_FENCE_DEPENDENCIES.map((dependency) => dependency.family));
  expect(Object.values(family).filter((name) => !mapped.has(name))).toEqual([]);
});

const productFrom = (transition: string) =>
  `SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"\n    FROM ${transition} AS src`;

it('records variant revision changes from the tenant and Product of each transition row', () => {
  const { deleted, inserted, updated } = branchesOf('product_variant_revisions');
  expect(inserted).toContain(productFrom('new_rows'));
  expect(deleted).toContain(productFrom('old_rows'));
  expect(updated).toContain(productFrom('old_rows'));
  expect(updated).toContain(productFrom('new_rows'));
  for (const branch of [inserted, deleted, updated]) {
    expect(branch).toContain(`SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',`);
    expect(branch).toContain('changed."product_id", v_statement_id');
    expect(branch).not.toContain('"catalog"."product_variants"');
  }
});

it('names only known Catalog tables and columns, each table once and in lock order', () => {
  const tables = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.map((dependency) => dependency.table);
  expect(tables).toEqual([...new Set(tables)].toSorted());

  const missing = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.flatMap((dependency) => {
    const columns = columnsOf(dependency.table);
    if (columns === undefined) {
      return [`${dependency.table}: unknown table`];
    }
    const { parent } = dependency;
    const keyed = parent.kind === 'PARENT_HEAD' || parent.kind === 'CODE_HISTORY' ? parent : undefined;
    const lineage = {
      CODE_HISTORY: ['product_id', ...(keyed === undefined ? [] : [keyed.keyColumn])],
      OVERRIDE_TARGET: ['target_kind', 'target_id'],
      PARENT_HEAD: keyed === undefined ? [] : [keyed.keyColumn],
      PRODUCT_COLUMN: ['product_id'],
      SHARED_FAMILY: [],
    }[parent.kind];
    const head =
      keyed === undefined
        ? []
        : ['product_id', keyed.keyColumn]
            .filter((column) => columnsOf(keyed.table)?.includes(column) !== true)
            .map((column) => `${dependency.table}: head lacks ${column}`);
    return [
      ...head,
      ...[
        'tenant_id',
        ...lineage,
        ...dependency.guardColumns,
        ...dependency.boundaryColumns,
        ...dependency.auditColumns,
      ]
        .filter((column) => !columns.includes(column))
        .map((column) => `${dependency.table}.${column}`),
    ];
  });
  expect(missing).toEqual([]);
});

it('renders only the closed Catalog map: the renderers take no caller-supplied names', () => {
  expect(catalogDiscoveryFenceStatements).toHaveLength(0);
  expect(catalogDiscoveryFenceMigrationSql).toHaveLength(0);
  const names = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.flatMap((dependency) => [
    dependency.table,
    dependency.family.toLowerCase(),
    ...dependency.guardColumns,
    ...dependency.boundaryColumns,
    ...dependency.auditColumns,
    ...(dependency.parent.kind === 'PARENT_HEAD' || dependency.parent.kind === 'CODE_HISTORY'
      ? [dependency.parent.table, dependency.parent.keyColumn]
      : []),
  ]);
  expect(names.filter((name) => !/^[a-z][a-z_]*$/u.test(name))).toEqual([]);
});

it('installs one definer function and one transition trigger per DML operation for every table of the map', () => {
  for (const { table } of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    const body = functionOf(table);
    expect(body, table).toContain(
      'RETURNS trigger\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, pg_temp\n',
    );
    expect(statements, table).toContain(
      `REVOKE ALL ON FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName(table)}"() FROM PUBLIC;`,
    );
    expect(statements, table).toContain(
      `CREATE TRIGGER "${catalogDiscoveryFenceTriggerName(table, 'insert')}"\nAFTER INSERT ON "catalog"."${table}"\nREFERENCING NEW TABLE AS new_rows\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName(table)}"();`,
    );
    expect(statements, table).toContain(
      `CREATE TRIGGER "${catalogDiscoveryFenceTriggerName(table, 'update')}"\nAFTER UPDATE ON "catalog"."${table}"\nREFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName(table)}"();`,
    );
    expect(statements, table).toContain(
      `CREATE TRIGGER "${catalogDiscoveryFenceTriggerName(table, 'delete')}"\nAFTER DELETE ON "catalog"."${table}"\nREFERENCING OLD TABLE AS old_rows\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName(table)}"();`,
    );
    expect(catalogDiscoveryFenceFunctionName(table).length, table).toBeLessThanOrEqual(63);
    expect(catalogDiscoveryFenceTriggerName(table, 'insert').length, table).toBeLessThanOrEqual(63);
  }
  expect(statements.filter((statement) => statement.includes('\nREFERENCING '))).toHaveLength(
    CATALOG_DISCOVERY_FENCE_DEPENDENCIES.length * 3,
  );
  expect(statements.some((statement) => statement.includes('FOR EACH STATEMENT\n'))).toBe(false);
});

it('rejects truncate on every source and dependent discovery decision history', () => {
  const tables = [
    ...CATALOG_DISCOVERY_FENCE_DEPENDENCIES.map(({ table }) => table),
    'discovery_localized_label_revisions',
    'discovery_unit_binding_revisions',
  ].toSorted();
  expect(statements.filter((statement) => statement.includes('\nBEFORE TRUNCATE'))).toEqual(
    tables.map(
      (table) =>
        `CREATE TRIGGER "catalog_search_source_reject_truncate"\nBEFORE TRUNCATE ON "catalog"."${table}"\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();`,
    ),
  );
  expect(created('reject_search_source_truncate')).toContain('RAISE EXCEPTION');
});

const FRAME_TABLE = 'pg_temp."search_source_statement_frames"';
const EVENT_MATCH = 'frame."relation_id" = TG_RELID AND frame."operation" = TG_OP';
const CONSUME_FRAME = `DELETE FROM ${FRAME_TABLE} AS frame
  WHERE ${EVENT_MATCH}
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM ${FRAME_TABLE} AS frame
      WHERE ${EVENT_MATCH}
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;`;

it('shares one command reservation across relations and upsert or MERGE actions', () => {
  const entry = created('enter_search_source_statement');
  const capture = `GET DIAGNOSTICS v_caller = PG_CONTEXT;
  v_caller := coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '');`;
  const lookup = `SELECT max(frame."statement_id") INTO v_statement_id FROM ${FRAME_TABLE} AS frame
    WHERE frame."trigger_depth" = pg_trigger_depth() AND frame."caller_context" = v_caller;`;
  const store = 'VALUES (TG_RELID, pg_trigger_depth(), v_caller, TG_OP, v_statement_id)';
  expect(entry).toContain(capture);
  expect(entry).toContain(lookup);
  expect(entry).toContain(store);
  expect(entry.indexOf(capture)).toBeLessThan(entry.indexOf(lookup));
  expect(entry.indexOf(lookup)).toBeLessThan(entry.indexOf(store));
  expect(entry).toContain('PRIMARY KEY ("statement_id", "relation_id", "operation")');
  expect(entry).toContain('IF v_statement_id IS NULL THEN');
  expect(entry).toContain(`nextval('"catalog"."search_source_impacts_impact_seq_seq"'::regclass)`);
  expect(entry).toContain('c.relowner = current_user::regrole');
  expect(entry).toContain('ELSIF NOT v_owned THEN');
  expect(statements).toContain(
    'REVOKE ALL ON SEQUENCE "catalog"."search_source_impacts_impact_seq_seq" FROM PUBLIC, ontos_runtime;',
  );
  for (const { table } of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    expect(statements, table).toContain(
      `CREATE TRIGGER "catalog_search_source_enter"\nBEFORE INSERT OR UPDATE OR DELETE ON "catalog"."${table}"\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();`,
    );
    const delivery = functionOf(table);
    expect(delivery, table).not.toMatch(/pg_trigger_depth|caller_context|PG_CONTEXT/u);
    const body = delivery.split('\nBEGIN\n')[1] ?? '';
    const executable = body.replace(/^(?: {2}--[^\n]*\n)*/u, '');
    expect(executable.startsWith(`  ${CONSUME_FRAME}\n  IF TG_OP = 'INSERT' THEN`), table).toBe(true);
  }
  expect(statements.join('\n')).not.toMatch(/(?:statement|clock)_timestamp\(\)/u);
});

it('records a Unit retirement as one shared option-role impact per tenant and settles by command', () => {
  const table = 'product_units';
  const { deleted, inserted, updated } = branchesOf(table);
  expect(updated).toContain(imageOf(['tenant_id', 'unit_id', 'lifecycle_state'], 'src'));
  expect(updated).toContain(imageOf(['tenant_id', 'unit_id', 'lifecycle_state'], 'same'));
  for (const branch of [inserted, deleted, updated]) {
    expect(branch).toContain('NULL::uuid AS "product_id"');
    expect(branch).toContain(`SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',`);
    expect(branch).toContain(`WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY'`);
    expect(branch).toContain('changed."product_id", v_statement_id');
    expect(branch).not.toContain('package_option_role_revisions');
  }
  expect(statements.some((sql) => sql.includes('BEFORE TRUNCATE ON "catalog"."product_units"'))).toBe(true);
  const settle = created('advance_search_source_epoch');
  expect(settle).toContain('SELECT DISTINCT pending."statement_id"');
  expect(settle).toContain('WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL');
});

it('attaches native item cascades to the deleting set reservation, without matching AFTER call stacks', () => {
  const entry = created('enter_search_source_statement');
  const cascade = entry.indexOf(`TG_RELID = '"catalog"."attribute_value_items"'::regclass AND TG_OP = 'DELETE'`);
  expect(cascade).toBeGreaterThan(-1);
  expect(cascade).toBeLessThan(entry.indexOf('v_statement_id := nextval'));
  const cascadeNeedle = /strpos\(split_part\(v_caller, chr\(10\), 1\), '(?<needle>[^']+)'\) > 0/u.exec(entry)?.groups?.[
    'needle'
  ];
  const cascadeQuery = 'DELETE FROM ONLY "catalog"."attribute_value_items" WHERE $1 = "value_set_id"';
  expect(cascadeNeedle).toBe('DELETE FROM ONLY "catalog"."attribute_value_items" WHERE ');
  expect(`SQL statement "${cascadeQuery}"`).toContain(cascadeNeedle);
  expect(`instruction SQL « ${cascadeQuery} »`).toContain(cascadeNeedle);
  expect(entry).toContain(
    `frame."relation_id" = '"catalog"."attribute_value_sets"'::regclass AND frame."operation" = 'DELETE'`,
  );
  expect(entry).toContain('frame."trigger_depth" = pg_trigger_depth() - 1');
  expect(entry).toContain(
    `frame."caller_context" = coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '')`,
  );
  expect(entry).toContain('ON CONFLICT ("statement_id", "relation_id", "operation") DO NOTHING');
  expect(entry).toContain('ON COMMIT DELETE ROWS');
  for (const table of ['attribute_value_items', 'attribute_value_sets']) {
    expect(branchesOf(table).deleted).toContain('changed."product_id", v_statement_id');
  }
});

it('gives every created function a fixed search_path and no PUBLIC execute', () => {
  const functions = statements.filter((statement) => statement.includes('CREATE FUNCTION'));
  expect(functions).toHaveLength(CATALOG_DISCOVERY_FENCE_DEPENDENCIES.length + 6);
  for (const statement of functions) {
    const name = statement.split('CREATE FUNCTION ')[1]?.split('(')[0] ?? '';
    expect(statement, name).toContain('SET search_path = pg_catalog, pg_temp\n');
    expect(
      statements.filter(
        (candidate) => candidate.startsWith(`REVOKE ALL ON FUNCTION ${name}(`) && candidate.endsWith(') FROM PUBLIC;'),
      ),
      name,
    ).toHaveLength(1);
  }
  const grants = statements.filter((statement) => statement.startsWith('GRANT EXECUTE'));
  expect(grants).toEqual([
    'GRANT EXECUTE ON FUNCTION "catalog"."search_source_basis"() TO ontos_runtime;',
    'GRANT EXECUTE ON FUNCTION "catalog"."search_source_next_boundary"(uuid, timestamptz) TO ontos_runtime;',
  ]);
  expect(functions.filter((statement) => statement.includes('SECURITY INVOKER'))).toEqual([
    expect.stringContaining('CREATE FUNCTION "catalog"."search_source_basis"()\n'),
    expect.stringContaining(
      'CREATE FUNCTION "catalog"."search_source_next_boundary"(p_tenant_id uuid, p_after timestamptz)\n',
    ),
  ]);
  expect(
    functions.filter((statement) => !statement.includes('SECURITY DEFINER') && !statement.includes('SECURITY INVOKER')),
  ).toEqual([]);
});

it('renders both sides of a writable CTE that deletes a category assignment and updates a Product', () => {
  const entry = created('enter_search_source_statement');
  const reservation = entry.split('  SELECT max(')[1]?.split('  IF v_statement_id IS NULL')[0] ?? '';
  expect(reservation).not.toMatch(/relation_id|operation|TG_RELID|TG_OP/u);

  const assignment = functionOf('product_category_assignments');
  const product = functionOf('products');
  expect(assignment).toContain(EVENT_MATCH);
  expect(product).toContain(EVENT_MATCH);
  expect(branchesOf('product_category_assignments').deleted).toContain('changed."product_id", v_statement_id');
  expect(branchesOf('products').updated).toContain('changed."product_id", v_statement_id');
});

it('takes one tenant epoch per source statement at commit, and only in the settle function', () => {
  const advance = created('advance_search_source_epoch');
  expect(advance).toContain('RETURNS trigger\nLANGUAGE plpgsql\nSECURITY DEFINER');
  // Two statements of one transaction are two pending groups and consume two epochs, in order.
  expect(advance).toContain(
    'FOR v_statement IN\n    SELECT DISTINCT pending."statement_id" FROM "catalog"."search_source_impacts" AS pending\n    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL\n    ORDER BY pending."statement_id"\n  LOOP',
  );
  expect(advance).toContain('ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = stamp."epoch" + 1');
  expect(advance).toContain('settled."statement_id" = v_statement');
  expect(advance).toContain('AND settled."epoch" IS NOT NULL\n    LIMIT 1;\n    IF NOT FOUND THEN');
  expect(advance.split('"epoch" + 1')).toHaveLength(2);
  // Each epoch stamps only the rows of its own statement; ledger positions are reissued under the
  // tenant lock, so ledger order is commit order. Later events of the transaction find no group.
  expect(advance).toContain(
    'SET "epoch" = v_epoch, "impact_seq" = DEFAULT\n    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL\n      AND pending."statement_id" = v_statement;\n  END LOOP;',
  );
  expect(statements).toContain('REVOKE ALL ON FUNCTION "catalog"."advance_search_source_epoch"() FROM PUBLIC;');
  expect(statements.filter((statement) => statement.includes('CREATE CONSTRAINT TRIGGER'))).toEqual([
    expect.stringContaining(
      'CREATE CONSTRAINT TRIGGER "catalog_search_source_impacts_settle"\nAFTER INSERT ON "catalog"."search_source_impacts"\nDEFERRABLE INITIALLY DEFERRED\nFOR EACH ROW\nWHEN (NEW."epoch" IS NULL)\nEXECUTE FUNCTION "catalog"."advance_search_source_epoch"();',
    ),
  ]);

  // No statement trigger locks or reads the tenant epoch row: a mixed upsert (insert and update
  // trigger of one statement) and every later statement only append pending rows.
  for (const { table } of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    const body = functionOf(table);
    expect(body, table).not.toContain('search_source_epochs');
    expect(body, table).not.toContain('advance_search_source_epoch');
    const keyed = CATALOG_DISCOVERY_FENCE_KEYED_TABLES.includes(table);
    expect(
      body.split(
        keyed
          ? 'INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")'
          : 'INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")',
      ),
    ).toHaveLength(4);
    expect(
      body.split(keyed ? 'changed."shared_id", v_statement_id\n' : 'changed."product_id", v_statement_id\n'),
      table,
    ).toHaveLength(4);
    expect(body, table).toContain('RETURNING frame."statement_id" INTO STRICT v_statement_id;');
    expect(body, table).not.toContain('nextval');
  }
  expect(statements.filter((statement) => statement.includes('INSERT INTO "catalog"."search_source_epochs"'))).toEqual([
    advance,
  ]);
  expect(
    statements.filter((statement) => statement.includes(`VALUES ('${CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION}'`)),
  ).toEqual([]);
  expect(statements.join('\n')).not.toContain('"catalog"."product_inventory_epochs"');
});

it('appends one pending impact per touched Product, never one per source row', () => {
  const body = functionOf('product_localized_facts');
  expect(body).toContain(
    `SELECT DISTINCT changed."tenant_id", '${CATALOG_DISCOVERY_FENCE_FAMILY.productLocalized}',\n    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,\n    changed."product_id", v_statement_id\n  FROM (`,
  );
});

it('records the old and the new Product of a moved row, including removals', () => {
  const { deleted, inserted, updated } = branchesOf('commercial_sku_reservations');
  expect(inserted).toContain('src."product_id" AS "product_id"\n    FROM new_rows AS src');
  expect(inserted).not.toContain('old_rows');
  expect(deleted).toContain('src."product_id" AS "product_id"\n    FROM old_rows AS src');
  expect(deleted).not.toContain('new_rows');
  expect(updated).toContain('src."product_id" AS "product_id"\n    FROM old_rows AS src');
  expect(updated).toContain('src."product_id" AS "product_id"\n    FROM new_rows AS src');

  // Removing a localized fact names its Product exactly like setting one.
  expect(branchesOf('product_localized_facts').deleted).toContain('FROM old_rows AS src');
  expect(branchesOf('variant_localized_facts').deleted).toContain('FROM old_rows AS src');
});

const CODE_HISTORIES = [
  ['commercial_sku_assignment_revisions', 'commercial_sku_reservations', 'normalized_code', 'SKU'],
  ['commercial_gtin_assignment_revisions', 'commercial_gtin_assignments', 'gtin', 'GTIN'],
] as const;
const sameCode = (alias: string, key: string) =>
  `${alias}."tenant_id" = src."tenant_id" AND ${alias}."${key}" = src."${key}"`;
const codeTargets = (table: string, head: string, key: string) => `CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."${table}" AS history
      WHERE ${sameCode('history', key)}
      UNION
      SELECT head."product_id" FROM "catalog"."${head}" AS head
      WHERE ${sameCode('head', key)}
    ) AS named ("product_id")`;

it('serializes revision-only code writers before resolving all targets of a code key', () => {
  for (const [table, head, key, family] of CODE_HISTORIES) {
    expect(dependencyOf(table), table).toMatchObject({
      boundaryColumns: ['effective_at'],
      family,
      parent: { keyColumn: key, kind: 'CODE_HISTORY', table: head },
    });
    const { deleted, inserted, updated } = branchesOf(table);
    for (const [branch, transitions] of [
      [inserted, ['new_rows']],
      [deleted, ['old_rows']],
      [updated, ['old_rows', 'new_rows']],
    ] as const) {
      // A separate statement reads history after acquiring conflicting locks on all touched heads.
      expect(branch, table).toContain(
        `PERFORM 1 FROM "catalog"."${head}" AS head\n  WHERE ${transitions
          .map(
            (transition) =>
              `EXISTS (SELECT 1 FROM ${transition} AS src WHERE src."tenant_id" = head."tenant_id" AND src."${key}" = head."${key}")`,
          )
          .join(
            '\n    OR ',
          )}\n  ORDER BY head."tenant_id", head."${key}"\n  FOR NO KEY UPDATE OF head;\n  INSERT INTO "catalog"."search_source_impacts"`,
      );
      for (const transition of transitions) {
        expect(branch, table).toContain(
          `SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"\n    FROM ${transition} AS src\n    ${codeTargets(table, head, key)}`,
        );
      }
      expect(branch, table).toContain(`SELECT DISTINCT changed."tenant_id", '${family}',`);
      expect(branch, table).toContain(`WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END`);
    }
    // An update still compares the revision row itself, not the resolved targets.
    expect(updated.split('WHERE NOT EXISTS'), table).toHaveLength(3);
    expect(updated, table).toContain(
      'WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))',
    );
  }
});

it('names Product A and Product B when a revision for A is written on a code an earlier revision gave B', () => {
  // Revision 2 of code X names Product A; revision 1 of X named Product B. The inserted row yields
  // A from itself and B from the stored history of X (and the head's Product), one DISTINCT row each.
  for (const [table, head, key] of CODE_HISTORIES) {
    const { inserted } = branchesOf(table);
    const targets = inserted.split('CROSS JOIN LATERAL (')[1]?.split(') AS named')[0] ?? '';
    const sources = targets.split('\n      UNION\n').map((part) => part.trim());
    expect(sources, table).toEqual([
      'SELECT src."product_id"',
      `SELECT history."product_id" FROM "catalog"."${table}" AS history\n      WHERE ${sameCode('history', key)}`,
      `SELECT head."product_id" FROM "catalog"."${head}" AS head\n      WHERE ${sameCode('head', key)}`,
    ]);
    // The history is matched by tenant and code alone: no revision, Product or Variant predicate
    // narrows it to the written target.
    expect(targets, table).not.toMatch(/"revision"|"variant_id"|"product_id" =/u);
    expect(inserted, table).toContain('changed."product_id", v_statement_id');
  }
  // Only the code histories resolve targets through another table of their own family.
  expect(
    CATALOG_DISCOVERY_FENCE_DEPENDENCIES.filter((dependency) => dependency.parent.kind === 'CODE_HISTORY').map(
      ({ table }) => table,
    ),
  ).toEqual(['commercial_gtin_assignment_revisions', 'commercial_sku_assignment_revisions']);
});

it('fences the revision that selects the current axis and allowance set by Product', () => {
  // An emptied allowance and an axis-free declaration insert only the event row.
  for (const table of ['product_variant_axis_allowance_events', 'product_variant_axis_events']) {
    expect(dependencyOf(table)?.parent.kind, table).toBe('PRODUCT_COLUMN');
    expect(branchesOf(table).inserted, table).toContain('src."product_id" AS "product_id"\n    FROM new_rows AS src');
  }
  expect(functionOf('product_variant_axis_allowance_events')).toContain(
    `'${CATALOG_DISCOVERY_FENCE_FAMILY.variantAxisAllowances}'`,
  );
  expect(functionOf('product_variant_axis_events')).toContain(`'${CATALOG_DISCOVERY_FENCE_FAMILY.variantAxes}'`);
});

it('marks shared families without a Product key and resolves child rows through their head', () => {
  const kind = `CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END`;
  const brand = functionOf('brands');
  expect(dependencyOf('brands')?.parent.kind).toBe('SHARED_FAMILY');
  expect(brand).toContain('NULL::uuid AS "product_id"');
  expect(brand).toContain(kind);

  const items = functionOf('attribute_value_items');
  expect(items).toContain('head."product_id" AS "product_id"');
  expect(items).toContain(
    'LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"',
  );

  const override = functionOf('catalog_local_override_heads');
  expect(override).toContain(
    `CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"`,
  );
  expect(override).toContain(`variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'`);
  expect(override).toContain(
    `package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'`,
  );
});

it('keeps the head of a touched child row from moving to another Product before commit', () => {
  // An item changes while its value set belongs to Product A. A concurrent move of the set to B
  // needs a row lock the share lock refuses, so it commits after the item change and records A and
  // B behind it; a move that came first is waited for, and the join below the lock then reads B.
  for (const table of ['attribute_value_items', 'attribute_value_revisions']) {
    const { deleted, inserted, updated } = branchesOf(table);
    expect(inserted, table).toContain(lockOf(['new_rows']));
    expect(deleted, table).toContain(lockOf(['old_rows']));
    expect(updated, table).toContain(lockOf(['old_rows', 'new_rows']));
  }
  // Only ordinary parent lookups take share locks; only code history takes the conflicting mode.
  for (const dependency of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    const body = functionOf(dependency.table);
    expect(body.includes('FOR SHARE OF head'), dependency.table).toBe(dependency.parent.kind === 'PARENT_HEAD');
    expect(body.includes('FOR NO KEY UPDATE OF head'), dependency.table).toBe(
      dependency.parent.kind === 'CODE_HISTORY',
    );
  }
  expect(statements.join('\n')).not.toContain('FOR KEY SHARE');
  // The moved head itself names the Product it left and the one it joined.
  const sets = branchesOf('attribute_value_sets').updated;
  expect(sets).toContain('src."product_id" AS "product_id"\n    FROM old_rows AS src');
  expect(sets).toContain('src."product_id" AS "product_id"\n    FROM new_rows AS src');
});

it('fences a brand or assignment revision appended ahead of its head', () => {
  // The owner read compares the head with the latest retained revision: an appended revision makes
  // the brand unavailable although neither head row was updated.
  expect(dependencyOf('brand_revisions')?.parent.kind).toBe('SHARED_FAMILY');
  const brand = branchesOf('brand_revisions').inserted;
  expect(brand).toContain('NULL::uuid AS "product_id", src."brand_id" AS "shared_id"\n    FROM new_rows AS src');
  expect(brand).toContain(`changed."product_id", 'BRAND', changed."shared_id", v_statement_id`);
  expect(brand).toContain(`'${CATALOG_DISCOVERY_FENCE_FAMILY.brand}'`);
  expect(statements).toContain(
    `CREATE TRIGGER "${catalogDiscoveryFenceTriggerName('brand_revisions', 'insert')}"\nAFTER INSERT ON "catalog"."brand_revisions"\nREFERENCING NEW TABLE AS new_rows\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName('brand_revisions')}"();`,
  );

  expect(dependencyOf('product_brand_assignment_revisions')?.parent.kind).toBe('PRODUCT_COLUMN');
  const assignment = branchesOf('product_brand_assignment_revisions').inserted;
  expect(assignment).toContain('src."product_id" AS "product_id"\n    FROM new_rows AS src');
  expect(assignment).toContain(`'${CATALOG_DISCOVERY_FENCE_FAMILY.brandAssignment}'`);
  expect(statements).toContain(
    `CREATE TRIGGER "${catalogDiscoveryFenceTriggerName('product_brand_assignment_revisions', 'insert')}"\nAFTER INSERT ON "catalog"."product_brand_assignment_revisions"\nREFERENCING NEW TABLE AS new_rows\nFOR EACH STATEMENT EXECUTE FUNCTION "catalog"."${catalogDiscoveryFenceFunctionName('product_brand_assignment_revisions')}"();`,
  );
});

it('records revision-only inserts in their parent families without a head update', () => {
  const family = CATALOG_DISCOVERY_FENCE_FAMILY;
  const revisions = [
    ['product_localized_fact_revisions', family.productLocalized, 'PRODUCT_COLUMN'],
    ['variant_localized_fact_revisions', family.variantLocalized, 'PRODUCT_COLUMN'],
    ['product_attribute_applicability_revisions', family.attributeApplicability, 'PRODUCT_COLUMN'],
    ['catalog_local_override_revisions', family.sourceOverride, 'OVERRIDE_TARGET'],
  ] as const;
  for (const [table, parentFamily, kind] of revisions) {
    expect(dependencyOf(table)).toMatchObject({ family: parentFamily, parent: { kind } });
    const { inserted } = branchesOf(table);
    expect(inserted).toContain(`SELECT DISTINCT changed."tenant_id", '${parentFamily}'`);
    expect(inserted).toContain('FROM new_rows AS src');
    expect(inserted).toContain(
      kind === 'PRODUCT_COLUMN' ? 'src."product_id" AS "product_id"' : `WHEN 'PRODUCT' THEN src."target_id"`,
    );
  }
});

it('guards category assignments by membership alone and records old and new Products', () => {
  const image = ['tenant_id', 'product_id', 'category_id'];
  const { updated } = branchesOf('product_category_assignments');
  expect(updated).toContain(
    `SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"\n    FROM old_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE ${imageOf(image, 'same')} = ${imageOf(image, 'src')})`,
  );
  expect(updated).toContain(
    `SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"\n    FROM new_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE ${imageOf(image, 'same')} = ${imageOf(image, 'src')})`,
  );
  expect(updated).not.toContain('to_jsonb');
});

it('marks every Product stale when either tenant-wide classification counter moves', () => {
  // Assigning a category to one Product moves assignment_revision, which the stamp of every
  // other Product carries too: the shared marker reaches them.
  const hierarchy = branchesOf('product_category_hierarchy_revisions');
  expect(dependencyOf('product_category_hierarchy_revisions')?.parent.kind).toBe('SHARED_FAMILY');
  expect(hierarchy.updated).toContain(
    `FROM new_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE ${imageOf(CLASSIFICATION_STAMP, 'same')} = ${imageOf(CLASSIFICATION_STAMP, 'src')})`,
  );
  expect(hierarchy.updated).toContain('NULL::uuid AS "product_id"');
  expect(hierarchy.updated).not.toContain('updated_at');
  expect(branchesOf('product_category_assignments').inserted).toContain('src."product_id" AS "product_id"');
});

it('treats an updated row as changed only when its own relevant values differ', () => {
  // A bulk update that refreshes updated_at on every localized fact and changes the name of one:
  // the images without the audit timestamp differ for that one row only, so one Product is named.
  // Rewriting the same values selects no row: nothing is appended and no epoch is consumed.
  const localized = branchesOf('product_localized_facts');
  expect(localized.updated).toContain(
    `FROM old_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE ${factImage('same')} = ${factImage('src')})`,
  );
  expect(localized.updated).toContain(
    `FROM new_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE ${factImage('same')} = ${factImage('src')})`,
  );
  expect(localized.inserted).not.toContain('NOT EXISTS');
  expect(localized.deleted).not.toContain('NOT EXISTS');

  // No mutable head compares its refresh timestamp: it names guard columns or audits the column.
  const comparesRefresh = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.filter(
    (dependency) =>
      schemaColumns.get(dependency.table)?.includes('updated_at') === true &&
      dependency.guardColumns.length === 0 &&
      !dependency.auditColumns.includes('updated_at'),
  ).map((dependency) => dependency.table);
  expect(comparesRefresh).toEqual([]);
  for (const dependency of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    const { updated } = branchesOf(dependency.table);
    expect(updated.includes(`- ARRAY['updated_at']::text[]`), dependency.table).toBe(
      dependency.guardColumns.length === 0 && dependency.auditColumns.length > 0,
    );
    expect(updated.split('"updated_at"'), dependency.table).toHaveLength(1);
  }
  // Append-only revisions have no refresh column and keep the plain whole-row image.
  expect(branchesOf('brand_revisions').updated).toContain('WHERE to_jsonb(same) = to_jsonb(src))');

  const products = branchesOf('products').updated;
  expect(products).toContain(
    `FROM old_rows AS src\n    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE ${imageOf(PRODUCT_IMAGE, 'same')} = ${imageOf(PRODUCT_IMAGE, 'src')})`,
  );
  expect(products).not.toContain('updated_at');
  expect(products).not.toContain('to_jsonb');

  for (const { table } of CATALOG_DISCOVERY_FENCE_DEPENDENCIES) {
    expect(branchesOf(table).updated.split('WHERE NOT EXISTS'), table).toHaveLength(3);
    expect(functionOf(table), table).not.toContain('EXCEPT');
  }
});

it('reads every future-effective edge from the source rows at the requested instant', () => {
  const reader = created('search_source_next_boundary');
  expect(reader).toContain('SELECT min(edges."edge")\n  FROM (');
  // A unit revision with a future start and a future end: after the start, the end is the answer.
  expect(reader).toContain(edgeOf('configuration_unit_revisions', 'effective_from'));
  expect(reader).toContain(edgeOf('configuration_unit_revisions', 'effective_to'));
  // A time-limited grant ends by the clock.
  expect(reader).toContain(edgeOf('discovery_field_grant_revisions', 'effective_from'));
  expect(reader).toContain(edgeOf('discovery_field_grant_revisions', 'effective_to'));
  // A retirement rescheduled to a later instant is read from the row, not from a recorded minimum.
  expect(reader).toContain(edgeOf('products', 'retired_effective_at'));
  expect(reader).toContain(edgeOf('package_option_role_revisions', 'effective_at'));

  const edges = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.flatMap((dependency) =>
    dependency.boundaryColumns.map((column) => edgeOf(dependency.table, column)),
  );
  expect(edges.length).toBeGreaterThan(10);
  expect(edges.filter((edge) => !reader.includes(edge))).toEqual([]);
  expect(reader.split('AS "edge" FROM')).toHaveLength(edges.length + 1);

  // Edges written before the fence was installed need no ledger row: nothing stores a boundary.
  expect(reader).not.toContain('search_source_impacts');
  expect(statements.join('\n')).not.toContain('effective_boundary');
  expect(statements[0]).toContain('Nothing is backfilled');
});

it('gives a tenant without an epoch row the constant incarnation at epoch zero and a random one at its first settlement', () => {
  // Products that existed before the fence and a tenant that is still empty have no epoch row.
  // Their basis is the epoch-zero constant; no row and no Catalog mutation is needed to read it.
  const basis = created('search_source_basis');
  expect(basis).toContain('CREATE FUNCTION "catalog"."search_source_basis"()\n');
  expect(basis).toContain(
    'RETURNS TABLE ("incarnation" uuid, "epoch" bigint)\nLANGUAGE sql\nSTABLE\nSECURITY INVOKER\nSET search_path = pg_catalog, pg_temp\n',
  );
  // The tenant comes from the session scope only: the function takes no argument.
  expect(basis.replaceAll(/\s+/gu, ' ')).toContain(
    `AS $function$ SELECT coalesce(own."incarnation", '${CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION}'::uuid), coalesce(own."epoch", 0) FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session LEFT JOIN "catalog"."search_source_epochs" AS own ON own."tenant_id" = session."tenant_id" WHERE session."tenant_id" IS NOT NULL; $function$;`,
  );
  expect(basis).not.toMatch(/INSERT|UPDATE|DELETE/u);
  expect(basis).not.toContain('installation');
  expect(statements).toContain('REVOKE ALL ON FUNCTION "catalog"."search_source_basis"() FROM PUBLIC;');
  expect(statements).toContain('GRANT EXECUTE ON FUNCTION "catalog"."search_source_basis"() TO ontos_runtime;');

  // The first settled statement draws a fresh incarnation at epoch one; later ones only advance.
  const advance = created('advance_search_source_epoch');
  expect(advance).toContain('VALUES (\n        NEW."tenant_id",\n        gen_random_uuid(),\n        1\n      )');
  expect(advance).toContain('ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = stamp."epoch" + 1');
  expect(advance).not.toContain(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION);
  expect(advance).not.toContain('SET "incarnation"');

  // Rotation has no tenant predicate: every existing row gets a new incarnation.
  expect(created('rotate_search_source_incarnation')).toContain(
    'UPDATE "catalog"."search_source_epochs" SET "incarnation" = gen_random_uuid();\n',
  );
});

it('keeps the epoch-zero incarnation a valid incarnation that gen_random_uuid() cannot produce', () => {
  expect(Schema.decodeUnknownSync(CatalogSearchIncarnationSchema)(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION)).toBe(
    CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
  );
  // The version nibble is the first character of the third group; gen_random_uuid() emits version 4.
  const versionGroup = CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION.split('-').at(2) ?? '';
  expect(versionGroup).toHaveLength(4);
  expect(versionGroup.charAt(0)).not.toBe('4');
});

it('rotates the incarnation of every tenant on restore, for the owner only', () => {
  const restore = created('rotate_search_source_incarnation');
  expect(restore).toContain(
    'RETURNS bigint\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, pg_temp\n',
  );
  expect(restore).toContain('UPDATE "catalog"."search_source_epochs" SET "incarnation" = gen_random_uuid();');
  expect(statements).toContain('REVOKE ALL ON FUNCTION "catalog"."rotate_search_source_incarnation"() FROM PUBLIC;');
  expect(statements.filter((statement) => statement.startsWith('GRANT') && statement.includes('rotate_'))).toEqual([]);
  // The settle function never rewrites an incarnation: a replayed epoch keeps the rotated one.
  expect(created('advance_search_source_epoch')).not.toContain('SET "incarnation"');
});

it('drains writers first and leaves the stamps read-only for the runtime role', () => {
  const [lock = ''] = statements;
  expect(lock).toContain('LOCK TABLE "catalog"."attribute_definition_revisions",');
  expect(lock.endsWith('"catalog"."variant_localized_facts"\nIN SHARE ROW EXCLUSIVE MODE;')).toBe(true);
  for (const table of ['search_source_epochs', 'search_source_impacts']) {
    expect(statements).toContain(`ALTER TABLE "catalog"."${table}" FORCE ROW LEVEL SECURITY;`);
    expect(
      statements.some((statement) =>
        statement.endsWith(
          `REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER\nON TABLE "catalog"."${table}" FROM PUBLIC, ontos_runtime;`,
        ),
      ),
    ).toBe(true);
    expect(statements).toContain(`GRANT SELECT ON TABLE "catalog"."${table}" TO ontos_runtime;`);
  }
  expect(statements.join('\n')).not.toMatch(/GRANT (?:INSERT|UPDATE|DELETE|ALL)/u);

  const migration = catalogDiscoveryFenceMigrationSql();
  const base = migration.split('\n--> statement-breakpoint\n');
  const product = functionOf('products');
  expect(base).not.toContain(product);
  expect(base.map((sql, index) => (statements[index] === product ? product : sql))).toEqual(statements);
});

it('classifies each row of a mixed Product insert without filtering or changing other operations', () => {
  const migration = readFileSync(
    new URL('../../drizzle/20261215212500_draft-insert-provenance/migration.sql', import.meta.url),
    'utf-8',
  );
  expect(migration).toBe(`${catalogDiscoveryFenceDraftInsertMigrationSql()}\n`);
  expect(migration).toBe(`${functionOf('products').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')}\n`);
  const { deleted, inserted, updated } = branchesOf('products');
  expect(inserted)
    .toContain(`SELECT DISTINCT changed."tenant_id", CASE WHEN changed."lifecycle_state" = 'DRAFT' THEN 'DRAFT_PRODUCT_INSERT' ELSE 'PRODUCT' END,
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id", src."lifecycle_state"
    FROM new_rows AS src
  ) AS changed;`);
  expect(catalogDiscoveryFenceMigrationSql()).toContain(`ELSIF TG_OP = 'DELETE' THEN${deleted}\n  ELSE\n${updated}`);
});

it('names the changed Category, Brand or Attribute Definition on its shared marker', () => {
  const keys = Object.fromEntries(
    CATALOG_DISCOVERY_FENCE_DEPENDENCIES.flatMap(({ parent, table }) =>
      parent.kind === 'SHARED_FAMILY' && parent.key !== undefined ? [[table, parent.key]] : [],
    ),
  );
  expect(keys).toEqual({
    attribute_definition_revisions: { column: 'attribute_definition_id', kind: 'ATTRIBUTE' },
    attribute_definitions: { column: 'attribute_definition_id', kind: 'ATTRIBUTE' },
    brand_revisions: { column: 'brand_id', kind: 'BRAND' },
    brands: { column: 'brand_id', kind: 'BRAND' },
    controlled_attribute_value_revisions: { column: 'attribute_definition_id', kind: 'ATTRIBUTE' },
    controlled_attribute_values: { column: 'attribute_definition_id', kind: 'ATTRIBUTE' },
    discovery_field_grant_revisions: { kind: 'CATEGORY_AUTHORITY', source: 'GRANT_REVISION' },
    discovery_field_grants: { kind: 'CATEGORY_AUTHORITY', source: 'GRANT' },
    discovery_localized_labels: { kind: 'CATEGORY_AUTHORITY', source: 'LABEL' },
    product_categories: { column: 'category_id', kind: 'CATEGORY' },
    product_category_hierarchy_revisions: { kind: 'CLASSIFICATION' },
  });
  expect(CATALOG_DISCOVERY_FENCE_KEYED_TABLES).toEqual(Object.keys(keys));
  // A renamed or moved Category names itself in the old and the new image; the counters name nothing.
  const category = branchesOf('product_categories').updated;
  expect(category).toContain('NULL::uuid AS "product_id", src."category_id" AS "shared_id"\n    FROM old_rows AS src');
  expect(category).toContain('NULL::uuid AS "product_id", src."category_id" AS "shared_id"\n    FROM new_rows AS src');
  expect(category).toContain(`changed."product_id", 'CATEGORY', changed."shared_id", v_statement_id`);
  expect(branchesOf('product_category_hierarchy_revisions').updated).toContain(
    `NULL::uuid AS "product_id", NULL::uuid AS "shared_id"`,
  );
  expect(branchesOf('discovery_unit_bindings').updated).not.toContain('shared_id');
});

it('keys only Category authority per transition image, retaining an unkeyed marker for every other target', () => {
  const marker = `CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id"`;
  const join =
    'LEFT JOIN "catalog"."discovery_field_grants" AS head ON head."tenant_id" = src."tenant_id" AND head."grant_id" = src."grant_id"';
  for (const [table, alias] of [
    ['discovery_field_grant_revisions', 'head'],
    ['discovery_field_grants', 'src'],
    ['discovery_localized_labels', 'src'],
  ] as const) {
    const { deleted, inserted, updated } = branchesOf(table);
    expect(inserted).not.toContain('WHERE');
    expect(deleted).not.toContain('WHERE');
    for (const branch of [inserted, deleted, updated]) {
      expect(branch, table).toContain(marker);
      expect(branch).not.toMatch(/"state"|"use"/u);
    }
    const images = [inserted, deleted, ...updated.split('UNION ALL')];
    expect(images).toHaveLength(4);
    for (const image of images) {
      expect(image).toContain(`CASE WHEN ${alias}."resource_type" = 'commerce.catalog.product-category'`);
      expect(image).toContain(`THEN ${alias}."resource_id" END AS "shared_id"`);
      if (alias === 'head') {
        expect(image).toContain(join);
      }
      if (table !== 'discovery_localized_labels') {
        expect(image).toContain(`AND ${alias}."scope" = 'B2C_GUEST_DISCOVERY'`);
        expect(image).toContain(
          `AND ${alias}."member_variant_id" IS NULL AND ${alias}."attribute_definition_id" IS NULL`,
        );
        expect(image).toContain(`AND ((${alias}."field" = 'CATEGORY_IDENTITY' AND ${alias}."language" IS NULL)`);
        expect(image).toContain(`OR (${alias}."field" = 'CATEGORY_LABEL' AND ${alias}."language" IS NOT NULL))`);
      }
    }
  }
});

it('keys Attribute Definition and controlled-value changes while Unit, binding and Product Type changes stay unkeyed', () => {
  for (const table of [
    'attribute_definition_revisions',
    'attribute_definitions',
    'controlled_attribute_value_revisions',
    'controlled_attribute_values',
  ]) {
    expect(dependencyOf(table)?.parent, table).toMatchObject({ key: { kind: 'ATTRIBUTE' }, kind: 'SHARED_FAMILY' });
    for (const branch of Object.values(branchesOf(table))) {
      expect(branch, table).toContain('NULL::uuid AS "product_id"');
      expect(branch, table).toContain("'SHARED_FAMILY'");
      expect(branch, table).toContain("'ATTRIBUTE'");
    }
  }
  for (const table of [
    'configuration_unit_revisions',
    'discovery_unit_bindings',
    'product_types',
    'product_type_revisions',
    'product_type_revision_attributes',
  ]) {
    expect(dependencyOf(table)?.parent, table).toEqual({ kind: 'SHARED_FAMILY' });
    for (const branch of Object.values(branchesOf(table))) {
      expect(branch, table).toContain('NULL::uuid AS "product_id"');
      expect(branch, table).toContain("'SHARED_FAMILY'");
      expect(branch, table).not.toContain('shared_id');
    }
  }
});
