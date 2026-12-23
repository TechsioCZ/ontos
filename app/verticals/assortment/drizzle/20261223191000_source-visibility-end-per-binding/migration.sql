-- A source visibility action can end several bindings. Ordinary End and Replace keep their action key.
CREATE OR REPLACE FUNCTION assortment.end_binding(p_tenant uuid, p_seller uuid, p jsonb)
RETURNS TABLE(accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()
     OR p_seller IS NULL OR p_seller IS DISTINCT FROM trust.current_legal_entity_id() THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO assortment.assortment_applicability_binding_end_facts
    (tenant_id, legal_entity_id, applicability_binding_id, effective_at,
     action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, p_seller, (p->>'target')::uuid, (p->>'effectiveAt')::timestamptz,
          (p->>'action')::uuid, (p->>'actor')::uuid,
          CASE WHEN p->'sourceVisibility' = 'true'::jsonb AND starts_with(p->>'provenance', 'source-visibility:')
            THEN (p->>'action')::uuid::text || ':end-' || (p->>'target')::uuid::text
            ELSE p->>'action' END,
          p->>'provenance', p->>'reason');
  RETURN QUERY SELECT true;
END;
$$;
