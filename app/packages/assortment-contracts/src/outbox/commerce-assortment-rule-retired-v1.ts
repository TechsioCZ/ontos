import { StableRuleRefSchema as AssortmentStableRuleRefSchema } from '../resources/stable-rule.ts';
import { Schema } from 'effect';

import { AssortmentProjectionInvalidationKindSchema } from '../policy-event-fields.ts';

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('RULE_RETIRED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({ stableRuleRef: AssortmentStableRuleRefSchema }),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.rule-retired.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
