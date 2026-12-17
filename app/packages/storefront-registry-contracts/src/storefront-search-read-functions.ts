/**
 * Storefront Registry's owner-published SQL read function (approved contract category, DATABASE_TRUST_BOUNDARIES
 * "Owner-published read functions"): `storefront_registry.registry_generation() RETURNS integer`, STABLE, executable
 * by `ontos_runtime`, for the session Tenant. Every storefront application write and every client binding revocation
 * advances it in its own transaction, so an answer derived from Registry facts under one generation holds while the
 * generation is unchanged.
 */
export const STOREFRONT_REGISTRY_GENERATION_FUNCTION = '"storefront_registry"."registry_generation"';
