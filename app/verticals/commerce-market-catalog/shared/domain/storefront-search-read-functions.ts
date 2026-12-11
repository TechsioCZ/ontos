/**
 * Market Catalog's owner-published SQL read function (approved contract category, DATABASE_TRUST_BOUNDARIES
 * "Owner-published read functions"): `commerce_market_catalog.completeness_generation() RETURNS integer`, STABLE,
 * executable by `ontos_runtime`, for the session Tenant. Every market, definition, lifecycle and storefront
 * association write advances it in its own transaction.
 */
export const MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION = '"commerce_market_catalog"."completeness_generation"';
