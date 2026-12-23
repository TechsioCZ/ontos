-- A change read with a limit of 0 (Search's position probe before a rebuild) that found any change after the position
-- answered a null watermark, outside the function's own contract: it now covers nothing, the position it was asked from.
-- Same signature, rights and grants.
CREATE OR REPLACE FUNCTION "content"."published_search_changes"(p_tenant_id uuid, p_after_position bigint, p_limit integer)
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
        THEN coalesce(
          (SELECT max(kept."position") FROM (SELECT s."position" FROM scanned AS s ORDER BY s."position" LIMIT p_limit) AS kept),
          p_after_position
        )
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
