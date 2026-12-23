-- The company-only customer export is not a tenant-wide selector. Keep it separate from main's new routes.
ALTER TABLE symmy_integration.job_routes
  DROP CONSTRAINT symmy_job_routes_selector_ck,
  ADD CONSTRAINT symmy_job_routes_selector_ck CHECK ((
        "route_key" = 'customerGroupCustomersBatch'
        and "route_code" is not null and char_length("route_code") between 1 and 300
      ) or (
        "route_key" in ('categoriesBatch', 'customersBatch', 'priceListsBatchUpsert', 'productsBatch', 'customerGroupsBatch', 'inventoryStockBatch', 'priceListCustomersBatch', 'invoicesBatch', 'adminCustomers', 'adminOrders', 'adminProducts', 'adminRegions', 'priceLists', 'assortmentRulesFixtureBatch', 'sellerVatDeclarationsFixtureBatch') and "route_code" is null
      ) or (
        "route_key" = 'adminCustomerExport'
        and "route_code" is null and "legal_entity_id" is not null
      ) or (
        "route_key" = 'priceListPricesBatch'
        and ("route_code" is null or (not "active" and char_length("route_code") between 1 and 300))
      ));
--> statement-breakpoint
-- Main's compact intent pins must be checked under the row lock, with Demo's two-minute delivery lease.
CREATE OR REPLACE FUNCTION symmy_integration.claim_symmy_job_effect(
  p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_membership_protocol integer DEFAULT NULL
) RETURNS TABLE(effect jsonb, mode text, version integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_effect symmy_integration.job_effects%ROWTYPE; v_mode text; v_lineage text; v_order integer; v_refusal text;
  v_waiting_since timestamptz;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid OR p_token IS NULL THEN
    RAISE EXCEPTION 'invalid execution scope' USING ERRCODE = '42501';
  END IF;
  SELECT e.* INTO v_effect FROM symmy_integration.job_effects e
    JOIN symmy_integration.import_jobs j ON j.tenant_id = e.tenant_id AND j.job_id = e.job_id
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect
      AND j.execution_plan IS NOT NULL
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(j.execution_plan->'items') i,
        jsonb_array_elements(i->'effects') pinned
        WHERE pinned#>>'{ref,effectId}' = e.effect_id::text
          AND CASE WHEN pinned ? 'effectSha256' THEN
                i->>'itemId' = e.item_id::text AND pinned->>'effectKey' = e.effect_key
                AND pinned = symmy_integration.symmy_job_effect_pin(e.effect)
              ELSE pinned = e.effect END)
    FOR UPDATE OF e;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'blocked'::text, 0; RETURN; END IF;
  IF v_effect.state = 'settled' THEN
    RETURN QUERY SELECT v_effect.effect, 'settled'::text, v_effect.version; RETURN;
  END IF;
  SELECT o.lineage_digest, o.source_order INTO v_lineage, v_order
  FROM symmy_integration.membership_source_orders o
  WHERE o.tenant_id = p_tenant AND o.effect_id = p_effect;
  IF FOUND THEN
    IF p_membership_protocol IS DISTINCT FROM 1 THEN
      RETURN QUERY SELECT NULL::jsonb, 'blocked'::text, v_effect.version; RETURN;
    END IF;
    -- Planned or blocked, the effect was never handed to the owner, so refusing it discards no owner call.
    IF v_effect.state IN ('planned', 'blocked') THEN
      IF NOT symmy_integration.symmy_original_route_active(p_tenant, p_job) THEN
        -- A lineage cannot wait for a route that may or may not return: the effect is refused for good.
        v_refusal := 'denied';
      ELSIF EXISTS (
        SELECT FROM symmy_integration.membership_source_orders earlier
        JOIN symmy_integration.job_effects e ON e.tenant_id = earlier.tenant_id AND e.effect_id = earlier.effect_id
        WHERE earlier.tenant_id = p_tenant AND earlier.lineage_digest = v_lineage AND earlier.source_order < v_order
          AND e.state <> 'settled'
      ) THEN
        -- Only a settled earlier order releases this one. It waits a bounded time from the first claim that found it
        -- waiting, so a worker outage costs it nothing, and is then refused unresolved: neither it nor the delivery
        -- that carries it waits without end, and the earlier order is never skipped.
        UPDATE symmy_integration.membership_source_orders o SET waiting_since = coalesce(o.waiting_since, clock_timestamp())
          WHERE o.tenant_id = p_tenant AND o.effect_id = p_effect RETURNING o.waiting_since INTO v_waiting_since;
        IF clock_timestamp() < v_waiting_since + interval '15 minutes' THEN
          RETURN QUERY SELECT NULL::jsonb, 'waiting'::text, v_effect.version; RETURN;
        END IF;
        v_refusal := 'unresolved';
      END IF;
      IF v_refusal IS NOT NULL THEN
        UPDATE symmy_integration.job_effects e SET state = 'settled',
          outcome = jsonb_build_object('effectId', p_effect, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', v_refusal),
          claim_token = NULL, lease_until = NULL, version = e.version + 1
          WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
        RETURN QUERY SELECT v_effect.effect, 'settled'::text, v_effect.version; RETURN;
      END IF;
    END IF;
  END IF;
  IF v_effect.state = 'attempting' AND v_effect.lease_until > clock_timestamp() THEN
    RETURN QUERY SELECT v_effect.effect, 'busy'::text, v_effect.version; RETURN;
  END IF;
  IF v_effect.state IN ('planned', 'blocked') THEN
    IF NOT symmy_integration.symmy_original_route_active(p_tenant, p_job) THEN
      IF v_effect.state <> 'blocked' THEN
        UPDATE symmy_integration.job_effects e SET state = 'blocked',
          outcome = jsonb_build_object('effectId', p_effect, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'denied'),
          version = e.version + 1
          WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
      END IF;
      RETURN QUERY SELECT v_effect.effect, 'blocked'::text, v_effect.version; RETURN;
    END IF;
    v_mode := 'execute';
  ELSE
    v_mode := 'recover';
  END IF;
  UPDATE symmy_integration.job_effects e SET state = 'attempting', outcome = NULL, claim_token = p_token,
    lease_until = clock_timestamp() + interval '2 minutes', version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
  RETURN QUERY SELECT v_effect.effect, v_mode, v_effect.version;
END;
$$;
