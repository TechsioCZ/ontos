-- Search's projection runner reads Content's published pages through its seller-scoped routine invoker, which runs
-- only scoped routines: the Tenant is the first argument, injected by Core from the verified scope
-- (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"). The two runner reads take it that way; each still
-- answers only when the argument is the session Tenant, under Content's tenant RLS. Nothing called the session-scoped
-- forms. The storefront fence's keyed `published_page_hits` stays session-scoped: it runs inside Search's own statement.
DROP FUNCTION "content"."published_search_documents"(text, text, text[], integer);
--> statement-breakpoint
CREATE FUNCTION "content"."published_search_documents"(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[], p_limit integer)
RETURNS TABLE ("useKey" text, "contentId" uuid, "variantId" uuid, "revisionId" uuid, "title" text, "texts" text[])
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH chosen AS MATERIALIZED (
    SELECT u."tenant_id", u."use_key", v."content_id", v."id" AS "variant_id", r."id" AS "revision_id"
    FROM (
      SELECT p_tenant_id AS "tenant_id" WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
    ) AS session
    JOIN "content"."use_selection" AS u ON u."tenant_id" = session."tenant_id"
      JOIN "content"."content_variant" AS v ON (v."tenant_id", v."id") = (u."tenant_id", u."variant_id")
      JOIN "content"."content_revision" AS r
        ON (r."tenant_id", r."variant_id", r."id") = (v."tenant_id", v."id", v."published_revision_id")
      JOIN "content"."content" AS c ON (c."tenant_id", c."id") = (v."tenant_id", v."content_id")
    WHERE u."language" = p_language
      AND u."target_kind" = 'TENANT' AND u."channel" IS NULL AND u."storefront_app_id" IS NULL
        AND u."subject_key" = '' AND u."choice" = 'VARIANT'
      AND (p_use_keys IS NOT NULL OR p_after_use_key IS NULL OR u."use_key" > p_after_use_key)
      AND (p_use_keys IS NULL OR u."use_key" = ANY (p_use_keys))
      AND v."publication_state" = 'PUBLISHED'
        AND r."document_format_version" = 1
        AND c."kind" IN ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE')
    ORDER BY u."use_key"
    LIMIT least(greatest(p_limit, 0), 1000)
  )
  SELECT chosen."use_key", chosen."content_id", chosen."variant_id", chosen."revision_id", page."title",
    ARRAY(
      SELECT entry."value" ->> 'text'
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(page."seo" -> 'entries') = 'array' THEN page."seo" -> 'entries' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS entry("value", "ordinal")
      WHERE entry."value" ->> 'field' IN ('summary', 'description') AND jsonb_typeof(entry."value" -> 'text') = 'string'
      ORDER BY entry."ordinal"
    )
  FROM chosen
  JOIN "content"."content_revision" AS r
    ON (r."tenant_id", r."variant_id", r."id") = (chosen."tenant_id", chosen."variant_id", chosen."revision_id")
  CROSS JOIN LATERAL jsonb_to_record(r."document") AS page("title" text, "seo" jsonb)
  ORDER BY chosen."use_key"
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION "content"."published_search_changes"(bigint, integer);
--> statement-breakpoint
CREATE FUNCTION "content"."published_search_changes"(p_tenant_id uuid, p_after_position bigint, p_limit integer)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH session AS (
    SELECT p_tenant_id AS "tenant_id" WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
  ),
  committed AS (
    SELECT coalesce((
      SELECT p."position" FROM "content"."change_position" AS p
      JOIN session ON p."tenant_id" = session."tenant_id"
    ), 0) AS "position"
  ),
  scanned AS (
    SELECT change.*
    FROM session
    JOIN "content"."content_change" AS change ON change."tenant_id" = session."tenant_id"
    WHERE change."position" > p_after_position
    ORDER BY change."position"
    LIMIT greatest(p_limit, 0) + 1
  ),
  cut AS (
    SELECT count(*) > p_limit AS "more",
      CASE WHEN count(*) > p_limit
        THEN (SELECT max(kept."position") FROM (SELECT s."position" FROM scanned AS s ORDER BY s."position" LIMIT p_limit) AS kept)
        ELSE (SELECT committed."position" FROM committed)
      END AS "watermark"
    FROM scanned
  ),
  covered AS (SELECT s.* FROM scanned AS s CROSS JOIN cut WHERE s."position" <= cut."watermark"),
  uses AS (
    SELECT s."language", s."use_key"
    FROM covered AS s
    WHERE s."kind" = 'SELECTION_CHANGED' AND s."target_kind" = 'TENANT' AND s."subject_key" = ''
    UNION
    SELECT u."language", u."use_key"
    FROM covered AS s
    JOIN "content"."use_selection" AS u ON (u."tenant_id", u."variant_id") = (s."tenant_id", s."variant_id")
    WHERE s."kind" IN ('PUBLICATION_CHANGED', 'REFERENCE_BINDING_CHANGED')
      AND u."target_kind" = 'TENANT' AND u."channel" IS NULL AND u."storefront_app_id" IS NULL
      AND u."subject_key" = '' AND u."choice" = 'VARIANT'
  )
  SELECT jsonb_build_object(
    'position', committed."position"::text,
    'watermark', cut."watermark"::text,
    'more', cut."more",
    'restart', p_after_position > committed."position"
      OR (SELECT count(*) FROM covered) <> cut."watermark" - p_after_position,
    'uses', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('language', uses."language", 'useKey', uses."use_key")
        ORDER BY uses."language" COLLATE "C", uses."use_key" COLLATE "C"), '[]'::jsonb)
      FROM uses
    )
  )
  FROM session CROSS JOIN committed CROSS JOIN cut
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_search_changes"(uuid, bigint, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_changes"(uuid, bigint, integer) TO ontos_runtime;
