-- The Applicability Bindings and Closed Assortment Boundaries a staff member may find in OntOS staff search, as
-- owner-published read functions (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"): Core's staff page
-- statement calls them inside its own snapshot as one conjunct of an owner-checked unit, so a record the owner does not
-- admit never leaves PostgreSQL and every count is exact. Core has already decided the caller's grant of the record's
-- staff detail read in the record's company; each function answers the owner's own currentness, the rule of that read:
-- the records of the session's Tenant and Legal Entity whose effective start has come and whose end has not. They
-- answer only the scope the caller's transaction installed, never an argument; without a selected Legal Entity they
-- answer nothing. The principal is the caller Core asks for; the owner rule does not vary by caller.
CREATE FUNCTION "assortment"."staff_search_visible_applicability_bindings"(p_principal_id uuid)
RETURNS SETOF text
LANGUAGE sql
STABLE
PARALLEL SAFE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $function$
  SELECT binding.applicability_binding_id::text
  FROM assortment.assortment_applicability_bindings AS binding
  WHERE p_principal_id IS NOT NULL
    AND binding.tenant_id = nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid
    AND binding.legal_entity_id = nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid
    AND binding.effective_from <= pg_catalog.statement_timestamp()
    AND NOT EXISTS (
      SELECT 1
      FROM assortment.assortment_applicability_binding_end_facts AS binding_end
      WHERE binding_end.tenant_id = binding.tenant_id
        AND binding_end.legal_entity_id = binding.legal_entity_id
        AND binding_end.applicability_binding_id = binding.applicability_binding_id
        AND binding_end.effective_at <= pg_catalog.statement_timestamp()
    )
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."staff_search_visible_applicability_bindings"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."staff_search_visible_applicability_bindings"(uuid) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."staff_search_visible_closed_boundaries"(p_principal_id uuid)
RETURNS SETOF text
LANGUAGE sql
STABLE
PARALLEL SAFE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $function$
  SELECT boundary.closed_boundary_id::text
  FROM assortment.assortment_closed_boundaries AS boundary
  WHERE p_principal_id IS NOT NULL
    AND boundary.tenant_id = nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid
    AND boundary.legal_entity_id = nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid
    AND boundary.effective_from <= pg_catalog.statement_timestamp()
    AND NOT EXISTS (
      SELECT 1
      FROM assortment.assortment_closed_boundary_end_facts AS boundary_end
      WHERE boundary_end.tenant_id = boundary.tenant_id
        AND boundary_end.legal_entity_id = boundary.legal_entity_id
        AND boundary_end.closed_boundary_id = boundary.closed_boundary_id
        AND boundary_end.effective_at <= pg_catalog.statement_timestamp()
    )
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."staff_search_visible_closed_boundaries"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."staff_search_visible_closed_boundaries"(uuid) TO "ontos_runtime";
--> statement-breakpoint
-- The Applicability Bindings and Closed Assortment Boundaries of every company of the session's Tenant, for the
-- Tenant-wide rebuild of their staff search entries by the Assortment request identity (the rebuild Action runs
-- Tenant-wide, and a Tenant-wide request session reads no company's records). Each answers only the Tenant the caller's
-- transaction installed and only without a selected company; any other call is refused.
CREATE FUNCTION "assortment"."staff_search_applicability_bindings"(p_tenant_id uuid)
RETURNS TABLE(
  applicability_binding_id uuid,
  legal_entity_id uuid,
  binding_kind text,
  channel_resource_id text,
  customer_group_resource_id text,
  market_resource_id text,
  storefront_resource_id text,
  subject_kind text,
  subject_resource_id text,
  revision_number integer,
  stable_code text,
  ends_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS NULL
      OR p_tenant_id::text IS DISTINCT FROM pg_catalog.current_setting('ontos.tenant_id', true)
      OR nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Assortment staff search rebuild scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT binding.applicability_binding_id, binding.legal_entity_id, binding.binding_kind, binding.channel_resource_id,
    binding.customer_group_resource_id, binding.market_resource_id, binding.storefront_resource_id,
    binding.subject_kind, binding.subject_resource_id, revision.revision_number, rule.stable_code,
    binding_end.effective_at
  FROM assortment.assortment_applicability_bindings AS binding
  JOIN assortment.assortment_rule_revisions AS revision
    ON revision.tenant_id = binding.tenant_id AND revision.rule_revision_id = binding.rule_revision_id
  JOIN assortment.assortment_stable_rules AS rule
    ON rule.tenant_id = revision.tenant_id AND rule.stable_rule_id = revision.stable_rule_id
  LEFT JOIN assortment.assortment_applicability_binding_end_facts AS binding_end
    ON binding_end.tenant_id = binding.tenant_id
    AND binding_end.legal_entity_id = binding.legal_entity_id
    AND binding_end.applicability_binding_id = binding.applicability_binding_id
  WHERE binding.tenant_id = p_tenant_id
  ORDER BY binding.applicability_binding_id;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."staff_search_applicability_bindings"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."staff_search_applicability_bindings"(uuid) TO "assortment_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."staff_search_closed_boundaries"(p_tenant_id uuid)
RETURNS TABLE(
  closed_boundary_id uuid,
  legal_entity_id uuid,
  subject_kind text,
  subject_resource_id text,
  purpose text,
  channel_resource_id text,
  market_resource_id text,
  storefront_resource_id text,
  ends_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS NULL
      OR p_tenant_id::text IS DISTINCT FROM pg_catalog.current_setting('ontos.tenant_id', true)
      OR nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Assortment staff search rebuild scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT boundary.closed_boundary_id, boundary.legal_entity_id, boundary.subject_kind, boundary.subject_resource_id,
    boundary.purpose, boundary.channel_resource_id, boundary.market_resource_id, boundary.storefront_resource_id,
    boundary_end.effective_at
  FROM assortment.assortment_closed_boundaries AS boundary
  LEFT JOIN assortment.assortment_closed_boundary_end_facts AS boundary_end
    ON boundary_end.tenant_id = boundary.tenant_id
    AND boundary_end.legal_entity_id = boundary.legal_entity_id
    AND boundary_end.closed_boundary_id = boundary.closed_boundary_id
  WHERE boundary.tenant_id = p_tenant_id
  ORDER BY boundary.closed_boundary_id;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."staff_search_closed_boundaries"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."staff_search_closed_boundaries"(uuid) TO "assortment_runtime";
