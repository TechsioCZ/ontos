/**
 * The public view of the signed-in Retail customer's own Consent. Subject, Party, notice and flow evidence are never
 * published; a scope reference and a decision identifier are selectors the owner checks and grant nothing.
 */
import { Schema } from 'effect';

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const StorefrontConsentScopeRefSchema = Schema.toEncoded(text.pipe(Schema.brand('StorefrontConsentScopeRef')));
export const StorefrontConsentDecisionIdSchema = Schema.toEncoded(
  text.pipe(Schema.brand('StorefrontConsentDecisionId')),
);
/** A UTC instant as Privacy recorded the decision. */
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/** One Consent scope with its Current decision. */
export const StorefrontDecidedConsentSchema = Schema.Struct({
  decisionId: StorefrontConsentDecisionIdSchema,
  effectiveAt: instant,
  materialDimensions: Schema.Array(Schema.Struct({ kind: text, value: text })),
  purposeMeaning: Schema.String,
  scopeRef: StorefrontConsentScopeRefSchema,
  state: Schema.Literals(['GRANTED', 'REFUSED', 'WITHDRAWN']),
});
export type StorefrontDecidedConsent = typeof StorefrontDecidedConsentSchema.Type;

/** `UNRESOLVED`: the retained history has no single Current decision, so nothing else is stated about the scope. */
export const StorefrontConsentSchema = Schema.Union([
  StorefrontDecidedConsentSchema,
  Schema.Struct({ scopeRef: StorefrontConsentScopeRefSchema, state: Schema.Literal('UNRESOLVED') }),
]);
export type StorefrontConsent = typeof StorefrontConsentSchema.Type;
