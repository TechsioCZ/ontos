import { StorefrontAssociationRevisedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = StorefrontAssociationRevisedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.storefront-association-revised.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
