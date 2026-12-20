import { BindInitialVariantSourcePayloadSchema } from '@app/catalog/api/bind-initial-variant-source-action';
import { AddProductCategoryAssignmentPayloadSchema } from '@app/catalog/api/add-product-category-assignment-action';
import { ConfirmGtinPayloadSchema } from '@app/catalog/api/confirm-gtin-action';
import { CorrectProductPayloadSchema } from '@app/catalog/api/correct-product-action';
import { CreateProductUnitPayloadSchema } from '@app/catalog/api/create-product-unit-action';
import { ReactivateProductPayloadSchema } from '@app/catalog/api/reactivate-product-action';
import { ReactivateVariantPayloadSchema } from '@app/catalog/api/reactivate-variant-action';
import { RetireProductPayloadSchema } from '@app/catalog/api/retire-product-action';
import { RetireVariantPayloadSchema } from '@app/catalog/api/retire-variant-action';
import { RemoveVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/remove-variant-localized-facts-action';
import { SetProductCategoryAssignmentsPayloadSchema } from '@app/catalog/api/set-product-category-assignments-action';
import { RetireGtinPayloadSchema } from '@app/catalog/api/retire-gtin-action';
import { SetProductSupplementaryFactsPayloadSchema } from '@app/catalog/api/set-product-supplementary-facts-action';
import { CreateProductPayloadSchema } from '@app/catalog/api/create-product-action';
import { CreateVariantPayloadSchema } from '@app/catalog/api/create-variant-action';
import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { UpdateProductPayloadSchema } from '@app/catalog/api/update-product-action';
import { GovernVariantAxesPayloadSchema } from '@app/catalog/api/govern-variant-axes-action';
import { ConfirmVariantCombinationPayloadSchema } from '@app/catalog/api/confirm-variant-combination-action';
import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '@app/catalog/api/set-product-unit-target-divisibility-action';
import { DecideProductTypeUnnecessaryPayloadSchema } from '@app/catalog/api/decide-product-type-unnecessary-action';
import {
  ProductActionInvocationIdSchema,
  ProductEvidenceReferenceSchema,
  ProductNameSchema,
  ProductRevisionSchema,
} from '@app/catalog/domain/product';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/source-provisioning';
import { ImportSourceAssertionPayloadSchema } from '@app/inventory/source-import';
import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import { PriceGroupOperationReceiptSchema } from '@app/price-group-catalog/apis/price-group-result-lookup';
import { CreatePriceGroupDefinitionRevisionPayloadSchema } from '@app/price-group-catalog/actions/create-price-group-definition-revision';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { RevisePricePayloadSchema } from '@app/pricing/actions/revise-price';
import { Schema } from 'effect';

import { SymmyInventorySourceSchema } from './symmy-stock-batch.ts';
import { SymmyPriceGroupRefSchema } from './symmy-price-batch.ts';
import { SymmyGtinCandidateJsonSchema } from './symmy-gtin-candidate.ts';

const dependencyKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));
const productEffectReference = Schema.Struct({
  effectKey: dependencyKey.pipe(Schema.brand('SymmyExecutionEffectKey')),
  itemKey: dependencyKey.pipe(Schema.brand('SymmyExecutionItemKey')),
});
const newRealization = CreateVariantPayloadSchema.fields.classification.members[0].fields;
const successorRealization = CreateVariantPayloadSchema.fields.classification.members[1].fields;
const deferredVariantClassification = Schema.Union([
  Schema.Struct({
    affectsOpenSelection: newRealization.affectsOpenSelection,
    evidenceRefs: newRealization.evidenceRefs,
    kind: newRealization.kind,
    newVariantRef: newRealization.newVariantRef,
    reason: newRealization.reason,
  }),
  Schema.Struct({
    affectsOpenSelection: successorRealization.affectsOpenSelection,
    evidenceRefs: successorRealization.evidenceRefs,
    kind: successorRealization.kind,
    newVariantRef: successorRealization.newVariantRef,
    previousVariantRef: successorRealization.previousVariantRef,
    reason: successorRealization.reason,
  }),
]);
/** Only the parent Product reference is deferred; all remaining owner facts stay explicit. */
const variantFromProductEffectPayload = Schema.Struct({
  classification: deferredVariantClassification,
  evidenceRefs: CreateVariantPayloadSchema.fields.evidenceRefs,
  expectedProductRevision: CreateVariantPayloadSchema.fields.expectedProductRevision,
  reason: CreateVariantPayloadSchema.fields.reason,
  sourceCorrelation: CreateVariantPayloadSchema.fields.sourceCorrelation,
  variantRef: CreateVariantPayloadSchema.fields.variantRef,
});

/**
 * A Price Group create whose catalog fence is not known when the request is admitted. The fence is the tenant
 * ledger head at the moment the create runs, so the adapter reads it right before the owner call and records the
 * resolved `PriceGroupCreate`. Every other field is explicit.
 */
const { expectedCatalogRevision: _resolvedAtExecution, ...priceGroupAtHeadFields } =
  CreatePriceGroupPayloadSchema.fields;

const definePriceFromGroupEffectPayload = Schema.Struct({
  ...DefinePricePayloadSchema.fields,
  identityKey: Schema.Struct({
    ...DefinePricePayloadSchema.fields.identityKey.fields,
    priceGroupSelector: Schema.Struct({ kind: Schema.Literal('PRICE_GROUP') }),
  }),
});

const updatedProduct = UpdateProductPayloadSchema.fields;
const productFacts = SetProductLocalizedFactsPayloadSchema.fields;
const supplementaryFacts = SetProductSupplementaryFactsPayloadSchema.fields;
const retiredGtin = RetireGtinPayloadSchema.fields;
const localizedFacts = SetVariantLocalizedFactsPayloadSchema.fields;
const pricedIdentity = DefinePricePayloadSchema.fields.identityKey.fields;
/**
 * A command on a Product, or on one of its Variants, that the same job creates. The Product and the Variant
 * references are the facts that do not exist when the plan is built (and are not the planned ones when the create
 * is a semantic replay of an existing source record), so each request names every other owner fact and the receipts
 * of the create effects supply the references. The adapter resolves them once, before any native write, into the
 * plain intent.
 */
const productDependentRequest = Schema.Union([
  Schema.TaggedStruct('AddProductCategoryAssignment', {
    payload: Schema.Struct({
      categoryRef: AddProductCategoryAssignmentPayloadSchema.fields.categoryRef,
      reason: AddProductCategoryAssignmentPayloadSchema.fields.reason,
    }),
  }),
  Schema.TaggedStruct('UpdateProduct', {
    payload: Schema.Struct({
      expectedRevision: updatedProduct.expectedRevision,
      reason: updatedProduct.reason,
      targetLifecycle: updatedProduct.targetLifecycle,
    }),
  }),
  Schema.TaggedStruct('ConfirmVariantGtin', {
    payload: Schema.Struct({
      attributionEvidenceRef: ConfirmGtinPayloadSchema.fields.attributionEvidenceRef,
      candidateJson: SymmyGtinCandidateJsonSchema,
      effectiveAt: ConfirmGtinPayloadSchema.fields.effectiveAt,
      /** The revision of the retired assignment a code is confirmed again from; absent for a new code. */
      expectedRevision: Schema.optionalKey(ConfirmGtinPayloadSchema.fields.expectedRevision),
      reason: ConfirmGtinPayloadSchema.fields.reason,
    }),
  }),
  Schema.TaggedStruct('SetVariantLocalizedFacts', {
    payload: Schema.Struct({
      evidenceRefs: localizedFacts.evidenceRefs,
      expectedRevision: localizedFacts.expectedRevision,
      facts: localizedFacts.facts,
      locale: localizedFacts.locale,
      reason: localizedFacts.reason,
    }).check(
      Schema.makeFilter(({ evidenceRefs }) => evidenceRefs.length > 0 || 'Localized source facts require evidence'),
    ),
  }),
  Schema.TaggedStruct('ProvisionSourceStockItem', {
    itemKey: ProvisionSourceStockItemPayloadSchema.fields.itemKey,
    source: SymmyInventorySourceSchema,
  }),
  Schema.TaggedStruct('CatalogReadiness', {
    description: Schema.optionalKey(productFacts.facts.fields.description),
    divisible: SetProductUnitTargetDivisibilityPayloadSchema.fields.divisible,
    evidenceRefs: Schema.NonEmptyArray(ProductEvidenceReferenceSchema),
    kind: Schema.Literal('AXIS_FREE_UNTYPED'),
    locale: SetProductLocalizedFactsPayloadSchema.fields.locale,
    name: ProductNameSchema,
    shortDescription: Schema.optionalKey(productFacts.facts.fields.shortDescription),
    step: Schema.Literals(['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT', 'UNTYPED']),
    unitRef: SetProductUnitTargetDivisibilityPayloadSchema.fields.target.fields.unit,
  }),
  Schema.TaggedStruct('SetProductLocalizedFacts', {
    payload: Schema.Struct({
      evidenceRefs: productFacts.evidenceRefs,
      expectedRevision: productFacts.expectedRevision,
      facts: productFacts.facts,
      locale: productFacts.locale,
      reason: productFacts.reason,
    }),
  }),
  Schema.TaggedStruct('SetProductSupplementaryFacts', {
    payload: Schema.Struct({
      evidenceRefs: supplementaryFacts.evidenceRefs,
      expectedRevision: supplementaryFacts.expectedRevision,
      internalDescription: supplementaryFacts.internalDescription,
      reason: supplementaryFacts.reason,
      taxCategory: supplementaryFacts.taxCategory,
      volumeUnit: supplementaryFacts.volumeUnit,
      warrantyMonths: supplementaryFacts.warrantyMonths,
    }),
  }),
  /** The whole set of the Product's direct Categories: one command however many it adds and takes away. */
  Schema.TaggedStruct('SetProductCategories', {
    payload: Schema.Struct({
      categoryRefs: SetProductCategoryAssignmentsPayloadSchema.fields.categoryRefs,
      reason: SetProductCategoryAssignmentsPayloadSchema.fields.reason,
    }),
  }),
  Schema.TaggedStruct('RetireVariantGtin', {
    payload: Schema.Struct({
      attributionEvidenceRef: retiredGtin.attributionEvidenceRef,
      code: retiredGtin.code,
      effectiveAt: retiredGtin.effectiveAt,
      expectedRevision: retiredGtin.expectedRevision,
      previousTarget: retiredGtin.previousTarget,
      reason: retiredGtin.reason,
      supersededEvidenceRef: retiredGtin.supersededEvidenceRef,
    }),
  }),
  /** The Unit of a Variant; the revisions its write fences on are read when the effect runs. */
  Schema.TaggedStruct('SetVariantUnit', {
    divisible: SetProductUnitTargetDivisibilityPayloadSchema.fields.divisible,
    evidenceRefs: Schema.NonEmptyArray(ProductEvidenceReferenceSchema),
    unitRef: SetProductUnitTargetDivisibilityPayloadSchema.fields.target.fields.unit,
  }),
  /** A readiness step of a Product Catalog already holds, fenced on the revisions read when the effect runs. */
  Schema.TaggedStruct('HeldCatalogReadiness', {
    evidenceRefs: Schema.NonEmptyArray(ProductEvidenceReferenceSchema),
    step: Schema.Literals(['AXES', 'CONFIRM', 'ACTIVATE', 'RETIRE', 'UNTYPED']),
  }),
  Schema.TaggedStruct('DefinePrice', {
    payload: Schema.Struct({
      ...DefinePricePayloadSchema.fields,
      identityKey: Schema.Struct({
        commercialScope: pricedIdentity.commercialScope,
        currencyCode: pricedIdentity.currencyCode,
        priceGroupSelector: pricedIdentity.priceGroupSelector,
        unitBasis: pricedIdentity.unitBasis,
      }),
    }),
  }),
]);

export const SymmyCatalogPricingInventoryReceiptSchema = Schema.Union([
  Schema.TaggedStruct('ProductCreated', {
    actionInvocationId: ProductActionInvocationIdSchema,
    initialVariantRef: VariantRefSchema,
    productRef: ProductRefSchema,
    productRevision: Schema.optionalKey(ProductRevisionSchema),
    variantRevision: Schema.optionalKey(ProductRevisionSchema),
  }).check(
    Schema.makeFilter(
      ({ initialVariantRef, productRef }) =>
        productRef.tenantId === initialVariantRef.tenantId ||
        'Created Product and initial Variant must belong to one Tenant',
    ),
  ),
  Schema.TaggedStruct('VariantCreated', { productRef: ProductRefSchema, variantRef: VariantRefSchema }),
  Schema.TaggedStruct('PriceGroupCreated', {
    actionInvocationId: PriceGroupOperationReceiptSchema.fields.actionInvocationId,
    businessOriginalInvocationId: PriceGroupOperationReceiptSchema.fields.actionInvocationId,
    priceGroupRef: PriceGroupOperationReceiptSchema.fields.priceGroupRef,
  }),
  Schema.TaggedStruct('ReadinessAxes', { axisRevision: ProductRevisionSchema }),
  Schema.TaggedStruct('ReadinessVariant', { variantRevision: ProductRevisionSchema }),
  Schema.TaggedStruct('ReadinessProduct', { productRevision: ProductRevisionSchema }),
]);
export type SymmyCatalogPricingInventoryReceipt = typeof SymmyCatalogPricingInventoryReceiptSchema.Type;

/** Internal normalized contracts: these are explicit owner facts, not an asserted Symmy wire format. */
export const SymmyInventoryImportIntentSchema = Schema.TaggedStruct('InventoryImport', {
  payload: ImportSourceAssertionPayloadSchema.check(
    Schema.makeFilter(({ items }) => items.length === 1 || 'Each replayable stock effect has exactly one source row'),
  ),
});

export const SymmyCatalogPricingInventoryIntentSchema = Schema.Union([
  Schema.TaggedStruct('CatalogCreateProduct', { payload: CreateProductPayloadSchema }),
  Schema.TaggedStruct('CatalogCreateVariant', {
    payload: CreateVariantPayloadSchema,
    productSource: CatalogSourceCorrelationSchema,
  }),
  Schema.TaggedStruct('CatalogUpdateProduct', { payload: UpdateProductPayloadSchema }),
  Schema.TaggedStruct('CatalogCorrectProduct', { payload: CorrectProductPayloadSchema }),
  Schema.TaggedStruct('CatalogBindInitialVariantSource', { payload: BindInitialVariantSourcePayloadSchema }),
  Schema.TaggedStruct('PriceGroupCreate', { payload: CreatePriceGroupPayloadSchema }),
  Schema.TaggedStruct('PriceGroupRevise', { payload: CreatePriceGroupDefinitionRevisionPayloadSchema }),
  Schema.TaggedStruct('PriceDefine', { payload: DefinePricePayloadSchema }),
  Schema.TaggedStruct('PriceRevise', {
    /**
     * The identity Pricing holds the price under, by which the adapter reads it before the write. It names the price
     * list: the adapter refuses a price of any other list than the caller's and an unenrolled list.
     */
    identity: PriceIdentityKeySchema,
    payload: RevisePricePayloadSchema,
  }),
  SymmyInventoryImportIntentSchema,
  Schema.TaggedStruct('CatalogCreateVariantFromProductEffect', {
    parent: productEffectReference,
    payload: variantFromProductEffectPayload,
    productSource: CatalogSourceCorrelationSchema,
  }),
  Schema.TaggedStruct('CatalogProductDependentEffect', {
    /** The Product create effect, which supplies the Product and, without `variantParent`, its initial Variant. */
    parent: productEffectReference,
    request: productDependentRequest,
    /** A further Variant Catalog already holds, which a text, a GTIN, a price or a stock item of this job is about. */
    variantRef: Schema.optionalKey(VariantRefSchema),
    /** The create effect of a further Variant, which supplies the Variant a text or a price is about. */
    variantParent: Schema.optionalKey(productEffectReference),
  }),
  Schema.TaggedStruct('PriceDefineFromGroupEffect', {
    fromPriceGroupEffect: productEffectReference,
    payload: definePriceFromGroupEffectPayload,
  }),
  Schema.TaggedStruct('CatalogSetVariantLocalizedFacts', {
    payload: SetVariantLocalizedFactsPayloadSchema.check(
      Schema.makeFilter(({ evidenceRefs }) => evidenceRefs.length > 0 || 'Localized source facts require evidence'),
    ),
  }),
  Schema.TaggedStruct('PriceGroupCreateAtCatalogHead', { payload: Schema.Struct(priceGroupAtHeadFields) }),
  Schema.TaggedStruct('InventoryProvision', {
    payload: ProvisionSourceStockItemPayloadSchema,
    source: SymmyInventorySourceSchema,
  }),
  Schema.TaggedStruct('CatalogReadinessAxes', { payload: GovernVariantAxesPayloadSchema }),
  Schema.TaggedStruct('CatalogReadinessConfirm', { payload: ConfirmVariantCombinationPayloadSchema }),
  Schema.TaggedStruct('CatalogReadinessName', { payload: SetProductLocalizedFactsPayloadSchema }),
  Schema.TaggedStruct('CatalogReadinessUnit', { payload: SetProductUnitTargetDivisibilityPayloadSchema }),
  Schema.TaggedStruct('CatalogReadinessUntyped', { payload: DecideProductTypeUnnecessaryPayloadSchema }),
  Schema.TaggedStruct('CatalogAddProductCategoryAssignment', { payload: AddProductCategoryAssignmentPayloadSchema }),
  Schema.TaggedStruct('CatalogConfirmGtin', { payload: ConfirmGtinPayloadSchema, productRef: ProductRefSchema }),
  /**
   * A price list the source already created that nothing is written to: it already reads as sent, or it is retired
   * and the request would edit it. `definitionRevisionId` is the definition in force and `latestDefinitionRevisionId`
   * the latest stated one the list was compared with: the verdict holds only while both still are when the effect runs.
   */
  Schema.TaggedStruct('PriceGroupKeep', {
    definitionRevisionId:
      CreatePriceGroupDefinitionRevisionPayloadSchema.fields.expectedCurrent.fields.definitionRevisionId,
    latestDefinitionRevisionId:
      CreatePriceGroupDefinitionRevisionPayloadSchema.fields.expectedCurrent.fields.definitionRevisionId,
    priceGroupRef: SymmyPriceGroupRefSchema,
    sourceCorrelation: CreatePriceGroupPayloadSchema.fields.sourceCorrelation,
    verdict: Schema.Literals(['CONFLICT', 'UNCHANGED']),
  }),
  /**
   * A price Pricing already holds as sent, so nothing is written: Pricing would write a new revision for the same
   * value on every import. `revisionId` is the revision, in force or scheduled, the row was compared with; the price
   * is kept only while Pricing still holds that revision when the effect runs.
   */
  Schema.TaggedStruct('PriceKeep', {
    identity: PriceIdentityKeySchema,
    mapping: DefinePricePayloadSchema.fields.sourceAssertion.fields.mapping,
    priceRef: RevisePricePayloadSchema.members[0].fields.priceRef,
    revisionId: RevisePricePayloadSchema.members[0].fields.expectedCurrent.fields.revisionId,
    sourceRecord: Schema.Struct({
      sourceRecordRef: DefinePricePayloadSchema.fields.sourceAssertion.fields.sourceRecord.fields.sourceRecordRef,
      sourceSystem: DefinePricePayloadSchema.fields.sourceAssertion.fields.sourceRecord.fields.sourceSystem,
    }),
  }),
  // Appended: the adapters name some of the members above by position.
  Schema.TaggedStruct('CatalogCreateProductUnit', { payload: CreateProductUnitPayloadSchema }),
  Schema.TaggedStruct('CatalogSetProductSupplementaryFacts', { payload: SetProductSupplementaryFactsPayloadSchema }),
  Schema.TaggedStruct('CatalogRetireGtin', { payload: RetireGtinPayloadSchema, productRef: ProductRefSchema }),
  Schema.TaggedStruct('CatalogSetProductCategories', { payload: SetProductCategoryAssignmentsPayloadSchema }),
  Schema.TaggedStruct('CatalogReactivateProduct', { payload: ReactivateProductPayloadSchema }),
  Schema.TaggedStruct('CatalogReactivateVariant', {
    payload: ReactivateVariantPayloadSchema,
    productRef: ProductRefSchema,
  }),
  Schema.TaggedStruct('CatalogRemoveVariantLocalizedFacts', { payload: RemoveVariantLocalizedFactsPayloadSchema }),
  Schema.TaggedStruct('CatalogRetireProduct', { payload: RetireProductPayloadSchema }),
  Schema.TaggedStruct('CatalogRetireVariant', { payload: RetireVariantPayloadSchema, productRef: ProductRefSchema }),
]);
export type SymmyCatalogPricingInventoryIntent = typeof SymmyCatalogPricingInventoryIntentSchema.Type;
