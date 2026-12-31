ALTER TABLE "inventory"."source_provisioning_policies" ADD COLUMN "additional_units" jsonb;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "inventory"."reject_source_provisioning_mutation"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Only the table owner can seal the second version once. Runtime writers cannot extend a policy.
  IF TG_TABLE_NAME = 'source_provisioning_policies' AND TG_OP = 'UPDATE'
    AND pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = TG_RELID), 'USAGE') THEN
    IF OLD.additional_units IS NULL AND jsonb_typeof(NEW.additional_units) = 'array'
      AND jsonb_array_length(NEW.additional_units) BETWEEN 1 AND 50
      AND to_jsonb(OLD) - 'additional_units' = to_jsonb(NEW) - 'additional_units' THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_immutable_ck',
    MESSAGE = 'Source provisioning policy and receipt history are immutable';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "inventory"."enforce_source_provisioning_scope"() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  policy inventory.source_provisioning_policies%ROWTYPE;
  config inventory.backend_configurations%ROWTYPE;
  item inventory.stock_items%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'source_provisioning_policies' THEN
    SELECT * INTO config FROM inventory.backend_configurations
      WHERE tenant_id = NEW.tenant_id AND configuration_id = NEW.owner_configuration_id FOR SHARE;
    IF NOT FOUND OR config.customer_configuration_id IS DISTINCT FROM NEW.customer_configuration_id
      OR config.backend_kind IS DISTINCT FROM NEW.issuer_backend_kind
      OR config.backend_id IS DISTINCT FROM NEW.issuer_backend_id
      OR config.selected_at IS DISTINCT FROM NEW.effective_from
      OR NEW.effective_from > NEW.defined_at THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_owner_ck',
        MESSAGE = 'Source provisioning policy must retain the selected backend authority';
    END IF;
  ELSIF TG_TABLE_NAME = 'source_provisioning_policy_locations' THEN
    PERFORM 1 FROM inventory.stock_locations
      WHERE tenant_id = NEW.tenant_id AND stock_location_id = NEW.stock_location_id AND lifecycle_state = 'ACTIVE'
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_location_ck',
        MESSAGE = 'Source provisioning requires an active same-tenant Stock Location';
    END IF;
  ELSE
    SELECT * INTO policy FROM inventory.source_provisioning_policies
      WHERE tenant_id = NEW.tenant_id AND policy_id = NEW.policy_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_receipt_scope_ck',
        MESSAGE = 'Source provisioning receipt requires its same-tenant policy';
    END IF;
    SELECT * INTO item FROM inventory.stock_items
      WHERE tenant_id = NEW.tenant_id AND stock_item_id = NEW.stock_item_id;
    IF NOT FOUND OR item.lifecycle_state IS DISTINCT FROM 'CURRENT'
      OR item.stock_unit_tenant_id IS DISTINCT FROM NEW.tenant_id
      OR item.stock_unit_resource_id::text IS DISTINCT FROM NEW.input_json #>> '{expectedPolicy,unitRef,resourceId}'
      OR NEW.input_json #>> '{policyRef,tenantId}' IS DISTINCT FROM NEW.tenant_id::text
      OR NEW.input_json #>> '{policyRef,resourceId}' IS DISTINCT FROM NEW.policy_id::text
      OR NEW.input_json ->> 'itemKey' IS DISTINCT FROM NEW.item_key
      OR NEW.input_json #>> '{exactSelectionMeaning,id}' IS DISTINCT FROM item.exact_selection_meaning_id
      OR NEW.input_json #>> '{exactSelectionMeaning,kind}' IS DISTINCT FROM item.exact_selection_kind
      OR NEW.input_json #>> '{catalogSelection,productRef,tenantId}' IS DISTINCT FROM NEW.tenant_id::text
      OR NEW.provisioning_json -> 'policyRef' IS DISTINCT FROM NEW.input_json -> 'policyRef'
      OR NEW.provisioning_json ->> 'itemKey' IS DISTINCT FROM NEW.item_key
      OR NEW.provisioning_json #>> '{stockItem,ref,resourceId}' IS DISTINCT FROM NEW.stock_item_id::text
      OR NEW.provisioning_json #>> '{stockItem,ref,tenantId}' IS DISTINCT FROM NEW.tenant_id::text
      OR jsonb_typeof(NEW.provisioning_json -> 'positions') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_receipt_scope_ck',
        MESSAGE = 'Source provisioning receipt must retain exact policy, item, tenant and input';
    END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(NEW.provisioning_json -> 'positions')) IS DISTINCT FROM
      (SELECT count(*) FROM inventory.source_provisioning_policy_locations WHERE tenant_id = NEW.tenant_id AND policy_id = NEW.policy_id)
      OR EXISTS (
        SELECT 1 FROM inventory.source_provisioning_policy_locations allowed
        WHERE allowed.tenant_id = NEW.tenant_id AND allowed.policy_id = NEW.policy_id AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(NEW.provisioning_json -> 'positions') part
          JOIN inventory.stock_positions position ON position.stock_position_id::text = part #>> '{positionRef,resourceId}'
          WHERE part ->> 'locationKey' = allowed.location_key
            AND part #>> '{positionRef,tenantId}' = NEW.tenant_id::text
            AND part #>> '{stockLocationRef,tenantId}' = NEW.tenant_id::text
            AND part #>> '{stockLocationRef,resourceId}' = allowed.stock_location_id::text
            AND position.tenant_id = NEW.tenant_id AND position.stock_item_id = NEW.stock_item_id
            AND position.stock_location_id = allowed.stock_location_id AND position.lifecycle_state = 'CURRENT'
            AND position.owner_configuration_id = policy.owner_configuration_id
            AND position.customer_configuration_id = policy.customer_configuration_id
            AND position.stock_unit_resource_id = item.stock_unit_resource_id
            AND position.stock_unit_tenant_id = NEW.tenant_id AND position.stock_unit_module_id = 'commerce.catalog'
            AND position.stock_unit_resource_type = 'commerce.catalog.product-unit'
        )
      ) OR NOT EXISTS (
        SELECT 1 FROM inventory.catalog_to_stock_bindings binding
        WHERE binding.tenant_id = NEW.tenant_id AND binding.stock_item_id = NEW.stock_item_id
          AND binding.binding_id::text = NEW.provisioning_json #>> '{binding,ref,resourceId}'
          AND NEW.provisioning_json #>> '{binding,ref,tenantId}' = NEW.tenant_id::text
          AND binding.catalog_selection = NEW.input_json -> 'catalogSelection'
          AND binding.exact_selection_meaning_id = item.exact_selection_meaning_id
          AND binding.exact_selection_kind = item.exact_selection_kind
      ) OR NOT EXISTS (
        SELECT 1 FROM inventory.external_stock_correlations correlation
        WHERE correlation.tenant_id = NEW.tenant_id AND correlation.stock_item_id = NEW.stock_item_id
          AND correlation.correlation_id::text = NEW.provisioning_json #>> '{itemCorrelation,ref,resourceId}'
          AND NEW.provisioning_json #>> '{itemCorrelation,ref,tenantId}' = NEW.tenant_id::text
          AND correlation.identifier_kind = 'ITEM' AND correlation.external_value = NEW.item_key
          AND correlation.customer_configuration_id = policy.customer_configuration_id
          AND correlation.issuer_backend_kind = policy.issuer_backend_kind AND correlation.issuer_backend_id = policy.issuer_backend_id
          AND correlation.namespace = policy.namespace AND correlation.external_scope = policy.external_scope
          AND correlation.effective_from <= NEW.recorded_at
          AND (correlation.effective_to IS NULL OR correlation.effective_to > NEW.recorded_at)
      ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_receipt_scope_ck',
        MESSAGE = 'Source provisioning receipt requires every exact Position, binding and effective ITEM correlation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION inventory.enforce_source_provisioning_manifest() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  policy inventory.source_provisioning_policies%ROWTYPE;
  expected jsonb;
BEGIN
  IF TG_TABLE_NAME = 'source_provisioning_policies' THEN
    -- Materialize every declared pair immediately. The normalized rows keep their FKs and active-location checks.
    INSERT INTO inventory.source_provisioning_policy_locations(tenant_id, policy_id, location_key, stock_location_id)
      SELECT NEW.tenant_id, NEW.policy_id, part ->> 'locationKey', (part #>> '{stockLocationRef,resourceId}')::uuid
      FROM jsonb_array_elements(NEW.declared_locations) part;
    RETURN NEW;
  END IF;
  SELECT * INTO policy FROM inventory.source_provisioning_policies
    WHERE tenant_id = NEW.tenant_id AND policy_id = NEW.policy_id;
  IF TG_TABLE_NAME = 'source_provisioning_policy_locations' THEN
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy.declared_locations) part
      WHERE part = jsonb_build_object('locationKey', NEW.location_key, 'stockLocationRef', jsonb_build_object(
        'moduleId', 'commerce.inventory', 'resourceId', NEW.stock_location_id,
        'resourceType', 'commerce.inventory.stock-location', 'tenantId', NEW.tenant_id))
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_manifest_ck',
        MESSAGE = 'Stock Location is not declared by this immutable policy';
    END IF;
  ELSE
    expected := NEW.input_json -> 'expectedPolicy';
    IF (expected #>> '{unitRef,resourceId}' IS DISTINCT FROM policy.unit_resource_id::text AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy.additional_units) part WHERE part -> 'unitRef' = expected -> 'unitRef'
    )) OR expected - 'locations' IS DISTINCT FROM jsonb_build_object(
      'customerConfigurationId', policy.customer_configuration_id, 'externalScope', policy.external_scope,
      'issuer', jsonb_build_object('backendKind', policy.issuer_backend_kind, 'backendId', policy.issuer_backend_id),
      'namespace', policy.namespace, 'unitRef', jsonb_build_object('moduleId', 'commerce.catalog',
        'resourceId', expected #>> '{unitRef,resourceId}', 'resourceType', 'commerce.catalog.product-unit', 'tenantId', policy.tenant_id))
      OR jsonb_typeof(expected -> 'locations') IS DISTINCT FROM 'array'
      OR NOT ((expected -> 'locations') @> policy.declared_locations AND (expected -> 'locations') <@ policy.declared_locations)
      OR jsonb_array_length(expected -> 'locations') IS DISTINCT FROM jsonb_array_length(policy.declared_locations) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'inventory_source_provisioning_manifest_ck',
        MESSAGE = 'Provisioning receipt must retain the exact enrolled policy terms';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
