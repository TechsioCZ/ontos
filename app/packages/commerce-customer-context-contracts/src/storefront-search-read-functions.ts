/**
 * Customer Context's owner-published SQL read function (approved contract category, DATABASE_TRUST_BOUNDARIES
 * "Owner-published read functions"): `commerce_customer_context.guest_admission_generation() RETURNS bigint`, STABLE,
 * SECURITY DEFINER, executable by `ontos_runtime`, for the session Tenant and seller. The only writer of the Market
 * bootstrap policy a Guest admission reads advances it in the same transaction. Together with the Storefront Registry
 * and Market Catalog generations and the admission's own `nextApplicabilityBoundary`, it bounds how long one Guest
 * admission (`guest-storefront-discovery-context`) stays the owner's answer.
 */
export const CUSTOMER_CONTEXT_GUEST_ADMISSION_GENERATION_FUNCTION =
  '"commerce_customer_context"."guest_admission_generation"';

/**
 * Market Catalog's owner-published SQL read function `commerce_market_catalog.completeness_generation() RETURNS
 * integer` (STABLE, SECURITY DEFINER, executable by `ontos_runtime`, for the session Tenant): the third generation a
 * Guest admission depends on. Market Catalog owns the function, its migration and the test that every market and
 * storefront association write advances it; it has no contract package of its own, so the admission's contract
 * names it for its consumers.
 */
export const MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION = '"commerce_market_catalog"."completeness_generation"';
