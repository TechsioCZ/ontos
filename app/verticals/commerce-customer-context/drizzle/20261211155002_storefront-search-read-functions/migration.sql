-- Owner-published read function (approved contract category, DATABASE_TRUST_BOUNDARIES "Owner-published read
-- functions"): the Market bootstrap policy candidate generation of the session Tenant and seller. The only writer of
-- the candidates a Guest admission reads (persist_market_bootstrap_policy_state) advances it in the same transaction,
-- so a Guest admission made under one generation still holds while the generation is unchanged. A seller without a
-- persisted policy has generation zero. Definer rights: the runtime role has no grant on Customer Context tables;
-- under FORCE RLS the owner-routine policy keeps the definer to the session Tenant, and the explicit predicate to the
-- session Tenant and seller.
CREATE FUNCTION "commerce_customer_context"."guest_admission_generation"()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
SET row_security = on
AS $function$
  SELECT coalesce(own."generation", 0)::bigint
  FROM (
    SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id",
      nullif(current_setting('ontos.legal_entity_id', true), '')::uuid AS "seller_id"
  ) AS session
  LEFT JOIN "commerce_customer_context"."market_bootstrap_policy_candidate_generations" AS own
    ON own."tenant_id" = session."tenant_id" AND own."selling_legal_entity_id" = session."seller_id"
  WHERE session."tenant_id" IS NOT NULL AND session."seller_id" IS NOT NULL;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."guest_admission_generation"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."guest_admission_generation"() TO ontos_runtime;
