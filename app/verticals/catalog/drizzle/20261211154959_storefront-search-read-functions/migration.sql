-- Owner-published read function (approved contract category, DATABASE_TRUST_BOUNDARIES "Owner-published read
-- functions"): the whole Guest classification fence of the session Tenant at one statement instant. Catalog's own
-- Guest fence read and Search's storefront fence statement call this function and decide with the contract's
-- `guestSearchFenceVerdict`, so both see the same basis, fence row, impact suffix and catch-up drop list.
--
-- The impact suffix after p_source_epoch is read only when Products are named: a Product inserted or moved names
-- itself; a shared marker names the Category (with its subtree), Brand or Attribute Definition it changed, and the
-- named Products under any of them are dropped as well. An unkeyed shared marker, a suffix with a missing epoch or
-- more than 1,000 impacts cannot prove unaffected membership and yields null. Invoker rights: the runtime role reads
-- its own Tenant's rows under tenant RLS; the session predicate keeps the answer tenant-scoped for any caller.
CREATE FUNCTION "catalog"."guest_search_fence"(p_source_epoch bigint, p_product_ids uuid[])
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
        SELECT impact."epoch", impact."product_id", impact."shared_kind", impact."shared_id", impact."recorded_at"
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
        )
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
REVOKE ALL ON FUNCTION "catalog"."guest_search_fence"(bigint, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."guest_search_fence"(bigint, uuid[]) TO ontos_runtime;
