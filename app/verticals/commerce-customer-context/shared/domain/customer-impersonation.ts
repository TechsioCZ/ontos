import { Schema } from 'effect';

/*
 * A staff member acting as one customer account on the shop ("zástup obsluhy"). It is a portal session of its own kind:
 * its identifier carries `STAFF_IMPERSONATION_SESSION_PREFIX`, so every audit row, log and reference that names the
 * session also says what it is, and the realm's impersonation record of that identifier names the staff member.
 */

/** How long an impersonation lasts from its start. It is never renewed. */
export const STAFF_IMPERSONATION_LIFETIME_MINUTES = 30;
/** How long the one-time code that opens the shop may be redeemed. */
export const STAFF_IMPERSONATION_HANDOFF_SECONDS = 60;

const STAFF_IMPERSONATION_SESSION_PREFIX = 'staff-impersonation-';
const SESSION_REFERENCE_SEPARATOR = ':';

export const staffImpersonationSessionId = (opaqueId: string) => `${STAFF_IMPERSONATION_SESSION_PREFIX}${opaqueId}`;

/** The session id of an impersonation named by a session id or its published reference; absent for a customer's own. */
export const staffImpersonationSessionIdOf = (sessionIdOrReference: string): string | undefined => {
  const sessionId = sessionIdOrReference.slice(sessionIdOrReference.lastIndexOf(SESSION_REFERENCE_SEPARATOR) + 1);
  return sessionId.startsWith(STAFF_IMPERSONATION_SESSION_PREFIX) ? sessionId : undefined;
};

const Uuid = Schema.String.check(Schema.isUUID());
export const StaffImpersonationIdSchema = Uuid.pipe(Schema.brand('StaffImpersonationId'));
export const ImpersonatingStaffPrincipalIdSchema = Uuid.pipe(Schema.brand('ImpersonatingStaffPrincipalId'));
export const ImpersonatedCustomerPrincipalIdSchema = Uuid.pipe(Schema.brand('ImpersonatedCustomerPrincipalId'));

/** SHA-256 (hex) of the one-time code. The browser makes the code, so no audit row or stored answer ever holds it. */
export const StaffImpersonationHandoffDigestSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(
  Schema.brand('StaffImpersonationHandoffDigest'),
);
export const StaffImpersonationReasonSchema = Schema.Trim.check(Schema.isMinLength(3), Schema.isMaxLength(500));

/** The shop a staff member acts in: the Storefront Application's own id, which the right is granted for. */
export const ActingStorefrontAppIdSchema = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
).pipe(Schema.brand('ActingStorefrontAppId'));

/** The record of the right to act as a customer: one shop, named by its Storefront Application id. */
export const actAsCustomerAccessTarget = (storefrontAppId: string) => ({
  moduleKey: 'commerce.customer-context',
  recordKey: storefrontAppId,
});

/** What an impersonated session says about itself: who acts, until when, and whether its orders are test orders. */
export const StaffImpersonationViewSchema = Schema.Struct({
  expiresAt: Schema.Date,
  impersonationId: StaffImpersonationIdSchema,
  staffName: Schema.String,
  staffPrincipalId: ImpersonatingStaffPrincipalIdSchema,
  testOrders: Schema.Boolean,
});
export type StaffImpersonationView = typeof StaffImpersonationViewSchema.Type;
