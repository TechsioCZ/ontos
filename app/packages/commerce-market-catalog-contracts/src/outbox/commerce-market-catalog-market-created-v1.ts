import { MarketCreatedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = MarketCreatedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.market-created.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
