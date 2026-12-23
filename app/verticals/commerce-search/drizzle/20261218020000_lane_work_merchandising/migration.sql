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
          'businessDefaultsVersion', rv.business_defaults_version, 'options', sec.body, 'revisionId', rv.revision_id,
          'merchandising', (
            SELECT msec.body FROM commerce_search.configuration_sections msec
            WHERE msec.tenant_id = rv.tenant_id AND msec.kind = rv.merchandising_kind
              AND msec.fingerprint = rv.merchandising_fingerprint
          )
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
