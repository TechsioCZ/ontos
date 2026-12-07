import { Match, Schema } from 'effect';

/**
 * Published, schema-only vocabulary of ONE Portal Auth issuance as Auth's two owner Reads name it (#1406): the safe
 * `portal-auth-issuance-source` and the `portal-auth-protected-release`. It carries references and closed keys only: no token,
 * link, one-time code, password or address can be represented in it.
 */

/** Resource types of the references Auth names in a request. None of them is a copy of the resource. */
export const PORTAL_AUTH_RESOURCE_TYPE = {
  account: 'commerce.customer-context.portal-auth-account',
  endpoint: 'commerce.customer-context.portal-auth-endpoint',
  issuance: 'commerce.customer-context.portal-auth-issuance',
} as const;

/** The three Auth flows that send a security e-mail. */
export const PortalAuthEmailFlowSchema = Schema.Literals(['verify-email', 'reset-password', 'otp']);
export type PortalAuthEmailFlow = typeof PortalAuthEmailFlowSchema.Type;

/** The reason Auth asks for a communication; the same key the approved Message Type of the flow carries. */
export const portalAuthCommunicationPurposeOf = (flow: PortalAuthEmailFlow): string =>
  `commerce.customer-context.portal-auth.${flow}`;

/** The owner-rendered slots a Portal Auth message may carry. */
export const PortalAuthOwnerSlotSchema = Schema.Literals(['verification_link', 'reset_link', 'otp_code']);
export type PortalAuthOwnerSlot = typeof PortalAuthOwnerSlotSchema.Type;

/** The ONE secret slot of each flow: Auth releases no other slot for it. */
export const portalAuthOwnerSlotOf = (flow: PortalAuthEmailFlow): PortalAuthOwnerSlot =>
  Match.value(flow).pipe(
    Match.when('verify-email', () => 'verification_link' as const),
    Match.when('reset-password', () => 'reset_link' as const),
    Match.when('otp', () => 'otp_code' as const),
    Match.exhaustive,
  );

/**
 * Why an issuance Auth knows can no longer lead to a message, as Auth's own lifecycle judges it. These are verdicts for the
 * asking owner, never Auth's internal states: language and template revision cannot extend, shorten or reissue an issuance.
 */
export const PortalAuthIssuanceStopReasonSchema = Schema.Literals([
  'SOURCE_CONSUMED',
  'SOURCE_EXPIRED',
  'SOURCE_NOT_RESUMABLE',
  'SOURCE_REVOKED',
  'SOURCE_SUPERSEDED',
]);
export type PortalAuthIssuanceStopReason = typeof PortalAuthIssuanceStopReasonSchema.Type;

/** An issuance is stated once and never revised, so its occurrence revision is always this one. */
export const PORTAL_AUTH_ISSUANCE_REVISION = 1;

/**
 * Opaque identity of ONE Auth issuance (one verification link, one reset link or one one-time code). It is neither the
 * enrollment `ownerInvocationId` (which names the enrollment operation) nor the Communications request or Message
 * Intent, and it is never derived from a token, link, code or address.
 */
export const PortalAuthIssuanceRefSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
).pipe(Schema.brand('PortalAuthIssuanceRef'));
export type PortalAuthIssuanceRef = typeof PortalAuthIssuanceRefSchema.Type;

/** The provider subject of an Auth account: the identity of the recipient the issuance was made for, never an address. */
export const PortalAuthRecipientSubjectIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
).pipe(Schema.brand('PortalAuthRecipientSubjectId'));
export type PortalAuthRecipientSubjectId = typeof PortalAuthRecipientSubjectIdSchema.Type;
