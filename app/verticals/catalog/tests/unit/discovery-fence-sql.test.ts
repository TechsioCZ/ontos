import { CatalogSearchIncarnationSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CATALOG_TABLES } from '../../src/database/schema.ts';
import {
  CATALOG_DISCOVERY_FENCE_DEPENDENCIES,
  CATALOG_DISCOVERY_FENCE_FAMILY,
} from '../../src/persistence/discovery-fence-dependencies.ts';
import { CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION } from '../../src/persistence/discovery-fence-sql.ts';

const tablesOf = (family: string) =>
  CATALOG_DISCOVERY_FENCE_DEPENDENCIES.filter((dependency) => dependency.family === family).map(
    (dependency) => dependency.table,
  );
const schemaColumns = new Map(
  CATALOG_TABLES.map((table) => {
    const config = getTableConfig(table);
    return [config.name, config.columns.map((column) => column.name)] as const;
  }),
);
const columnsOf = (table: string) => schemaColumns.get(table);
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

it('keeps the epoch-zero incarnation a valid incarnation that gen_random_uuid() cannot produce', () => {
  expect(Schema.decodeUnknownSync(CatalogSearchIncarnationSchema)(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION)).toBe(
    CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
  );
  // The version nibble is the first character of the third group; gen_random_uuid() emits version 4.
  const versionGroup = CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION.split('-').at(2) ?? '';
  expect(versionGroup).toHaveLength(4);
  expect(versionGroup.charAt(0)).not.toBe('4');
});
