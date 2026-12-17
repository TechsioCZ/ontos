DROP INDEX "content"."content_revision_search_title_idx";--> statement-breakpoint
-- Content's published page read for Search, as an owner-published SQL read (DATABASE_TRUST_BOUNDARIES, "Owner-published
-- read functions"). Content keeps deciding which pages and texts a storefront visitor may read; Search now matches the
-- typed query against them with Core's lexical matching (word prefix, typos, the active Lexicon's synonyms and Czech
-- word forms), so the function no longer matches anything itself and its SQL copy of Core's folding (with the title
-- index above) is removed.
DROP FUNCTION content.published_content_search(uuid, text, text[], boolean, integer);
--> statement-breakpoint
DROP FUNCTION content.search_title_tokens(text);
--> statement-breakpoint
-- The published pages of `p_tenant_id` (Core passes the verified scope Tenant) in exactly `p_language`: only the
-- Tenant-wide use determinations in the language count, each the VARIANT the use names, PUBLISHED in the current
-- document format, of a searchable page kind. `title` is the Current revision's title and `summaries` its public text
-- for search: the `seo` entries `summary` and `description` the author wrote for search and sharing, in document order
-- (a public reader of the revision receives them too). No draft, withdrawn variant, other language or editorial note is
-- ever read. SECURITY INVOKER under ontos_runtime, so Content's tenant RLS on the installed scope still applies. One row
-- per page and use, by page, then use key.
CREATE FUNCTION content.published_content_search(p_tenant_id uuid, p_language text)
RETURNS TABLE ("contentId" uuid, "revisionId" uuid, title text, summaries text[], "useKey" text, "variantId" uuid)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT v.content_id, r.id, r.document ->> 'title',
    ARRAY(
      SELECT entry.value ->> 'text'
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.document #> '{seo,entries}') = 'array' THEN r.document #> '{seo,entries}'
          ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS entry(value, ordinal)
      WHERE entry.value ->> 'field' IN ('summary', 'description')
      ORDER BY entry.ordinal
    ),
    u.use_key, v.id
  FROM content.use_selection u
  JOIN content.content_variant v ON (v.tenant_id, v.id) = (u.tenant_id, u.variant_id)
  JOIN content.content_revision r
    ON (r.tenant_id, r.variant_id, r.id) = (v.tenant_id, v.id, v.published_revision_id)
  JOIN content.content c ON (c.tenant_id, c.id) = (v.tenant_id, v.content_id)
  WHERE u.tenant_id = p_tenant_id
    AND u.target_kind = 'TENANT' AND u.channel IS NULL AND u.storefront_app_id IS NULL
    AND u.subject_key = '' AND u.language = p_language AND u.choice = 'VARIANT'
    AND v.publication_state = 'PUBLISHED'
    AND r.document_format_version = 1
    AND c.kind IN ('PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE')
  ORDER BY v.content_id, u.use_key COLLATE "C"
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION content.published_content_search(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION content.published_content_search(uuid, text) TO "ontos_runtime";
