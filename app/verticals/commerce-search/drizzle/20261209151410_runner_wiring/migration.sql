ALTER TABLE "commerce_search"."projection_runners" ADD COLUMN "notice_generation" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_search"."projection_runners" ADD COLUMN "reconcile_pass" jsonb;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_acknowledge_requests(uuid, uuid, text, uuid[])
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR array_position($4, NULL) IS NOT NULL THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET requested = coalesce((
      SELECT jsonb_agg(entry.item ORDER BY entry.ordinal)
      FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal)
      WHERE NOT (entry.item->>'kind' IS NULL AND EXISTS (
        SELECT 1 FROM unnest($4::uuid[]) AS named(request_id) WHERE named.request_id::text = entry.item->>'requestId'
      ))
    ), '[]'::jsonb)
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_acknowledge_requests(uuid, uuid, text, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_acknowledge_requests(uuid, uuid, text, uuid[]) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_enqueue_request(uuid, uuid, uuid, jsonb)
RETURNS TABLE (queued boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $4 IS NULL OR jsonb_typeof($4) <> 'object' OR ($4 ? 'kind') IS NOT TRUE THEN RETURN; END IF;
    INSERT INTO commerce_search.projection_runners
      (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
    VALUES ($1, $2, '', '-infinity'::timestamptz, clock_timestamp())
    ON CONFLICT (tenant_id, selling_legal_entity_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH appended AS (
      UPDATE commerce_search.projection_runners runner
      SET requested = runner.requested || jsonb_build_array(jsonb_build_object('request', $4, 'requestId', $3::text))
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal) WHERE entry.item->>'requestId' = $3::text
      )
      RETURNING true
    )
    SELECT EXISTS (SELECT 1 FROM appended);
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_enqueue_request(uuid, uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_enqueue_request(uuid, uuid, uuid, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_note_runner_wake(uuid, uuid)
RETURNS TABLE ("dueAtMs" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET next_reconcile_at = least(runner.next_reconcile_at, date_trunc('milliseconds', clock_timestamp())),
        notice_generation = runner.notice_generation + 1
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    RETURNING floor(extract(epoch FROM runner.next_reconcile_at) * 1000)::bigint::text;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_note_runner_wake(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_note_runner_wake(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_claim_status(uuid, uuid, uuid, uuid)
RETURNS TABLE ("claimStatus" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.status FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.lane_id = $3 AND r.run_id = $4;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_claim_status(uuid, uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_claim_status(uuid, uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_lane_slice(uuid, uuid, uuid)
RETURNS TABLE ("sliceId" uuid, "sliceState" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.slice_id, s.state
    FROM commerce_search.discovery_slices s
    JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND l.lane_id = $3;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_lane_slice(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_lane_slice(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_pending_slices(uuid, uuid)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.slice_id FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.serving_lane_id IS NULL
    ORDER BY s.slice_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_pending_slices(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_pending_slices(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_reconcile_lanes(uuid, uuid)
RETURNS TABLE ("laneId" uuid, "catalogBasis" jsonb, "coverageSetId" uuid, "coverageDigest" text, "sliceBasisKey" text,
      "validUntilMs" text, "releaseDeadlineMs" text, "evidenceKey" text, "languageTag" text, "marketId" text,
      "storefrontAppId" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT l.lane_id, l.catalog_basis, l.coverage_set_id, l.coverage_digest, l.slice_basis_key,
      floor(extract(epoch FROM l.valid_until) * 1000)::bigint::text, floor(extract(epoch FROM l.release_deadline) * 1000)::bigint::text, l.seal_revision::text || ':' || l.core_active_revision::text || ':' || l.core_invalidation_revision::text,
      s.language_tag, s.market_id, s.storefront_app_id
    FROM commerce_search.discovery_slices s, commerce_search.slice_lanes l
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      AND s.serving_lane_id = l.lane_id AND l.state = 'SERVING'
    ORDER BY l.lane_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_reconcile_lanes(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_reconcile_lanes(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_reconcile_schedule(uuid, uuid, text)
RETURNS TABLE (pass jsonb, "dueAtMs" text, "noticeGeneration" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    SELECT runner.reconcile_pass, floor(extract(epoch FROM runner.next_reconcile_at) * 1000)::bigint::text, runner.notice_generation::text
    FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp();
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_reconcile_schedule(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_reconcile_schedule(uuid, uuid, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_requests(uuid, uuid, text)
RETURNS TABLE (requested jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    SELECT coalesce((
      SELECT jsonb_agg(entry.item ORDER BY entry.ordinal) FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal) WHERE entry.item->>'kind' IS NULL
    ), '[]'::jsonb)
    FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp();
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_requests(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_requests(uuid, uuid, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_run_pages(uuid, uuid, uuid)
RETURNS TABLE ("pageIndex" integer, "cursorAfter" jsonb, "pageFingerprint" text, "documentCount" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT p.page_index, p.cursor_after, p.fingerprint, p.document_count
    FROM commerce_search.slice_run_pages p
    WHERE p.tenant_id = $1 AND p.run_id = $3 AND EXISTS (
      SELECT 1 FROM commerce_search.slice_runs r WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = p.run_id
    )
    ORDER BY p.page_index;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_run_pages(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_run_pages(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_run_record(uuid, uuid, uuid)
RETURNS TABLE ("laneId" uuid, status text, "recoveryEpoch" text, current boolean, records jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.lane_id, r.status, r.recovery_epoch::text, r.recovery_epoch = runner.recovery_epoch,
      coalesce(r.owner_cursor, '{}'::jsonb)
    FROM commerce_search.slice_runs r
    JOIN commerce_search.projection_runners runner ON runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_run_record(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_run_record(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_slices(uuid, uuid)
RETURNS TABLE ("sliceId" uuid, "basisKey" text, retired boolean, key jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.slice_id, s.planned_from->>'basisKey', s.state = 'RETIRED', jsonb_build_object(
      'channel', s.channel, 'languageTag', s.language_tag, 'marketId', s.market_id,
      'sellingLegalEntityId', s.selling_legal_entity_id, 'storefrontAppId', s.storefront_app_id,
      'subjectClass', s.subject_class, 'tenantId', s.tenant_id
    )
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    ORDER BY s.slice_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_slices(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_slices(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_release_runner_lease(uuid, uuid, text)
RETURNS TABLE (pending boolean, "dueAtMs" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET lease_expires_at = '-infinity'::timestamptz
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3
    RETURNING EXISTS (SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal) WHERE entry.item->>'kind' IS NULL), floor(extract(epoch FROM runner.next_reconcile_at) * 1000)::bigint::text;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_release_runner_lease(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_release_runner_lease(uuid, uuid, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_request_lane_rebuild(uuid, uuid, text, uuid, text)
RETURNS TABLE (requested boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR $5 IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    WITH target AS MATERIALIZED (
      SELECT jsonb_build_object(
          'kind', 'REBUILD', 'languageTag', s.language_tag, 'marketId', s.market_id,
          'storefrontAppId', s.storefront_app_id
        ) AS request, (substr(h.digest, 1, 12) || '5' || substr(h.digest, 14, 3) || '8' || substr(h.digest, 18, 15))::uuid::text AS request_id
      FROM commerce_search.discovery_slices s, commerce_search.slice_lanes l
      CROSS JOIN LATERAL (SELECT md5(l.lane_id::text || ':' || $5) AS digest) h
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      AND s.serving_lane_id = l.lane_id AND l.state = 'SERVING' AND l.lane_id = $4 AND l.seal_revision::text || ':' || l.core_active_revision::text || ':' || l.core_invalidation_revision::text = $5
    ), appended AS (
      UPDATE commerce_search.projection_runners runner
      SET requested = runner.requested || jsonb_build_array(jsonb_build_object('request', t.request, 'requestId', t.request_id))
      FROM target t
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal) WHERE entry.item->>'requestId' = t.request_id
      )
      RETURNING true
    ), pending AS (
      SELECT true FROM commerce_search.projection_runners runner, target t
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal)
        WHERE entry.item->>'kind' IS NULL AND entry.item = jsonb_build_object('request', t.request, 'requestId', t.request_id)
      )
    )
    SELECT EXISTS (SELECT 1 FROM appended) OR EXISTS (SELECT 1 FROM pending);
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_request_lane_rebuild(uuid, uuid, text, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_request_lane_rebuild(uuid, uuid, text, uuid, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_rotate_requests(uuid, uuid, text, uuid[])
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR array_position($4, NULL) IS NOT NULL THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET requested = coalesce((
      SELECT jsonb_agg(entry.item ORDER BY (entry.item->>'kind' IS NULL AND EXISTS (
        SELECT 1 FROM unnest($4::uuid[]) AS named(request_id) WHERE named.request_id::text = entry.item->>'requestId'
      )), entry.ordinal)
      FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal)
      WHERE true
    ), '[]'::jsonb)
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_rotate_requests(uuid, uuid, text, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_rotate_requests(uuid, uuid, text, uuid[]) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_write_reconcile_pass(uuid, uuid, text, jsonb, bigint, bigint)
RETURNS TABLE ("dueAtMs" text, "noticeGeneration" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR jsonb_typeof($4) <> 'object' OR $5 IS NULL OR $6 IS NULL OR $6 < 0 THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET reconcile_pass = jsonb_set($4, '{noticeGeneration}', to_jsonb($6::text)),
        next_reconcile_at = CASE
          WHEN runner.notice_generation = $6 THEN (timestamptz 'epoch' + $5 * interval '1 millisecond')
          ELSE least(runner.next_reconcile_at, (timestamptz 'epoch' + $5 * interval '1 millisecond'))
        END
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND $6 <= runner.notice_generation
    RETURNING floor(extract(epoch FROM runner.next_reconcile_at) * 1000)::bigint::text, runner.notice_generation::text;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_write_reconcile_pass(uuid, uuid, text, jsonb, bigint, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_write_reconcile_pass(uuid, uuid, text, jsonb, bigint, bigint) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_write_run_record(uuid, uuid, text, uuid, text, jsonb, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR $5 IS NULL OR $7 IS NULL OR $5 NOT IN ('base', 'publication', 'patches', 'promotion', 'serving', 'retirement') THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $4
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.slice_runs r
    SET owner_cursor = jsonb_set(coalesce(r.owner_cursor, '{}'::jsonb), ARRAY[$5], $7),
        updated_at = statement_timestamp()
    FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $4 AND CASE $5
        WHEN 'retirement' THEN true
        WHEN 'serving' THEN r.status = 'ACTIVATED' AND r.recovery_epoch = runner.recovery_epoch
        ELSE r.status = 'RUNNING' AND r.recovery_epoch = runner.recovery_epoch
          AND r.lease_owner = $3 AND r.lease_expires_at > clock_timestamp()
      END
      AND ((r.owner_cursor -> $5) IS NOT DISTINCT FROM $6 OR (r.owner_cursor -> $5) = $7)
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_write_run_record(uuid, uuid, text, uuid, text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_write_run_record(uuid, uuid, text, uuid, text, jsonb, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $4 IS NULL OR $4 <= 0 OR $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    INSERT INTO commerce_search.projection_runners
      (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
    VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond', clock_timestamp())
    ON CONFLICT (tenant_id, selling_legal_entity_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH claimed_at AS MATERIALIZED (SELECT clock_timestamp() AS instant)
    UPDATE commerce_search.projection_runners runner
    SET lease_owner = $3,
        lease_expires_at = c.instant + $4 * interval '1 millisecond',
        heartbeat_at = c.instant
    FROM claimed_at c
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
      AND (runner.lease_owner = $3 OR (runner.lease_expires_at <= c.instant AND (
        runner.lease_expires_at <> '-infinity'::timestamptz OR runner.lease_owner COLLATE "C" < $3 COLLATE "C"
      )))
    RETURNING true;
END;
$routine$;
