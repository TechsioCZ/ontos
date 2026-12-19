import { MarketSuspendedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = MarketSuspendedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.market-suspended.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
