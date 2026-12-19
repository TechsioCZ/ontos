import { Schema } from 'effect';

/** A keyless notice that a storefront application was registered, revised or had a language changed; it names nothing. */
export const OutboxPayloadSchema = Schema.Struct({ changed: Schema.Literal(true) });
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;

export const outboxTopic = 'commerce.storefront-registry.storefront-application-changed.v1' as const;
export const outboxProducerModuleKey = 'commerce.storefront-registry' as const;
