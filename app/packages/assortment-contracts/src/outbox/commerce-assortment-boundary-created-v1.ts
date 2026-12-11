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
  change: Schema.Literal('BOUNDARY_CREATED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({
    admissionSet: AssortmentAdmissionSetInputSchema,
    boundaryRef: AssortmentClosedBoundaryRefSchema,
    commercialScope: AssortmentCommercialScopeSchema,
    decisionPurpose: AssortmentDecisionPurposeSchema,
    subject: AssortmentPurchasingSubjectSchema,
  }).check(
    Schema.makeFilter((slice) => {
      const { boundaryRef, commercialScope, subject } = slice;
      const scopeRefs = [
        commercialScope.channelRef,
        commercialScope.sellingLegalEntityRef,
        ...(commercialScope.commerceMarketRef === undefined ? [] : [commercialScope.commerceMarketRef]),
        ...(commercialScope.storefrontRef === undefined ? [] : [commercialScope.storefrontRef]),
      ];
      const admissionRefs = slice.admissionSet.entries.flatMap(admissionEntryRefs);
      return [...scopeRefs, ...admissionRefs, { tenantId: subjectTenantOf(subject) }].every(
        ({ tenantId }) => tenantId === boundaryRef.tenantId,
      )
        ? undefined
        : 'boundary invalidation references must share one tenant';
    }),
  ),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.boundary-created.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
