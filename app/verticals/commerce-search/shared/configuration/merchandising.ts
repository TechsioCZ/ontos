import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { Schema } from 'effect';

import { FacetBrandRefSchema } from '@app/commerce-search-contracts/domain/facets';
import { canonicalCatalogRefCheck } from '@app/commerce-search-contracts/domain/target-hint';
import { ConfigurationTargetSchema, SearchLanguageTagSchema, optionsLayerKey } from './policy.ts';

export const MAX_MERCHANDISING_PINS = 20;
const representable = Schema.makeFilter((text: string) => !text.includes('\u0000') && text.isWellFormed());
const text = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(200), representable);
/** Exact whole-query condition: Unicode compatibility/case/diacritics/space folding, no fuzzy expansion. */
export const normalizeMerchandisingConditionText = (value: string): string =>
  value.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLocaleLowerCase('und').trim().replaceAll(/\s+/gu, ' ');
const conditionText = text.check(Schema.makeFilter((value) => normalizeMerchandisingConditionText(value).length > 0));
const epochMillis = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
const ProductSelectorSchema = Schema.Struct({ kind: Schema.Literal('PRODUCT'), ref: CatalogSearchProductRefSchema });
const TermSelectorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('BRAND'), ref: FacetBrandRefSchema }),
  Schema.Struct({ kind: Schema.Literal('CATEGORY'), ref: ProductCategoryRefSchema.check(canonicalCatalogRefCheck) }),
]);
export type MerchandisingTermSelector = typeof TermSelectorSchema.Type;
const SelectorSchema = Schema.Union([ProductSelectorSchema, TermSelectorSchema]);
export const MerchandisingRuleIdSchema = text.pipe(Schema.brand('MerchandisingRuleId'));
const fields = {
  condition: Schema.optionalKey(
    Schema.Struct({ languageTag: SearchLanguageTagSchema, manuallyAuthoredText: conditionText }),
  ),
  endsAt: Schema.optionalKey(epochMillis),
  id: MerchandisingRuleIdSchema,
  priority: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
  revision: text,
  startsAt: Schema.optionalKey(epochMillis),
};

/** Pin positions are one-based in configuration and become Core orders 0..19. */
export const MerchandisingRuleSchema = Schema.Union([
  Schema.Struct({
    ...fields,
    kind: Schema.Literal('PIN'),
    position: Schema.Int.check(Schema.isBetween({ maximum: MAX_MERCHANDISING_PINS, minimum: 1 })),
    selector: ProductSelectorSchema,
  }),
  Schema.Struct({
    ...fields,
    amount: Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 1 })),
    kind: Schema.Literals(['BOOST', 'BURY']),
    selector: SelectorSchema,
  }),
]).check(Schema.makeFilter(({ endsAt, startsAt }) => endsAt === undefined || endsAt > (startsAt ?? 0)));
export type MerchandisingRule = typeof MerchandisingRuleSchema.Type;
export const MerchandisingRulesSchema = Schema.Array(MerchandisingRuleSchema).check(
  Schema.isMaxLength(200),
  Schema.makeFilter((rules) => new Set(rules.map(({ id }) => id)).size === rules.length),
);

const [tenantTarget, storefrontTarget] = ConfigurationTargetSchema.members;
const MerchandisingLayerSchema = Schema.Union([
  tenantTarget.mapFields((ruleFields) => ({ ...ruleFields, rules: MerchandisingRulesSchema })),
  storefrontTarget.mapFields((ruleFields) => ({ ...ruleFields, rules: MerchandisingRulesSchema })),
]);
/** The MERCHANDISING section of a configuration revision: at most one layer per target address. */
export const MerchandisingSectionSchema = Schema.Struct({
  layers: Schema.Array(MerchandisingLayerSchema).check(
    Schema.makeFilter((layers) => new Set(layers.map(optionsLayerKey)).size === layers.length),
  ),
  schemaVersion: Schema.Literal(1),
});
