CREATE POLICY "assortment_admission_entries_scope_lifecycle_insert" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_admission_set_entries'::regclass) and "assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_entries_scope_lifecycle_select" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR SELECT TO public USING (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_admission_set_entries'::regclass) and "assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_lifecycle_insert" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_admission_sets'::regclass) and "assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_lifecycle_select" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR SELECT TO public USING (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_admission_sets'::regclass) and "assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_binding_end_facts_scope_lifecycle_insert" ON "assortment"."assortment_applicability_binding_end_facts" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_applicability_binding_end_facts'::regclass) and "assortment"."assortment_applicability_binding_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_binding_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_closed_boundaries_scope_lifecycle_insert" ON "assortment"."assortment_closed_boundaries" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_closed_boundaries'::regclass) and "assortment"."assortment_closed_boundaries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundaries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_boundary_end_facts_scope_lifecycle_insert" ON "assortment"."assortment_closed_boundary_end_facts" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_closed_boundary_end_facts'::regclass) and "assortment"."assortment_closed_boundary_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundary_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_lifecycle_insert" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_collection_revisions'::regclass) and "assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_lifecycle_select" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR SELECT TO public USING (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_collection_revisions'::regclass) and "assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_retirement_facts_scope_lifecycle_insert" ON "assortment"."assortment_rule_retirement_facts" AS PERMISSIVE FOR INSERT TO public WITH CHECK (session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.assortment_rule_retirement_facts'::regclass) and "assortment"."assortment_rule_retirement_facts"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null);--> statement-breakpoint
CREATE FUNCTION assortment.retire_rule(p_tenant uuid, p jsonb)
RETURNS TABLE(accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()
     OR trust.current_legal_entity_id() IS NOT NULL THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO assortment.assortment_rule_retirement_facts
    (tenant_id, stable_rule_id, effective_at,
     action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, (p->>'target')::uuid, (p->>'effectiveAt')::timestamptz,
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assortment.retire_rule(uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION assortment.end_binding(p_tenant uuid, p_seller uuid, p jsonb)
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
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assortment.end_binding(uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION assortment.end_boundary(p_tenant uuid, p_seller uuid, p jsonb)
RETURNS TABLE(accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()
     OR p_seller IS NULL OR p_seller IS DISTINCT FROM trust.current_legal_entity_id() THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO assortment.assortment_closed_boundary_end_facts
    (tenant_id, legal_entity_id, closed_boundary_id, effective_at, basis_fingerprint,
     action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, p_seller, (p->>'target')::uuid, (p->>'effectiveAt')::timestamptz, p->>'basis',
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assortment.end_boundary(uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION assortment.create_boundary(p_tenant uuid, p_seller uuid, p jsonb)
RETURNS TABLE(boundary_id uuid, revision_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
DECLARE
  v_boundary uuid := gen_random_uuid();
  v_revision uuid := gen_random_uuid();
  v_set uuid := gen_random_uuid();
BEGIN
  IF session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()
     OR p_seller IS NULL OR p_seller IS DISTINCT FROM trust.current_legal_entity_id() THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO assortment.assortment_closed_boundaries
    (tenant_id, legal_entity_id, closed_boundary_id, subject_kind, subject_resource_id, purpose, channel_resource_id,
     market_resource_id, storefront_resource_id, effective_from, semantic_fingerprint,
     action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, p_seller, v_boundary, p->>'subjectKind', p->>'subjectId', p->>'purpose', p->>'channel',
          p->>'market', p->>'storefront', (p->>'effectiveFrom')::timestamptz, p->>'fingerprint',
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  INSERT INTO assortment.assortment_collection_revisions
    (tenant_id, legal_entity_id, collection_revision_id, collection_kind, aggregate_id, purpose, revision,
     member_count, completeness, content_hash, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, p_seller, v_revision, 'CLOSED_BOUNDARY_ADMISSION_SET', v_boundary, p->>'purpose', 1,
          jsonb_array_length(p->'entries'), 'COMPLETE', p->>'contentHash',
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  INSERT INTO assortment.assortment_admission_sets
    (tenant_id, legal_entity_id, admission_set_id, closed_boundary_id, purpose, set_kind, collection_revision_id,
     action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  VALUES (p_tenant, p_seller, v_set, v_boundary, p->>'purpose', p->>'setKind', v_revision,
          (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason');
  INSERT INTO assortment.assortment_admission_set_entries
    (tenant_id, legal_entity_id, admission_set_id, coverage_kind, target_owner_module_id, target_resource_id,
     target_resource_type, ordinal, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
  SELECT p_tenant, p_seller, v_set, entry->>'kind', entry->>'moduleId', entry->>'id', entry->>'type', position_no - 1,
         (p->>'action')::uuid, (p->>'actor')::uuid, p->>'action', p->>'provenance', p->>'reason'
    FROM jsonb_array_elements(p->'entries') WITH ORDINALITY AS members(entry, position_no);
  RETURN QUERY SELECT v_boundary, v_revision;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assortment.create_boundary(uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION assortment.lock_binding(p_tenant uuid, p_seller uuid, p_binding uuid)
RETURNS TABLE(accepted boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()
     OR p_seller IS NULL OR p_seller IS DISTINCT FROM trust.current_legal_entity_id() THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  -- End and Replace serialize on the same immutable binding without granting UPDATE on it.
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws('|', 'binding', p_tenant, p_seller, p_binding), 0));
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION assortment.lock_binding(uuid,uuid,uuid) FROM PUBLIC;
