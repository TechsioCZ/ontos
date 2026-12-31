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
      OR (item.stock_unit_resource_id::text IS DISTINCT FROM NEW.input_json #>> '{expectedPolicy,unitRef,resourceId}'
        AND NOT (item.stock_unit_resource_id = policy.unit_resource_id AND EXISTS (
          SELECT 1 FROM inventory.source_stock_item_provisionings original
          WHERE original.tenant_id = NEW.tenant_id AND original.policy_id = NEW.policy_id
            AND original.item_key = NEW.item_key AND original.stock_item_id = NEW.stock_item_id
            AND original.provisioning_json #>> '{stockItem,disposition}' = 'ESTABLISHED'
            AND original.input_json -> 'catalogSelection' = NEW.input_json -> 'catalogSelection'
        )))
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
