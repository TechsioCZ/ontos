-- Live Guest coverage verification reads the committed decision-set generation, the persisted seal and build and the
-- requested members (at most 30) of the calling seller in ONE statement, without any row lock: a live verifier never
-- waits for a policy writer, and a policy writer never waits for verifiers. One statement is one snapshot, so the
-- generation and the sealed rows are consistent with each other. A missing seal or fence is null, never zero.
CREATE OR REPLACE FUNCTION "assortment"."read_guest_coverage_verification"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
DECLARE
  v_set_id uuid := (p_payload->>'setId')::uuid;
  v_digest text := p_payload->>'digest';
BEGIN
  IF SESSION_USER IS DISTINCT FROM 'assortment_runtime'
      OR p_tenant_id IS DISTINCT FROM trust.current_tenant_id()
      OR p_legal_entity_id IS DISTINCT FROM trust.current_legal_entity_id() THEN
    RAISE EXCEPTION 'Assortment coverage verification scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_set_id IS NULL
      OR v_digest IS NULL
      OR jsonb_typeof(p_payload->'productRefs') IS DISTINCT FROM 'array'
      OR jsonb_array_length(p_payload->'productRefs') > 30 THEN
    RAISE EXCEPTION 'Assortment coverage verification request is invalid' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'generation', (
      SELECT fence.generation::text
      FROM "assortment"."assortment_decision_set_fences" AS fence
      WHERE fence.tenant_id = p_tenant_id
    ),
    'sealed', (
      SELECT jsonb_build_object(
        'build', jsonb_build_object(
          'buildId', build.build_id,
          'channel', build.channel,
          'languageTag', build.language_tag,
          'legalEntityId', build.legal_entity_id,
          'marketId', build.market_id,
          'storefrontAppId', build.storefront_app_id,
          'storefrontApplicationId', build.storefront_application_id,
          'tenantId', build.tenant_id
        ),
        'members', coalesce(
          (
            SELECT jsonb_agg(
              jsonb_build_object(
                'buildId', member.build_id,
                'classificationBasis', member.classification_basis,
                'coverageRef', member.coverage_ref,
                'pageOrdinal', member.page_ordinal,
                'policyEpoch', member.policy_epoch,
                'productRef', member.product_ref,
                'sliceBasisKey', member.slice_basis_key,
                'tenantId', member.tenant_id,
                'validFrom', to_char(member.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'validUntil', to_char(member.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
              ORDER BY member.product_ref
            )
            FROM "assortment"."guest_coverage_members" AS member
            WHERE member.tenant_id = seal.tenant_id
              AND member.legal_entity_id = seal.legal_entity_id
              AND member.build_id = seal.build_id
              AND member.product_ref = ANY (
                ARRAY(SELECT requested.value::uuid FROM jsonb_array_elements_text(p_payload->'productRefs') AS requested)
              )
          ),
          '[]'::jsonb
        ),
        'seal', jsonb_build_object(
          'buildId', seal.build_id,
          'catalogBasis', seal.catalog_basis,
          'classificationBasis', seal.classification_basis,
          'digest', seal.digest,
          'policyEpoch', seal.policy_epoch,
          'setId', seal.set_id,
          'sliceBasisKey', seal.slice_basis_key,
          'validFrom', to_char(seal.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'validUntil', to_char(seal.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
      )
      FROM "assortment"."guest_coverage_seals" AS seal
      JOIN "assortment"."guest_coverage_builds" AS build
        ON build.tenant_id = seal.tenant_id
        AND build.legal_entity_id = seal.legal_entity_id
        AND build.build_id = seal.build_id
      WHERE seal.tenant_id = p_tenant_id
        AND seal.legal_entity_id = p_legal_entity_id
        AND seal.set_id = v_set_id
        AND seal.digest = v_digest
    )
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."read_guest_coverage_verification"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."read_guest_coverage_verification"(uuid, uuid, jsonb) FROM ontos_runtime;
