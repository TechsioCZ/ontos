-- Owner-published read function (approved contract category, DATABASE_TRUST_BOUNDARIES "Owner-published read
-- functions"): the Market Catalog completeness generation of the session Tenant. Every write of a market, its
-- definition or lifecycle, or a storefront association advances it in the same transaction
-- (advance_completeness_generation), so a Guest admission made under one generation still holds while the generation
-- is unchanged. A Tenant without a write has generation zero. Definer rights, as every routine of this owner: the
-- runtime role has no grant on the owner's tables, and the explicit session predicate keeps the answer to the session
-- Tenant.
CREATE FUNCTION "commerce_market_catalog"."completeness_generation"()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(own."generation", 0)
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
  LEFT JOIN "commerce_market_catalog"."market_catalog_completeness_generations" AS own
    ON own."tenant_id" = session."tenant_id"
  WHERE session."tenant_id" IS NOT NULL;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_market_catalog"."completeness_generation"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_market_catalog"."completeness_generation"() TO ontos_runtime;
