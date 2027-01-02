-- Stock the shop refused waits for a change of its source. The same import sent again is one: its row becomes due again.
CREATE OR REPLACE FUNCTION symmy_integration.queue_stock_copy() RETURNS trigger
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
  -- row keeps its age. Stock the shop refused before is due again too: Inventory can answer with another count now.
  ON CONFLICT (tenant_id, asked_effect_id, legal_entity_id) WHERE asked_effect_id IS NOT NULL
    DO UPDATE SET copy_id = gen_random_uuid(), asked_at = excluded.asked_at, retry_at = clock_timestamp(),
      state = 'due', reason = NULL,
      tries = CASE WHEN shop_copies.state = 'differs' THEN 0 ELSE shop_copies.tries END;
  RETURN NULL;
END
$$;
