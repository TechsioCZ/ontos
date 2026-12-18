import { Schema } from 'effect';

import { VariantRefSchema } from '../resources/variant.ts';
import {
  CatalogRevisionNumberSchema,
  CatalogRevisionResourceIdSchema,
  CatalogRevisionTenantIdSchema,
} from './catalog-resource-reference.ts';
import { CatalogSearchProductRefSchema } from './catalog-search-basis.ts';
import { StoredCatalogLocaleSchema } from './product-current.ts';

/**
 * The logical envelope of one discovery row, Core's: at most this many indexed members and,
 * independently, this many indexed codes over all its members. Nothing else (categories, ancestor
 * paths, values, field occurrences, provenance or bytes) is a logical bound of a row.
 */
export const CATALOG_SEARCH_MAX_MEMBERS = 1000;
export const CATALOG_SEARCH_MAX_CODES = 4000;

/**
 * Parse options of every discovery-row decode. Effect strips unknown properties unless the decoder
 * is given this option, so a boundary decodes these contracts with it and never without.
 */
export const CATALOG_SEARCH_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;
const strictBoundary = { parseOptions: CATALOG_SEARCH_PARSE_OPTIONS };

const variantKind = 'VARIANT';
const controlledKind = 'CONTROLLED';
const measurementKind = 'MEASUREMENT';
const textKind = 'TEXT';
const specialKind = 'SPECIAL';
const exactLanguageKind = 'EXACT';
const displayUse = 'DISPLAY';
const selectableOptionRole = 'SELECTABLE_OPTION';
const packageLevelRole = 'PACKAGE_LEVEL';
const packageOptionKind = 'PACKAGE_OPTION';

export const catalogSearchCanonicalUuid = Schema.makeFilter((id: string) =>
  id === id.toLowerCase() ? undefined : 'Discovery UUIDs must be lowercase',
);

const CatalogSearchVariantRefSchema = Schema.Struct({
  ...VariantRefSchema.fields,
  resourceId: VariantRefSchema.fields.resourceId.check(catalogSearchCanonicalUuid),
  tenantId: VariantRefSchema.fields.tenantId.check(catalogSearchCanonicalUuid),
});

/** A Catalog ref whose resource type is fixed by the contract, never a generic Catalog ref. */
export const catalogSearchTypedRef = <Type extends string>(resourceType: Type) =>
  Schema.Struct({
    moduleId: Schema.Literal('commerce.catalog'),
    resourceId: CatalogRevisionResourceIdSchema.check(catalogSearchCanonicalUuid),
    resourceType: Schema.Literal(resourceType),
    tenantId: CatalogRevisionTenantIdSchema.check(catalogSearchCanonicalUuid),
  });

export const CatalogSearchAttributeDefinitionRefSchema = catalogSearchTypedRef('commerce.catalog.attribute-definition');
export const CatalogSearchControlledValueRefSchema = catalogSearchTypedRef(
  'commerce.catalog.controlled-attribute-value',
);
export const CatalogSearchMeasurementUnitRefSchema = catalogSearchTypedRef('commerce.catalog.unit');
export const CatalogSearchPackageDefinitionRefSchema = catalogSearchTypedRef('commerce.catalog.package-definition');

/** Identity fields shared by every typed Catalog ref; used for parent and Tenant membership checks. */
export interface CatalogSearchRefIdentity {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}

/** Identity of a ref inside one row: the same UUID under another Tenant is another resource. */
export const catalogSearchRefKey = (ref: CatalogSearchRefIdentity): string =>
  `${ref.tenantId}/${ref.moduleId}/${ref.resourceType}/${ref.resourceId}`;

export const catalogSearchAllDistinct = (keys: readonly string[]): boolean => new Set(keys).size === keys.length;

/**
 * Owner-granted public uses of one fact. A fact without a grant is absent from the row; there is
 * no empty grant, and a lookup-only code never carries DISPLAY.
 */
export const CatalogSearchPublicUsesSchema = Schema.Array(
  Schema.Literals([displayUse, 'FACET', 'LOOKUP', 'MATCH']),
).check(
  Schema.isMinLength(1),
  Schema.makeFilter((uses) => (catalogSearchAllDistinct(uses) ? undefined : 'Public uses must be distinct')),
);
export type CatalogSearchPublicUses = typeof CatalogSearchPublicUsesSchema.Type;

const storedText = Schema.String.check(
  Schema.makeFilter((text) => (text.includes('\u0000') ? 'Stored Catalog text cannot contain NUL' : undefined)),
);

const trimmedText = (maximum: number) =>
  storedText.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), Schema.isTrimmed());
const factualText = trimmedText(4000);

/** A text that Catalog stores under exactly this locale spelling; never a relabelled other language. */
export const CatalogSearchLocalizedTextSchema = Schema.Struct({
  locale: StoredCatalogLocaleSchema,
  revision: CatalogRevisionNumberSchema,
  text: factualText,
});
export type CatalogSearchLocalizedText = typeof CatalogSearchLocalizedTextSchema.Type;

/**
 * A localized text present only by its own grant, such as a brand or category label. The uses are
 * the grant of this text alone: a DISPLAY-only label is never matched and a MATCH-only one is never
 * shown.
 */
export const CatalogSearchGrantedTextSchema = Schema.Struct({
  locale: StoredCatalogLocaleSchema,
  revision: CatalogRevisionNumberSchema,
  text: factualText,
  uses: CatalogSearchPublicUsesSchema,
});
export type CatalogSearchGrantedText = typeof CatalogSearchGrantedTextSchema.Type;

const decimalText = Schema.String.check(
  Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u),
  Schema.isMaxLength(64),
  Schema.isTrimmed(),
);

/** Dimension exactly as the Catalog unit stores it: trimmed, at most 160 characters, never re-cased. */
const storedDimension = trimmedText(160);

/** Exact tenant measurement-unit revision a measured value is bound to. */
export const CatalogSearchUnitRevisionSchema = Schema.Struct({
  revision: CatalogRevisionNumberSchema,
  unitRef: CatalogSearchMeasurementUnitRefSchema,
});

const TextLanguageSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(exactLanguageKind), locale: StoredCatalogLocaleSchema }),
  Schema.Struct({ kind: Schema.Literal('NONLINGUISTIC') }),
]);

/**
 * The same measured quantity in another Unit of the Tenant, converted exactly by Catalog along the
 * merchant's recorded Unit conversions. A Unit without such a conversion never appears here.
 */
export const CatalogSearchMeasurementEquivalentSchema = Schema.Struct({
  amount: decimalText,
  dimension: storedDimension,
  unit: CatalogSearchUnitRevisionSchema,
});
export type CatalogSearchMeasurementEquivalent = typeof CatalogSearchMeasurementEquivalentSchema.Type;

/**
 * One owner-valid value. MEASUREMENT keeps the stored amount with its exact unit revision. Its
 * equivalents are Catalog's own exact conversions; a consumer never converts or matches symbols.
 */
export const CatalogSearchValueSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal(textKind),
    language: TextLanguageSchema,
    text: factualText,
  }),
  Schema.Struct({
    kind: Schema.Literal(controlledKind),
    label: Schema.optionalKey(CatalogSearchGrantedTextSchema),
    revision: CatalogRevisionNumberSchema,
    valueRef: CatalogSearchControlledValueRefSchema,
  }),
  Schema.Struct({
    amount: decimalText,
    dimension: storedDimension,
    equivalents: Schema.optionalKey(
      Schema.Array(CatalogSearchMeasurementEquivalentSchema).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
    ),
    kind: Schema.Literal(measurementKind),
    unit: CatalogSearchUnitRevisionSchema,
  }).check(
    Schema.makeFilter(({ dimension, equivalents = [], unit }) => {
      const unitIds = [unit, ...equivalents.map((equivalent) => equivalent.unit)].map(
        ({ unitRef }) => unitRef.resourceId,
      );
      return new Set(unitIds).size === unitIds.length &&
        equivalents.every((equivalent) => equivalent.dimension === dimension)
        ? undefined
        : 'An equivalent is one other Unit of the same dimension';
    }),
  ),
  Schema.Struct({
    kind: Schema.Literal(specialKind),
    state: Schema.Literals(['UNKNOWN', 'NONE', 'NOT_APPLICABLE']),
  }),
]);
export type CatalogSearchValue = typeof CatalogSearchValueSchema.Type;

const valueRefs = (value: CatalogSearchValue): readonly CatalogSearchRefIdentity[] => {
  if (value.kind === controlledKind) {
    return [value.valueRef];
  }
  return value.kind === measurementKind
    ? [value.unit.unitRef, ...(value.equivalents ?? []).map(({ unit }) => unit.unitRef)]
    : [];
};

/**
 * A granted descriptive value with the definition, grant scope and source head it was read from.
 * A controlled value or measurement unit is bound to the definition inside one Tenant.
 */
export const CatalogSearchPublicValueSchema = Schema.Struct({
  definitionRef: CatalogSearchAttributeDefinitionRefSchema,
  definitionRevision: CatalogRevisionNumberSchema,
  scope: Schema.Literal('B2C_GUEST_DISCOVERY'),
  sourceLevel: Schema.Literals(['PRODUCT', variantKind]),
  sourceRevision: CatalogRevisionNumberSchema,
  uses: CatalogSearchPublicUsesSchema,
  value: CatalogSearchValueSchema,
}).check(
  Schema.makeFilter(({ definitionRef, value }) =>
    valueRefs(value).every(({ tenantId }) => tenantId === definitionRef.tenantId)
      ? undefined
      : 'A controlled value or measurement unit belongs to the Tenant of its definition',
  ),
);
export type CatalogSearchPublicValue = typeof CatalogSearchPublicValueSchema.Type;

const valueLocales = (value: CatalogSearchValue): readonly string[] => {
  if (value.kind === textKind) {
    return value.language.kind === exactLanguageKind ? [value.language.locale] : [];
  }
  return value.kind === controlledKind && value.label !== undefined ? [value.label.locale] : [];
};

export const catalogSearchPublicValueRefs = (value: CatalogSearchPublicValue): readonly CatalogSearchRefIdentity[] => [
  value.definitionRef,
  ...valueRefs(value.value),
];

export const catalogSearchPublicValueLocales = (value: CatalogSearchPublicValue): readonly string[] =>
  valueLocales(value.value);

const isSpecial = (value: CatalogSearchValue): boolean => value.kind === specialKind;

/**
 * Catalog forbids a special state beside any other value of one definition: a subject that is
 * UNKNOWN, NONE or NOT_APPLICABLE for a definition carries that state as its sole value.
 */
export const catalogSearchSpecialStandsAlone = (values: readonly CatalogSearchPublicValue[]): boolean => {
  const specialDefinitions = new Set(
    values.flatMap(({ definitionRef, value }) => (isSpecial(value) ? [catalogSearchRefKey(definitionRef)] : [])),
  );
  return catalogSearchAllDistinct(
    values.flatMap(({ definitionRef }) =>
      specialDefinitions.has(catalogSearchRefKey(definitionRef)) ? [catalogSearchRefKey(definitionRef)] : [],
    ),
  );
};

/** Across views, repeated observations of the same sole special state are consistent. */
export const catalogSearchSpecialViewsAgree = (facts: readonly (readonly [string, CatalogSearchValue])[]): boolean => {
  const observed = new Map<string, CatalogSearchValue>();
  return facts.every(([key, value]) => {
    const prior = observed.get(key);
    if (prior === undefined) {
      observed.set(key, value);
      return true;
    }
    return value.kind === specialKind ? prior.kind === specialKind && prior.state === value.state : !isSpecial(prior);
  });
};

/** A value bound to a measurement-unit revision, wherever on the row it is recorded. */
export const catalogSearchValueIsMeasured = (value: CatalogSearchValue): boolean => value.kind === measurementKind;

const SkuTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(variantKind), variantRef: CatalogSearchVariantRefSchema }),
  Schema.Struct({
    contentRevision: CatalogRevisionNumberSchema,
    definitionRef: CatalogSearchPackageDefinitionRefSchema,
    kind: Schema.Literal(packageOptionKind),
    roleRevision: CatalogRevisionNumberSchema,
  }),
]);

const GtinTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(variantKind), variantRef: CatalogSearchVariantRefSchema }),
  Schema.Struct({
    contentRevision: CatalogRevisionNumberSchema,
    definitionRef: CatalogSearchPackageDefinitionRefSchema,
    kind: Schema.Literal(packageLevelRole),
  }),
]);

const codePoints = (text: string): number => text.match(/[\s\S]/gu)?.length ?? 0;
const normalizedSku = (code: string): string => code.trim().toUpperCase();

/** Catalog `normalizeSku` result: trimmed, Unicode uppercase, inner punctuation and zeroes kept. */
export const CatalogSearchSkuComparisonKeySchema = storedText
  .check(
    Schema.makeFilter((key) =>
      key === normalizedSku(key) && codePoints(key) >= 1 && codePoints(key) <= 240
        ? undefined
        : 'SKU comparison key must be the Catalog-normalized code',
    ),
  )
  .pipe(Schema.brand('CatalogSearchSkuComparisonKey'));

const skuFields = {
  comparisonKey: CatalogSearchSkuComparisonKeySchema,
  /** Present only with a DISPLAY grant; exact lookup alone never publishes the stored spelling. */
  displayCode: Schema.optionalKey(storedText.check(Schema.isMinLength(1), Schema.isMaxLength(480))),
  sourceRevision: CatalogRevisionNumberSchema,
  target: SkuTargetSchema,
  uses: CatalogSearchPublicUsesSchema,
};

const skuDisplayIsGranted = Schema.makeFilter(
  (code: { readonly comparisonKey: string; readonly displayCode?: string; readonly uses: readonly string[] }) => {
    if (code.displayCode === undefined) {
      return code.uses.includes(displayUse) ? 'A displayable SKU must carry its stored display code' : undefined;
    }
    return code.uses.includes(displayUse) && normalizedSku(code.displayCode) === code.comparisonKey
      ? undefined
      : 'SKU display code needs a DISPLAY grant and must normalize to the comparison key';
  },
);

const gtinLengths: ReadonlySet<number> = new Set([8, 12, 13, 14]);
const gtinCheckDigitHolds = (digits: string): boolean => {
  const body = Array.from(digits.slice(0, -1), Number);
  const weighted = body.reduce((sum, digit, index) => sum + digit * ((body.length - 1 - index) % 2 === 0 ? 3 : 1), 0);
  return (10 - (weighted % 10)) % 10 === Number(digits.at(-1));
};

/**
 * Exact-code attribution. The tag is the owner state: only a CURRENT or retained HISTORICAL SKU and
 * a CONFIRMED GTIN are representable, each with its original typed target. An unresolved, retired
 * or historical GTIN, a successor target and a generic Catalog ref cannot be expressed. A confirmed
 * GTIN forbids a `state` key outright, so a decoder without the contract parse options cannot strip
 * a contradicting owner state and report the code as confirmed.
 */
const CurrentSkuSchema = Schema.TaggedStruct('CURRENT_SKU', skuFields).check(skuDisplayIsGranted);
const isCurrentSku = Schema.is(CurrentSkuSchema);

export const CatalogSearchCodeSchema = Schema.Union([
  CurrentSkuSchema,
  Schema.TaggedStruct('HISTORICAL_SKU', skuFields).check(skuDisplayIsGranted),
  Schema.TaggedStruct('CONFIRMED_GTIN', {
    digits: Schema.String.check(
      Schema.makeFilter((digits) =>
        /^\d+$/u.test(digits) && gtinLengths.has(digits.length) && gtinCheckDigitHolds(digits)
          ? undefined
          : 'GTIN must be 8, 12, 13 or 14 digits with a valid check digit',
      ),
    ),
    sourceRevision: CatalogRevisionNumberSchema,
    state: Schema.optionalKey(Schema.Never),
    target: GtinTargetSchema,
    uses: CatalogSearchPublicUsesSchema,
  }),
]).annotate(strictBoundary);
export type CatalogSearchCode = typeof CatalogSearchCodeSchema.Type;

const codeTargetKey = ({ target }: CatalogSearchCode): string =>
  target.kind === variantKind
    ? catalogSearchRefKey(target.variantRef)
    : `${target.kind}/${catalogSearchRefKey(target.definitionRef)}`;

/**
 * Catalog holds one reservation per Tenant and normalized SKU, one attribution per confirmed GTIN
 * and one current SKU per exact target. SKU and GTIN are separate namespaces.
 */
export const catalogSearchCodeAttributionProblem = (codes: readonly CatalogSearchCode[]): string | undefined => {
  if (!catalogSearchAllDistinct(codes.flatMap((code) => ('comparisonKey' in code ? [code.comparisonKey] : [])))) {
    return 'A normalized SKU is attributed to one target once';
  }
  if (!catalogSearchAllDistinct(codes.flatMap((code) => ('digits' in code ? [code.digits] : [])))) {
    return 'A confirmed GTIN is attributed to one target once';
  }
  return catalogSearchAllDistinct(codes.flatMap((code) => (isCurrentSku(code) ? [codeTargetKey(code)] : [])))
    ? undefined
    : 'A target has at most one current SKU';
};

/**
 * A Package Definition of the member. PACKAGE_LEVEL is a packaging level only; SELECTABLE_OPTION is
 * the owner-assessed selectable role on that same definition and alone carries a role revision.
 */
export const CatalogSearchPackageSchema = Schema.Union([
  Schema.Struct({
    contentRevision: CatalogRevisionNumberSchema,
    definitionRef: CatalogSearchPackageDefinitionRefSchema,
    role: Schema.Literal(packageLevelRole),
    uses: CatalogSearchPublicUsesSchema,
  }),
  Schema.Struct({
    contentRevision: CatalogRevisionNumberSchema,
    definitionRef: CatalogSearchPackageDefinitionRefSchema,
    role: Schema.Literal(selectableOptionRole),
    roleRevision: CatalogRevisionNumberSchema,
    uses: CatalogSearchPublicUsesSchema,
  }),
]);
export type CatalogSearchPackage = typeof CatalogSearchPackageSchema.Type;

/**
 * A recorded axis of the member. The owner grants public uses per recorded value, so two values of
 * one axis keep their own grants and neither inherits the other's.
 */
const CatalogSearchAxisSchema = Schema.Struct({
  definitionRef: CatalogSearchAttributeDefinitionRefSchema,
  definitionRevision: CatalogRevisionNumberSchema,
  values: Schema.Array(Schema.Struct({ uses: CatalogSearchPublicUsesSchema, value: CatalogSearchValueSchema })).check(
    Schema.isMinLength(1),
  ),
});

/**
 * Factual name and description of the member under one exact locale head. Catalog stores either or
 * both on that head; each is present only by its own grant, carries the uses of that grant and is
 * never merged with the other.
 */
export const CatalogSearchMemberLocalizedFactsSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.Struct({ text: factualText, uses: CatalogSearchPublicUsesSchema })),
  locale: StoredCatalogLocaleSchema,
  name: Schema.optionalKey(Schema.Struct({ text: trimmedText(240), uses: CatalogSearchPublicUsesSchema })),
  revision: CatalogRevisionNumberSchema,
}).check(
  Schema.makeFilter(({ description, name }) =>
    description === undefined && name === undefined
      ? 'Localized member facts carry a name or a description'
      : undefined,
  ),
);

const MemberFactsSchema = Schema.Struct({
  axes: Schema.Array(CatalogSearchAxisSchema),
  codes: Schema.Array(CatalogSearchCodeSchema).check(Schema.isMaxLength(CATALOG_SEARCH_MAX_CODES)),
  effectiveValues: Schema.Array(CatalogSearchPublicValueSchema),
  identityUses: CatalogSearchPublicUsesSchema,
  lifecycle: Schema.Literal('ACTIVE'),
  localized: Schema.optionalKey(CatalogSearchMemberLocalizedFactsSchema),
  packages: Schema.Array(CatalogSearchPackageSchema),
  productRef: CatalogSearchProductRefSchema,
  revision: CatalogRevisionNumberSchema,
  variantRef: CatalogSearchVariantRefSchema,
});
type MemberFacts = typeof MemberFactsSchema.Type;

const codeTargetsMember = (code: CatalogSearchCode, member: MemberFacts): boolean => {
  const { target } = code;
  if (target.kind === variantKind) {
    return catalogSearchRefKey(target.variantRef) === catalogSearchRefKey(member.variantRef);
  }
  const recorded = member.packages.find(
    ({ definitionRef }) => catalogSearchRefKey(definitionRef) === catalogSearchRefKey(target.definitionRef),
  );
  if (recorded === undefined || recorded.contentRevision !== target.contentRevision) {
    return false;
  }
  return target.kind === packageOptionKind
    ? recorded.role === selectableOptionRole && recorded.roleRevision === target.roleRevision
    : true;
};

const memberRefs = (member: MemberFacts): readonly CatalogSearchRefIdentity[] => [
  member.productRef,
  member.variantRef,
  ...member.axes.flatMap((axis) => [axis.definitionRef, ...axis.values.flatMap(({ value }) => valueRefs(value))]),
  ...member.effectiveValues.flatMap(catalogSearchPublicValueRefs),
  ...member.packages.map(({ definitionRef }) => definitionRef),
  ...member.codes.map(({ target }) => (target.kind === variantKind ? target.variantRef : target.definitionRef)),
];

const memberProblem = (member: MemberFacts): string | undefined => {
  if (!memberRefs(member).every(({ tenantId }) => tenantId === member.variantRef.tenantId)) {
    return 'Every ref of a recorded member belongs to the Tenant of its Variant';
  }
  if (
    !catalogSearchAllDistinct(member.axes.map(({ definitionRef }) => catalogSearchRefKey(definitionRef))) ||
    !catalogSearchAllDistinct(member.packages.map(({ definitionRef }) => catalogSearchRefKey(definitionRef)))
  ) {
    return 'A member lists each axis definition and each Package Definition once';
  }
  if (
    !catalogSearchSpecialStandsAlone(member.effectiveValues) ||
    !member.axes.every(({ values }) => values.length === 1 || !values.some(({ value }) => isSpecial(value)))
  ) {
    return 'A special state is the sole value of its definition on a member';
  }
  if (
    !catalogSearchSpecialViewsAgree([
      ...member.axes.flatMap(({ definitionRef, values }) =>
        values.map(({ value }) => [catalogSearchRefKey(definitionRef), value] as const),
      ),
      ...member.effectiveValues.map(({ definitionRef, value }) => [catalogSearchRefKey(definitionRef), value] as const),
    ])
  ) {
    return 'Axis and effective value views must agree on any special state';
  }
  if (!member.codes.every((code) => codeTargetsMember(code, member))) {
    return 'A code keeps its original target: this Variant, a recorded packaging level or a selectable Option';
  }
  return catalogSearchCodeAttributionProblem(member.codes);
};

/**
 * One recorded ACTIVE Variant of the row's Product with only its own facts. A Variant in any other
 * lifecycle is not representable, so a retained code never makes it a member. Combinations are
 * never generated from allowed vocabulary: an axis value, package or code here is recorded on this
 * member.
 */
export const CatalogSearchRecordedMemberSchema = MemberFactsSchema.check(Schema.makeFilter(memberProblem)).annotate(
  strictBoundary,
);
export type CatalogSearchRecordedMember = typeof CatalogSearchRecordedMemberSchema.Type;

/** Every typed ref a member carries, for Tenant membership checks on the owning row. */
export const catalogSearchMemberRefs = (member: CatalogSearchRecordedMember): readonly CatalogSearchRefIdentity[] =>
  memberRefs(member);

/** Every value a member carries, on its axes and among its effective values. */
export const catalogSearchMemberValues = (member: CatalogSearchRecordedMember): readonly CatalogSearchValue[] => [
  ...member.axes.flatMap((axis) => axis.values.map(({ value }) => value)),
  ...member.effectiveValues.map(({ value }) => value),
];

/** Every locale a member's linguistic facts are stored under. */
export const catalogSearchMemberLocales = (member: CatalogSearchRecordedMember): readonly string[] => [
  ...(member.localized === undefined ? [] : [member.localized.locale]),
  ...catalogSearchMemberValues(member).flatMap(valueLocales),
];
