/**
 * Every Catalog table whose committed change can alter a Guest discovery document, with the Product
 * it belongs to. The rendered fence (discovery-fence-sql.ts) installs one statement-level trigger
 * per table and operation from this map; a family missing here is a family Search serves stale.
 * The map is closed: every name is a literal of this file and nothing else is ever rendered.
 */

/** How one changed row names the Product whose document it influences. */
export type CatalogDiscoveryFenceParent =
  /** The row carries `product_id`; an update records the old and the new Product. */
  | { readonly kind: 'PRODUCT_COLUMN' }
  /** The row hangs under a head row that carries `product_id`; a missing head is a shared marker. */
  | { readonly keyColumn: string; readonly kind: 'PARENT_HEAD'; readonly table: string }
  /**
   * One revision of a commercial code (`keyColumn`) whose head is `table`. A written revision can
   * change the document of every Product the code ever named: an earlier target makes the code
   * ambiguous or historical, and the head's Product reads the revision its head points at. So the
   * row names its own Product, the Product of every revision of the same code and the head's Product.
   */
  | { readonly keyColumn: string; readonly kind: 'CODE_HISTORY'; readonly table: string }
  /** Local override head: `target_kind` selects Product, Variant or Package Definition lineage. */
  | { readonly kind: 'OVERRIDE_TARGET' }
  /**
   * Tenant-shared input (vocabulary, hierarchy, authority): no Product key, one family marker. A keyed marker
   * also names the shared entity it changed, so a Guest read catching up can drop the Products under it.
   */
  | { readonly key?: CatalogDiscoveryFenceSharedKey; readonly kind: 'SHARED_FAMILY' };

/**
 * The shared entity a marker names. CATEGORY drops the Products assigned anywhere in the Category's subtree,
 * BRAND the Products assigned to the Brand, ATTRIBUTE the Products with values of the Attribute Definition.
 * CLASSIFICATION (no column) marks the tenant-wide classification counters: they move only in the same
 * transaction as a keyed Category change or a Product's own assignment change, so the marker drops nothing.
 *
 * Search's projection catch-up (IMPACT_SINCE) and Assortment's check of a Search patch (IMPACTED) receive a CATEGORY
 * marker as the Products of its subtree. The CLASSIFICATION marker stays unbounded in both: Search documents carry
 * the digest of their own Product's classification, but Assortment's Guest coverage set and seal (and the Search
 * lane seal that copies them) are still stamped with these counters, so any Category create, rename, move,
 * retirement or assignment still rebuilds the whole lane until Assortment stamps each covered Product instead.
 */
export type CatalogDiscoveryFenceSharedKey =
  | { readonly column: string; readonly kind: 'ATTRIBUTE' | 'BRAND' | 'CATEGORY' }
  /** Only a Category target names a subtree. All other authority rows retain an unkeyed marker. */
  | { readonly kind: 'CATEGORY_AUTHORITY'; readonly source: 'GRANT' | 'GRANT_REVISION' | 'LABEL' }
  | { readonly kind: 'CLASSIFICATION' };

export interface CatalogDiscoveryFenceDependency {
  /**
   * Bookkeeping timestamps left out of the whole-row comparison: a head whose only difference is one
   * of them is not a change. Unused when guard columns are named.
   */
  readonly auditColumns: readonly string[];
  /**
   * Timestamp columns that open or close a fact in the future without a later write. The boundary
   * reader takes the nearest future value of every one of them from the rows themselves.
   */
  readonly boundaryColumns: readonly string[];
  readonly family: CatalogDiscoveryFenceFamily;
  /**
   * Row identity plus the columns whose change matters. An updated row that keeps all of them equal
   * is not a change: no impact, no epoch. Empty means the whole row without its audit columns, so a
   * column added to the table later counts as a change until it is classified here.
   */
  readonly guardColumns: readonly string[];
  readonly parent: CatalogDiscoveryFenceParent;
  readonly table: string;
}

export const CATALOG_DISCOVERY_FENCE_FAMILY = {
  attributeApplicability: 'ATTRIBUTE_APPLICABILITY',
  attributeDefinition: 'ATTRIBUTE_DEFINITION',
  attributeValues: 'ATTRIBUTE_VALUES',
  brand: 'BRAND',
  brandAssignment: 'BRAND_ASSIGNMENT',
  categoryAssignment: 'CATEGORY_ASSIGNMENT',
  categoryHierarchy: 'CATEGORY_HIERARCHY',
  controlledValue: 'CONTROLLED_VALUE',
  fieldGrant: 'FIELD_GRANT',
  gtin: 'GTIN',
  localizedLabel: 'LOCALIZED_LABEL',
  measurementUnit: 'MEASUREMENT_UNIT',
  packageDefinition: 'PACKAGE_DEFINITION',
  packageOptionRole: 'PACKAGE_OPTION_ROLE',
  product: 'PRODUCT',
  productLocalized: 'PRODUCT_LOCALIZED',
  productType: 'PRODUCT_TYPE',
  sku: 'SKU',
  sourceOverride: 'SOURCE_OVERRIDE',
  unitBinding: 'UNIT_BINDING',
  variantAxes: 'VARIANT_AXES',
  variantAxisAllowances: 'VARIANT_AXIS_ALLOWANCES',
  variantLifecycle: 'VARIANT_LIFECYCLE',
  variantLocalized: 'VARIANT_LOCALIZED',
} as const;

export type CatalogDiscoveryFenceFamily =
  (typeof CATALOG_DISCOVERY_FENCE_FAMILY)[keyof typeof CATALOG_DISCOVERY_FENCE_FAMILY];

const OVERRIDE_TARGET = { kind: 'OVERRIDE_TARGET' } as const;
const FAMILY = CATALOG_DISCOVERY_FENCE_FAMILY;
const VALIDITY: readonly string[] = ['effective_from', 'effective_to'];
const EFFECTIVE_AT = 'effective_at';
const LIFECYCLE_STATE = 'lifecycle_state';
const CATEGORY_ID = 'category_id';
const CURRENT_REVISION = 'current_revision';
const NAME = 'name';
const VALUE_SETS = 'attribute_value_sets';
const VALUE_SET_KEY = 'attribute_value_set_id';
const NONE: readonly string[] = [];
/** The refresh timestamp of a mutable head. Revision and event tables are append-only: no update. */
const REFRESHED: readonly string[] = ['updated_at'];

interface DependencyOptions {
  readonly auditColumns?: readonly string[];
  readonly boundaryColumns?: readonly string[];
  readonly guardColumns?: readonly string[];
}

const dependency = (
  family: CatalogDiscoveryFenceFamily,
  table: string,
  parent: CatalogDiscoveryFenceParent,
  options: DependencyOptions = {},
): CatalogDiscoveryFenceDependency => ({
  auditColumns: options.auditColumns ?? NONE,
  boundaryColumns: options.boundaryColumns ?? NONE,
  family,
  guardColumns: options.guardColumns ?? NONE,
  parent,
  table,
});

const byProduct = (family: CatalogDiscoveryFenceFamily, table: string, boundaryColumns: readonly string[] = NONE) =>
  dependency(family, table, { kind: 'PRODUCT_COLUMN' }, { boundaryColumns });

/** A mutable head that carries `product_id` and a refresh timestamp. */
const headByProduct = (family: CatalogDiscoveryFenceFamily, table: string) =>
  dependency(family, table, { kind: 'PRODUCT_COLUMN' }, { auditColumns: REFRESHED });

const shared = (family: CatalogDiscoveryFenceFamily, table: string, options: DependencyOptions = {}) =>
  dependency(family, table, { kind: 'SHARED_FAMILY' }, options);

const sharedHead = (family: CatalogDiscoveryFenceFamily, table: string) =>
  shared(family, table, { auditColumns: REFRESHED });

const keyed = (
  family: CatalogDiscoveryFenceFamily,
  table: string,
  key: CatalogDiscoveryFenceSharedKey,
  options: DependencyOptions = {},
) => dependency(family, table, { key, kind: 'SHARED_FAMILY' }, options);

const ATTRIBUTE_KEY = { column: 'attribute_definition_id', kind: 'ATTRIBUTE' } as const;
const BRAND_KEY = { column: 'brand_id', kind: 'BRAND' } as const;

const underValueSet = (table: string) =>
  dependency(FAMILY.attributeValues, table, { keyColumn: VALUE_SET_KEY, kind: 'PARENT_HEAD', table: VALUE_SETS });

const SKU_HEADS = 'commercial_sku_reservations';
const GTIN_HEADS = 'commercial_gtin_assignments';

const codeHistory = (family: CatalogDiscoveryFenceFamily, table: string, head: string, keyColumn: string) =>
  dependency(family, table, { keyColumn, kind: 'CODE_HISTORY', table: head }, { boundaryColumns: [EFFECTIVE_AT] });

/** Sorted by table name: the lock order and the statement order of the rendered fence. */
export const CATALOG_DISCOVERY_FENCE_DEPENDENCIES: readonly CatalogDiscoveryFenceDependency[] = [
  keyed(FAMILY.attributeDefinition, 'attribute_definition_revisions', ATTRIBUTE_KEY, {
    boundaryColumns: [EFFECTIVE_AT],
  }),
  keyed(FAMILY.attributeDefinition, 'attribute_definitions', ATTRIBUTE_KEY, { auditColumns: REFRESHED }),
  underValueSet('attribute_value_items'),
  underValueSet('attribute_value_revisions'),
  // Product-level value sets and Variant overrides share this head (variant_id set = override).
  headByProduct(FAMILY.attributeValues, VALUE_SETS),
  // The owner calls a brand current only while its head equals the latest retained revision, so a
  // revision appended ahead of the head changes the answer without touching the head.
  keyed(FAMILY.brand, 'brand_revisions', BRAND_KEY),
  keyed(FAMILY.brand, 'brands', BRAND_KEY, { guardColumns: ['brand_id', NAME, LIFECYCLE_STATE, CURRENT_REVISION] }),
  dependency(FAMILY.sourceOverride, 'catalog_local_override_heads', OVERRIDE_TARGET, { auditColumns: REFRESHED }),
  dependency(FAMILY.sourceOverride, 'catalog_local_override_revisions', OVERRIDE_TARGET),
  // A code revision names every Product of its code's history and head (see CODE_HISTORY). The GTIN
  // read consults only the head and its current revision, so its history is a harmless superset.
  codeHistory(FAMILY.gtin, 'commercial_gtin_assignment_revisions', GTIN_HEADS, 'gtin'),
  headByProduct(FAMILY.gtin, GTIN_HEADS),
  codeHistory(FAMILY.sku, 'commercial_sku_assignment_revisions', SKU_HEADS, 'normalized_code'),
  headByProduct(FAMILY.sku, SKU_HEADS),
  shared(FAMILY.measurementUnit, 'configuration_unit_revisions', { boundaryColumns: VALIDITY }),
  keyed(FAMILY.controlledValue, 'controlled_attribute_value_revisions', ATTRIBUTE_KEY, {
    boundaryColumns: [EFFECTIVE_AT],
  }),
  keyed(FAMILY.controlledValue, 'controlled_attribute_values', ATTRIBUTE_KEY, { auditColumns: REFRESHED }),
  // A time-limited grant ends by the clock: the immutable revision carries the validity interval.
  keyed(
    FAMILY.fieldGrant,
    'discovery_field_grant_revisions',
    { kind: 'CATEGORY_AUTHORITY', source: 'GRANT_REVISION' },
    { boundaryColumns: VALIDITY },
  ),
  keyed(
    FAMILY.fieldGrant,
    'discovery_field_grants',
    { kind: 'CATEGORY_AUTHORITY', source: 'GRANT' },
    { auditColumns: REFRESHED },
  ),
  keyed(
    FAMILY.localizedLabel,
    'discovery_localized_labels',
    { kind: 'CATEGORY_AUTHORITY', source: 'LABEL' },
    { auditColumns: REFRESHED },
  ),
  sharedHead(FAMILY.unitBinding, 'discovery_unit_bindings'),
  byProduct(FAMILY.packageDefinition, 'package_content_revisions', [EFFECTIVE_AT]),
  headByProduct(FAMILY.packageDefinition, 'package_definitions'),
  byProduct(FAMILY.packageOptionRole, 'package_option_role_revisions', [EFFECTIVE_AT]),
  headByProduct(FAMILY.attributeApplicability, 'product_attribute_applicability'),
  byProduct(FAMILY.attributeApplicability, 'product_attribute_applicability_revisions'),
  // Same currentness rule as the brand: the assignment head must equal its latest revision.
  byProduct(FAMILY.brandAssignment, 'product_brand_assignment_revisions'),
  headByProduct(FAMILY.brandAssignment, 'product_brand_assignments'),
  keyed(
    FAMILY.categoryHierarchy,
    'product_categories',
    { column: CATEGORY_ID, kind: 'CATEGORY' },
    { guardColumns: [CATEGORY_ID, 'parent_category_id', NAME, LIFECYCLE_STATE, CURRENT_REVISION] },
  ),
  dependency(
    FAMILY.categoryAssignment,
    'product_category_assignments',
    { kind: 'PRODUCT_COLUMN' },
    {
      guardColumns: ['product_id', CATEGORY_ID],
    },
  ),
  // Assortment's Guest coverage seal and the Search lane seal carry both tenant-wide counters, so either one
  // moving is a shared change; the assignment table additionally names the assigned Product.
  keyed(
    FAMILY.categoryHierarchy,
    'product_category_hierarchy_revisions',
    { kind: 'CLASSIFICATION' },
    { guardColumns: ['hierarchy_revision', 'assignment_revision'] },
  ),
  byProduct(FAMILY.productLocalized, 'product_localized_fact_revisions'),
  headByProduct(FAMILY.productLocalized, 'product_localized_facts'),
  byProduct(FAMILY.productType, 'product_type_assignments'),
  shared(FAMILY.productType, 'product_type_revision_attributes'),
  shared(FAMILY.productType, 'product_type_revisions', { boundaryColumns: [EFFECTIVE_AT] }),
  sharedHead(FAMILY.productType, 'product_types'),
  shared(FAMILY.packageOptionRole, 'product_units', { guardColumns: ['unit_id', LIFECYCLE_STATE] }),
  byProduct(FAMILY.variantAxes, 'product_variant_axes'),
  // The event selects the current allowance set; an emptied set writes no value row at all.
  byProduct(FAMILY.variantAxisAllowances, 'product_variant_axis_allowance_events'),
  byProduct(FAMILY.variantAxisAllowances, 'product_variant_axis_allowed_values'),
  // The event carries the axis revision; an axis-free declaration writes no axis row at all.
  byProduct(FAMILY.variantAxes, 'product_variant_axis_events'),
  byProduct(FAMILY.variantLifecycle, 'product_variant_revisions'),
  headByProduct(FAMILY.variantLifecycle, 'product_variants'),
  dependency(
    FAMILY.product,
    'products',
    { kind: 'PRODUCT_COLUMN' },
    {
      boundaryColumns: ['retired_effective_at'],
      guardColumns: ['product_id', LIFECYCLE_STATE, CURRENT_REVISION, NAME, 'description', 'retired_effective_at'],
    },
  ),
  byProduct(FAMILY.variantLocalized, 'variant_localized_fact_revisions'),
  headByProduct(FAMILY.variantLocalized, 'variant_localized_facts'),
];
