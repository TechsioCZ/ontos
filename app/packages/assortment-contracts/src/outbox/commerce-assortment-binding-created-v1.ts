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
  change: Schema.Literal('BINDING_CREATED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({
    applicabilityBindingRef: AssortmentApplicabilityBindingRefSchema,
    audience: AssortmentBindingAudienceSchema,
    commercialScope: AssortmentCommercialScopeSchema,
    ruleRevisionRef: AssortmentRuleRevisionReferenceSchema,
  }).check(
    Schema.makeFilter((slice) => {
      const { applicabilityBindingRef } = slice;
      const { audience, commercialScope, ruleRevisionRef } = slice;
      const { channelRef, sellingLegalEntityRef } = commercialScope;
      const { tenantId } = applicabilityBindingRef;
      const audienceTenant = audienceTenantOf(audience, tenantId);
      return tenantId === channelRef.tenantId &&
        tenantId === sellingLegalEntityRef.tenantId &&
        tenantId === audienceTenant &&
        tenantId === ruleRevisionRef.sourceRef.tenantId
        ? undefined
        : 'binding invalidation references must share one tenant';
    }),
  ),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.binding-created.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
