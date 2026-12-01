/**
 * What a signed-in storefront customer sees and withdraws of their own Consent. The customer names only their Retail
 * profile, a Consent scope Privacy listed and the decision they saw; Privacy resolves the Subject, the scope and the
 * evidence itself. There is no grant.
 */
import { Schema } from 'effect';

import { PrivacyIsoTimestampSchema } from './privacy-subject.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const OwnConsentRetailProfileIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PrivacyRetailProfileId'),
);
const ScopeRef = Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyConsentScopeRef')));
const DecisionRef = Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyDecisionId')));

const OwnConsentDimensionSchema = Schema.Struct({ kind: Ref, value: Ref });

/** One Consent scope of the customer with its Current decision. */
export const OwnDecidedConsentSchema = Schema.Struct({
  decisionId: DecisionRef,
  effectiveAt: PrivacyIsoTimestampSchema,
  materialDimensions: Schema.Array(OwnConsentDimensionSchema),
  purposeMeaning: Schema.String,
  scopeRef: ScopeRef,
  state: Schema.Literals(['GRANTED', 'REFUSED', 'WITHDRAWN']),
});
export type OwnDecidedConsent = typeof OwnDecidedConsentSchema.Type;

/** `UNRESOLVED`: the retained history has no single Current decision, so nothing about it is claimed. */
export const OwnConsentSchema = Schema.Union([
  OwnDecidedConsentSchema,
  Schema.Struct({ scopeRef: ScopeRef, state: Schema.Literal('UNRESOLVED') }),
]);
export type OwnConsent = typeof OwnConsentSchema.Type;

/** `scopeRefs` narrows the answer. A reference that is not the customer's own is left out, as an unknown one is. */
export const OwnConsentsRequestSchema = Schema.Struct({
  retailProfileId: OwnConsentRetailProfileIdSchema,
  scopeRefs: Schema.optionalKey(Schema.NonEmptyArray(ScopeRef).check(Schema.isMaxLength(100))),
});
export type OwnConsentsRequest = typeof OwnConsentsRequestSchema.Type;

export const OwnConsentsResponseSchema = Schema.Struct({ consents: Schema.Array(OwnConsentSchema) });
export type OwnConsentsResponse = typeof OwnConsentsResponseSchema.Type;

/** `expectedDecisionId` is the granted decision the customer saw: a later decision refuses the withdrawal. */
export const OwnConsentWithdrawPayloadSchema = Schema.Struct({
  expectedDecisionId: DecisionRef,
  retailProfileId: OwnConsentRetailProfileIdSchema,
  scopeRef: ScopeRef,
});
export type OwnConsentWithdrawPayload = typeof OwnConsentWithdrawPayloadSchema.Type;

export const OwnConsentWithdrawResultSchema = Schema.Struct({
  consent: OwnDecidedConsentSchema,
  outcome: Schema.Literal('WITHDRAWN'),
});
export type OwnConsentWithdrawResult = typeof OwnConsentWithdrawResultSchema.Type;
