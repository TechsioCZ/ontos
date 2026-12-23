import { Schema } from 'effect';

/** This notice names no company, storefront or person. */
export const OutboxPayloadSchema = Schema.Struct({ changed: Schema.Literal(true) });
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.customer-context.b2b-discovery-enrolment.changed' as const;
export const outboxProducerModuleKey = 'commerce.customer-context' as const;
