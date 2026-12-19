-- Owner-published read function (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions") for Search's Content
-- projection runner: the published pages of the session Tenant in exactly `p_language`. Only the Tenant-wide use
-- determinations in the language count, each the VARIANT the use names, PUBLISHED in the current document format, of a
-- searchable page kind. `title` is the published revision's title and `texts` its public text for search, the `seo`
-- entries `summary` and `description` in document order, which every public reader of the revision receives. The
-- page's rows are chosen first, from keys and states only; only then is the document of each chosen row read, once
-- (one `jsonb_to_record` of its title and seo), so a page never reads the document of a row it does not return, and
-- the body is never handed over. Without `p_use_keys` it is one inventory page in use key order (the column's own,
-- which `use_selection_key_uk` serves as a range) after `p_after_use_key` (null: from the start); with them it
-- re-reads exactly those uses and leaves out the ones no longer published. At most `p_limit` rows, never more than
-- 1,000. Invoker rights: Content's tenant RLS applies and the session predicate keeps the answer tenant-scoped.
CREATE FUNCTION "content"."published_search_documents"(p_language text, p_after_use_key text, p_use_keys text[], p_limit integer)
RETURNS TABLE ("useKey" text, "contentId" uuid, "variantId" uuid, "revisionId" uuid, "title" text, "texts" text[])
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH chosen AS MATERIALIZED (
    SELECT u."tenant_id", u."use_key", v."content_id", v."id" AS "variant_id", r."id" AS "revision_id"
    FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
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
REVOKE ALL ON FUNCTION "content"."published_search_documents"(text, text, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_documents"(text, text, text[], integer) TO ontos_runtime;
--> statement-breakpoint
-- Owner-published read function for Search's Content projection runner: which Tenant-wide page uses may have changed
-- since Search covered change position `p_after_position`. Bounded: it reads at most `p_limit` + 1 changes.
-- - `uses`: (language, use key) of every Tenant-wide selection change, and of every current Tenant-wide determination
--   that selects a variant whose publication or reference binding changed, among the changes up to `watermark`.
-- - `watermark`: the position the answer covers completely; `position`: the committed position; `more`: changes after
--   `watermark` were not read.
-- - `restart`: the history cannot be followed (a position above the committed one or a missing position).
-- Null when the session names no Tenant. Invoker rights under Content's tenant RLS.
CREATE FUNCTION "content"."published_search_changes"(p_after_position bigint, p_limit integer)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH session AS (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id"),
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
REVOKE ALL ON FUNCTION "content"."published_search_changes"(bigint, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_search_changes"(bigint, integer) TO ontos_runtime;
--> statement-breakpoint
-- Owner-published read function for Search's storefront fence statement: keyed only, it never reads a document.
-- `useKeys` are the presented uses (`p_use_keys` with the variant and published revision Search indexed, pairwise)
-- whose Tenant-wide determination in `p_language` still selects that variant, PUBLISHED with exactly that revision in
-- the current format, of a searchable page kind, in presented order: one key probe each. `oldestChangeAt` (epoch
-- milliseconds, or null) is when the first change after `p_covered_position` was recorded: one key probe. With the
-- committed position. Null when the session names no Tenant. Invoker rights under Content's tenant RLS.
CREATE FUNCTION "content"."published_page_hits"(p_language text, p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint)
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
    'useKeys', (
      SELECT coalesce(jsonb_agg(u."use_key" ORDER BY presented."ordinal"), '[]'::jsonb)
      FROM unnest(p_use_keys, p_variant_ids, p_revision_ids) WITH ORDINALITY
        AS presented("use_key", "variant_id", "revision_id", "ordinal")
      JOIN "content"."use_selection" AS u
        ON (u."tenant_id", u."use_key", u."subject_key", u."language", u."target_kind")
         = (session."tenant_id", presented."use_key", '', p_language, 'TENANT')
       AND u."channel" IS NULL AND u."storefront_app_id" IS NULL
      JOIN "content"."content_variant" AS v ON (v."tenant_id", v."id") = (u."tenant_id", u."variant_id")
    JOIN "content"."content_revision" AS r
      ON (r."tenant_id", r."variant_id", r."id") = (v."tenant_id", v."id", v."published_revision_id")
    JOIN "content"."content" AS c ON (c."tenant_id", c."id") = (v."tenant_id", v."content_id")
      WHERE u."choice" = 'VARIANT' AND u."variant_id" = presented."variant_id"
        AND v."published_revision_id" = presented."revision_id"
        AND v."publication_state" = 'PUBLISHED'
      AND r."document_format_version" = 1
      AND c."kind" IN ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE')
    ),
    'oldestChangeAt', (
      SELECT floor(extract(epoch FROM change."recorded_at") * 1000)::bigint
      FROM "content"."content_change" AS change
      WHERE change."tenant_id" = session."tenant_id" AND change."position" = p_covered_position + 1
    )
  )
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "content"."published_page_hits"(text, text[], uuid[], uuid[], bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "content"."published_page_hits"(text, text[], uuid[], uuid[], bigint) TO ontos_runtime;
