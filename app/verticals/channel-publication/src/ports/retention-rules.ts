import { Context, Effect, Layer, Schema } from 'effect';

import { UnverifiableSchema, capabilityMissing } from './outcomes.ts';

/*
 * Which approved Retention Rule covers the records this module keeps, as Privacy states it for one Controller Legal
 * Entity (#1734, #586, #587). The answer names a rule or says there is none; no period is ever derived here.
 */

const RetentionScopeAnswerSchema = Schema.Union([
  Schema.Struct({
    contentScopeRef: Schema.String,
    rule: Schema.Struct({
      dispositionOutcome: Schema.Literals(['RETAIN', 'RESTRICT', 'ANONYMIZE', 'DELETE']),
      effectiveFrom: Schema.DateTimeUtc,
      ruleRef: Schema.String,
      ruleVersion: Schema.Int,
    }),
    status: Schema.Literal('RULE_APPROVED'),
  }),
  Schema.Struct({
    contentScopeRef: Schema.String,
    status: Schema.Literals(['CONFLICTING_RULES', 'NO_APPROVED_RULE']),
  }),
]);

const RetentionRulesAnswerSchema = Schema.Union([
  Schema.TaggedStruct('Answered', { scopes: Schema.Array(RetentionScopeAnswerSchema) }),
  UnverifiableSchema,
]);
export type RetentionRulesAnswer = typeof RetentionRulesAnswerSchema.Type;

export class RetentionRulesPort extends Context.Service<
  RetentionRulesPort,
  {
    /** The rules that cover exactly these content scopes of this Legal Entity now. */
    readonly statuses: (
      controllerLegalEntityId: string,
      contentScopeRefs: readonly string[],
    ) => Effect.Effect<RetentionRulesAnswer>;
  }
>()('@app/channel-publication/ports/retention-rules/RetentionRulesPort') {}

export const RetentionRulesPortUnavailable = Layer.succeed(RetentionRulesPort, {
  statuses: () => Effect.succeed(capabilityMissing('RetentionRulesPort.statuses')),
});
