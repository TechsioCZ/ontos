-- Accepted stock is recorded for its copy when its import is admitted, before Inventory is asked, and stays until the
-- shop took it: neither a restart nor the time since loses it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "admission_id" uuid;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "asked_effect_id" uuid;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "attempt_digest" text;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "attempt_id" text;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD COLUMN "attempt_observed_at" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "symmy_shop_copies_stock_uq" ON "symmy_integration"."shop_copies" ("tenant_id","asked_effect_id","legal_entity_id") WHERE "asked_effect_id" is not null;--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD CONSTRAINT "symmy_shop_copies_stock_ck" CHECK (("admission_id" is null) = ("asked_at" is null)
        and ("asked_effect_id" is null) = ("asked_at" is null)
        and ("asked_at" is null or ("codes" is not null and "job_id" is null)));--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" DROP CONSTRAINT "symmy_shop_copies_state_ck", ADD CONSTRAINT "symmy_shop_copies_state_ck" CHECK ("state" in ('due', 'failed', 'differs', 'sent', 'answered'));--> statement-breakpoint
ALTER TABLE "symmy_integration"."shop_copies" ADD CONSTRAINT "symmy_shop_copies_attempt_ck" CHECK (("state" = 'sent') = ("attempt_id" is not null)
        and ("state" = 'sent') = ("attempt_digest" is not null)
        and ("state" = 'sent') = ("attempt_observed_at" is not null)
        and ("state" not in ('sent', 'answered') or ("catalog_product_id" is not null and "codes" is null)));--> statement-breakpoint
-- A product has one last write: two runs that send it meet in this row, also when the shop has answered it.
CREATE UNIQUE INDEX "symmy_shop_copies_sent_uq" ON "symmy_integration"."shop_copies" ("tenant_id","legal_entity_id","principal_id","catalog_product_id") WHERE "state" in ('sent', 'answered');--> statement-breakpoint
CREATE FUNCTION symmy_integration.queue_stock_copy() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  INSERT INTO symmy_integration.shop_copies
    (tenant_id, legal_entity_id, principal_id, admission_id, asked_effect_id, codes, asked_at, created_at)
  SELECT a.tenant_id, company.legal_entity_id, a.principal_id, a.admission_id, (item #>> '{effects,0,ref,effectId}')::uuid,
    ARRAY[item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}'], clock_timestamp(), a.admitted_at
  FROM symmy_integration.sync_admissions a
  -- The stock route names no company: Inventory is the tenant's. The stock belongs to the shop of each company the same
  -- integration has an active products route for, once, and a route that does name a company to that one alone.
  JOIN (
    SELECT DISTINCT r.tenant_id, r.principal_id, r.legal_entity_id FROM symmy_integration.job_routes r
    WHERE r.route_key = 'productsBatch' AND r.active AND r.legal_entity_id IS NOT NULL
  ) company ON company.tenant_id = a.tenant_id AND company.principal_id = a.principal_id
    AND (a.legal_entity_id IS NULL OR a.legal_entity_id = company.legal_entity_id)
  CROSS JOIN LATERAL jsonb_array_elements(a.execution_plan -> 'items') item
  WHERE a.tenant_id = NEW.tenant_id AND a.admission_id = NEW.admission_id AND a.route_key = 'inventoryStockBatch'
    AND a.retention_receipt IS NULL
    AND item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}' IS NOT NULL
  -- The same import sent again asks Inventory again: a new id, so a copy that read the row before settles nothing. The
  -- row keeps its age.
  ON CONFLICT (tenant_id, asked_effect_id, legal_entity_id) WHERE asked_effect_id IS NOT NULL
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
    (tenant_id, legal_entity_id, principal_id, admission_id, asked_effect_id, codes, asked_at, created_at)
SELECT a.tenant_id, company.legal_entity_id, a.principal_id, a.admission_id, (item #>> '{effects,0,ref,effectId}')::uuid,
  ARRAY[item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}'], clock_timestamp(), a.admitted_at
FROM symmy_integration.sync_admissions a
JOIN (
  SELECT DISTINCT r.tenant_id, r.principal_id, r.legal_entity_id FROM symmy_integration.job_routes r
  WHERE r.route_key = 'productsBatch' AND r.active AND r.legal_entity_id IS NOT NULL
) company ON company.tenant_id = a.tenant_id AND company.principal_id = a.principal_id
  AND (a.legal_entity_id IS NULL OR a.legal_entity_id = company.legal_entity_id)
CROSS JOIN LATERAL jsonb_array_elements(a.execution_plan -> 'items') item
WHERE a.route_key = 'inventoryStockBatch' AND a.retention_receipt IS NULL
  -- Also an old import that was sent again lately: Inventory was asked again then.
  AND (a.admitted_at >= clock_timestamp() - interval '30 minutes' OR (a.tenant_id, a.admission_id) IN (
    SELECT s.tenant_id, s.admission_id
    FROM core.action_invocations i
    JOIN symmy_integration.sync_admission_attempts s
      ON s.tenant_id = i.tenant_id AND s.invocation_id = i.action_invocation_id
    WHERE i.started_at >= clock_timestamp() - interval '30 minutes'
      AND i.tenant_id IN (SELECT tenant_id FROM symmy_integration.job_routes WHERE route_key = 'productsBatch' AND active)
  ))
  AND item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}' IS NOT NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
