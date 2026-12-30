-- A catalogue page asks one question of up to 100 variants. One round trip per variant made its time grow with every
-- statement's latency, so each question is asked once for the whole page. The answers are those of the one-item routine,
-- in the order asked.
CREATE FUNCTION pricing.lookup_exact_current_prices_v1(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_inputs jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(pg_catalog.jsonb_agg(answer.payload ORDER BY asked.position), '[]'::jsonb)
    FROM pg_catalog.jsonb_array_elements(p_inputs) WITH ORDINALITY AS asked(input, position)
   CROSS JOIN LATERAL pricing.lookup_exact_current_price_v2(p_tenant_id, p_legal_entity_id, asked.input) AS answer;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pricing.lookup_exact_current_prices_v1(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pricing.lookup_exact_current_prices_v1(uuid, uuid, jsonb) TO ontos_runtime;
--> statement-breakpoint
-- Each Price keeps its own proof receipt, exactly as when it is asked alone.
CREATE FUNCTION pricing.read_current_quantity_tier_sets_v1(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_inputs jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(pg_catalog.jsonb_agg(answer.payload ORDER BY asked.position), '[]'::jsonb)
    FROM pg_catalog.jsonb_array_elements(p_inputs) WITH ORDINALITY AS asked(input, position)
   CROSS JOIN LATERAL pricing.read_current_quantity_tier_set_v1(p_tenant_id, p_legal_entity_id, asked.input) AS answer;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pricing.read_current_quantity_tier_sets_v1(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pricing.read_current_quantity_tier_sets_v1(uuid, uuid, jsonb) TO ontos_runtime;
