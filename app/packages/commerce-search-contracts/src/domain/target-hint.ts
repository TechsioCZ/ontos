import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Match, Schema } from 'effect';

const variantKind = 'variant';
const packageOptionKind = 'package_option';
const packageLevelKind = 'package_level';
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const canonicalCatalogRefCheck = Schema.makeFilter(
  ({ resourceId, tenantId }: { readonly resourceId: string; readonly tenantId: string }) =>
    (lowercaseUuid.test(resourceId) && lowercaseUuid.test(tenantId)) || 'Catalog references require lowercase UUIDs',
);

export const DiscoveryCatalogProductRefSchema = ProductRefSchema.check(canonicalCatalogRefCheck);
export const DiscoveryCatalogVariantRefSchema = VariantRefSchema.check(canonicalCatalogRefCheck);

/**
 * Catalog's Package Definition identity as published on the wire. The selectable Option is a role
 * on this same Resource, so there is no separate Option identity.
 */
export const CommerceSearchPackageDefinitionRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.catalog'),
  resourceId: checkedUuid.pipe(Schema.brand('CatalogPackageDefinitionResourceId'), Schema.decodeTo(checkedUuid)),
  resourceType: Schema.Literal('commerce.catalog.package-definition'),
  tenantId: VariantRefSchema.fields.tenantId,
}).check(canonicalCatalogRefCheck);
export type CommerceSearchPackageDefinitionRef = typeof CommerceSearchPackageDefinitionRefSchema.Type;

/** The Product itself: what an ordinary title or description match hands off. */
const ProductTargetSchema = Schema.Struct({
  kind: Schema.Literal('product'),
  productRef: DiscoveryCatalogProductRefSchema,
});

const VariantTargetSchema = Schema.Struct({
  kind: Schema.Literal(variantKind),
  variantRef: DiscoveryCatalogVariantRefSchema,
});

const PackageOptionTargetSchema = Schema.Struct({
  kind: Schema.Literal(packageOptionKind),
  packageDefinitionRef: CommerceSearchPackageDefinitionRefSchema,
  variantRef: DiscoveryCatalogVariantRefSchema,
}).check(
  Schema.makeFilter(
    ({ packageDefinitionRef, variantRef }) =>
      packageDefinitionRef.tenantId === variantRef.tenantId || 'Package Option and Variant must belong to one Tenant',
  ),
);

/** A packaging-level code names the packaging only; it never establishes a selectable Option. */
const PackageLevelTargetSchema = Schema.Struct({
  kind: Schema.Literal(packageLevelKind),
  packageDefinitionRef: CommerceSearchPackageDefinitionRefSchema,
});

/** A SKU names a Variant or a selectable Package Option, never packaging alone. */
export const CommerceSearchSkuTargetSchema = Schema.Union([VariantTargetSchema, PackageOptionTargetSchema]);
export type CommerceSearchSkuTarget = typeof CommerceSearchSkuTargetSchema.Type;

/** A GTIN names a Variant or packaging, never a selectable Package Option. */
export const CommerceSearchGtinTargetSchema = Schema.Union([VariantTargetSchema, PackageLevelTargetSchema]);
export type CommerceSearchGtinTarget = typeof CommerceSearchGtinTargetSchema.Type;

/** The target Catalog attributed a code to. It is evidence, not a Selection or a purchase grant. */
export type CommerceSearchCodeTarget = CommerceSearchGtinTarget | CommerceSearchSkuTarget;

/** Every Catalog target a result can hand off: the Product, or what a code was attributed to. */
export const CommerceSearchCatalogTargetSchema = Schema.Union([
  ProductTargetSchema,
  VariantTargetSchema,
  PackageOptionTargetSchema,
  PackageLevelTargetSchema,
]);
export type CommerceSearchCatalogTarget = typeof CommerceSearchCatalogTargetSchema.Type;

/** One unambiguous Current Variant or selectable Package Option; never a packaging-level target. */
export const TargetHintSchema = Schema.Union([VariantTargetSchema, PackageOptionTargetSchema]);
export type TargetHint = typeof TargetHintSchema.Type;

/** Stable equality is structural owner identity, never a title, a code or a route. */
export const commerceSearchCatalogTargetKey = (target: CommerceSearchCatalogTarget): string =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      package_level: ({ kind, packageDefinitionRef }) => `${kind}:${representationResourceKey(packageDefinitionRef)}`,
      package_option: ({ kind, packageDefinitionRef, variantRef }) =>
        `${kind}:${representationResourceKey(packageDefinitionRef)}:${representationResourceKey(variantRef)}`,
      product: ({ kind, productRef }) => `${kind}:${representationResourceKey(productRef)}`,
      variant: ({ kind, variantRef }) => `${kind}:${representationResourceKey(variantRef)}`,
    }),
  );

export const commerceSearchCatalogTargetTenantIds = (target: CommerceSearchCatalogTarget): readonly string[] =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      package_level: ({ packageDefinitionRef }) => [packageDefinitionRef.tenantId],
      package_option: ({ packageDefinitionRef, variantRef }) => [packageDefinitionRef.tenantId, variantRef.tenantId],
      product: ({ productRef }) => [productRef.tenantId],
      variant: ({ variantRef }) => [variantRef.tenantId],
    }),
  );

/**
 * A hint exists only when every exact code match of the hit names the same Current target, that
 * target can be selected, and every member-level match (a Variant text match or a Variant that
 * satisfies an applied filter) is of that same Variant. A historical target alone, two different
 * targets, a packaging-level target, or a member match on another Variant give no hint: the Product
 * is opened without an automatic choice.
 */
export const unambiguousTargetHint = (input: {
  readonly currentTargets: readonly CommerceSearchCodeTarget[];
  readonly historicalTargets: readonly CommerceSearchCodeTarget[];
  readonly memberVariantRefs: readonly VariantRef[];
}): TargetHint | undefined => {
  const [first] = input.currentTargets;
  if (first === undefined || first.kind === packageLevelKind) {
    return undefined;
  }
  const key = commerceSearchCatalogTargetKey(first);
  const variantKey = representationResourceKey(first.variantRef);
  return [...input.currentTargets, ...input.historicalTargets].every(
    (target) => commerceSearchCatalogTargetKey(target) === key,
  ) && input.memberVariantRefs.every((variantRef) => representationResourceKey(variantRef) === variantKey)
    ? first
    : undefined;
};
