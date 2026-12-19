import { MarketDefinitionRevisedOutboxPayloadSchema } from '../outbox-payloads.ts';

export const OutboxPayloadSchema = MarketDefinitionRevisedOutboxPayloadSchema;
export type OutboxPayload = typeof OutboxPayloadSchema.Type;

export const outboxTopic = 'commerce.market-catalog.market-definition-revised.v1' as const;
export const outboxProducerModuleKey = 'commerce.market-catalog' as const;
