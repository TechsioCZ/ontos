import { Schema } from 'effect';

/**
 * The public address of one result in the storefront application that owns it, or the reason there is none. The address
 * comes only from the application's own versioned address contract and is confirmed for the page it is answered with:
 * Search stores no address, composes none from a title, a code or a slug, and never answers one it could not confirm.
 */

/**
 * The same rule as the application's own address contract (`PublicUrlSchema` of the storefront URL contracts): plain
 * `http` only for `localhost` and its subdomains. The two must agree, or an address the application states would fail
 * the page that carries it.
 */
const isLoopback = (hostname: string): boolean => hostname === 'localhost' || hostname.endsWith('.localhost');

const isPublicAddress = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }
  const { hash, hostname, password, protocol, username } = new URL(value);
  return (
    hash === '' &&
    username === '' &&
    password === '' &&
    (protocol === 'https:' || (protocol === 'http:' && isLoopback(hostname)))
  );
};

/** An absolute `https` address with no credentials or fragment (`http` only for `localhost` and `*.localhost`). */
export const StorefrontSearchAddressSchema = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => (isPublicAddress(value) ? undefined : 'Expected an absolute public storefront address')),
);

/**
 * Whether the application preselected the Variant or package a match named. It never changes the address's target and is
 * never an exact link: a hint that is not applied still opens the Product.
 */
export const StorefrontSearchNavigationHintSchema = Schema.Literals(['applied', 'not_applied']);
export type StorefrontSearchNavigationHint = typeof StorefrontSearchNavigationHintSchema.Type;

/**
 * Why a result has no address. `NO_ROUTE` is one answer for a target the application has no public address for, whatever
 * the cause, so a visitor learns nothing a hidden target would not also say. `TEMPORARILY_UNAVAILABLE` is every other case,
 * where the application, its endpoint or the proof could not be reached: it is never "no address", and no earlier
 * address stands in for it.
 */
export const StorefrontSearchLinkAbsenceSchema = Schema.Literals(['NO_ROUTE', 'TEMPORARILY_UNAVAILABLE']);
export type StorefrontSearchLinkAbsence = typeof StorefrontSearchLinkAbsenceSchema.Type;

export const StorefrontSearchLinkSchema = Schema.Union([
  Schema.Struct({
    navigationHint: Schema.optionalKey(StorefrontSearchNavigationHintSchema),
    state: Schema.Literal('available'),
    url: StorefrontSearchAddressSchema,
  }),
  Schema.Struct({ reason: StorefrontSearchLinkAbsenceSchema, state: Schema.Literal('unavailable') }),
]);
export type StorefrontSearchLink = typeof StorefrontSearchLinkSchema.Type;
