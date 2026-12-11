-- Owner-published read function (approved contract category, DATABASE_TRUST_BOUNDARIES "Owner-published read
-- functions"): the committed decision-set generation of the session Tenant and nothing else. Every write to an
-- Assortment material fact table advances it (the advance_decision_set_fence trigger), and a Guest coverage seal
-- records it as its policy epoch, so a storefront read whose lane names the live generation is decided by the seal.
-- Definer rights: the runtime role has no grant on the fence table; under FORCE RLS the owner-routine policy keeps
-- the definer to the session Tenant, and the explicit predicate keeps it there for an owner that bypasses RLS too.
-- A Tenant without a fence row has no generation: null, never zero.
CREATE FUNCTION "assortment"."decision_set_generation"()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT fence."generation"::text
  FROM "assortment"."assortment_decision_set_fences" AS fence
  WHERE fence."tenant_id" = (
    CASE WHEN SESSION_USER = 'assortment_runtime' THEN (SELECT trust.current_tenant_id())
    ELSE nullif(current_setting('ontos.tenant_id', true), '')::uuid END
  );
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."decision_set_generation"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."decision_set_generation"() TO ontos_runtime;
