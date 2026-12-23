DROP FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer);
--> statement-breakpoint
CREATE FUNCTION "content"."published_search_documents"(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[], p_limit integer)
RETURNS TABLE ("useKey" text, "contentId" uuid, "variantId" uuid, "revisionId" uuid, "title" text, "texts" text[], "namedCatalog" jsonb)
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
        AND NOT jsonb_path_exists(entry."value", 'lax $.** ? (@.resourceType == "commerce.catalog.product" || @.resourceType == "commerce.catalog.variant" || @ like_regex "^commerce[.]catalog[.](product|variant)[|][^|]+$")', '{}', true)
      ORDER BY entry."ordinal"
    ),
    names.catalog
  FROM chosen
  JOIN "content"."content_revision" AS r
    ON (r."tenant_id", r."variant_id", r."id") = (chosen."tenant_id", chosen."variant_id", chosen."revision_id")
  CROSS JOIN LATERAL jsonb_to_record(r."document") AS page("title" text, "seo" jsonb)
  CROSS JOIN LATERAL (
    WITH refs AS (
      SELECT CASE WHEN jsonb_typeof(item) = 'string' THEN split_part(item #>> '{}', '|', 1) ELSE item ->> 'resourceType' END AS kind,
        CASE WHEN jsonb_typeof(item) = 'string' THEN split_part(item #>> '{}', '|', 2) ELSE item ->> 'resourceId' END AS id
      FROM jsonb_path_query(jsonb_build_array(
        r."document" - 'blocks' - 'attribution' - 'seo',
        jsonb_path_query_array(r."document", '$.blocks[*] ? (@.type == "banner")')
      ), 'strict $.**') AS parts(item)
      WHERE jsonb_typeof(item -> 'resourceId') = 'string'
        OR (jsonb_typeof(item) = 'string' AND item #>> '{}' ~ '^commerce[.]catalog[.](product|variant)[|][^|]+$')
    )
    SELECT jsonb_build_object(
      'productIds', ARRAY(SELECT DISTINCT id FROM refs WHERE kind = 'commerce.catalog.product' ORDER BY id),
      'variantIds', ARRAY(SELECT DISTINCT id FROM refs WHERE kind = 'commerce.catalog.variant' ORDER BY id)
    ) AS catalog
  ) AS names
  ORDER BY chosen."use_key"
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer) TO ontos_runtime;
