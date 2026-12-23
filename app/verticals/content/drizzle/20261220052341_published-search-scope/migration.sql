-- The pages one storefront shows, for Search: the determinations at the three exact targets its client reads (the
-- Tenant, its channel, and its own Storefront for the registration named), each row naming its target. No target
-- stands in for another and none is ranked; a use determined at two of them is two pages. A Storefront determination
-- made for another registration of the application id is not read. Overloads beside the Tenant reads, which stay.
CREATE FUNCTION "content"."published_search_documents"(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[], p_limit integer, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid)
RETURNS TABLE ("useKey" text, "contentId" uuid, "variantId" uuid, "revisionId" uuid, "title" text, "texts" text[], "namedCatalog" jsonb, "publicationScope" text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH served AS NOT MATERIALIZED (
    SELECT u."target_kind", u."tenant_id", u."use_key", v."content_id", v."id" AS "variant_id", r."id" AS "revision_id"
    FROM (
      SELECT p_tenant_id AS "tenant_id"
      WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
        AND p_storefront_app_id IS NOT NULL AND p_channel IS NOT NULL AND p_storefront_application_id IS NOT NULL
    ) AS session
    JOIN "content"."use_selection" AS u ON u."tenant_id" = session."tenant_id"
      JOIN "content"."content_variant" AS v ON (v."tenant_id", v."id") = (u."tenant_id", u."variant_id")
      JOIN "content"."content_revision" AS r
        ON (r."tenant_id", r."variant_id", r."id") = (v."tenant_id", v."id", v."published_revision_id")
      JOIN "content"."content" AS c ON (c."tenant_id", c."id") = (v."tenant_id", v."content_id")
    WHERE u."language" = p_language
      AND (
        (u."target_kind" = 'TENANT' AND u."channel" IS NULL AND u."storefront_app_id" IS NULL)
        OR (u."target_kind" = 'CHANNEL' AND u."channel" = p_channel AND u."storefront_app_id" IS NULL)
        OR (u."target_kind" = 'STOREFRONT' AND u."channel" = p_channel AND u."storefront_app_id" = p_storefront_app_id
          AND u."storefront_application_id" = p_storefront_application_id)
      )
        AND u."subject_key" = '' AND u."choice" = 'VARIANT'
      AND (p_use_keys IS NOT NULL OR p_after_use_key IS NULL OR u."use_key" > p_after_use_key)
      AND (p_use_keys IS NULL OR u."use_key" = ANY (p_use_keys))
      AND v."publication_state" = 'PUBLISHED'
        AND r."document_format_version" = 1
        AND c."kind" IN ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE')
  ),
  -- A page of the inventory is whole uses: every target of a use it names, so the next page starts after its last use.
  uses AS MATERIALIZED (
    SELECT DISTINCT served."use_key" FROM served ORDER BY served."use_key" LIMIT least(greatest(p_limit, 0), 1000)
  ),
  chosen AS MATERIALIZED (
    SELECT served.* FROM served JOIN uses ON uses."use_key" = served."use_key"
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
    names.catalog, chosen."target_kind"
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
  ORDER BY chosen."use_key", chosen."target_kind"
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_documents"(uuid, text, text, text[], integer, text, text, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION "content"."published_search_changes"(p_tenant_id uuid, p_after_position bigint, p_limit integer, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH session AS (
    SELECT p_tenant_id AS "tenant_id"
    WHERE p_tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND p_storefront_app_id IS NOT NULL AND p_channel IS NOT NULL AND p_storefront_application_id IS NOT NULL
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
    SELECT s."language", s."use_key", s."target_kind"
    FROM covered AS s
    WHERE s."kind" = 'SELECTION_CHANGED' AND s."subject_key" = ''
      AND (
        (s."target_kind" = 'TENANT' AND s."channel" IS NULL AND s."storefront_app_id" IS NULL)
        OR (s."target_kind" = 'CHANNEL' AND s."channel" = p_channel AND s."storefront_app_id" IS NULL)
        OR (s."target_kind" = 'STOREFRONT' AND s."channel" = p_channel AND s."storefront_app_id" = p_storefront_app_id
          AND s."storefront_application_id" = p_storefront_application_id)
      )
    UNION
    SELECT u."language", u."use_key", u."target_kind"
    FROM covered AS s
    JOIN "content"."use_selection" AS u ON (u."tenant_id", u."variant_id") = (s."tenant_id", s."variant_id")
    WHERE s."kind" IN ('PUBLICATION_CHANGED', 'REFERENCE_BINDING_CHANGED')
      AND (
        (u."target_kind" = 'TENANT' AND u."channel" IS NULL AND u."storefront_app_id" IS NULL)
        OR (u."target_kind" = 'CHANNEL' AND u."channel" = p_channel AND u."storefront_app_id" IS NULL)
        OR (u."target_kind" = 'STOREFRONT' AND u."channel" = p_channel AND u."storefront_app_id" = p_storefront_app_id
          AND u."storefront_application_id" = p_storefront_application_id)
      )
      AND u."subject_key" = '' AND u."choice" = 'VARIANT'
  )
  SELECT jsonb_build_object(
    'position', committed."position"::text,
    'watermark', cut."watermark"::text,
    'more', cut."more",
    'restart', p_after_position > committed."position"
      OR (SELECT count(*) FROM covered) <> cut."watermark" - p_after_position,
    'uses', (
      SELECT coalesce(jsonb_agg(
        jsonb_build_object('language', uses."language", 'publicationScope', uses."target_kind", 'useKey', uses."use_key")
        ORDER BY uses."language" COLLATE "C", uses."use_key" COLLATE "C", uses."target_kind" COLLATE "C"), '[]'::jsonb)
      FROM uses
    )
  )
  FROM session CROSS JOIN committed CROSS JOIN cut
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_search_changes"(uuid, bigint, integer, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_changes"(uuid, bigint, integer, text, text, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION "content"."published_page_hits"(p_language text, p_publication_scopes text[], p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'position', coalesce((
      SELECT p."position" FROM "content"."change_position" AS p WHERE p."tenant_id" = session."tenant_id"
    ), 0)::text,
    'hits', (
      SELECT coalesce(jsonb_agg(
        jsonb_build_object('publicationScope', presented."target_kind", 'useKey', hit."use_key") ORDER BY presented."ordinal"
      ), '[]'::jsonb)
      FROM unnest(p_publication_scopes, p_use_keys, p_variant_ids, p_revision_ids) WITH ORDINALITY
        AS presented("target_kind", "use_key", "variant_id", "revision_id", "ordinal")
      CROSS JOIN LATERAL (
        SELECT u."use_key"
        FROM "content"."use_selection" AS u
        JOIN "content"."content_variant" AS v ON (v."tenant_id", v."id") = (u."tenant_id", u."variant_id")
        JOIN "content"."content_revision" AS r
          ON (r."tenant_id", r."variant_id", r."id") = (v."tenant_id", v."id", v."published_revision_id")
        JOIN "content"."content" AS c ON (c."tenant_id", c."id") = (v."tenant_id", v."content_id")
        WHERE (u."tenant_id", u."use_key", u."subject_key", u."language", u."target_kind")
            = (session."tenant_id", presented."use_key", '', p_language, presented."target_kind")
          AND (
            (u."target_kind" = 'TENANT' AND u."channel" IS NULL AND u."storefront_app_id" IS NULL)
            OR (u."target_kind" = 'CHANNEL' AND u."channel" = p_channel AND u."storefront_app_id" IS NULL)
            OR (u."target_kind" = 'STOREFRONT' AND u."channel" = p_channel AND u."storefront_app_id" = p_storefront_app_id
              AND u."storefront_application_id" = p_storefront_application_id)
          )
          AND u."choice" = 'VARIANT' AND u."variant_id" = presented."variant_id"
          AND v."published_revision_id" = presented."revision_id"
          AND v."publication_state" = 'PUBLISHED'
          AND r."document_format_version" = 1
          AND c."kind" IN ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE')
        OFFSET 0
      ) AS hit
    ),
    'oldestChangeAt', (
      SELECT floor(extract(epoch FROM change."recorded_at") * 1000)::bigint
      FROM "content"."content_change" AS change
      WHERE change."tenant_id" = session."tenant_id" AND change."position" = p_covered_position + 1
    )
  )
  FROM (
    SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id"
    WHERE p_storefront_app_id IS NOT NULL AND p_channel IS NOT NULL AND p_storefront_application_id IS NOT NULL
  ) AS session
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_page_hits"(text, text[], text[], uuid[], uuid[], bigint, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_page_hits"(text, text[], text[], uuid[], uuid[], bigint, text, text, uuid) TO ontos_runtime;
