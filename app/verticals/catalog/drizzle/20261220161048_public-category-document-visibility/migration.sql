CREATE OR REPLACE FUNCTION "catalog"."public_category_documents"(p_tenant_id uuid, p_locale text, p_after uuid, p_ids uuid[], p_limit integer)
RETURNS TABLE ("categoryId" uuid, "label" text, "labelRevision" integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH RECURSIVE hidden_categories(category_id) AS (
    SELECT h.category_id FROM catalog.product_categories h
    WHERE h.tenant_id = p_tenant_id AND h.hidden
    UNION
    SELECT child.category_id FROM hidden_categories parent
    JOIN catalog.product_categories child
      ON child.tenant_id = p_tenant_id AND child.parent_category_id = parent.category_id
  )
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
    AND NOT EXISTS (SELECT 1 FROM hidden_categories h WHERE h.category_id = c.category_id)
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
