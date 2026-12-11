import { ClosedAssortmentBoundaryRefSchema as AssortmentClosedBoundaryRefSchema } from '../resources/closed-assortment-boundary.ts';
import { Schema } from 'effect';

import { AssortmentProjectionInvalidationKindSchema } from '../policy-event-fields.ts';

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('BOUNDARY_ENDED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({ boundaryRef: AssortmentClosedBoundaryRefSchema }),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.boundary-ended.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
