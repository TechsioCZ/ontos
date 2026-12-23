-- The keyed hit check joined the presented Categories to product_categories in a way the planner was free to drive
-- from the Tenant's Categories on a small or freshly analyzed Tenant, so its cost could follow the Tenant's
-- Categories instead of the hits. Each presented Category is now one probe of its own key in a lateral subquery that
-- OFFSET 0 keeps from being flattened into that join, as Content's hit check. Same answer, signature, rights and
-- grants.
CREATE OR REPLACE FUNCTION "catalog"."public_category_hits"(p_locale text, p_ids uuid[], p_label_revisions integer[], p_covered_epoch bigint)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'incarnation', basis."incarnation"::text,
    'sourceEpoch', basis."epoch"::text,
    'hits', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('categoryId', hit."category_id", 'label', hit."label")
        ORDER BY presented."ordinal"), '[]'::jsonb)
      FROM unnest(p_ids, p_label_revisions) WITH ORDINALITY AS presented("category_id", "label_revision", "ordinal")
      CROSS JOIN LATERAL (
      SELECT c."category_id", r."label"
      FROM "catalog"."product_categories" AS c
      JOIN "catalog"."discovery_localized_labels" AS l
      ON (l."tenant_id", l."resource_type", l."resource_id", l."locale")
       = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", p_locale)
    JOIN "catalog"."discovery_localized_label_revisions" AS r
      ON (r."tenant_id", r."label_id", r."revision") = (l."tenant_id", l."label_id", l."current_revision")
      WHERE (c."tenant_id", c."category_id") = (session."tenant_id", presented."category_id")
        AND r."revision" = presented."label_revision"
        AND c."lifecycle_state" = 'ACTIVE' AND r."state" = 'APPROVED'
      AND EXISTS (
        SELECT 1 FROM "catalog"."discovery_field_grants" AS g
        JOIN "catalog"."discovery_field_grant_revisions" AS granted
          ON (granted."tenant_id", granted."grant_id", granted."revision") = (g."tenant_id", g."grant_id", g."current_revision")
        WHERE (g."tenant_id", g."resource_type", g."resource_id", g."scope", g."field", g."use")
            = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_IDENTITY'::text, 'DISPLAY'::text)
          AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL AND g."language" IS NULL
          AND granted."state" = 'GRANTED' AND granted."effective_from" <= statement_timestamp()
          AND (granted."effective_to" IS NULL OR statement_timestamp() < granted."effective_to"))
      AND EXISTS (
        SELECT 1 FROM "catalog"."discovery_field_grants" AS g
        JOIN "catalog"."discovery_field_grant_revisions" AS granted
          ON (granted."tenant_id", granted."grant_id", granted."revision") = (g."tenant_id", g."grant_id", g."current_revision")
        WHERE (g."tenant_id", g."resource_type", g."resource_id", g."scope", g."field", g."use")
            = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_LABEL'::text, 'DISPLAY'::text)
          AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL AND g."language" = p_locale
          AND granted."state" = 'GRANTED' AND granted."effective_from" <= statement_timestamp()
          AND (granted."effective_to" IS NULL OR statement_timestamp() < granted."effective_to"))
      AND EXISTS (
        SELECT 1 FROM "catalog"."discovery_field_grants" AS g
        JOIN "catalog"."discovery_field_grant_revisions" AS granted
          ON (granted."tenant_id", granted."grant_id", granted."revision") = (g."tenant_id", g."grant_id", g."current_revision")
        WHERE (g."tenant_id", g."resource_type", g."resource_id", g."scope", g."field", g."use")
            = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_LABEL'::text, 'MATCH'::text)
          AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL AND g."language" = p_locale
          AND granted."state" = 'GRANTED' AND granted."effective_from" <= statement_timestamp()
          AND (granted."effective_to" IS NULL OR statement_timestamp() < granted."effective_to"))
      OFFSET 0
      ) AS hit
    ),
    'oldestImpactAt', (
      SELECT floor(extract(epoch FROM i."recorded_at") * 1000)::bigint
      FROM "catalog"."search_source_impacts" AS i
      WHERE i."tenant_id" = session."tenant_id" AND i."epoch" > p_covered_epoch
      ORDER BY i."epoch", i."impact_seq"
      LIMIT 1
    )
  )
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
  CROSS JOIN "catalog"."search_source_basis"() AS basis
  WHERE session."tenant_id" IS NOT NULL
$function$;
