ALTER TABLE "commerce_search"."discovery_slices" ADD COLUMN "counterparty_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" DROP CONSTRAINT "commerce_search_discovery_slices_natural_uk";--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD CONSTRAINT "commerce_search_discovery_slices_natural_uk" UNIQUE NULLS NOT DISTINCT("tenant_id","storefront_app_id","market_id","channel","selling_legal_entity_id","language_tag","subject_class","counterparty_id");--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD CONSTRAINT "commerce_search_discovery_slices_audience_ck" CHECK (("channel" = 'B2C' and "subject_class" = 'GUEST' and "counterparty_id" is null)
        or ("channel" = 'B2B' and "subject_class" = 'COUNTERPARTY' and "counterparty_id" is not null));--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" DROP CONSTRAINT "commerce_search_discovery_slices_channel_ck", ADD CONSTRAINT "commerce_search_discovery_slices_channel_ck" CHECK ("channel" in ('B2C', 'B2B'));--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" DROP CONSTRAINT "commerce_search_discovery_slices_subject_ck", ADD CONSTRAINT "commerce_search_discovery_slices_subject_ck" CHECK ("subject_class" in ('GUEST', 'COUNTERPARTY'));
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb, uuid)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.discovery_slices AS s
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class,
       counterparty_id, state, planned_from)
    VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $8 IS NULL THEN 'B2C' ELSE 'B2B' END,
      CASE WHEN $8 IS NULL THEN 'GUEST' ELSE 'COUNTERPARTY' END, $8, 'PLANNED', $7)
    ON CONFLICT ON CONSTRAINT commerce_search_discovery_slices_natural_uk
    DO UPDATE SET state = CASE WHEN s.state = 'RETIRED' THEN 'PLANNED' ELSE s.state END,
        retired_at = NULL, planned_from = EXCLUDED.planned_from, updated_at = statement_timestamp()
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    RETURNING s.slice_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb, uuid) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_read_reconcile_lanes(uuid, uuid);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_reconcile_lanes(uuid, uuid)
RETURNS TABLE ("laneId" uuid, "catalogBasis" jsonb, "coverageSetId" uuid, "coverageDigest" text, "sliceBasisKey" text,
      "validUntilMs" text, "releaseDeadlineMs" text, "evidenceKey" text, "languageTag" text, "marketId" text,
      "storefrontAppId" text, "counterpartyId" uuid)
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
      s.language_tag, s.market_id, s.storefront_app_id, s.counterparty_id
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
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_read_lane_work(uuid, uuid)
RETURNS TABLE (work jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT jsonb_build_object(
      'activeGeneration', coalesce(h.active_generation, 0),
      'configuration', (
        SELECT jsonb_build_object(
          'businessDefaultsVersion', rv.business_defaults_version, 'options', sec.body, 'revisionId', rv.revision_id
        )
        FROM commerce_search.configuration_activations a
        JOIN commerce_search.configuration_revisions rv ON rv.tenant_id = a.tenant_id AND rv.revision_id = a.revision_id
        JOIN commerce_search.configuration_sections sec
          ON sec.tenant_id = rv.tenant_id AND sec.kind = rv.options_kind AND sec.fingerprint = rv.options_fingerprint
        WHERE a.tenant_id = $1 AND a.generation = h.active_generation
      ),
      'slices', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'channel', s.channel, 'counterpartyId', s.counterparty_id,
          'languageTag', s.language_tag, 'marketId', s.market_id, 'servingLaneId', s.serving_lane_id,
          'sliceId', s.slice_id, 'state', s.state, 'storefrontAppId', s.storefront_app_id,
          'lanes', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'attributeRoleBindings', l.attribute_role_bindings, 'catalogBasis', l.catalog_basis,
              'coreActiveRevision', l.core_active_revision::text,
              'coreInvalidationRevision', l.core_invalidation_revision::text,
              'coverageDigest', l.coverage_digest, 'coverageSetId', l.coverage_set_id, 'laneId', l.lane_id,
              'profileFingerprint', l.profile_fingerprint, 'sealRevision', l.seal_revision::text,
              'sliceBasisKey', l.slice_basis_key, 'state', l.state,
              'validFromMs', floor(extract(epoch FROM l.valid_from) * 1000)::bigint::text, 'validUntilMs', floor(extract(epoch FROM l.valid_until) * 1000)::bigint::text,
              'run', (
                SELECT jsonb_build_object(
                  'generationKey', r.generation_key, 'rebuildVersion', r.rebuild_version::text, 'runId', r.run_id
                )
                FROM commerce_search.slice_runs r
                WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch AND r.status = 'RUNNING'
              )
            ) ORDER BY l.lane_id)
            FROM commerce_search.slice_lanes l
            WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
          ), '[]'::jsonb)
        ) ORDER BY s.slice_id)
        FROM commerce_search.discovery_slices s
        WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED'
      ), '[]'::jsonb)
    )
    FROM commerce_search.projection_runners runner
    LEFT JOIN commerce_search.configuration_heads h ON h.tenant_id = runner.tenant_id
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_read_slices(uuid, uuid)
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
    ) || CASE WHEN s.counterparty_id IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('counterpartyId', s.counterparty_id) END
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    ORDER BY s.slice_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_request_lane_rebuild(uuid, uuid, text, uuid, text)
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
        ) AS request, (substr(h.digest, 1, 12) || '5' || substr(h.digest, 14, 3) || '8' || substr(h.digest, 18, 15))::uuid::text AS request_id, s.slice_id
      FROM commerce_search.discovery_slices s, commerce_search.slice_lanes l
      CROSS JOIN LATERAL (SELECT md5(l.lane_id::text || ':' || $5) AS digest) h
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      AND s.serving_lane_id = l.lane_id AND l.state = 'SERVING' AND l.lane_id = $4 AND l.seal_revision::text || ':' || l.core_active_revision::text || ':' || l.core_invalidation_revision::text = $5
    ), appended AS (
      UPDATE commerce_search.projection_runners runner
      SET requested = runner.requested || jsonb_build_array(jsonb_build_object(
        'request', t.request, 'requestId', t.request_id, 'sliceId', t.slice_id
      ))
      FROM target t
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal) WHERE entry.item->>'requestId' = t.request_id
      )
      RETURNING true
    ), pending AS (
      SELECT true FROM commerce_search.projection_runners runner, target t
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal)
        WHERE entry.item->>'kind' IS NULL
          AND entry.item = jsonb_build_object('request', t.request, 'requestId', t.request_id, 'sliceId', t.slice_id)
      )
    )
    SELECT EXISTS (SELECT 1 FROM appended) OR EXISTS (SELECT 1 FROM pending);
END;
$routine$;
