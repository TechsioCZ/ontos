-- Search's projection runner reads Catalog's public Categories through its seller-scoped routine invoker, which runs
-- only scoped routines: the Tenant is the first argument, injected by Core from the verified scope
-- (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). The two runner reads take it that way; each still
-- answers only when the argument is the session Tenant, under Catalog's tenant RLS. Nothing called the session-scoped
-- forms. The storefront fence's keyed `public_category_hits` stays session-scoped: it runs inside Search's own statement.
DROP FUNCTION "catalog"."public_category_documents"(text, uuid, uuid[], integer);
--> statement-breakpoint
CREATE FUNCTION "catalog"."public_category_documents"(p_tenant_id uuid, p_locale text, p_after uuid, p_ids uuid[], p_limit integer)
RETURNS TABLE ("categoryId" uuid, "label" text, "labelRevision" integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT c."category_id", r."label", r."revision"
  FROM (
    SELECT p_tenant_id AS "tenant_id" WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
  ) AS session
  JOIN "catalog"."product_categories" AS c ON c."tenant_id" = session."tenant_id"
    JOIN "catalog"."discovery_localized_labels" AS l
      ON (l."tenant_id", l."resource_type", l."resource_id", l."locale")
       = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", p_locale)
    JOIN "catalog"."discovery_localized_label_revisions" AS r
      ON (r."tenant_id", r."label_id", r."revision") = (l."tenant_id", l."label_id", l."current_revision")
  WHERE (p_ids IS NOT NULL OR p_after IS NULL OR c."category_id" > p_after)
    AND (p_ids IS NULL OR c."category_id" = ANY (p_ids))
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
  ORDER BY c."category_id"
  LIMIT least(greatest(p_limit, 0), 1000)
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."public_category_documents"(uuid, text, uuid, uuid[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."public_category_documents"(uuid, text, uuid, uuid[], integer) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION "catalog"."public_category_changes"(bigint, timestamp with time zone, integer);
--> statement-breakpoint
CREATE FUNCTION "catalog"."public_category_changes"(p_tenant_id uuid, p_after_epoch bigint, p_edges_after timestamptz, p_limit integer)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH session AS (
    SELECT p_tenant_id AS "tenant_id", statement_timestamp() AS "at"
    WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
  ),
  basis AS (SELECT b."incarnation", b."epoch" FROM "catalog"."search_source_basis"() AS b),
  span AS (SELECT least(basis."epoch", p_after_epoch + greatest(p_limit, 0)) AS "last" FROM basis),
  present AS (
    SELECT count(*) AS "epochs"
    FROM session CROSS JOIN span
    CROSS JOIN LATERAL generate_series(p_after_epoch + 1, span."last") AS settled("epoch")
    WHERE EXISTS (
      SELECT 1 FROM "catalog"."search_source_impacts" AS i
      WHERE i."tenant_id" = session."tenant_id" AND i."epoch" = settled."epoch"
    )
  ),
  scanned AS (
    SELECT i."epoch", i."shared_id"
    FROM session CROSS JOIN span
    JOIN "catalog"."search_source_impacts" AS i ON i."tenant_id" = session."tenant_id"
    WHERE i."shared_kind" = 'CATEGORY' AND i."epoch" > p_after_epoch AND i."epoch" <= span."last"
    ORDER BY i."epoch", i."impact_seq"
    LIMIT greatest(p_limit, 0) + 1
  ),
  cut AS (
    SELECT count(*) > p_limit AS "full",
      CASE WHEN count(*) > p_limit THEN max(s."epoch") - 1 ELSE (SELECT span."last" FROM span) END AS "watermark"
    FROM scanned AS s
  ),
  edges AS (
    SELECT DISTINCT g."resource_id" AS "category_id"
    FROM session
    JOIN "catalog"."discovery_field_grant_revisions" AS r ON r."tenant_id" = session."tenant_id"
    JOIN "catalog"."discovery_field_grants" AS g
      ON (g."tenant_id", g."grant_id", g."current_revision") = (r."tenant_id", r."grant_id", r."revision")
    WHERE p_edges_after IS NOT NULL
      AND ((r."effective_from" > p_edges_after AND r."effective_from" <= session."at")
        OR (r."effective_to" > p_edges_after AND r."effective_to" <= session."at"))
      AND g."resource_type" = 'commerce.catalog.product-category' AND g."scope" = 'B2C_GUEST_DISCOVERY'
      AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL
      AND ((g."field" = 'CATEGORY_IDENTITY' AND g."use" = 'DISPLAY' AND g."language" IS NULL)
        OR (g."field" = 'CATEGORY_LABEL' AND g."use" IN ('DISPLAY', 'MATCH') AND g."language" IS NOT NULL))
    LIMIT greatest(p_limit, 0) + 1
  ),
  next_edge AS (
    SELECT least(
      (SELECT min(r."effective_from") FROM "catalog"."discovery_field_grant_revisions" AS r
        WHERE r."tenant_id" = session."tenant_id" AND r."effective_from" > session."at"),
      (SELECT min(r."effective_to") FROM "catalog"."discovery_field_grant_revisions" AS r
        WHERE r."tenant_id" = session."tenant_id" AND r."effective_to" > session."at")
    ) AS "at"
    FROM session
  )
  SELECT jsonb_build_object(
    'incarnation', basis."incarnation"::text,
    'sourceEpoch', basis."epoch"::text,
    'watermark', cut."watermark"::text,
    'more', cut."watermark" < basis."epoch",
    'edgesAt', to_char(session."at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'nextEdge', to_char(next_edge."at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'categoryIds', (
      SELECT coalesce(jsonb_agg(changed."category_id" ORDER BY changed."category_id"), '[]'::jsonb)
      FROM (
        SELECT s."shared_id" AS "category_id" FROM scanned AS s WHERE s."epoch" <= cut."watermark"
        UNION
        SELECT e."category_id" FROM edges AS e
      ) AS changed
    ),
    'restart', p_after_epoch > basis."epoch"
      OR (cut."full" AND cut."watermark" <= p_after_epoch)
      OR (SELECT count(*) FROM edges) > p_limit
      OR present."epochs" <> span."last" - p_after_epoch
  )
  FROM session CROSS JOIN basis CROSS JOIN span CROSS JOIN present CROSS JOIN cut CROSS JOIN next_edge
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."public_category_changes"(uuid, bigint, timestamp with time zone, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."public_category_changes"(uuid, bigint, timestamp with time zone, integer) TO ontos_runtime;
