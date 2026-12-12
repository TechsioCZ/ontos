-- Staff search finds every Applicability Binding and Closed Assortment Boundary of the session's company, scheduled,
-- current or ended alike: their dates are shown by the staff detail read, never a visibility rule. The functions keep
-- deciding who may see a record (the session's Tenant and company, after Core's grant of the record's staff read);
-- without a selected company they answer nothing.
CREATE OR REPLACE FUNCTION "assortment"."staff_search_visible_applicability_bindings"(p_principal_id uuid)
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
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."staff_search_visible_closed_boundaries"(p_principal_id uuid)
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
$function$;
