import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Match, Schema } from 'effect';

import {
  CommerceSearchGtinTargetSchema,
  CommerceSearchSkuTargetSchema,
  DiscoveryCatalogVariantRefSchema,
  commerceSearchCatalogTargetKey,
} from './target-hint.ts';
import type { CommerceSearchCodeTarget } from './target-hint.ts';

const skuCodeKind = 'sku';
const gtinCodeKind = 'gtin';
const memberLevel = 'member';
const textKind = 'text';
const currentCodeKind = 'current_code';
const historicalCodeKind = 'historical_code';
const appliedFilterKind = 'applied_filter';
const attributeFilter = 'attribute';
const variantAxisField = 'VARIANT_AXIS_VALUE';
const attributeField = 'ATTRIBUTE';
const productTitleField = 'PRODUCT_TITLE';
const exactTitleMechanism = 'exact_title';
const exactTitleIsProductTitle = 'An exact title match is a match of the Product title';

/** Fields whose matched text belongs to the Product itself. */
const productFields = [
  productTitleField,
  'PRODUCT_DESCRIPTION',
  'BRAND_NAME',
  'CATEGORY_TITLE',
  attributeField,
] as const;

/** The kind of public field that matched. An attribute definition is never disclosed in a reason. */
export const MatchReasonFieldKindSchema = Schema.Literals([...productFields, variantAxisField]);
export type MatchReasonFieldKind = typeof MatchReasonFieldKindSchema.Type;

const nonExactMechanisms = ['direct', 'prefix', 'morphology', 'synonym', 'typo'] as const;
export const MatchReasonMechanismSchema = Schema.Literals([exactTitleMechanism, ...nonExactMechanisms]);
export type MatchReasonMechanism = typeof MatchReasonMechanismSchema.Type;

/**
 * A text match of one Variant. It always names that Variant: an axis value exists only on a
 * Variant, and an attribute value a Variant overrides is that Variant's own. Two Variants matching
 * the same field by the same mechanism are two reasons.
 */
const MemberTextMatchReasonSchema = Schema.Struct({
  field: Schema.Literals([variantAxisField, attributeField]),
  kind: Schema.Literal(textKind),
  level: Schema.optionalKey(Schema.Never),
  mechanism: Schema.Literals(nonExactMechanisms),
  variantRef: DiscoveryCatalogVariantRefSchema,
});

const UndisclosedMemberTextMatchReasonSchema = Schema.Struct({
  field: Schema.Literals([variantAxisField, attributeField]),
  kind: Schema.Literal(textKind),
  level: Schema.Literal(memberLevel),
  mechanism: Schema.Literals(nonExactMechanisms),
  variantRef: Schema.optionalKey(Schema.Never),
});

/** A text match of the Product's own text. It names no Variant, so it never contradicts a hint. */
const ProductTextMatchReasonSchema = Schema.Struct({
  field: Schema.Literals(productFields),
  kind: Schema.Literal(textKind),
  level: Schema.optionalKey(Schema.Never),
  mechanism: MatchReasonMechanismSchema,
  variantRef: Schema.optionalKey(Schema.Never),
}).check(
  Schema.makeFilter(
    ({ field, mechanism }) =>
      mechanism !== exactTitleMechanism || field === productTitleField || exactTitleIsProductTitle,
  ),
);

/** A SKU names a Variant or a selectable Package Option, never packaging alone. */
const CurrentSkuMatchReasonSchema = Schema.Struct({
  codeKind: Schema.Literal(skuCodeKind),
  kind: Schema.Literal(currentCodeKind),
  target: CommerceSearchSkuTargetSchema,
});

/** A GTIN names a Variant or packaging, never a selectable Package Option. */
const CurrentGtinMatchReasonSchema = Schema.Struct({
  codeKind: Schema.Literal(gtinCodeKind),
  kind: Schema.Literal(currentCodeKind),
  target: CommerceSearchGtinTargetSchema,
});

const UndisclosedCurrentCodeMatchReasonSchema = Schema.Struct({
  codeKind: Schema.Literals([skuCodeKind, gtinCodeKind]),
  kind: Schema.Literal(currentCodeKind),
  target: Schema.optionalKey(Schema.Never),
});

/** A historical SKU keeps the target it was assigned to; it never names a successor. */
const HistoricalCodeMatchReasonSchema = Schema.Struct({
  codeKind: Schema.Literal(skuCodeKind),
  kind: Schema.Literal(historicalCodeKind),
  originalTarget: CommerceSearchSkuTargetSchema,
});

/**
 * An applied attribute filter that one Variant satisfies with its own value. It names that Variant,
 * one reason per Variant, so a code match of another Variant is never preselected against it.
 */
const VariantFilterMatchReasonSchema = Schema.Struct({
  filter: Schema.Literal(attributeFilter),
  kind: Schema.Literal(appliedFilterKind),
  level: Schema.optionalKey(Schema.Never),
  variantRef: DiscoveryCatalogVariantRefSchema,
});

const UndisclosedMemberFilterMatchReasonSchema = Schema.Struct({
  filter: Schema.Literal(attributeFilter),
  kind: Schema.Literal(appliedFilterKind),
  level: Schema.Literal(memberLevel),
  variantRef: Schema.optionalKey(Schema.Never),
});

/**
 * The Product itself satisfies an applied category or filter, so every one of its Variants is
 * compatible with it. It states the kind of filter only, never the value, and never implies a text
 * or code match.
 */
const ProductFilterMatchReasonSchema = Schema.Struct({
  filter: Schema.Literals(['category', 'brand', attributeFilter]),
  kind: Schema.Literal(appliedFilterKind),
  level: Schema.optionalKey(Schema.Never),
  variantRef: Schema.optionalKey(Schema.Never),
});

/** Member witness keys are exclusive so decoding cannot reinterpret a witness as another reason. */
export const MatchReasonSchema = Schema.Union([
  MemberTextMatchReasonSchema,
  UndisclosedMemberTextMatchReasonSchema,
  ProductTextMatchReasonSchema,
  CurrentSkuMatchReasonSchema,
  CurrentGtinMatchReasonSchema,
  UndisclosedCurrentCodeMatchReasonSchema,
  HistoricalCodeMatchReasonSchema,
  VariantFilterMatchReasonSchema,
  UndisclosedMemberFilterMatchReasonSchema,
  ProductFilterMatchReasonSchema,
]).annotate({ parseOptions: { onExcessProperty: 'error' } });
export type MatchReason = typeof MatchReasonSchema.Type;

/** The Variants named by member-level reasons of the hit: Variant text matches and filter witnesses. */
export const memberMatchVariantRefs = (reasons: readonly MatchReason[]): readonly VariantRef[] =>
  reasons.flatMap((reason) => ('variantRef' in reason && reason.variantRef !== undefined ? [reason.variantRef] : []));

const memberKey = (reason: MatchReason): string =>
  ('level' in reason ? reason.level : undefined) ??
  memberMatchVariantRefs([reason]).map(representationResourceKey).join('');

export const matchReasonKey = (reason: MatchReason): string =>
  Match.value(reason).pipe(
    Match.discriminatorsExhaustive('kind')({
      applied_filter: (applied) => `${applied.kind}:${applied.filter}:${memberKey(applied)}`,
      current_code: ({ codeKind, kind, target }) =>
        `${kind}:${codeKind}:${target === undefined ? '' : commerceSearchCatalogTargetKey(target)}`,
      historical_code: ({ codeKind, kind, originalTarget }) =>
        `${kind}:${codeKind}:${commerceSearchCatalogTargetKey(originalTarget)}`,
      text: (text) => `${text.kind}:${text.field}:${text.mechanism}:${memberKey(text)}`,
    }),
  );

/** Every hit states why it matched; the same reason is stated once. */
export const MatchReasonsSchema = Schema.Array(MatchReasonSchema).check(
  Schema.isMinLength(1),
  Schema.makeFilter((reasons) => {
    const keys = reasons.map(matchReasonKey);
    return new Set(keys).size === keys.length || 'A match reason may appear only once';
  }),
);
export type MatchReasons = typeof MatchReasonsSchema.Type;

export const currentCodeTargets = (reasons: readonly MatchReason[]): readonly CommerceSearchCodeTarget[] =>
  reasons.flatMap((reason) => (reason.kind === currentCodeKind && reason.target !== undefined ? [reason.target] : []));

export const historicalCodeTargets = (reasons: readonly MatchReason[]): readonly CommerceSearchCodeTarget[] =>
  reasons.flatMap((reason) => (reason.kind === historicalCodeKind ? [reason.originalTarget] : []));

export const hasUndisclosedMatchWitness = (reasons: readonly MatchReason[]): boolean =>
  reasons.some(
    (reason) =>
      ('level' in reason && reason.level === memberLevel) ||
      (reason.kind === currentCodeKind && reason.target === undefined),
  );
