-- Content's published page search as an owner-published SQL read (DATABASE_TRUST_BOUNDARIES, "Owner-published read
-- functions"): Search runs it inside its own governed transaction instead of calling Content over HTTP. SECURITY
-- INVOKER under ontos_runtime, so Content's tenant RLS on the installed scope still applies.
--
-- The published pages of `p_tenant_id` (Core passes the verified scope Tenant) whose current published title has every
-- one of `p_tokens` (Core's folded query tokens, in query order) as a title token, or with `p_word_prefix` as a prefix
-- of one. Only the Tenant-wide use determinations in exactly `p_language` count, each the VARIANT the use names,
-- PUBLISHED in the current document format, of a searchable page kind. Rank 0 when the title tokens are the query, 1
-- when the title begins with it (the last token a prefix with `p_word_prefix`), else 2; ties by title, then use key.
CREATE FUNCTION content.published_content_search(
  p_tenant_id uuid,
  p_language text,
  p_tokens text[],
  p_word_prefix boolean,
  p_limit integer
)
RETURNS TABLE ("contentId" uuid, "revisionId" uuid, title text, "useKey" text, "variantId" uuid)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH wanted AS (
    SELECT p_tokens AS tokens, (
      SELECT string_agg(
        '''' || replace(replace(token, '\', '\\'), '''', '''''') || ''''
          || CASE WHEN p_word_prefix THEN ':*' ELSE '' END,
        ' & ' ORDER BY ordinal)
      FROM unnest(p_tokens) WITH ORDINALITY AS query(token, ordinal)
    )::tsquery AS terms
    WHERE cardinality(p_tokens) > 0
  ),
  matched AS (
    SELECT v.content_id, r.id AS revision_id, r.document ->> 'title' AS title, u.use_key, v.id AS variant_id,
      content.search_title_tokens(r.document ->> 'title') AS offered, w.tokens
    FROM wanted w
    CROSS JOIN content.use_selection u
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
      AND array_to_tsvector(content.search_title_tokens(r.document ->> 'title')) @@ w.terms
  )
  SELECT content_id, revision_id, title, use_key, variant_id
  FROM matched m
  ORDER BY CASE
      WHEN m.offered = m.tokens THEN 0
      WHEN cardinality(m.offered) >= cardinality(m.tokens) AND NOT EXISTS (
        SELECT 1 FROM unnest(m.tokens) WITH ORDINALITY AS w(token, ordinal)
        WHERE m.offered[w.ordinal] <> w.token AND NOT (
          w.ordinal = cardinality(m.tokens) AND p_word_prefix AND starts_with(m.offered[w.ordinal], w.token))
      ) THEN 1
      ELSE 2
    END, title COLLATE "C", use_key COLLATE "C"
  LIMIT p_limit
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION content.published_content_search(uuid, text, text[], boolean, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION content.published_content_search(uuid, text, text[], boolean, integer) TO "ontos_runtime";
