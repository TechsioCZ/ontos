import { ProductActionInvocationIdSchema } from '@app/catalog-selection-contracts/notice-event-fields';
import { Schema } from 'effect';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductRevisionReferenceSchema } from '@app/catalog-selection-contracts/catalog-revision-reference';
import type { CatalogSelectionOwnerAssessmentResult } from './catalog-selection-owner-contract.ts';

import {
  ProductDescriptionSchema,
  ProductInstantSchema,
  ProductLifecycleSchema,
  ProductNameSchema,
  ProductRevisionSchema,
} from '@app/catalog-selection-contracts/product-current';
import type { Product } from '@app/catalog-selection-contracts/product-current';

export {
  ProductDescriptionSchema,
  ProductFactsSchema,
  ProductInstantSchema,
  ProductLifecycleSchema,
  ProductNameSchema,
  ProductRevisionSchema,
  ProductSchema,
  ProductVariantIdSchema,
  ProductVariantIdSchema as ProductUuidSchema,
  ProductVariantLifecycleSchema,
  ProductVariantSchema,
} from '@app/catalog-selection-contracts/product-current';
export type {
  Product,
  ProductFacts,
  ProductLifecycle,
  ProductVariant,
  ProductVariantLifecycle,
} from '@app/catalog-selection-contracts/product-current';

export const ProductReasonSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
export const ProductEvidenceReferenceSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
export const ProductAuditEvidenceSchema = Schema.Struct({
  evidenceRefs: ProductEvidenceReferenceSchema.pipe(Schema.Array, Schema.optionalKey),
  reason: ProductReasonSchema,
});
export const CreateProductAuditEvidenceSchema = Schema.Struct({
  evidenceRefs: ProductEvidenceReferenceSchema.pipe(Schema.Array, Schema.optionalKey),
  reason: Schema.optionalKey(ProductReasonSchema),
});
export const ProductChangeKindSchema = Schema.Literals(['CREATED', 'UPDATED', 'COSMETIC_CORRECTION', 'LIFECYCLE']);
export type ProductChangeKind = typeof ProductChangeKindSchema.Type;

const productRevisionRecordFields = {
  actionInvocationId: ProductActionInvocationIdSchema,
  description: Schema.optionalKey(ProductDescriptionSchema),
  evidenceRefs: Schema.Array(ProductEvidenceReferenceSchema),
  lifecycle: ProductLifecycleSchema,
  name: Schema.optionalKey(ProductNameSchema),
  productRef: ProductRefSchema,
  recordedAt: ProductInstantSchema,
  revision: ProductRevisionSchema,
  revisionReference: ProductRevisionReferenceSchema,
};
export const ProductRevisionRecordSchema = Schema.Union([
  Schema.Struct({
    ...productRevisionRecordFields,
    changeKind: Schema.Literal('CREATED'),
    reason: Schema.optionalKey(ProductReasonSchema),
  }),
  Schema.Struct({
    ...productRevisionRecordFields,
    changeKind: Schema.Literals(['UPDATED', 'COSMETIC_CORRECTION', 'LIFECYCLE']),
    reason: ProductReasonSchema,
  }),
]);
export type ProductRevisionRecord = typeof ProductRevisionRecordSchema.Type;

export const ProductLifecycleEventSchema = Schema.Struct({
  actionInvocationId: ProductActionInvocationIdSchema,
  effectiveAt: ProductInstantSchema,
  event: Schema.Literals(['ACTIVATED', 'RETIRED']),
  productRef: ProductRefSchema,
  reason: ProductReasonSchema,
  recordedAt: ProductInstantSchema,
});
export type ProductLifecycleEvent = typeof ProductLifecycleEventSchema.Type;

export const ProductHistorySchema = Schema.Struct({
  historical: Schema.Literal(true),
  lifecycle: Schema.Array(ProductLifecycleEventSchema),
  productRef: ProductRefSchema,
  revisions: Schema.Array(ProductRevisionRecordSchema),
}).check(
  Schema.makeFilter(({ lifecycle, productRef, revisions }) =>
    revisions.every(
      (entry) =>
        entry.productRef.resourceId === productRef.resourceId &&
        entry.productRef.tenantId === productRef.tenantId &&
        entry.revisionReference.resourceRef.resourceId === productRef.resourceId &&
        entry.revisionReference.resourceRef.tenantId === productRef.tenantId &&
        entry.revisionReference.revision === entry.revision,
    ) &&
    lifecycle.every(
      (entry) =>
        entry.productRef.resourceId === productRef.resourceId && entry.productRef.tenantId === productRef.tenantId,
    )
      ? undefined
      : 'Product history must retain one Product identity and Tenant',
  ),
);
export type ProductHistory = typeof ProductHistorySchema.Type;

export const CatalogReadinessSchema = Schema.Struct({
  catalogReady: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});
export type CatalogReadiness = typeof CatalogReadinessSchema.Type;

/**
 * Necessary row evidence for a documented Product lifecycle transition into ACTIVE.
 * This is a state gate, not the derived Current Catalog-readiness of a concrete use:
 * an ACTIVE Product may still be Catalog-incomplete (#414, #479).
 */
export const productActivationBlockers = (
  product: Pick<Product, 'lifecycle' | 'variants'>,
  localizedNames: readonly string[],
): readonly string[] => {
  const reasons: string[] = [];
  if (product.lifecycle !== 'ACTIVE') {
    reasons.push('Product must be ACTIVE');
  }
  if (!localizedNames.some((name) => name.trim().length > 0)) {
    reasons.push('Product needs a current localized Catalog name');
  }
  if (!product.variants.some(({ lifecycle }) => lifecycle === 'ACTIVE')) {
    reasons.push('Product needs at least one ACTIVE Variant');
  }
  return reasons;
};

const sameResourceRef = (
  left: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
  right: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const hasCurrentValidSelection = (
  product: Pick<Product, 'variants'>,
  evidence: readonly CatalogSelectionOwnerAssessmentResult[],
): boolean =>
  evidence.some(
    (assessment) =>
      'status' in assessment &&
      assessment.status === 'VALID' &&
      assessment.purpose === 'PURCHASE_ACCEPTANCE' &&
      product.variants.some(
        (variant) =>
          variant.lifecycle === 'ACTIVE' &&
          sameResourceRef(assessment.selection.productRef, variant.productRef) &&
          sameResourceRef(assessment.selection.variantRef, variant.variantRef),
      ),
  );

/**
 * Current owner-local localized names satisfy the text minimum. Catalog readiness additionally
 * needs owner-issued Current evidence for one exact ACTIVE Variant selection. Missing,
 * indeterminate, invalid, other-purpose, or differently targeted evidence fails closed.
 */
export const catalogReadiness = (
  product: Pick<Product, 'lifecycle' | 'variants'>,
  localizedNames: readonly string[],
  selectionEvidence: readonly CatalogSelectionOwnerAssessmentResult[] = [],
): CatalogReadiness => {
  const reasons = [...productActivationBlockers(product, localizedNames)];
  if (!hasCurrentValidSelection(product, selectionEvidence)) {
    reasons.push('Current Product Type, required facts, Variant axes, Unit and dependent content are not verified');
  }
  return { catalogReady: reasons.length === 0, reasons };
};

export const productIsCatalogReady = (
  product: Pick<Product, 'lifecycle' | 'variants'>,
  localizedNames: readonly string[],
  selectionEvidence: readonly CatalogSelectionOwnerAssessmentResult[] = [],
): boolean => catalogReadiness(product, localizedNames, selectionEvidence).catalogReady;

export { ProductActionInvocationIdSchema } from '@app/catalog-selection-contracts/notice-event-fields';
