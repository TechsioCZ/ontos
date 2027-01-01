-- The variant sales ranking counts distinct orders per variant over whole order histories. Order lines live in the order
-- document, so each order now stores its sold variants and its e-shop beside it; PostgreSQL derives both on every write,
-- so no writer, and no release still serving beside this one, can leave them stale.
-- The columns rewrite the table once under an exclusive lock; never queue readers behind a blocked one for long.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- `{ variant id: code }` of an order: one key per variant, a product sold without variants under its product id. Empty
-- once the ERP credited at least everything it invoiced: every unit came back. The ERP states no returned quantity per
-- line, so an order credited in part keeps all its variants.
CREATE FUNCTION "demo_merchandise"."order_sold_variants"(p_document jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN (
    SELECT bool_and(erp->>'kind' = 'CREDIT_NOTE' OR erp ? 'totalMinor')
       AND sum((erp->>'totalMinor')::numeric) FILTER (WHERE erp->>'kind' = 'INVOICE') > 0
       AND sum((erp->>'totalMinor')::numeric) FILTER (WHERE erp->>'kind' = 'CREDIT_NOTE')
        >= sum((erp->>'totalMinor')::numeric) FILTER (WHERE erp->>'kind' = 'INVOICE')
      FROM jsonb_path_query(p_document, '$.erpState.documents[*]') AS erp
     WHERE erp->>'kind' IN ('INVOICE', 'CREDIT_NOTE')
  ) THEN '{}'::jsonb ELSE coalesce((
    SELECT jsonb_object_agg(coalesce(line->>'variantId', line->>'productId'), line->>'sku')
      FROM jsonb_path_query(p_document, '$.lines[*]') AS line
     WHERE coalesce(line->>'variantId', line->>'productId') IS NOT NULL
  ), '{}'::jsonb) END
$function$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "demo_merchandise"."order_sold_variants"(jsonb) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "demo_merchandise"."order_sold_variants"(jsonb) TO ontos_runtime;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."orders"
  ADD COLUMN "sold_variants" jsonb GENERATED ALWAYS AS ("demo_merchandise"."order_sold_variants"("document")) STORED NOT NULL,
  ADD COLUMN "storefront_app_id" text GENERATED ALWAYS AS ("document"->>'storefrontAppId') STORED;--> statement-breakpoint
CREATE INDEX "demo_merchandise_orders_sales" ON "demo_merchandise"."orders" ("tenant_id","legal_entity_id","storefront_app_id","created_at") WHERE "channel" = 'STOREFRONT' and "status" <> 'CANCELLED' and "removed" = false;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
