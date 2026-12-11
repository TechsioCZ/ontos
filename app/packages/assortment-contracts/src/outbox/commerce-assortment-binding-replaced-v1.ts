import { ApplicabilityBindingRefSchema as AssortmentApplicabilityBindingRefSchema } from '../resources/applicability-binding.ts';
import { Schema } from 'effect';

import {
  AssortmentBindingAudienceSchema,
  AssortmentProjectionInvalidationKindSchema,
  AssortmentCommercialScopeSchema,
  AssortmentRuleRevisionReferenceSchema,
} from '../policy-event-fields.ts';

const audienceTenantOf = (audience: typeof AssortmentBindingAudienceSchema.Type, fallback: string): string => {
  if (audience.kind === 'COMMERCE_CUSTOMER_GROUP') {
    return audience.groupRef.tenantId;
  }
  if (audience.kind === 'SHARED') {
    return fallback;
  }
  return audience.subject.kind === 'COUNTERPARTY'
    ? audience.subject.counterpartyRef.tenantId
    : audience.subject.profileRef.tenantId;
};

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('BINDING_REPLACED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({
    createdBindingRef: AssortmentApplicabilityBindingRefSchema,
    endedBindingRef: AssortmentApplicabilityBindingRefSchema,
    proposedAudience: AssortmentBindingAudienceSchema,
    proposedCommercialScope: AssortmentCommercialScopeSchema,
    proposedRuleRevisionRef: AssortmentRuleRevisionReferenceSchema,
  }).check(
    Schema.makeFilter((slice) => {
      const { createdBindingRef } = slice;
      const { endedBindingRef, proposedAudience, proposedCommercialScope, proposedRuleRevisionRef } = slice;
      const { channelRef, sellingLegalEntityRef } = proposedCommercialScope;
      const { tenantId } = createdBindingRef;
      const audienceTenant = audienceTenantOf(proposedAudience, tenantId);
      return tenantId === endedBindingRef.tenantId &&
        tenantId === channelRef.tenantId &&
        tenantId === sellingLegalEntityRef.tenantId &&
        tenantId === audienceTenant &&
        tenantId === proposedRuleRevisionRef.sourceRef.tenantId
        ? undefined
        : 'binding replacement invalidation references must share one tenant';
    }),
  ),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.binding-replaced.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
