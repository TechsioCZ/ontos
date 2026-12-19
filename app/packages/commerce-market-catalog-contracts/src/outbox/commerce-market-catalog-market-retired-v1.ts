import { MarketRetiredOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = MarketRetiredOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.market-retired.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
