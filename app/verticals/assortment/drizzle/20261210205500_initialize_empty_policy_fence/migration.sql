CREATE OR REPLACE FUNCTION "assortment"."lock_decision_set_fence"(p_tenant_id uuid)
RETURNS TABLE(generation uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF (CASE WHEN SESSION_USER = 'assortment_runtime' THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END) IS DISTINCT FROM p_tenant_id::text THEN
    RAISE EXCEPTION 'Assortment decision-set fence scope mismatch';
  END IF;

  RETURN QUERY
  SELECT fence.generation
    FROM "assortment"."assortment_decision_set_fences" AS fence
   WHERE fence.tenant_id = p_tenant_id
   FOR SHARE;
  IF FOUND THEN
    RETURN;
  END IF;

  -- A tenant with no policy facts still has an empty policy to prove. Create its
  -- first generation under the same tenant scope and lock used for populated policies.
  INSERT INTO "assortment"."assortment_decision_set_fences" (tenant_id)
  VALUES (p_tenant_id)
  ON CONFLICT (tenant_id) DO NOTHING;

  RETURN QUERY
  SELECT fence.generation
    FROM "assortment"."assortment_decision_set_fences" AS fence
   WHERE fence.tenant_id = p_tenant_id
   FOR SHARE;
END;
$$;
