-- A price changed in Pricing itself, without an import, becomes due for its copy into the shop.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "catalog_product_id" uuid;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "check_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD CONSTRAINT "symmy_shop_copies_product_ck" CHECK ("catalog_product_id" is null or ("job_id" is null and "codes" is null));--> statement-breakpoint
-- A row is due once the price is Current: a scheduled price waits in its row, any other for 10 seconds, so the variants
-- one edit changes are copied together. A currency change has no product: its row asks for a copy of every product.
CREATE FUNCTION symmy_integration.record_symmy_price_change(p_tenant uuid, p_company uuid, p_change jsonb)
RETURNS TABLE(recorded integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE
  v_earliest timestamptz := clock_timestamp() + interval '10 seconds';
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_company IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid THEN
    RAISE EXCEPTION 'company scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_change ->> '_tag' IS NULL OR p_change ->> '_tag' NOT IN ('PRODUCT', 'EVERY_PRODUCT') THEN
    RAISE EXCEPTION 'unknown price change' USING ERRCODE = '22023';
  END IF;
  IF (p_change ->> '_tag' = 'PRODUCT' AND (p_change ->> 'sellingLegalEntityId')::uuid IS DISTINCT FROM p_company)
    OR NOT EXISTS (
      SELECT 1 FROM symmy_integration.job_routes r
      WHERE r.tenant_id = p_tenant AND r.legal_entity_id = p_company AND r.route_key = 'productsBatch' AND r.active
    ) THEN
    RETURN QUERY SELECT 0;
    RETURN;
  END IF;
  INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, catalog_product_id, prices, created_at, retry_at)
  SELECT p_tenant, p_company, (p_change #>> '{productRef,resourceId}')::uuid,
    coalesce((p_change ->> 'prices')::integer, 0), change.moment, change.moment
  FROM (
    SELECT DISTINCT greatest(instant.value::timestamptz, v_earliest) AS moment
    FROM jsonb_array_elements_text(p_change -> 'currentAt') AS instant(value)
  ) change;
  GET DIAGNOSTICS recorded = ROW_COUNT;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.record_symmy_price_change(uuid,uuid,jsonb) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.record_symmy_price_change(uuid,uuid,jsonb) TO ontos_runtime;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
