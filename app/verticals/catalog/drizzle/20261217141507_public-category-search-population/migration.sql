-- Catalog's public Category read for Search, as an owner-published SQL read (DATABASE_TRUST_BOUNDARIES, "Owner-published
-- read functions"). Catalog keeps deciding which Categories and labels a storefront visitor may see; Search now matches
-- the typed query against them with Core's lexical matching (word prefix, typos, the active Lexicon's synonyms and
-- Czech word forms), so the function no longer matches anything itself and its SQL copy of Core's folding is removed.
DROP FUNCTION catalog.public_category_search(uuid, text, text, boolean, integer);
--> statement-breakpoint
DROP FUNCTION catalog.search_folded_tokens(text);
--> statement-breakpoint
-- The public ACTIVE Categories of `p_tenant_id` (Core passes the verified scope Tenant) with their APPROVED label in
-- `p_locale`, answered only while the Category identity (DISPLAY) and its label in `p_locale` (DISPLAY and MATCH) are
-- granted for B2C guest discovery now. SECURITY INVOKER under ontos_runtime, so Catalog's tenant RLS on the installed
-- scope still applies. By Category.
CREATE FUNCTION catalog.public_category_search(p_tenant_id uuid, p_locale text)
RETURNS TABLE ("categoryId" uuid, title text)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT c.category_id, r.label
    FROM catalog.product_categories c
    JOIN catalog.discovery_localized_labels l
      ON (l.tenant_id, l.resource_type, l.resource_id, l.locale)
       = (c.tenant_id, 'commerce.catalog.product-category'::text, c.category_id, p_locale)
    JOIN catalog.discovery_localized_label_revisions r
      ON (r.tenant_id, r.label_id, r.revision) = (l.tenant_id, l.label_id, l.current_revision)
    WHERE c.tenant_id = p_tenant_id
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
    ORDER BY c.category_id
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION catalog.public_category_search(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION catalog.public_category_search(uuid, text) TO "ontos_runtime";
