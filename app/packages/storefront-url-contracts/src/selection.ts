import { CatalogResourceRefSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { Schema } from 'effect';

/**
 * A Variant the URL names as part of what it addresses. When it cannot be honoured the request does not succeed; no
 * other Variant and no bare Product stands in for it.
 */
export const DeepLinkSelectionSchema = Schema.Struct({
  kind: Schema.Literal('EXACT_VARIANT'),
  variantRef: VariantRefSchema,
});
export type DeepLinkSelection = typeof DeepLinkSelectionSchema.Type;

/** A preselection a visitor may arrive with. It never changes the target, the canonical URL or the response status. */
export const NavigationHintSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('VARIANT'), variantRef: VariantRefSchema }),
  Schema.Struct({
    kind: Schema.Literal('PACKAGE_OPTION'),
    /** Catalog publishes no Package Option reference of its own, so its general reference is taken. */
    packageOptionRef: CatalogResourceRefSchema,
    variantRef: VariantRefSchema,
  }),
]);
export type NavigationHint = typeof NavigationHintSchema.Type;

export const NavigationHintResultSchema = Schema.Literals(['APPLIED', 'NOT_APPLIED']);
export type NavigationHintResult = typeof NavigationHintResultSchema.Type;
