-- Every source write looks its own record up; without these it reads every decision, receipt and Party of the tenant.
-- Row security lets only a leakproof comparison reach an index, and reading a jsonb document is not one. These two
-- functions are: neither can fail on a stored document. Their SET clause keeps them from being inlined into parts that
-- are not leakproof. An index on them needs no stored column, so no table is rewritten.
--
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- Every lock up front, in the order a live write takes them: it locks or writes the Party before it records a decision,
-- a correction or a receipt of it. DROP INDEX needs the Parties alone, so their reads wait too, until the commit. The
-- other three keep their reads, and their writes wait for the index builds.
LOCK TABLE "party"."parties" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "party"."party_match_decisions", "party"."party_corrections", "party"."party_source_effect_receipts" IN SHARE MODE;--> statement-breakpoint
CREATE FUNCTION "party"."decision_source_record_id_v1"(p_evidence_evaluation jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE LEAKPROOF STRICT PARALLEL SAFE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT pg_catalog.jsonb_path_query_first(
    p_evidence_evaluation, '$.evidence[*] ? (@.kind == "CLIENT_SOURCE_ASSERTION").recordId'
  ) #>> '{}';
$function$;--> statement-breakpoint
CREATE FUNCTION "party"."receipt_source_record_id_v1"(p_source_reference jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE LEAKPROOF STRICT PARALLEL SAFE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT p_source_reference ->> 'recordId';
$function$;--> statement-breakpoint
-- An insert computes the index entry as the role that inserts.
REVOKE ALL ON FUNCTION "party"."decision_source_record_id_v1"(jsonb), "party"."receipt_source_record_id_v1"(jsonb) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "party"."decision_source_record_id_v1"(jsonb), "party"."receipt_source_record_id_v1"(jsonb) TO "party_registry_runtime";--> statement-breakpoint
DROP INDEX "party"."party_parties_current_name_idx";--> statement-breakpoint
CREATE INDEX "party_parties_current_name_idx" ON "party"."parties" ("tenant_id","current_display_name");--> statement-breakpoint
CREATE INDEX "party_corrections_contact_idx" ON "party"."party_corrections" ("tenant_id","contact_point_id") WHERE "contact_point_id" is not null;--> statement-breakpoint
CREATE INDEX "party_match_decisions_source_record_idx" ON "party"."party_match_decisions" ("tenant_id",party.decision_source_record_id_v1("evidence_evaluation")) WHERE party.decision_source_record_id_v1("evidence_evaluation") is not null;--> statement-breakpoint
CREATE INDEX "party_source_effect_receipts_source_record_idx" ON "party"."party_source_effect_receipts" ("tenant_id",party.receipt_source_record_id_v1("source_reference"));--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
