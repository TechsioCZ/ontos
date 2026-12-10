-- Drizzle emits ENABLE only. The four tables read directly by the runtime are forced; the two tables
-- behind the definer routines below (search_structured_entries, search_structured_typo_terms) stay
-- enabled but not forced, because a forced policy would also bind the routine owner and the runtime
-- would lose the GIN plan.
ALTER TABLE "core"."search_structured_scopes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ALTER COLUMN "lex_full" SET COMPRESSION lz4;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ALTER COLUMN "lexemes" SET COMPRESSION lz4;--> statement-breakpoint
-- Candidate prefilter over the GIN index. The caller must already be inside the tenant it names.
-- EXECUTE always plans with the actual tsquery, so the GIN index is chosen per call.
CREATE FUNCTION core.search_structured_candidates(p_tenant_id uuid, p_scope_id bigint, p_query tsquery)
RETURNS TABLE(entry_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp ROWS 2000 AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'structured search is outside current tenant scope' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY EXECUTE
    'select e.entry_id from core.search_structured_entries e
      where e.tenant_id = $1 and e.scope_id = $2 and e.lex_full @@ $3'
    USING p_tenant_id, p_scope_id, p_query;
END $$;--> statement-breakpoint
-- Symmetric-delete typo dictionary lookup over the GIN index, under the same tenant check.
CREATE FUNCTION core.search_structured_typo_lookup(p_tenant_id uuid, p_scope_id bigint, p_keys bigint[])
RETURNS TABLE(term text, doc_frequency integer) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp ROWS 64 AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'structured search is outside current tenant scope' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY EXECUTE
    'select t.term, t.doc_frequency from core.search_structured_typo_terms t
      where t.tenant_id = $1 and t.scope_id = $2 and t.doc_frequency > 0 and t.delete_keys && $3'
    USING p_tenant_id, p_scope_id, p_keys;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION core.search_structured_candidates(uuid, bigint, tsquery), core.search_structured_typo_lookup(uuid, bigint, bigint[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_candidates(uuid, bigint, tsquery), core.search_structured_typo_lookup(uuid, bigint, bigint[]) TO ontos_runtime;
