import { Schema } from 'effect';
import { AssortmentOwnerResourceRefSchema, NonEmptyTextSchema } from './references.ts';
import { RuleRevisionRefSchema } from './resources/rule-revision.ts';

const RevisionTokenSchema = NonEmptyTextSchema.check(Schema.isMaxLength(200));

/** Assortment Rule Revision references use the generated owner-local ResourceRef. */
export const AssortmentRuleRevisionReferenceSchema = Schema.Struct({
  ownerModuleId: Schema.Literal('commerce.assortment'),
  revision: RevisionTokenSchema,
  sourceRef: RuleRevisionRefSchema,
});

/**
 * Catalog's module contract identity is intentionally unresolved here. These
 * branded wrappers preserve an exact owner-qualified ResourceRef without
 * inventing a Catalog deployment/module or private resource type.
 */
const catalogRefOf = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  AssortmentOwnerResourceRefSchema.pipe(Schema.brand<Brand>(brand));

export const CatalogProductRefSchema = catalogRefOf('AssortmentCatalogProductRef');
export type CatalogProductRef = typeof CatalogProductRefSchema.Type;
export const CatalogVariantRefSchema = catalogRefOf('AssortmentCatalogVariantRef');
export const CatalogCategoryRefSchema = catalogRefOf('AssortmentCatalogCategoryRef');
export const CatalogPackageOptionRefSchema = catalogRefOf('AssortmentCatalogPackageOptionRef');

export const AssortmentCatalogSelectorSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('ALL') }),
  Schema.Struct({ categoryRef: CatalogCategoryRefSchema, kind: Schema.Literal('CATEGORY') }),
  Schema.Struct({ kind: Schema.Literal('PRODUCT'), productRef: CatalogProductRefSchema }),
  Schema.Struct({ kind: Schema.Literal('VARIANT'), variantRef: CatalogVariantRefSchema }),
  Schema.Struct({ kind: Schema.Literal('PACKAGE_OPTION'), packageOptionRef: CatalogPackageOptionRefSchema }),
]);
export type AssortmentCatalogSelector = typeof AssortmentCatalogSelectorSchema.Type;
export const AssortmentDecisionPurposeSchema = Schema.Literals(['VISIBILITY', 'PURCHASE']);
export type AssortmentDecisionPurpose = typeof AssortmentDecisionPurposeSchema.Type;
/** The shared commercial applicability value used by Bindings and Boundaries. */
export const AssortmentCommercialScopeSchema = Schema.Struct({
  channelRef: AssortmentOwnerResourceRefSchema,
  commerceMarketRef: Schema.optionalKey(AssortmentOwnerResourceRefSchema),
  sellingLegalEntityRef: AssortmentOwnerResourceRefSchema,
  storefrontRef: Schema.optionalKey(AssortmentOwnerResourceRefSchema),
});
export type AssortmentCommercialScope = typeof AssortmentCommercialScopeSchema.Type;

const RetailCustomerProfileRefSchema = AssortmentOwnerResourceRefSchema.check(
  Schema.makeFilter((reference) =>
    reference.moduleId === 'commerce.customer-context' &&
    reference.resourceType === 'commerce.customer-context.retail-customer-profile'
      ? undefined
      : 'reference must identify a Commerce Retail Customer Profile',
  ),
);
const CounterpartyRefSchema = AssortmentOwnerResourceRefSchema.check(
  Schema.makeFilter((reference) =>
    reference.moduleId === 'party.registry' && reference.resourceType === 'party.registry.counterparty'
      ? undefined
      : 'reference must identify a Party Registry Counterparty',
  ),
);

export const AssortmentRetailSubjectSchema = Schema.Struct({
  kind: Schema.Literal('RETAIL_CUSTOMER_PROFILE'),
  profileRef: RetailCustomerProfileRefSchema,
});
export const AssortmentPurchasingSubjectSchema = Schema.Union([
  AssortmentRetailSubjectSchema,
  Schema.Struct({ counterpartyRef: CounterpartyRefSchema, kind: Schema.Literal('COUNTERPARTY') }),
]);
export type AssortmentPurchasingSubject = typeof AssortmentPurchasingSubjectSchema.Type;

export const AssortmentBindingAudienceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('SHARED') }),
  Schema.Struct({
    groupRef: AssortmentOwnerResourceRefSchema.check(
      Schema.makeFilter((ref) =>
        ref.moduleId === 'commerce.customer-context' && ref.resourceType === 'commerce.customer-context.customer-group'
          ? undefined
          : 'Binding Customer Group references must identify Commerce Customer Context groups',
      ),
    ),
    kind: Schema.Literal('COMMERCE_CUSTOMER_GROUP'),
  }),
  Schema.Struct({ kind: Schema.Literal('SUBJECT'), subject: AssortmentPurchasingSubjectSchema }),
]);
export type AssortmentBindingAudience = typeof AssortmentBindingAudienceSchema.Type;

export const AssortmentAdmissionSetInputSchema = Schema.Struct({
  entries: Schema.Array(AssortmentCatalogSelectorSchema),
});

/**
 * Outbox payloads describe a committed configuration change that may require a
 * discovery projection refresh. They never carry an Assortment outcome,
 * currentness proof, completeness proof, or a claim that an event was seen.
 */
export const AssortmentProjectionInvalidationKindSchema = Schema.Literal(
  'ASSORTMENT_DISCOVERY_PROJECTION_INVALIDATION',
);
