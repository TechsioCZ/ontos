-- #1626/#1627 (D26 B2B discovery): the Counterparties enrolled for B2B discovery on one storefront of the scoped
-- Tenant and selling Legal Entity, one page at a time, with the generation of the whole enrolled set. Enrolled is
-- what a B2B discovery admission rests on before any person or Market is known: an ACTIVE Counterparty purchasing
-- profile, not under an open reconciliation case, with at least one ACTIVE `counterparty.profile.read` grant that is
-- Counterparty-wide or for exactly this storefront (the owner rule of list_counterparty_portal_principal_subjects).
-- The generation is a digest of exactly that set, so it moves when a Counterparty joins or leaves it, and only then.
-- One statement reads the set, its generation and the page, so a page always belongs to the generation it carries.
-- Order and position compare the Counterparty id bytewise (COLLATE "C"), never by a locale.
-- The stored Counterparty id is free text. A B2B admission names a Counterparty only by an id of the UUID shape its
-- request schema accepts (Effect `Schema.isUUID()`, either case) and compares it exactly with the stored text, and it
-- states the profile id in the same shape. A company stored under any other spelling can never be admitted, so it is
-- not enrolled; no stored spelling can make the list unreadable for the other companies.
CREATE FUNCTION "commerce_customer_context"."list_b2b_discovery_counterparties"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_storefront_resource_id text,
  p_after_counterparty_id text,
  p_take integer
) RETURNS TABLE(generation text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_admissible_id CONSTANT text :=
    '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
    || '|00000000-0000-0000-0000-000000000000|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$';
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_storefront_resource_id IS NULL OR btrim(p_storefront_resource_id) = '' OR p_take IS NULL
     OR p_take < 1 OR p_take > 201 THEN
    RAISE EXCEPTION 'B2B discovery enrolment page request is invalid' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    WITH enrolled AS (
      SELECT profile.counterparty_resource_id AS counterparty_id,
             profile.counterparty_purchasing_profile_id::text AS profile_id
        FROM counterparty_purchasing_profiles profile
        JOIN customer_profiles parent
          ON parent.tenant_id=profile.tenant_id AND parent.legal_entity_id=profile.legal_entity_id
         AND parent.customer_profile_id=profile.counterparty_purchasing_profile_id
       WHERE profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
         AND parent.lifecycle='ACTIVE'
         AND profile.counterparty_resource_id ~ v_admissible_id
         AND profile.counterparty_purchasing_profile_id::text ~ v_admissible_id
         AND EXISTS (
           SELECT 1
             FROM counterparty_commerce_access_grants grant_row
            WHERE grant_row.tenant_id=profile.tenant_id AND grant_row.legal_entity_id=profile.legal_entity_id
              AND grant_row.counterparty_purchasing_profile_id=profile.counterparty_purchasing_profile_id
              AND grant_row.lifecycle='ACTIVE' AND grant_row.permission_code='counterparty.profile.read'
              AND (grant_row.storefront_resource_id IS NULL
                   OR grant_row.storefront_resource_id=p_storefront_resource_id)
         )
         AND NOT EXISTS (
           SELECT 1
             FROM profile_reconciliation_case_members member
             JOIN profile_reconciliation_cases reconciliation
               USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
            WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
              AND member.customer_profile_id=profile.counterparty_purchasing_profile_id
              AND reconciliation.lifecycle<>'COMPLETED'
         )
    ),
    stamp AS (
      SELECT 'v1:' || encode(sha256(convert_to(jsonb_build_array(
               'commerce.customer-context.b2b-discovery-enrolment',
               p_tenant_id,
               p_legal_entity_id,
               p_storefront_resource_id,
               coalesce(
                 jsonb_agg(
                   jsonb_build_array(enrolled.counterparty_id, enrolled.profile_id)
                   ORDER BY enrolled.counterparty_id COLLATE "C"
                 ),
                 '[]'::jsonb
               )
             )::text, 'UTF8')), 'hex') AS digest
        FROM enrolled
    ),
    page AS (
      SELECT enrolled.counterparty_id, enrolled.profile_id
        FROM enrolled
       WHERE p_after_counterparty_id IS NULL
          OR enrolled.counterparty_id COLLATE "C" > p_after_counterparty_id COLLATE "C"
       ORDER BY enrolled.counterparty_id COLLATE "C"
       LIMIT p_take
    )
    SELECT stamp.digest,
           jsonb_build_object('counterparties', coalesce(
             (SELECT jsonb_agg(
                       jsonb_build_object('counterpartyId', page.counterparty_id, 'profileId', page.profile_id)
                       ORDER BY page.counterparty_id COLLATE "C"
                     )
                FROM page),
             '[]'::jsonb))
      FROM stamp;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_b2b_discovery_counterparties"(uuid,uuid,text,text,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_b2b_discovery_counterparties"(uuid,uuid,text,text,integer) TO "ontos_runtime";
