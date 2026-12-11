import { StableRuleRefSchema as AssortmentStableRuleRefSchema } from '../resources/stable-rule.ts';
import { Schema } from 'effect';

import {
  AssortmentProjectionInvalidationKindSchema,
  AssortmentCatalogSelectorSchema,
  AssortmentDecisionPurposeSchema,
  AssortmentRuleRevisionReferenceSchema,
} from '../policy-event-fields.ts';

export const OutboxPayloadSchema = Schema.Struct({
  change: Schema.Literal('RULE_REVISION_CREATED'),
  kind: AssortmentProjectionInvalidationKindSchema,
  slice: Schema.Struct({
    decisionPurpose: AssortmentDecisionPurposeSchema,
    ruleRevisionRef: AssortmentRuleRevisionReferenceSchema,
    selector: AssortmentCatalogSelectorSchema,
    stableRuleRef: AssortmentStableRuleRefSchema,
  }).check(
    Schema.makeFilter((slice) =>
      slice.stableRuleRef.tenantId === slice.ruleRevisionRef.sourceRef.tenantId
        ? undefined
        : 'rule and revision references must share one tenant',
    ),
  ),
});
export type OutboxPayload = Schema.Schema.Type<typeof OutboxPayloadSchema>;
export type OutboxPayloadJson = typeof OutboxPayloadSchema.Encoded;

export const outboxTopic = 'commerce.assortment.rule-revision-created.v1' as const;
export const outboxProducerModuleKey = 'commerce.assortment' as const;
