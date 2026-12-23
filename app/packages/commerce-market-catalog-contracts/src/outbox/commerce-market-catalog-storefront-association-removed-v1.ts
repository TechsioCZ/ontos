import { StorefrontAssociationRemovedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = StorefrontAssociationRemovedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.storefront-association-removed.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
