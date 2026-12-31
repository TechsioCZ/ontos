-- Accepted stock is recorded for its copy when its import is admitted, before Inventory is asked, and stays until the
-- shop took it: neither a restart nor the time since loses it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "admission_id" uuid;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD CONSTRAINT "symmy_shop_copies_stock_ck" CHECK (("admission_id" is null) = ("asked_at" is null)
        and ("asked_at" is null or ("effect_id" is not null and "codes" is not null and "job_id" is null)));--> statement-breakpoint
CREATE FUNCTION symmy_integration.queue_stock_copy() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  INSERT INTO symmy_integration.shop_copies
    (tenant_id, legal_entity_id, principal_id, admission_id, effect_id, codes, asked_at, created_at)
  SELECT a.tenant_id, a.legal_entity_id, a.principal_id, a.admission_id, (item #>> '{effects,0,ref,effectId}')::uuid,
    ARRAY[item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}'], clock_timestamp(), a.admitted_at
  FROM symmy_integration.sync_admissions a
  CROSS JOIN LATERAL jsonb_array_elements(a.execution_plan -> 'items') item
  WHERE a.tenant_id = NEW.tenant_id AND a.admission_id = NEW.admission_id AND a.route_key = 'inventoryStockBatch'
    AND a.retention_receipt IS NULL
    AND item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}' IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM symmy_integration.job_routes r
      WHERE r.tenant_id = a.tenant_id AND r.legal_entity_id = a.legal_entity_id AND r.principal_id = a.principal_id
        AND r.route_key = 'productsBatch' AND r.active
    )
  -- The same import sent again asks Inventory again: a new id, so a copy that read the row before settles nothing. The
  -- row keeps its age.
  ON CONFLICT (tenant_id, effect_id) WHERE effect_id IS NOT NULL
    DO UPDATE SET copy_id = gen_random_uuid(), asked_at = excluded.asked_at, retry_at = clock_timestamp();
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.queue_stock_copy() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_attempt_stock_copy AFTER INSERT ON symmy_integration.sync_admission_attempts
FOR EACH ROW EXECUTE FUNCTION symmy_integration.queue_stock_copy();--> statement-breakpoint
-- What the replaced process may still hold in its memory. Older stock comes with the check of every product.
INSERT INTO symmy_integration.shop_copies
    (tenant_id, legal_entity_id, principal_id, admission_id, effect_id, codes, asked_at, created_at)
SELECT a.tenant_id, a.legal_entity_id, a.principal_id, a.admission_id, (item #>> '{effects,0,ref,effectId}')::uuid,
  ARRAY[item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}'], clock_timestamp(), a.admitted_at
FROM symmy_integration.sync_admissions a
CROSS JOIN LATERAL jsonb_array_elements(a.execution_plan -> 'items') item
WHERE a.route_key = 'inventoryStockBatch' AND a.retention_receipt IS NULL
  AND a.admitted_at >= clock_timestamp() - interval '30 minutes'
  AND item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}' IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM symmy_integration.job_routes r
    WHERE r.tenant_id = a.tenant_id AND r.legal_entity_id = a.legal_entity_id AND r.principal_id = a.principal_id
        AND r.route_key = 'productsBatch' AND r.active
  );--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
