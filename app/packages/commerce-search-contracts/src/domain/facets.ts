import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Match, Order, Schema } from 'effect';

import { canonicalCatalogRefCheck } from './target-hint.ts';

const FacetCategoryRefSchema = ProductCategoryRefSchema.check(canonicalCatalogRefCheck);
const attributeKind = 'attribute';
const brandKind = 'brand';
const categoryKind = 'category';
const oneTenantPerGroup = 'Every owner reference of a facet group must belong to one Tenant';
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());

/** Catalog identities as published on the wire; the brand names are Catalog's own. */
const catalogRef = <const ResourceType extends string, ResourceId extends Schema.Top>(
  resourceType: ResourceType,
  resourceId: ResourceId,
) =>
  Schema.Struct({
    moduleId: Schema.Literal('commerce.catalog'),
    resourceId,
    resourceType: Schema.Literal(resourceType),
    tenantId: ProductCategoryRefSchema.fields.tenantId,
  });

export const FacetAttributeDefinitionRefSchema = catalogRef(
  'commerce.catalog.attribute-definition',
  checkedUuid.pipe(Schema.brand('CatalogAttributeDefinitionResourceId'), Schema.decodeTo(checkedUuid)),
).check(canonicalCatalogRefCheck);
export const FacetBrandRefSchema = catalogRef(
  'commerce.catalog.brand',
  checkedUuid.pipe(Schema.brand('CatalogBrandResourceId'), Schema.decodeTo(checkedUuid)),
).check(canonicalCatalogRefCheck);
export const FacetControlledValueRefSchema = catalogRef(
  'commerce.catalog.controlled-attribute-value',
  checkedUuid.pipe(Schema.brand('CatalogControlledAttributeValueResourceId'), Schema.decodeTo(checkedUuid)),
).check(canonicalCatalogRefCheck);
export const FacetUnitRefSchema = catalogRef(
  'commerce.catalog.unit',
  checkedUuid.pipe(Schema.brand('CatalogUnitResourceId'), Schema.decodeTo(checkedUuid)),
).check(canonicalCatalogRefCheck);

/** An exact decimal in text form. A measured value is never rounded or converted by Search. */
export const FacetDecimalSchema = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u),
);
export type FacetDecimal = typeof FacetDecimalSchema.Type;

const decimalParts = (value: FacetDecimal) => {
  const negative = value.startsWith('-');
  const [whole = '', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const significantFraction = fraction.slice(0, fraction.split('').findLastIndex((digit) => digit !== '0') + 1);
  const zero = whole === '0' && significantFraction === '';
  return { fraction: significantFraction, negative: negative && !zero, whole };
};

const compareMagnitudes = (
  left: ReturnType<typeof decimalParts>,
  right: ReturnType<typeof decimalParts>,
): -1 | 0 | 1 => {
  if (left.whole.length !== right.whole.length) {
    return left.whole.length < right.whole.length ? -1 : 1;
  }
  const whole = Order.String(left.whole, right.whole);
  return whole === 0 ? Order.String(left.fraction, right.fraction) : whole;
};

/** Exact comparison of two decimals without a floating point number. */
export const compareFacetDecimals = (left: FacetDecimal, right: FacetDecimal): -1 | 0 | 1 => {
  const leftParts = decimalParts(left);
  const rightParts = decimalParts(right);
  if (leftParts.negative !== rightParts.negative) {
    return leftParts.negative ? -1 : 1;
  }
  return leftParts.negative ? compareMagnitudes(rightParts, leftParts) : compareMagnitudes(leftParts, rightParts);
};

/** One spelling per exact value: `0.10` and `0.1`, or `-0` and `0`, are the same decimal. */
const canonicalDecimal = (value: FacetDecimal): string => {
  const { fraction, negative, whole } = decimalParts(value);
  const magnitude = fraction === '' ? whole : `${whole}.${fraction}`;
  return negative ? `-${magnitude}` : magnitude;
};

export const FacetKeySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(categoryKind) }),
  Schema.Struct({ kind: Schema.Literal(brandKind) }),
  Schema.Struct({ definitionRef: FacetAttributeDefinitionRefSchema, kind: Schema.Literal(attributeKind) }),
]);
export type FacetKey = typeof FacetKeySchema.Type;

export const facetKeyKey = (key: FacetKey): string =>
  Match.value(key).pipe(
    Match.discriminatorsExhaustive('kind')({
      attribute: ({ definitionRef, kind }) => `${kind}:${representationResourceKey(definitionRef)}`,
      brand: ({ kind }) => kind,
      category: ({ kind }) => kind,
    }),
  );

/**
 * A measured value belongs to exactly one unit; values in different units are different values. A
 * special value is the state Catalog recorded explicitly for an attribute. It is never the text of
 * the same spelling and never stands for a value that is missing.
 */
export const FacetValueSchema = Schema.Union([
  Schema.Struct({ categoryRef: FacetCategoryRefSchema, kind: Schema.Literal(categoryKind) }),
  Schema.Struct({ brandRef: FacetBrandRefSchema, kind: Schema.Literal(brandKind) }),
  Schema.Struct({ kind: Schema.Literal('controlled'), valueRef: FacetControlledValueRefSchema }),
  Schema.Struct({
    kind: Schema.Literal('text'),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed()),
  }),
  Schema.Struct({ amount: FacetDecimalSchema, kind: Schema.Literal('measurement'), unitRef: FacetUnitRefSchema }),
  Schema.Struct({ kind: Schema.Literal('special'), state: Schema.Literals(['UNKNOWN', 'NONE', 'NOT_APPLICABLE']) }),
]);
export type FacetValue = typeof FacetValueSchema.Type;

export const facetValueKey = (value: FacetValue): string =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: ({ brandRef, kind }) => `${kind}:${representationResourceKey(brandRef)}`,
      category: ({ categoryRef, kind }) => `${kind}:${representationResourceKey(categoryRef)}`,
      controlled: ({ kind, valueRef }) => `${kind}:${representationResourceKey(valueRef)}`,
      measurement: ({ amount, kind, unitRef }) =>
        `${kind}:${representationResourceKey(unitRef)}:${canonicalDecimal(amount)}`,
      special: ({ kind, state }) => `${kind}:${state}`,
      text: ({ kind, text }) => `${kind}:${text}`,
    }),
  );

/** The count is the number of Products the answer would have with this value added to its facet. */
export const FacetValueCountSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
  value: FacetValueSchema,
});
export type FacetValueCount = typeof FacetValueCountSchema.Type;

const valueKindFitsKey = (key: FacetKey, value: FacetValue): boolean =>
  key.kind === attributeKind ? value.kind !== categoryKind && value.kind !== brandKind : value.kind === key.kind;

const facetKeyTenantIds = (key: FacetKey): readonly string[] =>
  key.kind === attributeKind ? [key.definitionRef.tenantId] : [];

const facetValueTenantIds = (value: FacetValue): readonly string[] =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: ({ brandRef }) => [brandRef.tenantId],
      category: ({ categoryRef }) => [categoryRef.tenantId],
      controlled: ({ valueRef }) => [valueRef.tenantId],
      measurement: ({ unitRef }) => [unitRef.tenantId],
      special: () => [],
      text: () => [],
    }),
  );

const oneTenant = (tenantIds: readonly string[]): boolean => new Set(tenantIds).size <= 1;

const FacetValuesGroupSchema = Schema.Struct({
  key: FacetKeySchema,
  kind: Schema.Literal('values'),
  values: Schema.Array(FacetValueCountSchema),
}).check(
  Schema.makeFilter(
    ({ key, values }) =>
      values.every(({ value }) => valueKindFitsKey(key, value)) || 'A facet value must be of the kind of its facet',
  ),
  Schema.makeFilter(({ values }) => {
    const keys = values.map(({ value }) => facetValueKey(value));
    return new Set(keys).size === keys.length || 'A facet value may appear only once';
  }),
  Schema.makeFilter(
    ({ key, values }) =>
      oneTenant([...facetKeyTenantIds(key), ...values.flatMap(({ value }) => facetValueTenantIds(value))]) ||
      oneTenantPerGroup,
  ),
);

/** A range exists per exact unit of one measured attribute; an unknown value is not zero. */
const FacetRangeGroupSchema = Schema.Struct({
  key: FacetKeySchema,
  kind: Schema.Literal('range'),
  max: FacetDecimalSchema,
  min: FacetDecimalSchema,
  unitRef: FacetUnitRefSchema,
}).check(
  Schema.makeFilter(({ key }) => key.kind === attributeKind || 'Only a measured attribute has a range'),
  Schema.makeFilter(({ max, min }) => compareFacetDecimals(min, max) <= 0 || 'A range needs ordered bounds'),
  Schema.makeFilter(
    ({ key, unitRef }) => oneTenant([...facetKeyTenantIds(key), unitRef.tenantId]) || oneTenantPerGroup,
  ),
);

export const FacetGroupSchema = Schema.Union([FacetValuesGroupSchema, FacetRangeGroupSchema]);
export type FacetGroup = typeof FacetGroupSchema.Type;

export const facetGroupKey = (group: FacetGroup): string =>
  Match.value(group).pipe(
    Match.discriminatorsExhaustive('kind')({
      range: ({ key, kind, unitRef }) => `${kind}:${facetKeyKey(key)}:${representationResourceKey(unitRef)}`,
      values: ({ key, kind }) => `${kind}:${facetKeyKey(key)}`,
    }),
  );

const facetGroupTenantIds = (group: FacetGroup): readonly string[] =>
  Match.value(group).pipe(
    Match.discriminatorsExhaustive('kind')({
      range: ({ key, unitRef }) => [...facetKeyTenantIds(key), unitRef.tenantId],
      values: ({ key, values }) => [
        ...facetKeyTenantIds(key),
        ...values.flatMap(({ value }) => facetValueTenantIds(value)),
      ],
    }),
  );

export const FacetGroupsSchema = Schema.Array(FacetGroupSchema).check(
  Schema.makeFilter((groups) => {
    const keys = groups.map(facetGroupKey);
    return new Set(keys).size === keys.length || 'A facet group may appear only once';
  }),
  Schema.makeFilter(
    (groups) =>
      oneTenant(groups.flatMap(facetGroupTenantIds)) || 'Every facet group of an answer must belong to one Tenant',
  ),
);
export type FacetGroups = typeof FacetGroupsSchema.Type;
