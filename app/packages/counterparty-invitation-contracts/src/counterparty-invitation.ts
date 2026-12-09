import { Schema } from 'effect';

/**
 * Published, schema-only vocabulary of ONE Counterparty Access Invitation proof as its owner's two Reads name it (#326,
 * #1663): the safe `counterparty-invitation-assessment` and the `counterparty-invitation-release`. A request carries
 * references only. Nothing here can represent a Permission, and only the release carries an address or a claim link.
 */

const identityText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const CounterpartyInvitationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CounterpartyInvitationId'),
);
export const CounterpartyInvitationIssueInvocationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('CounterpartyInvitationIssueInvocationId'),
);
/** One proof of one invitation. A resend issues another one, which supersedes the earlier. */
export const CounterpartyInvitationProofReferenceSchema = identityText.pipe(
  Schema.brand('CounterpartyInvitationProofReference'),
);
export const CounterpartyInvitationCounterpartyIdSchema = identityText.pipe(
  Schema.brand('CounterpartyInvitationCounterpartyId'),
);
export const CounterpartyInvitationStorefrontIdSchema = identityText.pipe(
  Schema.brand('CounterpartyInvitationStorefrontId'),
);

/**
 * The exact invitation operation a question is about. The Tenant and Legal Entity are never in it: they are the verified
 * scope of the call. The original recipient is the invitation and the original contact is the delivery binding of one
 * proof, so a caller states both its source occurrence (`proofReference`) and that contact (`contactProofReference`):
 * the owner answers about no proof other than the occurrence's own.
 */
export const counterpartyInvitationSubjectFields = {
  contactProofReference: CounterpartyInvitationProofReferenceSchema,
  counterpartyId: CounterpartyInvitationCounterpartyIdSchema,
  invitationId: CounterpartyInvitationIdSchema,
  issueActionInvocationId: CounterpartyInvitationIssueInvocationIdSchema,
  proofReference: CounterpartyInvitationProofReferenceSchema,
  /** Absent for a Counterparty-wide invitation. */
  storefrontId: Schema.optionalKey(CounterpartyInvitationStorefrontIdSchema),
} as const;

/**
 * Why the owner will not release a proof: proven facts about the committed invitation and its original contact, never an
 * outage. An invitation the owner cannot (yet) see as committed is `UNCONFIRMED`, a separate answer, and an owner that
 * cannot answer is the unavailable problem.
 */
export const CounterpartyInvitationRefusalSchema = Schema.Literals([
  'AUTHORITY_LOST',
  'BINDING_MISMATCH',
  'CLAIMED',
  /** The original delivery binding names no address that is still Current. */
  'CONTACT_NOT_CURRENT',
  /** The contact was admitted because it belonged to the Counterparty's company, and no longer does. */
  'CONTACT_NOT_TIED',
  'EXPIRED',
  'REVOKED',
  'SUPERSEDED',
]);
export type CounterpartyInvitationRefusal = typeof CounterpartyInvitationRefusalSchema.Type;

/** A value that goes into a message as it is: never empty, padded or carrying a control character. */
export const CounterpartyInvitationReleasedTextSchema = Schema.String.check(
  Schema.isPattern(/^(?!\s)\P{Cc}+(?<!\s)$/u),
);
