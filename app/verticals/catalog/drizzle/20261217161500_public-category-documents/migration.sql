-- Owner-published read function (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions") for Search's Category
-- projection runner: the public Categories of the session Tenant with their whole current APPROVED label in exactly
-- `p_locale` and its revision. A Category is public while it is ACTIVE and Catalog grants its identity (DISPLAY) and
-- its label in the locale (DISPLAY and MATCH) for B2C guest discovery now. Without `p_ids` it is one inventory page
-- after `p_after` (null: from the start) by Category id; with `p_ids` it re-reads exactly those Categories and leaves
-- out the ones that are no longer public. At most `p_limit` rows, and never more than 1,000. Invoker rights: the
-- runtime role reads its own Tenant's rows under tenant RLS; the session predicate keeps the answer tenant-scoped.
CREATE FUNCTION "catalog"."public_category_documents"(p_locale text, p_after uuid, p_ids uuid[], p_limit integer)
RETURNS TABLE ("categoryId" uuid, "label" text, "labelRevision" integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT c."category_id", r."label", r."revision"
  FROM (SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id") AS session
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
REVOKE ALL ON FUNCTION "catalog"."public_category_documents"(text, uuid, uuid[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."public_category_documents"(text, uuid, uuid[], integer) TO ontos_runtime;
--> statement-breakpoint
-- Owner-published read function for Search's Category projection runner: which Categories may have changed for a
-- visitor since Search covered `p_after_epoch` and the effective edges up to `p_edges_after`. Bounded: it reads at most
-- `p_limit` + 1 settled impacts after the epoch and at most `p_limit` + 1 edge Categories.
-- - `categoryIds`: the Categories of CATEGORY-keyed impacts with an epoch in (p_after_epoch, watermark], plus the
--   Categories whose identity or label grant revision for B2C guest discovery takes or loses effect in
--   (p_edges_after, edgesAt]; no edges when `p_edges_after` is null (a rebuild covers them).
-- - `watermark`: the epoch the answer covers completely (the current epoch, or the last whole epoch read when `more`).
-- - `edgesAt`: the statement instant the edges are covered to; `nextEdge`: the nearest later edge, or null.
-- - `restart`: the history cannot be followed (an epoch above the current one, a missing epoch, one epoch with more
--   impacts than `p_limit`, or more edge Categories than `p_limit`); the caller rebuilds. Compare `incarnation` too.
-- Null when the session names no Tenant. Invoker rights under tenant RLS, as `search_source_basis`.
CREATE FUNCTION "catalog"."public_category_changes"(p_after_epoch bigint, p_edges_after timestamptz, p_limit integer)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH session AS (
    SELECT nullif(current_setting('ontos.tenant_id', true), '')::uuid AS "tenant_id", statement_timestamp() AS "at"
  ),
  basis AS (SELECT b."incarnation", b."epoch" FROM "catalog"."search_source_basis"() AS b),
  scanned AS (
    SELECT i."epoch", i."shared_kind", i."shared_id"
    FROM session
    JOIN "catalog"."search_source_impacts" AS i ON i."tenant_id" = session."tenant_id"
    WHERE i."epoch" > p_after_epoch
    ORDER BY i."epoch", i."impact_seq"
    LIMIT greatest(p_limit, 0) + 1
  ),
  cut AS (
    SELECT count(*) > p_limit AS "more",
      CASE WHEN count(*) > p_limit THEN max(s."epoch") - 1 ELSE (SELECT basis."epoch" FROM basis) END AS "watermark"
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
    SELECT min(future."edge") AS "at"
    FROM (
      SELECT r."effective_from" AS "edge"
      FROM session
      JOIN "catalog"."discovery_field_grant_revisions" AS r ON r."tenant_id" = session."tenant_id"
      JOIN "catalog"."discovery_field_grants" AS g
      ON (g."tenant_id", g."grant_id", g."current_revision") = (r."tenant_id", r."grant_id", r."revision")
      WHERE r."effective_from" > session."at" AND g."resource_type" = 'commerce.catalog.product-category' AND g."scope" = 'B2C_GUEST_DISCOVERY'
      AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL
      AND ((g."field" = 'CATEGORY_IDENTITY' AND g."use" = 'DISPLAY' AND g."language" IS NULL)
        OR (g."field" = 'CATEGORY_LABEL' AND g."use" IN ('DISPLAY', 'MATCH') AND g."language" IS NOT NULL))
      UNION ALL
      SELECT r."effective_to"
      FROM session
      JOIN "catalog"."discovery_field_grant_revisions" AS r ON r."tenant_id" = session."tenant_id"
      JOIN "catalog"."discovery_field_grants" AS g
      ON (g."tenant_id", g."grant_id", g."current_revision") = (r."tenant_id", r."grant_id", r."revision")
      WHERE r."effective_to" > session."at" AND g."resource_type" = 'commerce.catalog.product-category' AND g."scope" = 'B2C_GUEST_DISCOVERY'
      AND g."attribute_definition_id" IS NULL AND g."member_variant_id" IS NULL
      AND ((g."field" = 'CATEGORY_IDENTITY' AND g."use" = 'DISPLAY' AND g."language" IS NULL)
        OR (g."field" = 'CATEGORY_LABEL' AND g."use" IN ('DISPLAY', 'MATCH') AND g."language" IS NOT NULL))
    ) AS future
  )
  SELECT jsonb_build_object(
    'incarnation', basis."incarnation"::text,
    'sourceEpoch', basis."epoch"::text,
    'watermark', cut."watermark"::text,
    'more', cut."more",
    'edgesAt', to_char(session."at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'nextEdge', to_char(next_edge."at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'categoryIds', (
      SELECT coalesce(jsonb_agg(changed."category_id" ORDER BY changed."category_id"), '[]'::jsonb)
      FROM (
        SELECT s."shared_id" AS "category_id" FROM scanned AS s
        WHERE s."epoch" <= cut."watermark" AND s."shared_kind" = 'CATEGORY'
        UNION
        SELECT e."category_id" FROM edges AS e
      ) AS changed
    ),
    'restart', p_after_epoch > basis."epoch"
      OR (cut."more" AND cut."watermark" <= p_after_epoch)
      OR (SELECT count(*) FROM edges) > p_limit
      OR (SELECT count(DISTINCT s."epoch") FROM scanned AS s WHERE s."epoch" <= cut."watermark")
        <> cut."watermark" - p_after_epoch
  )
  FROM session CROSS JOIN basis CROSS JOIN cut CROSS JOIN next_edge
  WHERE session."tenant_id" IS NOT NULL
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."public_category_changes"(bigint, timestamp with time zone, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."public_category_changes"(bigint, timestamp with time zone, integer) TO ontos_runtime;
--> statement-breakpoint
-- Owner-published read function for Search's storefront fence statement: keyed only, it never reads the population.
-- `hits` are the presented Categories (`p_ids` with the label revision Search indexed, pairwise) that are public now
-- with exactly that label revision, in presented order, each with its whole current label: one key probe each.
-- `oldestImpactAt` (epoch milliseconds, or null) is the start of the oldest settled source change after
-- `p_covered_epoch`: one index probe. With the incarnation and the epoch of the source basis. Null when the session
-- names no Tenant. Invoker rights under tenant RLS.
CREATE FUNCTION "catalog"."public_category_hits"(p_locale text, p_ids uuid[], p_label_revisions integer[], p_covered_epoch bigint)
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
      SELECT coalesce(jsonb_agg(jsonb_build_object('categoryId', c."category_id", 'label', r."label")
        ORDER BY presented."ordinal"), '[]'::jsonb)
      FROM unnest(p_ids, p_label_revisions) WITH ORDINALITY AS presented("category_id", "label_revision", "ordinal")
      JOIN "catalog"."product_categories" AS c
        ON (c."tenant_id", c."category_id") = (session."tenant_id", presented."category_id")
      JOIN "catalog"."discovery_localized_labels" AS l
      ON (l."tenant_id", l."resource_type", l."resource_id", l."locale")
       = (c."tenant_id", 'commerce.catalog.product-category'::text, c."category_id", p_locale)
    JOIN "catalog"."discovery_localized_label_revisions" AS r
      ON (r."tenant_id", r."label_id", r."revision") = (l."tenant_id", l."label_id", l."current_revision")
      WHERE r."revision" = presented."label_revision"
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."public_category_hits"(text, uuid[], integer[], bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."public_category_hits"(text, uuid[], integer[], bigint) TO ontos_runtime;
