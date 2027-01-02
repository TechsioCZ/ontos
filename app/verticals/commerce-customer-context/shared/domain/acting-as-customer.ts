import { Schema, Struct } from 'effect';

/**
 * Everything a staff member may do as the customer, by operation name, and whether it reads or changes. The list is
 * closed: an operation that is not on it is refused and recorded, so a new route stays shut until it is added here. Not
 * on it on purpose: the password, e-mail, the own profile's change (it carries the contact e-mail), second factor,
 * consents, invitations and company access, the start or change of a payment, and deleting the account. Names with a
 * module of the Storefront API (`me.read`) are its route keys.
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

const STAFF_SIGN_IN_PREFIX = 'better-auth-session:';
/** The staff sign-in a verified staff context names (`better-auth-session:<id>`); absent for any other reference. */
export const staffSignInIdOf = (authContextRef: string | undefined): string | undefined =>
  authContextRef !== undefined &&
  authContextRef.startsWith(STAFF_SIGN_IN_PREFIX) &&
  /^[\w-]{1,200}$/u.test(authContextRef.slice(STAFF_SIGN_IN_PREFIX.length))
    ? authContextRef.slice(STAFF_SIGN_IN_PREFIX.length)
    : undefined;

/** The record of the right to act as a customer: one shop, named by its Storefront Application id. */
export const actAsCustomerAccessTarget = (storefrontAppId: string) => ({
  moduleKey: 'commerce.customer-context',
  recordKey: storefrontAppId,
});
