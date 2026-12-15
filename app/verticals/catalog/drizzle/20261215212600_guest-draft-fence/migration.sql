-- Older readers strictly decode v1. Keep that contract unchanged during rolling deployment.
CREATE FUNCTION "catalog"."guest_search_fence_v2"(p_source_epoch bigint, p_product_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'incarnation', basis."incarnation"::text,
    'sourceEpoch', basis."epoch"::text,
    'inventoryEpoch', coalesce(inventory."epoch", 0)::text,
    'nextBoundary', to_char(
      "catalog"."search_source_next_boundary"(session."tenant_id", clock_timestamp()) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    ),
    'fence', (
      SELECT to_jsonb(fence)
      FROM (
        SELECT revision."assignment_revision" AS "assignments", revision."hierarchy_revision" AS "hierarchy"
        FROM "catalog"."product_category_hierarchy_revisions" AS revision
        WHERE revision."tenant_id" = session."tenant_id"
      ) AS fence
    ),
    'impacts', CASE WHEN p_product_ids IS NULL THEN NULL ELSE (
      WITH RECURSIVE i AS (
        SELECT impact."family", impact."impact_kind", impact."epoch", impact."product_id", impact."shared_kind", impact."shared_id", impact."recorded_at"
        FROM "catalog"."search_source_impacts" AS impact
        WHERE impact."tenant_id" = session."tenant_id" AND impact."epoch" > p_source_epoch
        ORDER BY impact."epoch", impact."impact_seq"
        LIMIT 1001
      ), subtree("category_id") AS (
        SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'CATEGORY'
        UNION
        SELECT category."category_id"
        FROM "catalog"."product_categories" AS category
        JOIN subtree
          ON category."tenant_id" = session."tenant_id" AND category."parent_category_id" = subtree."category_id"
      ), presented("product_id") AS (
        SELECT DISTINCT unnest(p_product_ids)
      )
      SELECT CASE
        WHEN count(*) <= 1000
          AND count(DISTINCT i."epoch") = basis."epoch" - p_source_epoch
          AND bool_and(i."product_id" IS NOT NULL OR i."shared_kind" IS NOT NULL)
        THEN jsonb_build_object(
          'oldestImpactAt', floor(extract(epoch FROM min(i."recorded_at")) * 1000)::bigint,
          'productIds', (
            SELECT coalesce(jsonb_agg(p."product_id"), '[]'::jsonb)
            FROM presented AS p
            WHERE EXISTS (SELECT 1 FROM i WHERE i."product_id" = p."product_id")
              OR EXISTS (
                SELECT 1 FROM "catalog"."product_category_assignments" AS a
                WHERE a."tenant_id" = session."tenant_id" AND a."product_id" = p."product_id"
                  AND a."category_id" IN (SELECT subtree."category_id" FROM subtree)
              )
              OR EXISTS (
                SELECT 1 FROM "catalog"."product_brand_assignments" AS b
                WHERE b."tenant_id" = session."tenant_id" AND b."product_id" = p."product_id"
                  AND b."brand_id" IN (SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'BRAND')
              )
              OR EXISTS (
                SELECT 1 FROM "catalog"."attribute_value_sets" AS v
                WHERE v."tenant_id" = session."tenant_id" AND v."product_id" = p."product_id"
                  AND v."attribute_definition_id" IN (SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'ATTRIBUTE')
              )
          )
        ) || CASE
          -- The governed create writes a Product, Variant and its initial revision in
          -- three separate source statements. A mixed or later change never qualifies.
          WHEN count(*) > 0 AND count(*) = count(DISTINCT i."epoch") AND bool_and((
            i."impact_kind" = 'PRODUCT' AND i."product_id" IS NOT NULL
            AND i."shared_kind" IS NULL AND i."shared_id" IS NULL
            AND i."family" IN ('DRAFT_PRODUCT_INSERT', 'VARIANT_LIFECYCLE')
            AND i."epoch" <= basis."epoch"
            AND i."product_id" <> ALL (p_product_ids)
          ) IS TRUE)
          THEN (
            SELECT CASE WHEN bool_and(
              candidate.inserts = 1 AND candidate.events = 3 AND candidate.first_is_insert
              AND EXISTS (
                SELECT 1 FROM "catalog"."products" AS p
                JOIN "catalog"."product_revisions" AS pr USING ("tenant_id", "product_id")
                JOIN "catalog"."product_variants" AS v USING ("tenant_id", "product_id")
                JOIN "catalog"."product_variant_revisions" AS vr USING ("tenant_id", "product_id", "variant_id")
                WHERE p."tenant_id" = session."tenant_id" AND p."product_id" = candidate."product_id"
                  AND p."lifecycle_state" = 'DRAFT' AND p."current_revision" = 1
                  AND pr."revision" = 1 AND pr."change_kind" = 'CREATED' AND pr."lifecycle_state" = 'DRAFT'
                  AND v."lifecycle_state" = 'WORK_IN_PROGRESS' AND v."current_revision" = 1
                  AND vr."revision" = 1 AND vr."change_kind" = 'CREATED' AND vr."lifecycle_state" = 'WORK_IN_PROGRESS'
                  AND pr."action_invocation_id" = p."created_by_action_invocation_id"
                  AND vr."action_invocation_id" = p."created_by_action_invocation_id"
                  AND v."created_by_action_invocation_id" = p."created_by_action_invocation_id"
                  AND pr."acting_principal_id" = p."created_by_principal_id"
                  AND vr."acting_principal_id" = p."created_by_principal_id"
                  AND v."created_by_principal_id" = p."created_by_principal_id"
                  -- These four initial versions must have become visible together. Compare
                  -- the versions in this snapshot only; no transaction id leaves the owner.
                  AND p.xmin = pr.xmin AND p.xmin = v.xmin AND p.xmin = vr.xmin
                  AND p."created_at" = pr."recorded_at" AND p."created_at" = v."created_at"
                  AND p."created_at" = vr."recorded_at"
                  AND NOT EXISTS (
                    SELECT 1 FROM "catalog"."product_revisions" AS other
                    WHERE other."tenant_id" = p."tenant_id" AND other."product_id" = p."product_id"
                      AND other."revision" <> 1
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM "catalog"."product_variant_revisions" AS other
                    WHERE other."tenant_id" = v."tenant_id" AND other."variant_id" = v."variant_id"
                      AND other."revision" <> 1
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM "catalog"."product_variants" AS sibling
                    WHERE sibling."tenant_id" = p."tenant_id" AND sibling."product_id" = p."product_id"
                      AND sibling."variant_id" <> v."variant_id"
                  )
              )
            ) THEN jsonb_build_object('draftInsertCount', count(*)) ELSE '{}'::jsonb END
            FROM (
              SELECT impact."product_id", count(*) AS events,
                count(*) FILTER (WHERE impact."family" = 'DRAFT_PRODUCT_INSERT') AS inserts,
                min(impact."epoch") = min(impact."epoch") FILTER (WHERE impact."family" = 'DRAFT_PRODUCT_INSERT') AS first_is_insert
              FROM i AS impact GROUP BY impact."product_id"
            ) AS candidate
          )
          ELSE '{}'::jsonb
        END
      END
      FROM i
    ) END
  )
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
  CROSS JOIN "catalog"."search_source_basis"() AS basis
  LEFT JOIN "catalog"."product_inventory_epochs" AS inventory ON inventory."tenant_id" = session."tenant_id"
  WHERE session."tenant_id" IS NOT NULL;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."guest_search_fence_v2"(bigint, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."guest_search_fence_v2"(bigint, uuid[]) TO ontos_runtime;
