import { StorefrontAssociatedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = StorefrontAssociatedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.storefront-associated.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
