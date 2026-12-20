import {
  SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES,
  SourceProductVisibilityScopeSchema,
  sourceProductVisibilityScopeKey,
} from '@app/assortment-contracts/set-source-product-visibility';
import { Schema } from 'effect';

/** The code the ERP names one of its e-shops by. */
export const SymmyEshopCodeSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80));

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/**
 * The e-shops the ERP offers a Product in. Among the e-shops the route configures, the Product is offered in exactly
 * the listed ones; an empty list offers it in none of them.
 */
export const SymmyProductVisibleInSchema = Schema.Array(SymmyEshopCodeSchema).check(
  Schema.isMaxLength(SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES),
  Schema.makeFilter((codes) => distinct(codes) || 'Each e-shop is listed once'),
);

const { offered: _offered, ...scopeFields } = SourceProductVisibilityScopeSchema.fields;

/**
 * What the route configures the e-shop codes of the ERP to stand for: a commercial scope of the route's own company,
 * which sells in every one of them. Two codes never name one scope.
 */
export const SymmyEshopScopesSchema = Schema.Array(Schema.Struct({ code: SymmyEshopCodeSchema, ...scopeFields })).check(
  Schema.isMaxLength(SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES),
  Schema.makeFilter(
    (scopes) =>
      (distinct(scopes.map(({ code }) => code)) && distinct(scopes.map(sourceProductVisibilityScopeKey))) ||
      'Each e-shop code and each commercial scope is configured once',
  ),
);
export type SymmyEshopScopes = typeof SymmyEshopScopesSchema.Type;

const dependencyKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));

/**
 * The visibility of one Product in every configured e-shop. The Product comes from the receipt of the named root
 * effect. Assortment changes only what differs, so an unchanged list writes nothing.
 */
export const SymmyProductVisibilityIntentSchema = Schema.TaggedStruct('AssortmentProductVisibility', {
  parent: Schema.Struct({
    effectKey: dependencyKey.pipe(Schema.brand('SymmyExecutionEffectKey')),
    itemKey: dependencyKey.pipe(Schema.brand('SymmyExecutionItemKey')),
  }),
  scopes: Schema.NonEmptyArray(SourceProductVisibilityScopeSchema).check(
    Schema.isMaxLength(SOURCE_PRODUCT_VISIBILITY_MAX_SCOPES),
  ),
  sourceRef: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});
