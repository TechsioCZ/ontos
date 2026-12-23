-- The keyed hit check probed use_selection through a join the planner was free to drive from use_selection: on a
-- small or freshly analyzed Tenant it scanned every use of the Tenant and filtered them against the presented ones,
-- so its cost followed the Tenant's uses instead of the hits. Each presented use is now one probe of its own unique
-- key in a lateral subquery that OFFSET 0 keeps from being flattened into that join. Same answer, signature, rights
-- and grants.
CREATE OR REPLACE FUNCTION "content"."published_page_hits"(p_language text, p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint)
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
      SELECT coalesce(jsonb_agg(hit."use_key" ORDER BY presented."ordinal"), '[]'::jsonb)
      FROM unnest(p_use_keys, p_variant_ids, p_revision_ids) WITH ORDINALITY
        AS presented("use_key", "variant_id", "revision_id", "ordinal")
      CROSS JOIN LATERAL (
        SELECT u."use_key"
        FROM "content"."use_selection" AS u
        JOIN "content"."content_variant" AS v ON (v."tenant_id", v."id") = (u."tenant_id", u."variant_id")
        JOIN "content"."content_revision" AS r
          ON (r."tenant_id", r."variant_id", r."id") = (v."tenant_id", v."id", v."published_revision_id")
        JOIN "content"."content" AS c ON (c."tenant_id", c."id") = (v."tenant_id", v."content_id")
        WHERE (u."tenant_id", u."use_key", u."subject_key", u."language", u."target_kind")
            = (session."tenant_id", presented."use_key", '', p_language, 'TENANT')
          AND u."channel" IS NULL AND u."storefront_app_id" IS NULL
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
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
  WHERE session."tenant_id" IS NOT NULL
$function$;
