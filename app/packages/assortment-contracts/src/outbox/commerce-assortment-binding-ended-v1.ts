import { ApplicabilityBindingRefSchema as AssortmentApplicabilityBindingRefSchema } from '../resources/applicability-binding.ts';
import { Schema } from 'effect';

import { AssortmentProjectionInvalidationKindSchema } from '../policy-event-fields.ts';

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('BINDING_ENDED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({ applicabilityBindingRef: AssortmentApplicabilityBindingRefSchema }),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.binding-ended.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
