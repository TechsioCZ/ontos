CREATE OR REPLACE FUNCTION catalog.public_category_search(
  p_tenant_id uuid,
  p_locale text,
  p_query text,
  p_word_prefix boolean,
  p_limit integer
)
RETURNS TABLE ("categoryId" uuid, title text)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  -- Match Catalog's hiddenCategorySubtree before ranking. UNION terminates even on cyclic parent links.
  WITH RECURSIVE hidden_categories(category_id) AS (
    SELECT h.category_id FROM catalog.product_categories h
    WHERE h.tenant_id = p_tenant_id AND h.hidden
    UNION
    SELECT child.category_id FROM hidden_categories parent
    JOIN catalog.product_categories child
      ON child.tenant_id = p_tenant_id AND child.parent_category_id = parent.category_id
  ),
  query AS (SELECT catalog.search_folded_tokens(p_query) AS wanted),
  labels AS (
    SELECT c.category_id, r.label, catalog.search_folded_tokens(r.label) AS offered
    FROM catalog.product_categories c
    JOIN catalog.discovery_localized_labels l
      ON (l.tenant_id, l.resource_type, l.resource_id, l.locale)
       = (c.tenant_id, 'commerce.catalog.product-category'::text, c.category_id, p_locale)
    JOIN catalog.discovery_localized_label_revisions r
      ON (r.tenant_id, r.label_id, r.revision) = (l.tenant_id, l.label_id, l.current_revision)
    WHERE c.tenant_id = p_tenant_id
      AND NOT EXISTS (SELECT 1 FROM hidden_categories h WHERE h.category_id = c.category_id)
      AND c.lifecycle_state = 'ACTIVE' AND r.state = 'APPROVED'
      AND EXISTS (
        SELECT 1 FROM catalog.discovery_field_grants g
        JOIN catalog.discovery_field_grant_revisions granted
          ON (granted.tenant_id, granted.grant_id, granted.revision) = (g.tenant_id, g.grant_id, g.current_revision)
        WHERE (g.tenant_id, g.resource_type, g.resource_id, g.scope, g.field, g."use")
            = (c.tenant_id, 'commerce.catalog.product-category'::text, c.category_id, 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_IDENTITY'::text, 'DISPLAY'::text)
          AND g.attribute_definition_id IS NULL AND g.member_variant_id IS NULL AND g.language IS NULL
          AND granted.state = 'GRANTED' AND granted.effective_from <= statement_timestamp()
          AND (granted.effective_to IS NULL OR statement_timestamp() < granted.effective_to))
      AND EXISTS (
        SELECT 1 FROM catalog.discovery_field_grants g
        JOIN catalog.discovery_field_grant_revisions granted
          ON (granted.tenant_id, granted.grant_id, granted.revision) = (g.tenant_id, g.grant_id, g.current_revision)
        WHERE (g.tenant_id, g.resource_type, g.resource_id, g.scope, g.field, g."use")
            = (c.tenant_id, 'commerce.catalog.product-category'::text, c.category_id, 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_LABEL'::text, 'DISPLAY'::text)
          AND g.attribute_definition_id IS NULL AND g.member_variant_id IS NULL AND g.language = p_locale
          AND granted.state = 'GRANTED' AND granted.effective_from <= statement_timestamp()
          AND (granted.effective_to IS NULL OR statement_timestamp() < granted.effective_to))
      AND EXISTS (
        SELECT 1 FROM catalog.discovery_field_grants g
        JOIN catalog.discovery_field_grant_revisions granted
          ON (granted.tenant_id, granted.grant_id, granted.revision) = (g.tenant_id, g.grant_id, g.current_revision)
        WHERE (g.tenant_id, g.resource_type, g.resource_id, g.scope, g.field, g."use")
            = (c.tenant_id, 'commerce.catalog.product-category'::text, c.category_id, 'B2C_GUEST_DISCOVERY'::text,
               'CATEGORY_LABEL'::text, 'MATCH'::text)
          AND g.attribute_definition_id IS NULL AND g.member_variant_id IS NULL AND g.language = p_locale
          AND granted.state = 'GRANTED' AND granted.effective_from <= statement_timestamp()
          AND (granted.effective_to IS NULL OR statement_timestamp() < granted.effective_to))
  ),
  ranked AS (
    SELECT l.category_id, l.label, CASE
        WHEN l.offered = q.wanted THEN 0
        WHEN cardinality(l.offered) >= cardinality(q.wanted) AND NOT EXISTS (
          SELECT 1 FROM unnest(q.wanted) WITH ORDINALITY AS w(token, ordinal)
          WHERE l.offered[w.ordinal] <> w.token AND NOT (
            w.ordinal = cardinality(q.wanted) AND p_word_prefix AND starts_with(l.offered[w.ordinal], w.token))
        ) THEN 1
        ELSE 2
      END AS rank
    FROM labels l CROSS JOIN query q
    WHERE cardinality(q.wanted) > 0 AND NOT EXISTS (
      SELECT 1 FROM unnest(q.wanted) AS w(token)
      WHERE NOT EXISTS (
        SELECT 1 FROM unnest(l.offered) AS o(token)
        WHERE o.token = w.token OR (p_word_prefix AND starts_with(o.token, w.token))
      )
    )
  )
  SELECT category_id, label FROM ranked
  ORDER BY rank, label COLLATE "C", category_id
  LIMIT p_limit
$function$;
