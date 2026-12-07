import { Schema } from 'effect';

import {
  CatalogRevisionResourceIdSchema,
  CatalogRevisionTenantIdSchema,
} from '@app/catalog-selection-contracts/catalog-resource-reference';
import { StoredCatalogLocaleSchema } from '@app/catalog-selection-contracts/product-current';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

import { CatalogLocaleSchema } from './product-descriptive-facts.ts';

export const DISCOVERY_SCOPE = 'B2C_GUEST_DISCOVERY';
export const DISCOVERY_PRODUCT_TYPE = 'commerce.catalog.product';
export const DISCOVERY_VARIANT_TYPE = 'commerce.catalog.variant';
export const DISCOVERY_PRODUCT_TITLE = 'PRODUCT_TITLE';
export const DISCOVERY_PRODUCT_DESCRIPTION = 'PRODUCT_DESCRIPTION';
const categoryType = ProductCategoryRefSchema.fields.resourceType.literal;
const brandType = 'commerce.catalog.brand';
const packageType = 'commerce.catalog.package-definition';
const attributeType = 'commerce.catalog.attribute-definition';
const controlledType = 'commerce.catalog.controlled-attribute-value';
const unitType = 'commerce.catalog.unit';

const actualLanguage = Schema.makeFilter((locale: string) => {
  const invalid = 'Discovery text requires an actual language tag';
  if (/^(?:mis|mul|und|zxx)(?:-|$)/iu.test(locale)) {
    return invalid;
  }
  try {
    return Intl.getCanonicalLocales(locale).length === 1 || invalid;
  } catch {
    return invalid;
  }
});
const storedActualLanguage = StoredCatalogLocaleSchema.check(actualLanguage);
const authoredActualLanguage = CatalogLocaleSchema.check(actualLanguage);

/** Uses never imply one another, including LOOKUP and DISPLAY of code/target identities. */
export const DiscoveryFieldUseSchema = Schema.Literals(['DISPLAY', 'FACET', 'LOOKUP', 'MATCH']);
export type DiscoveryFieldUse = typeof DiscoveryFieldUseSchema.Type;

const canonicalUuid = Schema.makeFilter((id: string) => id === id.toLowerCase() || 'Discovery UUIDs must be lowercase');
export const DiscoveryResourceIdSchema = CatalogRevisionResourceIdSchema.check(canonicalUuid);
export const DiscoveryTenantIdSchema = CatalogRevisionTenantIdSchema.check(canonicalUuid);
export const DiscoveryRevisionSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
export const DiscoveryExpectedRevisionSchema = Schema.Int.check(
  Schema.isBetween({ maximum: 2_147_483_646, minimum: 0 }),
);
export const DiscoveryStoredTextSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
  Schema.isTrimmed(),
  Schema.makeFilter((text) =>
    text.includes('\u0000') || !text.isWellFormed() ? 'Discovery text must be representable in PostgreSQL' : undefined,
  ),
);

export const DiscoveryResourceTypeSchema = Schema.Literals([
  DISCOVERY_PRODUCT_TYPE,
  DISCOVERY_VARIANT_TYPE,
  brandType,
  categoryType,
  attributeType,
  controlledType,
  packageType,
  unitType,
]);
export const DiscoveryFieldSchema = Schema.Literals([
  DISCOVERY_PRODUCT_TITLE,
  DISCOVERY_PRODUCT_DESCRIPTION,
  'VARIANT_TITLE',
  'VARIANT_DESCRIPTION',
  'BRAND_IDENTITY',
  'BRAND_LABEL',
  'CATEGORY_IDENTITY',
  'CATEGORY_LABEL',
  'VARIANT_IDENTITY',
  'PACKAGE_ROLE',
  'SKU',
  'GTIN',
  'ATTRIBUTE_VALUE',
  'VARIANT_AXIS_VALUE',
  'ATTRIBUTE_LABEL',
  'CONTROLLED_VALUE_LABEL',
  'UNIT_LABEL',
]);

const fieldSemantics = {
  ATTRIBUTE_LABEL: 'LABEL',
  ATTRIBUTE_VALUE: 'DEFINITION_VALUE',
  BRAND_IDENTITY: 'NONLINGUISTIC',
  BRAND_LABEL: 'LABEL',
  CATEGORY_IDENTITY: 'NONLINGUISTIC',
  CATEGORY_LABEL: 'LABEL',
  CONTROLLED_VALUE_LABEL: 'LABEL',
  GTIN: 'NONLINGUISTIC',
  PACKAGE_ROLE: 'NONLINGUISTIC',
  PRODUCT_DESCRIPTION: 'LOCALIZED_FACT',
  PRODUCT_TITLE: 'LOCALIZED_FACT',
  SKU: 'NONLINGUISTIC',
  UNIT_LABEL: 'LABEL',
  VARIANT_AXIS_VALUE: 'DEFINITION_VALUE',
  VARIANT_DESCRIPTION: 'LOCALIZED_FACT',
  VARIANT_IDENTITY: 'NONLINGUISTIC',
  VARIANT_TITLE: 'LOCALIZED_FACT',
} as const satisfies Record<typeof DiscoveryFieldSchema.Type, string>;

export const discoveryFieldSemantics = (field: typeof DiscoveryFieldSchema.Type) => fieldSemantics[field];

/** Missing definition/member/language means exactly absent, never a wildcard. */
const fieldTarget = Schema.Struct({
  attributeDefinitionId: Schema.optionalKey(DiscoveryResourceIdSchema),
  field: DiscoveryFieldSchema,
  language: Schema.optionalKey(storedActualLanguage),
  memberVariantId: Schema.optionalKey(DiscoveryResourceIdSchema),
  resourceId: DiscoveryResourceIdSchema,
  resourceType: DiscoveryResourceTypeSchema,
  scope: Schema.Literal(DISCOVERY_SCOPE),
  tenantId: DiscoveryTenantIdSchema,
});
type FieldTarget = typeof fieldTarget.Type;

const variantOrPackage = [DISCOVERY_VARIANT_TYPE, packageType] as const;
const productOrVariant = [DISCOVERY_PRODUCT_TYPE, DISCOVERY_VARIANT_TYPE] as const;
const fieldResources = {
  ATTRIBUTE_LABEL: [attributeType],
  ATTRIBUTE_VALUE: productOrVariant,
  BRAND_IDENTITY: [brandType],
  BRAND_LABEL: [brandType],
  CATEGORY_IDENTITY: [categoryType],
  CATEGORY_LABEL: [categoryType],
  CONTROLLED_VALUE_LABEL: [controlledType],
  GTIN: variantOrPackage,
  PACKAGE_ROLE: [packageType],
  PRODUCT_DESCRIPTION: [DISCOVERY_PRODUCT_TYPE],
  PRODUCT_TITLE: [DISCOVERY_PRODUCT_TYPE],
  SKU: variantOrPackage,
  UNIT_LABEL: [unitType],
  VARIANT_AXIS_VALUE: [DISCOVERY_VARIANT_TYPE],
  VARIANT_DESCRIPTION: [DISCOVERY_VARIANT_TYPE],
  VARIANT_IDENTITY: [DISCOVERY_VARIANT_TYPE],
  VARIANT_TITLE: [DISCOVERY_VARIANT_TYPE],
} as const satisfies Record<typeof DiscoveryFieldSchema.Type, readonly (typeof DiscoveryResourceTypeSchema.Type)[]>;

const validResource = ({ field, memberVariantId, resourceId, resourceType }: FieldTarget) => {
  if (!fieldResources[field].some((allowed) => allowed === resourceType)) {
    return false;
  }
  if (resourceType === DISCOVERY_VARIANT_TYPE) {
    return memberVariantId === resourceId;
  }
  return resourceType === packageType ? memberVariantId !== undefined : memberVariantId === undefined;
};

export const DiscoveryFieldTargetSchema = fieldTarget.check(
  Schema.makeFilter((target) => {
    const semantics = discoveryFieldSemantics(target.field);
    const hasLanguage = target.language !== undefined;
    const definitionValue = semantics === 'DEFINITION_VALUE';
    return (
      (validResource(target) &&
        definitionValue === (target.attributeDefinitionId !== undefined) &&
        (definitionValue || hasLanguage === (semantics !== 'NONLINGUISTIC'))) ||
      'Discovery field dimensions must match the field and resource'
    );
  }),
);
export type DiscoveryFieldTarget = typeof DiscoveryFieldTargetSchema.Type;

const authoredTarget = DiscoveryFieldTargetSchema.check(
  Schema.makeFilter(({ language }) => language === undefined || Schema.is(authoredActualLanguage)(language)),
);

export const DiscoveryFieldGrantSchema = Schema.Struct({
  effectiveFrom: Schema.DateTimeUtc,
  effectiveTo: Schema.optionalKey(Schema.DateTimeUtc),
  grantId: DiscoveryResourceIdSchema,
  revision: DiscoveryRevisionSchema,
  state: Schema.Literals(['GRANTED', 'REVOKED']),
  target: authoredTarget,
  use: DiscoveryFieldUseSchema,
});
export type DiscoveryFieldGrant = typeof DiscoveryFieldGrantSchema.Type;

export const DiscoveryLocalizedLabelSchema = Schema.Struct({
  label: DiscoveryStoredTextSchema,
  labelId: DiscoveryResourceIdSchema,
  locale: authoredActualLanguage,
  resourceId: DiscoveryResourceIdSchema,
  resourceType: DiscoveryResourceTypeSchema,
  revision: DiscoveryRevisionSchema,
  state: Schema.Literals(['APPROVED', 'RETIRED']),
  tenantId: DiscoveryTenantIdSchema,
});
export type DiscoveryLocalizedLabel = typeof DiscoveryLocalizedLabelSchema.Type;

/** Current heads only, joined to their exact immutable decision, from one pinned Catalog basis. */
export const DiscoveryAuthoritySnapshotSchema = Schema.Struct({
  grants: Schema.Array(DiscoveryFieldGrantSchema),
  labels: Schema.Array(DiscoveryLocalizedLabelSchema),
  tenantId: DiscoveryTenantIdSchema,
});
export type DiscoveryAuthoritySnapshot = typeof DiscoveryAuthoritySnapshotSchema.Type;

/** Supplied only from the actual current localized-fact head, not an untagged legacy name. */
const localizedFact = {
  locale: storedActualLanguage,
  revision: DiscoveryRevisionSchema,
  target: DiscoveryFieldTargetSchema,
};
export const DiscoverySetLocalizedFactSchema = Schema.Struct({
  ...localizedFact,
  state: Schema.Literal('SET'),
  text: DiscoveryStoredTextSchema,
});
export const DiscoveryLocalizedFactSchema = Schema.Union([
  DiscoverySetLocalizedFactSchema,
  Schema.Struct({ ...localizedFact, state: Schema.Literal('REMOVED') }),
]);

export class DiscoveryAuthorityInvalid extends Schema.TaggedError<DiscoveryAuthorityInvalid>()(
  'DiscoveryAuthorityInvalid',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.String },
) {}
