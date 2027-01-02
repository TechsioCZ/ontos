import { Schema, Struct } from 'effect';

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

/**
 * Everything a staff member may do as the customer, by operation name, and whether it reads or changes. The list is
 * closed: an operation that is not on it is refused and recorded, so a new route stays shut until it is added here. Not
 * on it on purpose: the password, e-mail, second factor, consents, invitations and company access, the start or change
 * of a payment, and deleting the account. Names with a module of the Storefront API (`me.read`) are its route keys.
 */
export const STAFF_SESSION_OPERATIONS = {
  'account.read': 'read',
  'address-book.change': 'write',
  'address-book.read': 'read',
  'cart.read': 'read',
  'cart.save': 'write',
  'catalog.prices': 'read',
  'consent.read': 'read',
  'counterparty-access.list': 'read',
  'counterparty-address-book.add': 'write',
  'counterparty-address-book.clear-default-billing': 'write',
  'counterparty-address-book.clear-default-delivery': 'write',
  'counterparty-address-book.remove': 'write',
  'counterparty-address-book.set-default-billing': 'write',
  'counterparty-address-book.set-default-delivery': 'write',
  'counterparty-address-book.update': 'write',
  'counterparty-payment-terms.read': 'read',
  'counterparty-profile.address-defaults.read': 'read',
  'counterparty-profile.address.list': 'read',
  'counterparty-profile.address.read': 'read',
  'counterparty-profile.read': 'read',
  'homepage.read': 'read',
  'invoices.list': 'read',
  'me.read': 'read',
  'order.place': 'write',
  'order.quote': 'read',
  'order.read': 'read',
  'order.settle-submission': 'write',
  'profile.read': 'read',
  'profile.update': 'write',
  'retail-address-book.add': 'write',
  'retail-address-book.clear-default-billing': 'write',
  'retail-address-book.clear-default-delivery': 'write',
  'retail-address-book.remove': 'write',
  'retail-address-book.set-default-billing': 'write',
  'retail-address-book.set-default-delivery': 'write',
  'retail-address-book.update': 'write',
  'retail-consents.list': 'read',
  'retail-payment-terms.read': 'read',
  'retail-profile.address-defaults.read': 'read',
  'retail-profile.address.list': 'read',
  'retail-profile.address.read': 'read',
  'retail-profile.read': 'read',
  'storefront-inquiries.submit': 'write',
  'storefront-orders.withdraw': 'write',
} as const satisfies Readonly<Record<string, 'read' | 'write'>>;
export const StaffSessionOperationSchema = Schema.Literals(Struct.keys(STAFF_SESSION_OPERATIONS));
export type StaffSessionOperation = typeof StaffSessionOperationSchema.Type;
export const isStaffSessionOperation = Schema.is(StaffSessionOperationSchema);

const Uuid = Schema.String.check(Schema.isUUID());
export const StaffImpersonationIdSchema = Uuid.pipe(Schema.brand('StaffImpersonationId'));
export const ImpersonatingStaffPrincipalIdSchema = Uuid.pipe(Schema.brand('ImpersonatingStaffPrincipalId'));
export const ImpersonatedCustomerPrincipalIdSchema = Uuid.pipe(Schema.brand('ImpersonatedCustomerPrincipalId'));

/** SHA-256 (hex) of the one-time code. The browser makes the code, so no audit row or stored answer ever holds it. */
export const StaffImpersonationHandoffDigestSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(
  Schema.brand('StaffImpersonationHandoffDigest'),
);
export const StaffImpersonationReasonSchema = Schema.Trim.check(Schema.isMinLength(3), Schema.isMaxLength(500));

const STAFF_SIGN_IN_PREFIX = 'better-auth-session:';
/** The staff sign-in a verified staff context names (`better-auth-session:<id>`); absent for any other reference. */
export const staffSignInIdOf = (authContextRef: string | undefined): string | undefined =>
  authContextRef !== undefined &&
  authContextRef.startsWith(STAFF_SIGN_IN_PREFIX) &&
  /^[\w-]{1,200}$/u.test(authContextRef.slice(STAFF_SIGN_IN_PREFIX.length))
    ? authContextRef.slice(STAFF_SIGN_IN_PREFIX.length)
    : undefined;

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
