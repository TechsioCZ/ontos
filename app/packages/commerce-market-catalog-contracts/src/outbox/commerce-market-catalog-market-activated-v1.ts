import { MarketActivatedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = MarketActivatedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.market-activated.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
