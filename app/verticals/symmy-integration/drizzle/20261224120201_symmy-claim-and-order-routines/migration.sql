-- Routines only: this migration locks no table.
--
-- An effect row states exactly what the plan of its job pins, checked once for all the rows of an insert. A claim used to
-- look that up by reading the whole plan again for every effect, which is quadratic in the size of a job. Nothing changes
-- it afterwards: the runtime role updates neither table, and the erasure rewrites a plan and its effects alike. The rows
-- written before are checked when a delivery loads its job, as every row is. The trigger follows with the table locks.
CREATE FUNCTION symmy_integration.require_symmy_effect_pins() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF EXISTS (
    WITH pins AS MATERIALIZED (
      SELECT j.tenant_id, j.job_id, item.value->>'itemId' AS item_id, pin.value#>>'{ref,effectId}' AS effect_id, pin.value AS pin
      FROM (SELECT DISTINCT p.tenant_id, p.job_id FROM planned p) admitted
      JOIN symmy_integration.import_jobs j ON j.tenant_id = admitted.tenant_id AND j.job_id = admitted.job_id
      CROSS JOIN LATERAL jsonb_array_elements(j.execution_plan->'items') item
      CROSS JOIN LATERAL jsonb_array_elements(item.value->'effects') pin
    )
    SELECT FROM planned e WHERE NOT EXISTS (
      SELECT FROM pins WHERE pins.effect_id = e.effect_id::text AND pins.tenant_id = e.tenant_id AND pins.job_id = e.job_id
        AND pins.item_id = e.item_id::text
        AND pins.pin = CASE WHEN pins.pin ? 'effectSha256' THEN symmy_integration.symmy_job_effect_pin(e.effect) ELSE e.effect END)
  ) THEN
    RAISE EXCEPTION 'an effect is not the one its job plan pins' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.require_symmy_effect_pins() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
-- A claim costs the same whatever the size of its job: it reads the row of its effect, and of the job only that it still
-- holds a plan. The rest of the routine is unchanged, and it keeps its grants.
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
  SELECT e.* INTO v_effect FROM symmy_integration.import_jobs j
    JOIN symmy_integration.job_effects e ON e.tenant_id = j.tenant_id AND e.job_id = j.job_id
    WHERE j.tenant_id = p_tenant AND j.job_id = p_job AND j.execution_plan IS NOT NULL AND e.effect_id = p_effect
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
--> statement-breakpoint
-- Reserves the next membership order of every customer of one admission in one call, where each customer was a call of its
-- own, and answers one row per profile in the order asked. It takes the same advisory lock of a lineage in the same profile
-- order as reserve_symmy_membership_order, which the release before this one still calls, so the two wait for each other
-- and never deadlock. The primary key of the ledger finds each last order.
CREATE FUNCTION symmy_integration.reserve_symmy_membership_orders(
  p_tenant uuid, p_legal_entity uuid, p_route uuid, p_idempotency_digest text, p_issuer text, p_namespace text,
  p_profiles uuid[]
) RETURNS TABLE(profile_position integer, effective_at text, source_order integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE
  v_lineages text[]; v_orders integer[]; v_times timestamptz[]; v_now timestamptz;
BEGIN
  -- The company is the one the admission transaction is scoped to, never another one of the tenant.
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid OR p_legal_entity IS NULL
    OR p_legal_entity IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_route IS NULL OR nullif(btrim(p_issuer), '') IS NULL
    OR p_profiles IS NULL OR cardinality(p_profiles) = 0 OR array_position(p_profiles, NULL) IS NOT NULL
    OR NOT symmy_integration.symmy_membership_ledger_namespace(p_namespace) THEN
    RAISE EXCEPTION 'invalid membership order scope' USING ERRCODE = '42501';
  END IF;
  -- Only the active ERP membership route of this company that enrolls exactly this source reserves its orders.
  PERFORM 1 FROM symmy_integration.job_routes r
  WHERE r.tenant_id = p_tenant AND r.route_id = p_route AND r.active AND r.legal_entity_id = p_legal_entity
    AND r.fixture_ids = ARRAY['ERP_MEMBERSHIP_V1']::text[]
    AND EXISTS (
      SELECT FROM jsonb_array_elements(r.fixture_plan -> 'items') i
      WHERE i #>> '{source,issuerId}' = p_issuer AND i #>> '{source,sourceNamespace}' = p_namespace
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'membership order route does not enroll this ledger-ordered source' USING ERRCODE = '42501';
  END IF;
  SELECT array_agg(symmy_integration.symmy_membership_lineage(p_tenant, p_legal_entity, p_issuer, p_namespace, a.profile)
    ORDER BY a.nth)
  INTO v_lineages FROM unnest(p_profiles) WITH ORDINALITY AS a(profile, nth);
  -- Held until the admission commits: no other admission reads these lineages before the reservations commit or roll
  -- back. Every admission locks by ascending profile; the uuid order is the order of the canonical lower-case text.
  IF p_idempotency_digest IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('symmy-membership-order:' || k.lineage, 0))
    FROM (
      SELECT DISTINCT ON (a.profile) a.lineage FROM unnest(p_profiles, v_lineages) AS a(profile, lineage)
      ORDER BY a.profile OFFSET 0
    ) k;
  END IF;
  -- Read after the locks, in a statement of its own, so it sees what the admissions it waited for committed. The ledger
  -- is a lineage's only issuer, so its own last order and time are the whole floor. A profile named more than once takes
  -- successive orders, as successive reservations do.
  v_now := date_trunc('milliseconds', clock_timestamp());
  SELECT array_agg(coalesce(f.source_order, 0) + a.repeated ORDER BY a.nth),
    array_agg(greatest(v_now, f.effective_at) ORDER BY a.nth)
  INTO v_orders, v_times
  FROM (
    SELECT u.lineage, u.nth, (row_number() OVER (PARTITION BY u.lineage ORDER BY u.nth))::integer AS repeated
    FROM unnest(v_lineages) WITH ORDINALITY AS u(lineage, nth)
  ) a
  LEFT JOIN LATERAL (
    SELECT o.source_order, o.effective_at FROM symmy_integration.membership_source_orders o
    WHERE o.tenant_id = p_tenant AND o.lineage_digest = a.lineage ORDER BY o.source_order DESC LIMIT 1
  ) f ON true;
  -- The reservations belong to the admission's route and idempotency digest: only the job admitted under both binds
  -- them. Preflight projects the same orders but commits none.
  IF p_idempotency_digest IS NOT NULL THEN
    INSERT INTO symmy_integration.membership_source_orders
      (tenant_id, lineage_digest, source_order, effective_at, route_id, idempotency_digest)
    SELECT p_tenant, r.lineage, r.reserved, r.reserved_at, p_route, p_idempotency_digest
    FROM unnest(v_lineages, v_orders, v_times) AS r(lineage, reserved, reserved_at);
  END IF;
  RETURN QUERY SELECT r.nth::integer, to_char(r.reserved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), r.reserved
    FROM unnest(v_orders, v_times) WITH ORDINALITY AS r(reserved, reserved_at, nth) ORDER BY r.nth;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.reserve_symmy_membership_orders(uuid, uuid, uuid, text, text, text, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.reserve_symmy_membership_orders(uuid, uuid, uuid, text, text, text, uuid[]) TO ontos_runtime;
