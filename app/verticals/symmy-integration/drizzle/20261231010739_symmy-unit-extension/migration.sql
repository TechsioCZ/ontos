-- Only the first addition of a unit dictionary to an existing source is compatible.
-- Compare the entire remaining plan, including issuer, operation order and default unit.
CREATE FUNCTION symmy_integration.is_unit_extension(route_key text, previous jsonb, proposed jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT route_key IN ('productsBatch', 'inventoryStockBatch')
    AND jsonb_typeof(previous #> '{inventorySource,unitRef}') = 'object'
    AND previous #> '{inventorySource,additionalUnits}' IS NULL
    AND jsonb_typeof(proposed #> '{inventorySource,additionalUnits}') = 'array'
    AND proposed #> '{inventorySource,additionalUnits}' <> '[]'::jsonb
    AND proposed #- '{inventorySource,additionalUnits}' = previous
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.is_unit_extension(text,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.publish_route_execution_gate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE replace_enrollment boolean := true;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
    replace_enrollment := (OLD.active AND NOT NEW.active) OR (pg_catalog.to_jsonb(NEW) - 'active' - 'change_token')
      IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'active' - 'change_token');
    -- The change token advances, but no existing execution plan is reinterpreted. In particular
    -- a stop, selector change or fixture removal can never enter this branch.
    IF OLD.active AND NEW.active AND
       (to_jsonb(NEW) - 'fixture_plan' - 'change_token') = (to_jsonb(OLD) - 'fixture_plan' - 'change_token') AND
       symmy_integration.is_unit_extension(OLD.route_key, OLD.fixture_plan, NEW.fixture_plan) THEN
      replace_enrollment := false;
    END IF;
  END IF;
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD.tenant_id,OLD.route_id) IS DISTINCT FROM (NEW.tenant_id,NEW.route_id)) THEN
    PERFORM trust.publish_source_execution_gate(OLD.tenant_id,OLD.route_id,'integration.symmy',OLD.principal_id,
      OLD.legal_entity_id,OLD.route_revision,OLD.mapping_version,false,true);
  END IF;
  IF TG_OP<>'DELETE' THEN
    -- Reestablish the immutable policy in schema-only restores before any route can admit work.
    IF TG_OP='INSERT' THEN
      PERFORM trust.register_source_execution_gated_action('integration.symmy.admit-symmy-job','integration.symmy');
      PERFORM trust.register_source_execution_gated_action('integration.symmy.admit-symmy-sync','integration.symmy');
    END IF;
    PERFORM trust.publish_source_execution_gate(NEW.tenant_id,NEW.route_id,'integration.symmy',NEW.principal_id,
      NEW.legal_entity_id,NEW.route_revision,NEW.mapping_version,NEW.active,replace_enrollment);
  END IF;
  IF TG_OP='UPDATE' AND replace_enrollment AND 'ERP_MEMBERSHIP_V1'=ANY(OLD.fixture_ids) THEN
    -- Publication has acquired the exclusive gate lock, draining all previous-epoch Commerce writes.
    PERFORM symmy_integration.settle_fenced_membership_orders(OLD.tenant_id,OLD.route_id);
  END IF;
  RETURN NULL;
END $$;
