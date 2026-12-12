-- The Assortment worker login (assortment_worker) builds Assortment's staff search units for the migrator's release
-- step, tenant-wide under its session scope, as the Party Registry worker builds Party's: Core binds it to
-- commerce.assortment, the only writer it may write as, and admits its session-set scope, as for the Party worker.
CREATE OR REPLACE FUNCTION core.search_structured_staff_admit(p_tenant_id uuid, p_writer_module_key text)
RETURNS TABLE(tenant_id uuid, legal_entity_id uuid) LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tenant_id uuid := trust.current_tenant_id();
  v_legal_entity_id uuid := trust.current_legal_entity_id();
  v_bound_module_key text;
BEGIN
  IF v_tenant_id IS NULL THEN
    IF SESSION_USER::text NOT IN ('ontos_runtime', 'party_registry_worker', 'assortment_worker') THEN
      RAISE EXCEPTION 'staff search write requires an established gateway scope' USING ERRCODE = '42501';
    END IF;
    v_tenant_id := NULLIF(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid;
    v_legal_entity_id := NULLIF(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid;
  END IF;
  IF p_tenant_id IS NULL OR v_tenant_id IS NULL OR v_tenant_id <> p_tenant_id THEN
    RAISE EXCEPTION 'staff search write is outside the established tenant scope' USING ERRCODE = '42501';
  END IF;
  v_bound_module_key := CASE SESSION_USER::text
    WHEN 'party_registry_runtime' THEN 'party.registry'
    WHEN 'party_registry_worker' THEN 'party.registry'
    WHEN 'assortment_runtime' THEN 'commerce.assortment'
    WHEN 'assortment_worker' THEN 'commerce.assortment'
  END;
  IF p_writer_module_key IS NULL
    OR (SESSION_USER::text = 'ontos_runtime' AND p_writer_module_key IN ('party.registry', 'commerce.assortment'))
    OR (SESSION_USER::text <> 'ontos_runtime' AND v_bound_module_key IS DISTINCT FROM p_writer_module_key) THEN
    RAISE EXCEPTION 'staff search writer is not bound to this database identity' USING ERRCODE = '42501';
  END IF;
  tenant_id := v_tenant_id;
  legal_entity_id := v_legal_entity_id;
  RETURN NEXT;
END $$;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_staff_scope(uuid, text, text, text), core.search_structured_staff_prepare(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid), core.search_structured_staff_write(uuid, bigint, text, text, text, text, bigint, text, bigint, uuid, jsonb), core.search_structured_staff_change_epoch(uuid, bigint, text, text, text, text, text, bigint, bigint), core.search_structured_staff_keys(uuid, bigint, text, text, text, text, jsonb) TO assortment_worker;
