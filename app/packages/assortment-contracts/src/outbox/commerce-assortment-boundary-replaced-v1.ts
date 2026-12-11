import { ClosedAssortmentBoundaryRefSchema as AssortmentClosedBoundaryRefSchema } from '../resources/closed-assortment-boundary.ts';
import { Schema } from 'effect';

import {
  AssortmentAdmissionSetInputSchema,
  AssortmentProjectionInvalidationKindSchema,
  AssortmentCommercialScopeSchema,
  AssortmentDecisionPurposeSchema,
  AssortmentPurchasingSubjectSchema,
} from '../policy-event-fields.ts';

const admissionEntryRefs = (
  entry: (typeof AssortmentAdmissionSetInputSchema.Type.entries)[number],
): readonly { readonly tenantId: string }[] => {
  if (entry.kind === 'ALL') {
    return [];
  }
  if (entry.kind === 'CATEGORY') {
    return [entry.categoryRef];
  }
  if (entry.kind === 'PRODUCT') {
    return [entry.productRef];
  }
  if (entry.kind === 'VARIANT') {
    return [entry.variantRef];
  }
  return [entry.packageOptionRef];
};

const subjectTenantOf = (subject: typeof AssortmentPurchasingSubjectSchema.Type): string =>
  subject.kind === 'COUNTERPARTY' ? subject.counterpartyRef.tenantId : subject.profileRef.tenantId;

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('BOUNDARY_REPLACED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({
    createdBoundaryRef: AssortmentClosedBoundaryRefSchema,
    endedBoundaryRef: AssortmentClosedBoundaryRefSchema,
    proposedAdmissionSet: AssortmentAdmissionSetInputSchema,
    proposedCommercialScope: AssortmentCommercialScopeSchema,
    proposedDecisionPurpose: AssortmentDecisionPurposeSchema,
    proposedSubject: AssortmentPurchasingSubjectSchema,
  }).check(
    Schema.makeFilter((slice) => {
      const { createdBoundaryRef, endedBoundaryRef, proposedCommercialScope, proposedSubject } = slice;
      const scopeRefs = [
        proposedCommercialScope.channelRef,
        proposedCommercialScope.sellingLegalEntityRef,
        ...(proposedCommercialScope.commerceMarketRef === undefined ? [] : [proposedCommercialScope.commerceMarketRef]),
        ...(proposedCommercialScope.storefrontRef === undefined ? [] : [proposedCommercialScope.storefrontRef]),
      ];
      const admissionRefs = slice.proposedAdmissionSet.entries.flatMap(admissionEntryRefs);
      return [endedBoundaryRef, ...scopeRefs, ...admissionRefs, { tenantId: subjectTenantOf(proposedSubject) }].every(
        ({ tenantId }) => tenantId === createdBoundaryRef.tenantId,
      )
        ? undefined
        : 'boundary replacement invalidation references must share one tenant';
    }),
  ),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.boundary-replaced.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
