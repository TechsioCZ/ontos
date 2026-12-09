import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchAttributeDefinitionRefSchema,
  CatalogSearchControlledValueRefSchema,
  CatalogSearchPackageDefinitionRefSchema,
  catalogSearchRefKey,
  catalogSearchTypedRef,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchCode,
  CatalogSearchPublicUses,
  CatalogSearchRefIdentity,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CoreSearchFactSource,
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredOccurrence,
} from '@app/core-runtime/search/structured/contracts';
import { Match, Option, Schema } from 'effect';

import { discoveryFieldRole } from '../../configuration/policy/profile.ts';
import { FieldKeySchema } from '../../configuration/policy/schema.ts';
import type { FieldKey } from '../../configuration/policy/schema.ts';

/*
 * The evidence identity of a Commerce discovery document. Every indexed field value and code names
 * its Catalog fact as a Core fact source; Core keeps one occurrence row per source and decides
 * evidence over all qualifying occurrences (`decideCoreSearchOccurrences`), never over a sample.
 * This is the one encoding: the projection writes it and a reader recovers the typed Catalog
 * source of an occurrence with `decodeDiscoveryOccurrence`. Nothing else is stored for evidence.
 *
 * - `fact`: `<field kind>/<owner resource type>/<owner resource id>`, followed by
 *   `/<attribute definition id>` for an ATTRIBUTE or VARIANT_AXIS_VALUE value, and for a CONTROLLED
 *   value by `/<controlled value id>/<value revision>/<label revision>`, so two controlled values of
 *   one assignment are two facts and a relabelled value is another revision of its fact. For a code
 *   `<code tag>/<attributed resource type>/<attributed resource id>/<1|0>`, the last component
 *   stating whether Catalog grants the code MATCH: whether a found code may be given as a match
 *   reason. Tenant and module are those of the Product the document belongs to; every component is
 *   a UUID, a revision or a fixed name, so the encoding is unambiguous and stays inside Core's
 *   fact bound.
 * - `revision`: the Catalog revision of the fact's assignment (value source, member, label of a
 *   brand or category, Product text or code).
 * - `locale`: the stored locale of a linguistic text or label; absent for a nonlinguistic value and
 *   a code.
 * - `locus`: the member key (`discoveryMemberKey`) of the Variant a member-level value or code is
 *   recorded on; absent on the Product level.
 * - `grants.match`: the owner's authority to index the source: MATCH on every grant a text is read
 *   through, LOOKUP on a code (exact probing only, never a reason by itself). A source without it
 *   is never projected.
 * - `grants.display`: DISPLAY on every grant the source is read through (its own, its label, its
 *   assignment, every category edge). A text that carries no grant of its own (the Product title
 *   and description, admitted by the owner's publication gate) is indexed but never displayable.
 * - A code's target is one versioned text (`discoveryCodeTarget`, read by `decodeDiscoveryCodeMatch`):
 *   `1/v/<bit>/<variant id>`, `1/l/<bit>/<package definition id>/<content revision>` or
 *   `1/o/<bit>/<package definition id>/<content revision>/<role revision>`, the bit stating whether
 *   the original typed Catalog target may be shown, independent of the code's own grants. Tenant,
 *   module and resource type are the Product's and the target kind's; at most 64 characters, so
 *   every revision Catalog admits fits Core's bounded target.
 */

const DISPLAY = 'DISPLAY';
const LOOKUP = 'LOOKUP';
const MATCH = 'MATCH';
const SEPARATOR = '/';
const DISPLAY_MEMBER = 'display';
const INTERNAL_MEMBER = 'internal';
const ATTRIBUTE = 'ATTRIBUTE';
const VARIANT_AXIS_VALUE = 'VARIANT_AXIS_VALUE';
const HISTORICAL_SKU = 'HISTORICAL_SKU';
const FIELD = 'field';
const MEMBER_LEVEL = 'member';
const CATALOG_MODULE = 'commerce.catalog';
const VARIANT_TYPE = 'commerce.catalog.variant';
const PACKAGE_DEFINITION_TYPE = 'commerce.catalog.package-definition';
const PRODUCT_TYPE = 'commerce.catalog.product';
const BRAND_TYPE = 'commerce.catalog.brand';
const CATEGORY_TYPE = 'commerce.catalog.product-category';
const DEFINITION_TYPE = 'commerce.catalog.attribute-definition';
const CONTROLLED_VALUE_TYPE = 'commerce.catalog.controlled-attribute-value';
const VARIANT_TARGET = 'VARIANT';
const PACKAGE_OPTION = 'PACKAGE_OPTION';
const PACKAGE_LEVEL = 'PACKAGE_LEVEL';
const CONFIRMED_GTIN = 'CONFIRMED_GTIN';
const CURRENT_SKU = 'CURRENT_SKU';
const REASON_ELIGIBLE = '1';
const LOOKUP_ONLY = '0';

const VariantRefSchema = catalogSearchTypedRef(VARIANT_TYPE);

/** The member key of a recorded Variant: whether its identity may be shown, and its Catalog ref. */
export const discoveryMemberKey = (ref: CatalogSearchRefIdentity, identityUses: CatalogSearchPublicUses): string =>
  `${identityUses.includes(DISPLAY) ? DISPLAY_MEMBER : INTERNAL_MEMBER}${SEPARATOR}${catalogSearchRefKey(ref)}`;

/** Whether every grant a source is read through admits `use`; a source with no grant admits none. */
const everyGrantAdmits = (grants: readonly CatalogSearchPublicUses[], use: CatalogSearchPublicUses[number]): boolean =>
  grants.length > 0 && grants.every((uses) => uses.includes(use));

/** A controlled value of an assignment, read through its label. */
export interface DiscoveryControlledFact {
  readonly labelRevision: number;
  readonly valueRef: CatalogSearchRefIdentity;
  readonly valueRevision: number;
}

/** The Catalog fact behind one text value, with every grant it is read through. */
export interface DiscoveryTextFact {
  /** The controlled value whose label the text is, with the value and label revisions. */
  readonly controlled?: DiscoveryControlledFact;
  /** The attribute definition of an ATTRIBUTE or VARIANT_AXIS_VALUE value. */
  readonly definition?: CatalogSearchRefIdentity;
  readonly field: FieldKey['kind'];
  /** Every owner grant the text is read through. */
  readonly grants: readonly CatalogSearchPublicUses[];
  readonly locale?: string;
  /** Member key of the Variant a member-level value is recorded on. */
  readonly member?: string;
  readonly owner: CatalogSearchRefIdentity;
  readonly revision: number;
}

type MutableFactSource = { -readonly [Key in keyof CoreSearchFactSource]: CoreSearchFactSource[Key] };

const withPlace = (
  fact: Pick<CoreSearchFactSource, 'fact' | 'grants' | 'revision'>,
  locale: string | undefined,
  locus: string | undefined,
): CoreSearchFactSource => {
  const source: MutableFactSource = { ...fact };
  if (locale !== undefined) {
    source.locale = locale;
  }
  if (locus !== undefined) {
    source.locus = locus;
  }
  return source;
};

/** Whether the owner admits indexing the text: MATCH on every grant it is read through. */
export const discoveryTextIndexable = ({ grants }: Pick<DiscoveryTextFact, 'grants'>): boolean =>
  grants.every((uses) => uses.includes(MATCH));

/** The fact source of an indexable text (`discoveryTextIndexable`). */
export const discoveryTextFactSource = ({
  controlled,
  definition,
  field,
  grants,
  locale,
  member,
  owner,
  revision,
}: DiscoveryTextFact): CoreSearchFactSource =>
  withPlace(
    {
      fact: [
        field,
        owner.resourceType,
        owner.resourceId,
        ...(definition === undefined ? [] : [definition.resourceId]),
        ...(controlled === undefined
          ? []
          : [controlled.valueRef.resourceId, String(controlled.valueRevision), String(controlled.labelRevision)]),
      ].join(SEPARATOR),
      grants: { display: everyGrantAdmits(grants, DISPLAY), match: true },
      revision: String(revision),
    },
    locale,
    member,
  );

const codeAttribution = ({ target }: CatalogSearchCode): CatalogSearchRefIdentity =>
  target.kind === 'VARIANT' ? target.variantRef : target.definitionRef;

/**
 * The fact source of a code on the member keyed `member`: indexed by LOOKUP, shown by its own
 * DISPLAY, and a match reason only by its own MATCH.
 */
export const discoveryCodeFactSource = (code: CatalogSearchCode, member: string): CoreSearchFactSource => {
  const attributed = codeAttribution(code);
  return withPlace(
    {
      fact: [
        code._tag,
        attributed.resourceType,
        attributed.resourceId,
        code.uses.includes(MATCH) ? REASON_ELIGIBLE : LOOKUP_ONLY,
      ].join(SEPARATOR),
      grants: { display: code.uses.includes(DISPLAY), match: code.uses.includes(LOOKUP) },
      revision: String(code.sourceRevision),
    },
    undefined,
    member,
  );
};

const DiscoveryOccurrenceMemberSchema = Schema.Struct({
  /** Whether the Variant's identity may be shown. */
  display: Schema.Boolean,
  key: Schema.String,
  ref: VariantRefSchema,
});

/** The controlled value a text is the label of, with the value and label revisions it was read at. */
const DiscoveryControlledSchema = Schema.Struct({
  labelRevision: CatalogRevisionNumberSchema,
  valueRef: CatalogSearchControlledValueRefSchema,
  valueRevision: CatalogRevisionNumberSchema,
});

/** The Catalog source of one text occurrence. */
export const DiscoveryTextOccurrenceSchema = Schema.Struct({
  /** The controlled value of a CONTROLLED ATTRIBUTE or VARIANT_AXIS_VALUE value; the text is its label. */
  controlled: Schema.optionalKey(DiscoveryControlledSchema),
  /** The attribute definition of an ATTRIBUTE or VARIANT_AXIS_VALUE value. */
  definitionRef: Schema.optionalKey(CatalogSearchAttributeDefinitionRefSchema),
  /** DISPLAY on every grant the text is read through. */
  display: Schema.Boolean,
  field: FieldKeySchema,
  kind: Schema.Literal('text'),
  locale: Schema.optionalKey(Schema.String),
  /** The Variant of a member-level value; absent on the Product level. */
  member: Schema.optionalKey(DiscoveryOccurrenceMemberSchema),
  ownerRef: Schema.Union([
    catalogSearchTypedRef(PRODUCT_TYPE),
    VariantRefSchema,
    catalogSearchTypedRef(BRAND_TYPE),
    catalogSearchTypedRef(CATEGORY_TYPE),
  ]),
  revision: CatalogRevisionNumberSchema,
  role: Schema.String,
});
export type DiscoveryTextOccurrence = typeof DiscoveryTextOccurrenceSchema.Type;

const packageTargetFields = {
  contentRevision: CatalogRevisionNumberSchema,
  definitionRef: CatalogSearchPackageDefinitionRefSchema,
};

/** The original typed Catalog target of a code: its Variant, a packaging level or a selectable Option. */
const DiscoveryCodeTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(VARIANT_TARGET), variantRef: VariantRefSchema }),
  Schema.Struct({ ...packageTargetFields, kind: Schema.Literal(PACKAGE_LEVEL) }),
  Schema.Struct({
    ...packageTargetFields,
    kind: Schema.Literal(PACKAGE_OPTION),
    roleRevision: CatalogRevisionNumberSchema,
  }),
]);

const DiscoveryCodeTagSchema = Schema.Literals([CONFIRMED_GTIN, CURRENT_SKU, HISTORICAL_SKU]);

/**
 * A matched code bound to its recorded Variant and original typed target, as one Commerce document
 * stores it. `targetDisplay` is whether the target may be shown; it never follows from the code's
 * own grants.
 */
export const DiscoveryCodeBindingSchema = Schema.Struct({
  /** The code's original typed target ref: its Variant or a Package Definition of it. */
  attributedRef: Schema.Union([VariantRefSchema, CatalogSearchPackageDefinitionRefSchema]),
  code: DiscoveryCodeTagSchema,
  member: DiscoveryOccurrenceMemberSchema,
  target: DiscoveryCodeTargetSchema,
  targetDisplay: Schema.Boolean,
});
export type DiscoveryCodeBinding = typeof DiscoveryCodeBindingSchema.Type;

/** The Catalog source of one code occurrence. */
export const DiscoveryCodeOccurrenceSchema = Schema.Struct({
  ...DiscoveryCodeBindingSchema.fields,
  /** The code's own DISPLAY grant: whether its spelling may be shown. */
  display: Schema.Boolean,
  kind: Schema.Literal('code'),
  /** The code's own MATCH grant: whether a found code may be given as a match reason. */
  reasonEligible: Schema.Boolean,
  revision: CatalogRevisionNumberSchema,
});
export type DiscoveryCodeOccurrence = typeof DiscoveryCodeOccurrenceSchema.Type;

export type DiscoveryOccurrence = DiscoveryCodeOccurrence | DiscoveryTextOccurrence;

const decodeText = Schema.decodeUnknownOption(DiscoveryTextOccurrenceSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeCode = Schema.decodeUnknownOption(DiscoveryCodeOccurrenceSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeBinding = Schema.decodeUnknownOption(DiscoveryCodeBindingSchema, CATALOG_SEARCH_PARSE_OPTIONS);

type DecoderInput = typeof Schema.Unknown.Type;
/** The parts of a text occurrence before they are decoded. */
type TextOccurrenceParts = { -readonly [Key in keyof DiscoveryTextOccurrence]?: DecoderInput };
type FieldTarget = Extract<CoreSearchStructuredOccurrence['target'], { readonly kind: typeof FIELD }>;
type CodeTarget = Extract<CoreSearchStructuredOccurrence['target'], { readonly kind: 'code' }>;

const refIn = (
  product: CatalogSearchRefIdentity,
  resourceType: string | undefined,
  resourceId: string | undefined,
) => ({
  moduleId: CATALOG_MODULE,
  resourceId,
  resourceType,
  tenantId: product.tenantId,
});

type DiscoveryCodeTarget = typeof DiscoveryCodeTargetSchema.Type;

const TARGET_GRAMMAR = '1';
const targetLetters = { PACKAGE_LEVEL: 'l', PACKAGE_OPTION: 'o', VARIANT: 'v' } as const satisfies Record<
  DiscoveryCodeTarget['kind'],
  string
>;
const displayBits: ReadonlyMap<string, boolean> = new Map([
  ['0', false],
  ['1', true],
]);
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const canonicalRevision = /^[1-9]\d{0,9}$/u;

/** The identity parts of a code target that its stored spelling names; Catalog's typed target satisfies it. */
type DiscoveryCodeTargetSpelling =
  | { readonly kind: typeof VARIANT_TARGET; readonly variantRef: { readonly resourceId: string } }
  | {
      readonly contentRevision: number;
      readonly definitionRef: { readonly resourceId: string };
      readonly kind: typeof PACKAGE_LEVEL;
    }
  | {
      readonly contentRevision: number;
      readonly definitionRef: { readonly resourceId: string };
      readonly kind: typeof PACKAGE_OPTION;
      readonly roleRevision: number;
    };

/** The stored target of a code: the grammar version, the target kind, whether it may be shown and its identity. */
export const discoveryCodeTarget = (display: boolean, target: DiscoveryCodeTargetSpelling): string => {
  const head = [TARGET_GRAMMAR, targetLetters[target.kind], display ? '1' : '0'];
  return Match.value(target)
    .pipe(
      Match.discriminatorsExhaustive('kind')({
        PACKAGE_LEVEL: ({ contentRevision, definitionRef }) => [
          ...head,
          definitionRef.resourceId,
          String(contentRevision),
        ],
        PACKAGE_OPTION: ({ contentRevision, definitionRef, roleRevision }) => [
          ...head,
          definitionRef.resourceId,
          String(contentRevision),
          String(roleRevision),
        ],
        VARIANT: ({ variantRef }) => [...head, variantRef.resourceId],
      }),
    )
    .join(SEPARATOR);
};

/** The typed target parts of a stored code target, rebuilt only as the fixed Catalog types in the Product Tenant. */
const targetParts = (
  product: CatalogSearchRefIdentity,
  [letter, id, contentRevision, roleRevision, ...rest]: readonly string[],
): Option.Option<DecoderInput> => {
  const revisions = [contentRevision, roleRevision].filter((part) => part !== undefined);
  if (
    rest.length > 0 ||
    id === undefined ||
    !canonicalUuid.test(id) ||
    !revisions.every((revision) => canonicalRevision.test(revision))
  ) {
    return Option.none();
  }
  const definitionRef = refIn(product, PACKAGE_DEFINITION_TYPE, id);
  if (letter === targetLetters.VARIANT && revisions.length === 0) {
    return Option.some({ kind: VARIANT_TARGET, variantRef: refIn(product, VARIANT_TYPE, id) });
  }
  if (letter === targetLetters.PACKAGE_LEVEL && revisions.length === 1) {
    return Option.some({ contentRevision: Number(contentRevision), definitionRef, kind: PACKAGE_LEVEL });
  }
  return letter === targetLetters.PACKAGE_OPTION && revisions.length === 2
    ? Option.some({
        contentRevision: Number(contentRevision),
        definitionRef,
        kind: PACKAGE_OPTION,
        roleRevision: Number(roleRevision),
      })
    : Option.none();
};

const decodeCodeTarget = Schema.decodeUnknownOption(DiscoveryCodeTargetSchema, CATALOG_SEARCH_PARSE_OPTIONS);

/** The stored target of a code of `product`, accepted only in its one canonical spelling. */
const decodeTargetText = (
  text: string,
  product: CatalogSearchRefIdentity,
): Option.Option<{ readonly display: boolean; readonly target: DiscoveryCodeTarget }> => {
  const [grammar, letter, bit, ...identity] = text.split(SEPARATOR);
  const display = bit === undefined ? undefined : displayBits.get(bit);
  if (grammar !== TARGET_GRAMMAR || letter === undefined || display === undefined) {
    return Option.none();
  }
  return targetParts(product, [letter, ...identity]).pipe(
    Option.flatMap(decodeCodeTarget),
    Option.filter((target) => discoveryCodeTarget(display, target) === text),
    Option.map((target) => ({ display, target })),
  );
};

/** A Catalog revision spelled exactly as the projection wrote it. */
const revisionOf = (text: string | undefined): number | undefined => {
  const revision = Number(text);
  return String(revision) === text ? revision : undefined;
};

const memberOf = (product: CatalogSearchRefIdentity, locus: string | undefined) => {
  const [visibility, tenantId, moduleId, resourceType, resourceId, ...rest] = locus?.split(SEPARATOR) ?? [];
  return locus === undefined ||
    rest.length > 0 ||
    tenantId !== product.tenantId ||
    (visibility !== DISPLAY_MEMBER && visibility !== INTERNAL_MEMBER)
    ? undefined
    : { display: visibility === DISPLAY_MEMBER, key: locus, ref: { moduleId, resourceId, resourceType, tenantId } };
};

const sameRef = (left: CatalogSearchRefIdentity, right: CatalogSearchRefIdentity): boolean =>
  catalogSearchRefKey(left) === catalogSearchRefKey(right);

/** Whether owner, definition and level of a decoded text are the ones the projection writes for its field. */
const textFits = (text: DiscoveryTextOccurrence, product: CatalogSearchRefIdentity, level: string): boolean => {
  const { controlled, definitionRef, member, ownerRef } = text;
  const onProduct = member === undefined && level !== MEMBER_LEVEL;
  const onMember = member !== undefined && level === MEMBER_LEVEL;
  const plainOn = (resourceType: string) =>
    onProduct && definitionRef === undefined && controlled === undefined && ownerRef.resourceType === resourceType;
  return Match.value(text.field).pipe(
    Match.discriminators('kind')({
      ATTRIBUTE: ({ definitionRef: key }) =>
        definitionRef !== undefined &&
        sameRef(key, definitionRef) &&
        (sameRef(ownerRef, product) ? onProduct || onMember : onMember && sameRef(ownerRef, member.ref)),
      BRAND_NAME: () => plainOn(BRAND_TYPE),
      CATEGORY_TITLE: () => plainOn(CATEGORY_TYPE),
      PRODUCT_DESCRIPTION: () => plainOn(PRODUCT_TYPE) && sameRef(ownerRef, product),
      PRODUCT_TITLE: () => plainOn(PRODUCT_TYPE) && sameRef(ownerRef, product),
      VARIANT_AXIS_VALUE: () => definitionRef !== undefined && onMember && sameRef(ownerRef, member.ref),
    }),
    Match.orElse(() => false),
  );
};

/** The controlled value parts of a text fact: none for a plain text, all three for a label. */
const controlledOf = (
  product: CatalogSearchRefIdentity,
  [valueId, valueRevision, labelRevision]: readonly (string | undefined)[],
) =>
  valueId === undefined && valueRevision === undefined && labelRevision === undefined
    ? undefined
    : {
        labelRevision: revisionOf(labelRevision),
        valueRef: refIn(product, CONTROLLED_VALUE_TYPE, valueId),
        valueRevision: revisionOf(valueRevision),
      };

const textOccurrence = (
  product: CatalogSearchRefIdentity,
  occurrence: CoreSearchStructuredOccurrence,
  target: FieldTarget,
): Option.Option<DiscoveryTextOccurrence> => {
  const [kind, ownerType, ownerId, definitionId, ...value] = occurrence.fact.split(SEPARATOR);
  const definitionRef = definitionId === undefined ? undefined : refIn(product, DEFINITION_TYPE, definitionId);
  const controlled = controlledOf(product, value);
  const member = memberOf(product, occurrence.locus);
  const input: TextOccurrenceParts = {
    display: occurrence.grants.display,
    field: kind === ATTRIBUTE ? { definitionRef, kind } : { kind },
    kind: 'text',
    ownerRef: refIn(product, ownerType, ownerId),
    revision: revisionOf(occurrence.revision),
    role: target.role,
  };
  if (controlled !== undefined) {
    input.controlled = controlled;
  }
  if (definitionRef !== undefined) {
    input.definitionRef = definitionRef;
  }
  if (occurrence.locale !== undefined) {
    input.locale = occurrence.locale;
  }
  if (member !== undefined) {
    input.member = member;
  }
  return decodeText(input).pipe(
    Option.filter(
      (text) =>
        value.length <= 3 &&
        occurrence.grants.match &&
        (occurrence.locus === undefined) === (member === undefined) &&
        (kind === ATTRIBUTE || kind === VARIANT_AXIS_VALUE) === (definitionRef !== undefined) &&
        (text.controlled === undefined || text.locale !== undefined) &&
        (member === undefined || occurrence.members.from === occurrence.members.to) &&
        discoveryFieldRole(text.field) === text.role &&
        textFits(text, product, target.level),
    ),
  );
};

const codeTags: ReadonlyMap<string, typeof DiscoveryCodeTagSchema.Type> = new Map([
  ['gtin/current', CONFIRMED_GTIN],
  ['sku/current', CURRENT_SKU],
  ['sku/historical', HISTORICAL_SKU],
]);
const permittedTargets = {
  CONFIRMED_GTIN: [VARIANT_TARGET, PACKAGE_LEVEL],
  CURRENT_SKU: [VARIANT_TARGET, PACKAGE_OPTION],
  HISTORICAL_SKU: [VARIANT_TARGET, PACKAGE_OPTION],
} as const satisfies Record<DiscoveryCodeBinding['code'], readonly DiscoveryCodeBinding['target']['kind'][]>;
const reasonBits: ReadonlyMap<string, boolean> = new Map([
  [LOOKUP_ONLY, false],
  [REASON_ELIGIBLE, true],
]);

/**
 * Whether a decoded binding is one the projection writes: a target its code tag may have, in the
 * Product's Tenant, a Variant target that is the member it is recorded on and shown exactly when
 * the member's identity is, a package target shown only with the member's identity, and a
 * historical SKU only where its original target may be shown.
 */
const bindingHolds =
  (product: CatalogSearchRefIdentity) =>
  ({ code, member, target, targetDisplay }: DiscoveryCodeBinding): boolean =>
    permittedTargets[code].some((kind) => kind === target.kind) &&
    (code !== HISTORICAL_SKU || targetDisplay) &&
    (target.kind === VARIANT_TARGET
      ? sameRef(target.variantRef, member.ref) && targetDisplay === member.display
      : target.definitionRef.tenantId === product.tenantId && (!targetDisplay || member.display));

/**
 * The typed binding of a code of the discovery document of `product`, or none when the code is
 * not one this projection writes: kind and state name the code tag, the member key the recorded
 * Variant, and the target its one versioned grammar (`discoveryCodeTarget`). A reader binds both a
 * code match and a code occurrence with it.
 */
export const decodeDiscoveryCodeMatch = (
  match: Omit<CoreSearchStructuredCodeMatch, 'member'> & { readonly member?: string | undefined },
  product: CatalogSearchRefIdentity,
): Option.Option<DiscoveryCodeBinding> =>
  decodeTargetText(match.target, product).pipe(
    Option.flatMap(({ display, target }) =>
      decodeBinding({
        attributedRef: target.kind === VARIANT_TARGET ? target.variantRef : target.definitionRef,
        code: codeTags.get(`${match.kind}/${match.state}`),
        member: memberOf(product, match.member),
        target,
        targetDisplay: display,
      }),
    ),
    Option.filter(bindingHolds(product)),
  );

const codeOccurrence = (
  product: CatalogSearchRefIdentity,
  occurrence: CoreSearchStructuredOccurrence,
  { code }: CodeTarget,
): Option.Option<DiscoveryCodeOccurrence> => {
  const [tag, attributedType, attributedId, reasonBit, ...rest] = occurrence.fact.split(SEPARATOR);
  return decodeDiscoveryCodeMatch({ ...code, member: occurrence.locus }, product).pipe(
    Option.flatMap((binding) =>
      decodeCode({
        ...binding,
        display: occurrence.grants.display,
        kind: 'code',
        reasonEligible: reasonBit === undefined ? undefined : reasonBits.get(reasonBit),
        revision: revisionOf(occurrence.revision),
      }),
    ),
    Option.filter(
      ({ attributedRef, code: codeTag }) =>
        rest.length === 0 &&
        occurrence.grants.match &&
        occurrence.locale === undefined &&
        occurrence.members.from === occurrence.members.to &&
        codeTag === tag &&
        attributedRef.resourceType === attributedType &&
        attributedRef.resourceId === attributedId,
    ),
  );
};

/**
 * The typed Catalog source of an occurrence of the discovery document of `product`, or none when
 * the occurrence is not one this projection writes. Whether the source may be shown is its
 * `display`; a code is a match reason only when `reasonEligible`; for a member-level source the
 * Variant's identity may be shown only when the member's own `display` holds.
 */
export const decodeDiscoveryOccurrence = (
  occurrence: CoreSearchStructuredOccurrence,
  product: CatalogSearchRefIdentity,
): Option.Option<DiscoveryOccurrence> => {
  const { target } = occurrence;
  return target.kind === FIELD
    ? textOccurrence(product, occurrence, target)
    : codeOccurrence(product, occurrence, target);
};
