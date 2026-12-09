-- Upgrade of the structured search rows of the previous layout (20261204080457_search-structured-index).
-- Every structured scope and every row under it is derived data of the previous layout: it has no
-- member count, code ordinals, entry ordinals, segments or per-key summaries, and the reader of the
-- new layout cannot serve it. Before the new mandatory columns and keys take effect, the active and
-- the staged generation of each projection unit are judged independently: a stage whose generation
-- is structured is discarded, and when the active generation is structured the read fence is closed
-- (coverage not verified), so no old generation is ever served or checkpointed as verified. A
-- generic stage and a generic active generation are kept as they are, even when the unit has a
-- retired structured generation. Its rebuild version, projection version, active revision,
-- invalidation revisions and the invalidation ledger are kept, so every version and invalidation
-- floor stays monotonic and the normal sealed rebuild of the owner replaces it. Then the derived
-- rows of every structured generation are removed child first: members and codes, entries,
-- dictionary keys and typo terms, the index rows of those generations, the scopes. Projection units
-- without a structured generation, the generic index rows and every owner table are untouched. The
-- tables are owned by the migrating role; forced row security is lifted for the deletes and restored.
ALTER TABLE "core"."search_index_entries" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE core.search_projection_rebuilds AS r
   SET staging_json = CASE WHEN u.stage_structured THEN NULL ELSE r.staging_json END,
       coverage_verified = r.coverage_verified AND NOT u.active_structured
  FROM (
    SELECT p.tenant_id, p.source_module_key, p.source_resource_type, p.writer_module_key, p.projection_key,
           p.slice_key,
           EXISTS (SELECT 1 FROM core.search_structured_scopes AS s
                    WHERE s.tenant_id = p.tenant_id AND s.source_module_key = p.source_module_key
                      AND s.source_resource_type = p.source_resource_type AND s.writer_module_key = p.writer_module_key
                      AND s.projection_key = p.projection_key AND s.slice_key = p.slice_key
                      AND s.generation_key = p.active_generation_key) AS active_structured,
           EXISTS (SELECT 1 FROM core.search_structured_scopes AS s
                    WHERE s.tenant_id = p.tenant_id AND s.source_module_key = p.source_module_key
                      AND s.source_resource_type = p.source_resource_type AND s.writer_module_key = p.writer_module_key
                      AND s.projection_key = p.projection_key AND s.slice_key = p.slice_key
                      AND s.generation_key = p.staging_json ->> 'generationKey') AS stage_structured
      FROM core.search_projection_rebuilds AS p) AS u
 WHERE u.tenant_id = r.tenant_id AND u.source_module_key = r.source_module_key
   AND u.source_resource_type = r.source_resource_type AND u.writer_module_key = r.writer_module_key
   AND u.projection_key = r.projection_key AND u.slice_key = r.slice_key
   AND (u.active_structured OR u.stage_structured);--> statement-breakpoint
DELETE FROM core.search_structured_members;--> statement-breakpoint
DELETE FROM core.search_structured_codes;--> statement-breakpoint
DELETE FROM core.search_structured_entries;--> statement-breakpoint
DELETE FROM core.search_structured_keys;--> statement-breakpoint
DELETE FROM core.search_structured_typo_terms;--> statement-breakpoint
DELETE FROM core.search_index_entries AS i
 USING core.search_structured_scopes AS s
 WHERE s.tenant_id = i.tenant_id AND s.source_module_key = i.source_module_key
   AND s.source_resource_type = i.source_resource_type AND s.writer_module_key = i.writer_module_key
   AND s.projection_key = i.projection_key AND s.slice_key = i.slice_key AND s.generation_key = i.generation_key;--> statement-breakpoint
DELETE FROM core.search_structured_scopes;--> statement-breakpoint
ALTER TABLE "core"."search_index_entries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE SEQUENCE "core"."search_structured_staff_epoch_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "core"."search_structured_staff_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "core"."search_structured_staff_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "core"."search_structured_keyed_set_segments" (
	"entry_id" uuid,
	"set_key" text,
	"first_slot" integer,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"set_values" text[] NOT NULL,
	CONSTRAINT "core_search_structured_keyed_set_segments_pk" PRIMARY KEY("entry_id","set_key","first_slot"),
	CONSTRAINT "core_search_structured_keyed_set_segments_ck" CHECK (cardinality("set_values") between 1 and 64 and array_position("set_values", null) is null and "first_slot" >= 0 and "first_slot" % 64 = 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_keyed_set_segments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_keyed_sets" (
	"entry_id" uuid,
	"set_key" text,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"basis" text NOT NULL,
	"value_count" integer NOT NULL,
	CONSTRAINT "core_search_structured_keyed_sets_pk" PRIMARY KEY("entry_id","set_key"),
	CONSTRAINT "core_search_structured_keyed_sets_ck" CHECK (length("set_key") >= 1 and length("basis") >= 1 and "value_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_keyed_sets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_member_postings" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"posting_key" text,
	"entry_ordinal" integer,
	"member_bits" bit varying NOT NULL,
	CONSTRAINT "core_search_structured_member_postings_pk" PRIMARY KEY("tenant_id","scope_id","posting_key","entry_ordinal"),
	CONSTRAINT "core_search_structured_member_postings_bits_ck" CHECK (length("member_bits") between 1 and 1000 and bit_count("member_bits") > 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_member_postings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_occurrences" (
	"entry_id" uuid,
	"occurrence_ordinal" integer,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"member_from" integer NOT NULL,
	"member_to" integer NOT NULL,
	"target_kind" text NOT NULL,
	"field_level" text,
	"field_role" text,
	"field_slot" integer,
	"position_from" integer,
	"position_to" integer,
	"code_ordinal" integer,
	"fact" text NOT NULL,
	"fact_revision" text NOT NULL,
	"locale" text,
	"locus" text,
	"match_granted" boolean NOT NULL,
	"display_granted" boolean NOT NULL,
	CONSTRAINT "core_search_structured_occurrences_pk" PRIMARY KEY("entry_id","occurrence_ordinal"),
	CONSTRAINT "core_search_structured_occurrences_members_ck" CHECK ("occurrence_ordinal" >= 0 and "member_from" >= 0 and "member_to" between "member_from" and 999),
	CONSTRAINT "core_search_structured_occurrences_target_ck" CHECK (("target_kind" = 'field' and "field_level" is not null and "field_level" in ('product', 'member') and ("field_level" = 'product' or "member_from" = "member_to") and "field_role" is not null and "field_slot" is not null and "field_slot" >= 0 and "position_from" is not null and "position_from" >= 0 and "position_to" is not null and "position_to" >= "position_from" and "code_ordinal" is null) or ("target_kind" = 'code' and "field_level" is null and "field_role" is null and "field_slot" is null and "position_from" is null and "position_to" is null and "code_ordinal" is not null))
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_occurrences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_staff_versions" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"unit_id" integer,
	"unit_epoch" bigint,
	"resource_id" text,
	"entry_id" uuid NOT NULL,
	"version" bigint NOT NULL,
	"revision" bigint NOT NULL,
	"live" boolean NOT NULL,
	"fingerprint" text,
	"legal_entity_id" uuid,
	CONSTRAINT "core_search_structured_staff_versions_pk" PRIMARY KEY("tenant_id","scope_id","unit_id","unit_epoch","resource_id"),
	CONSTRAINT "core_search_structured_staff_versions_ck" CHECK ("unit_epoch" > 0 and "version" > 0 and "revision" > 0 and "live" = ("fingerprint" is not null) and length("resource_id") between 1 and 300)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_staff_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_text_segments" (
	"entry_id" uuid,
	"vector_kind" smallint,
	"member_ordinal" integer,
	"segment_ordinal" integer,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"base_position" integer NOT NULL,
	"lexemes" tsvector NOT NULL,
	CONSTRAINT "core_search_structured_text_segments_pk" PRIMARY KEY("entry_id","vector_kind","member_ordinal","segment_ordinal"),
	CONSTRAINT "core_search_structured_text_segments_ck" CHECK ("vector_kind" in (1, 2, 3) and "member_ordinal" between 0 and 999 and ("vector_kind" = 3 or "member_ordinal" = 0) and "segment_ordinal" >= 0 and "base_position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_text_segments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_units" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"unit_id" integer GENERATED ALWAYS AS IDENTITY (sequence name "core"."search_structured_units_unit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_module_key" text NOT NULL,
	"source_resource_type" text NOT NULL,
	"writer_module_key" text NOT NULL,
	"serving_epoch" bigint DEFAULT 0 NOT NULL,
	"building_epoch" bigint,
	"profile_fingerprint" text NOT NULL,
	"generation_key" text NOT NULL,
	"registration_fingerprint" text NOT NULL,
	"legal_entity_scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"corpus_kind" text GENERATED ALWAYS AS ('staff') STORED NOT NULL,
	CONSTRAINT "core_search_structured_units_pk" PRIMARY KEY("tenant_id","scope_id","unit_id"),
	CONSTRAINT "core_search_structured_units_epoch_ck" CHECK ("serving_epoch" >= 0 and ("building_epoch" is null or "building_epoch" > "serving_epoch")),
	CONSTRAINT "core_search_structured_units_legal_entity_scope_ck" CHECK ("legal_entity_scope" in ('required', 'optional', 'forbidden')),
	CONSTRAINT "core_search_structured_units_registration_ck" CHECK ("registration_fingerprint" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_value_segments" (
	"entry_id" uuid,
	"value_level" smallint,
	"member_ordinal" integer,
	"value_kind" smallint,
	"facet_key" text,
	"first_slot" integer,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"key_ids" integer[] NOT NULL,
	"num_values" numeric[],
	"summary_kind" text GENERATED ALWAYS AS (case when "value_level" = 3 then case when "value_kind" = 2 then 'terms' else 'number' end end) STORED,
	CONSTRAINT "core_search_structured_value_segments_pk" PRIMARY KEY("entry_id","value_level","member_ordinal","value_kind","facet_key","first_slot"),
	CONSTRAINT "core_search_structured_value_segments_level_ck" CHECK ("value_level" in (1, 2, 3) and "member_ordinal" between 0 and 999 and ("value_level" = 2 or "member_ordinal" = 0)),
	CONSTRAINT "core_search_structured_value_segments_slots_ck" CHECK (cardinality("key_ids") between 1 and 64 and array_position("key_ids", null) is null and "first_slot" >= 0 and "first_slot" % 64 = 0),
	CONSTRAINT "core_search_structured_value_segments_kind_ck" CHECK (("value_kind" = 2 and "num_values" is null) or ("value_kind" = 3 and "num_values" is not null and cardinality("num_values") = cardinality("key_ids") and array_position("num_values", null) is null))
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_value_segments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_value_summaries" (
	"entry_id" uuid,
	"summary_kind" text,
	"summary_key" text,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"state" text NOT NULL,
	"value_count" integer NOT NULL,
	"metric_value" numeric,
	CONSTRAINT "core_search_structured_value_summaries_pk" PRIMARY KEY("entry_id","summary_kind","summary_key"),
	CONSTRAINT "core_search_structured_value_summaries_ck" CHECK ("summary_kind" in ('terms', 'number', 'metric') and length("summary_key") >= 1 and (("state" = 'varying' and "value_count" = 0 and "metric_value" is null) or ("state" = 'uniform' and (("summary_kind" = 'metric' and "value_count" = 0) or ("summary_kind" <> 'metric' and "value_count" >= 1 and "metric_value" is null)))))
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_value_summaries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" DROP CONSTRAINT "core_search_structured_entries_order_key_ck";--> statement-breakpoint
DROP INDEX "core"."core_search_structured_entries_order_idx";--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" ADD COLUMN "code_ordinal" integer;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "entry_ordinal" integer;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "member_count" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "segmented" boolean NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "product_num_ids" integer[] NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "product_num_values" numeric[] NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "values_segmented" boolean NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "source_revision" text;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "unit_id" integer;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "unit_epoch" bigint;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "legal_entity_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "record_key" text;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "assigned_kind" text;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "assigned_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "entrusted_kind" text;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "entrusted_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "team_ids" uuid[];--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "amount_currency" text;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "amount_minor" bigint;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "public_resource_id" text GENERATED ALWAYS AS (case when "unit_id" is null then "resource_id" end) STORED;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD COLUMN "corpus_kind" text GENERATED ALWAYS AS (case when "unit_id" is null then 'public' else 'staff' end) STORED;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ADD COLUMN "segmented" boolean NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ADD COLUMN "values_segmented" boolean NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ADD COLUMN "corpus_kind" text DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ADD COLUMN "next_entry_ordinal" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" DROP COLUMN "member_level";--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" DROP CONSTRAINT "core_search_structured_codes_pk";--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" ADD CONSTRAINT "core_search_structured_codes_pk" PRIMARY KEY("entry_id","code_ordinal");--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ALTER COLUMN "lex_short" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ALTER COLUMN "lex_full" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "core"."core_search_structured_codes_lookup_idx";--> statement-breakpoint
CREATE INDEX "core_search_structured_codes_lookup_idx" ON "core"."search_structured_codes" ("tenant_id","scope_id","code_value","state","entry_id","member_ordinal");--> statement-breakpoint
DROP INDEX "core"."core_search_structured_entries_resource_uk";--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_entries_resource_uk" ON "core"."search_structured_entries" ("tenant_id","scope_id","resource_id") WHERE "unit_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_entries_staff_uk" ON "core"."search_structured_entries" ("tenant_id","scope_id","unit_id","unit_epoch","resource_id") WHERE "unit_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_entries_ordinal_uk" ON "core"."search_structured_entries" ("tenant_id","scope_id","entry_ordinal");--> statement-breakpoint
CREATE INDEX "core_search_structured_entries_title_prefix_idx" ON "core"."search_structured_entries" ("tenant_id","scope_id",left("title_key", 128) collate "C");--> statement-breakpoint
CREATE INDEX "core_search_structured_keyed_set_segments_scope_idx" ON "core"."search_structured_keyed_set_segments" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_keyed_sets_scope_idx" ON "core"."search_structured_keyed_sets" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_member_postings_entry_idx" ON "core"."search_structured_member_postings" ("tenant_id","scope_id","entry_ordinal");--> statement-breakpoint
CREATE INDEX "core_search_structured_occurrences_scope_idx" ON "core"."search_structured_occurrences" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_scopes_corpus_uk" ON "core"."search_structured_scopes" ("tenant_id","scope_id","corpus_kind");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_scopes_profile_uk" ON "core"."search_structured_scopes" ("tenant_id","scope_id","corpus_kind","profile_fingerprint","generation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_staff_versions_entry_uk" ON "core"."search_structured_staff_versions" ("entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_text_segments_scope_idx" ON "core"."search_structured_text_segments" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_text_segments_lex_gin" ON "core"."search_structured_text_segments" USING gin ("lexemes") WITH (fastupdate=true, gin_pending_list_limit=512) WHERE "vector_kind" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_units_writer_uk" ON "core"."search_structured_units" ("tenant_id","scope_id","source_module_key","source_resource_type","writer_module_key");--> statement-breakpoint
CREATE INDEX "core_search_structured_value_segments_scope_idx" ON "core"."search_structured_value_segments" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_value_summaries_scope_idx" ON "core"."search_structured_value_summaries" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_staff_version_fk" FOREIGN KEY ("tenant_id","scope_id","unit_id","unit_epoch","resource_id") REFERENCES "core"."search_structured_staff_versions"("tenant_id","scope_id","unit_id","unit_epoch","resource_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_legal_entity_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "core"."legal_entities"("tenant_id","legal_entity_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keyed_set_segments" ADD CONSTRAINT "core_search_structured_keyed_set_segments_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keyed_set_segments" ADD CONSTRAINT "core_search_structured_keyed_set_segments_set_fk" FOREIGN KEY ("entry_id","set_key") REFERENCES "core"."search_structured_keyed_sets"("entry_id","set_key") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keyed_sets" ADD CONSTRAINT "core_search_structured_keyed_sets_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_member_postings" ADD CONSTRAINT "core_search_structured_member_postings_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_ordinal") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_ordinal") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_occurrences" ADD CONSTRAINT "core_search_structured_occurrences_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_occurrences" ADD CONSTRAINT "core_search_structured_occurrences_code_fk" FOREIGN KEY ("entry_id","code_ordinal") REFERENCES "core"."search_structured_codes"("entry_id","code_ordinal") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_staff_versions" ADD CONSTRAINT "core_search_structured_staff_versions_unit_fk" FOREIGN KEY ("tenant_id","scope_id","unit_id") REFERENCES "core"."search_structured_units"("tenant_id","scope_id","unit_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_staff_versions" ADD CONSTRAINT "core_search_structured_staff_versions_legal_entity_fk" FOREIGN KEY ("tenant_id","legal_entity_id") REFERENCES "core"."legal_entities"("tenant_id","legal_entity_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."search_structured_text_segments" ADD CONSTRAINT "core_search_structured_text_segments_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_units" ADD CONSTRAINT "core_search_structured_units_tenant_scope_fk" FOREIGN KEY ("tenant_id","scope_id","corpus_kind","profile_fingerprint","generation_key") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id","corpus_kind","profile_fingerprint","generation_key") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_value_segments" ADD CONSTRAINT "core_search_structured_value_segments_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_value_segments" ADD CONSTRAINT "core_search_structured_value_segments_summary_fk" FOREIGN KEY ("entry_id","summary_kind","facet_key") REFERENCES "core"."search_structured_value_summaries"("entry_id","summary_kind","summary_key") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_value_summaries" ADD CONSTRAINT "core_search_structured_value_summaries_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" DROP CONSTRAINT "core_search_structured_entries_tenant_entry_fk", ADD CONSTRAINT "core_search_structured_entries_tenant_entry_fk" FOREIGN KEY ("tenant_id","entry_id","scope_id","public_resource_id") REFERENCES "core"."search_index_entries"("tenant_id","search_index_entry_id","structured_scope_id","source_resource_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" DROP CONSTRAINT "core_search_structured_entries_tenant_scope_fk", ADD CONSTRAINT "core_search_structured_entries_tenant_scope_fk" FOREIGN KEY ("tenant_id","scope_id","corpus_kind") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id","corpus_kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_shape_ck" CHECK ("member_count" between 1 and 1000 and "segmented" = ("lex_full" is null) and "segmented" = ("lex_short" is null));--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_values_ck" CHECK (not "values_segmented" or (cardinality("product_value_ids") = 0 and cardinality("product_num_ids") = 0 and cardinality("product_num_values") = 0));--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_corpus_ck" CHECK (("unit_id" is null and "entry_ordinal" is not null and "entry_ordinal" >= 0 and "unit_epoch" is null and "legal_entity_id" is null and "record_key" is null and "assigned_kind" is null and "entrusted_kind" is null and "team_ids" is null and "amount_currency" is null and "source_revision" is null) or ("unit_id" is not null and "entry_ordinal" is null and "unit_epoch" is not null and "unit_epoch" > 0 and "record_key" is not null and length("record_key") between 1 and 500 and "team_ids" is not null and cardinality("team_ids") <= 256 and array_position("team_ids", null) is null and ("source_revision" is null or length("source_revision") between 1 and 300)));--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_list_access_ck" CHECK (("assigned_kind" is null) = ("assigned_id" is null) and ("assigned_kind" is null or "assigned_kind" in ('Principal', 'Agent')) and ("entrusted_kind" is null) = ("entrusted_id" is null) and ("entrusted_kind" is null or "entrusted_kind" in ('Principal', 'Agent')) and ("amount_currency" is null) = ("amount_minor" is null) and ("amount_currency" is null or "amount_currency" ~ '^[A-Z]{3}$'));--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ADD CONSTRAINT "core_search_structured_members_values_ck" CHECK (not "values_segmented" or (cardinality("value_ids") = 0 and cardinality("num_ids") = 0 and cardinality("num_values") = 0));--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ADD CONSTRAINT "core_search_structured_scopes_counters_ck" CHECK ("next_entry_ordinal" >= 0);--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ADD CONSTRAINT "core_search_structured_scopes_corpus_kind_ck" CHECK ("corpus_kind" in ('public', 'staff'));--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" DROP CONSTRAINT "core_search_structured_codes_state_ck", ADD CONSTRAINT "core_search_structured_codes_state_ck" CHECK ("state" in ('current', 'historical') and "code_ordinal" between 0 and 3999 and ("member_ordinal" is null or "member_ordinal" between 0 and 999));--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" DROP CONSTRAINT "core_search_structured_members_ordinal_ck", ADD CONSTRAINT "core_search_structured_members_ordinal_ck" CHECK ("ordinal" between 0 and 999 and (not "segmented" or "lexemes" is null));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_set_segments_tenant_select" ON "core"."search_structured_keyed_set_segments" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_keyed_set_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_set_segments_tenant_insert" ON "core"."search_structured_keyed_set_segments" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_keyed_set_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_set_segments"."tenant_id" and s.scope_id = "core"."search_structured_keyed_set_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_set_segments_tenant_update" ON "core"."search_structured_keyed_set_segments" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_keyed_set_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_set_segments"."tenant_id" and s.scope_id = "core"."search_structured_keyed_set_segments"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_keyed_set_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_set_segments"."tenant_id" and s.scope_id = "core"."search_structured_keyed_set_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_set_segments_tenant_delete" ON "core"."search_structured_keyed_set_segments" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_keyed_set_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_set_segments"."tenant_id" and s.scope_id = "core"."search_structured_keyed_set_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_sets_tenant_select" ON "core"."search_structured_keyed_sets" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_keyed_sets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_sets_tenant_insert" ON "core"."search_structured_keyed_sets" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_keyed_sets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_sets"."tenant_id" and s.scope_id = "core"."search_structured_keyed_sets"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_sets_tenant_update" ON "core"."search_structured_keyed_sets" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_keyed_sets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_sets"."tenant_id" and s.scope_id = "core"."search_structured_keyed_sets"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_keyed_sets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_sets"."tenant_id" and s.scope_id = "core"."search_structured_keyed_sets"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_keyed_sets_tenant_delete" ON "core"."search_structured_keyed_sets" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_keyed_sets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keyed_sets"."tenant_id" and s.scope_id = "core"."search_structured_keyed_sets"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_member_postings_tenant_select" ON "core"."search_structured_member_postings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_member_postings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_member_postings_tenant_insert" ON "core"."search_structured_member_postings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_member_postings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_member_postings_tenant_update" ON "core"."search_structured_member_postings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_member_postings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_member_postings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_member_postings_tenant_delete" ON "core"."search_structured_member_postings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_member_postings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_occurrences_tenant_select" ON "core"."search_structured_occurrences" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_occurrences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_occurrences_tenant_insert" ON "core"."search_structured_occurrences" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_occurrences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_occurrences"."tenant_id" and s.scope_id = "core"."search_structured_occurrences"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_occurrences_tenant_update" ON "core"."search_structured_occurrences" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_occurrences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_occurrences"."tenant_id" and s.scope_id = "core"."search_structured_occurrences"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_occurrences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_occurrences"."tenant_id" and s.scope_id = "core"."search_structured_occurrences"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_occurrences_tenant_delete" ON "core"."search_structured_occurrences" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_occurrences"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_occurrences"."tenant_id" and s.scope_id = "core"."search_structured_occurrences"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_staff_versions_tenant_select" ON "core"."search_structured_staff_versions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_staff_versions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_staff_versions_tenant_delete" ON "core"."search_structured_staff_versions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_staff_versions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_units as u where u.tenant_id = "core"."search_structured_staff_versions"."tenant_id" and u.scope_id = "core"."search_structured_staff_versions"."scope_id" and u.unit_id = "core"."search_structured_staff_versions"."unit_id" and u.serving_epoch <> "core"."search_structured_staff_versions"."unit_epoch" and u.building_epoch is distinct from "core"."search_structured_staff_versions"."unit_epoch"));--> statement-breakpoint
CREATE POLICY "core_search_structured_text_segments_tenant_select" ON "core"."search_structured_text_segments" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_text_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_text_segments_tenant_insert" ON "core"."search_structured_text_segments" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_text_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_text_segments"."tenant_id" and s.scope_id = "core"."search_structured_text_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_text_segments_tenant_update" ON "core"."search_structured_text_segments" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_text_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_text_segments"."tenant_id" and s.scope_id = "core"."search_structured_text_segments"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_text_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_text_segments"."tenant_id" and s.scope_id = "core"."search_structured_text_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_text_segments_tenant_delete" ON "core"."search_structured_text_segments" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_text_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_text_segments"."tenant_id" and s.scope_id = "core"."search_structured_text_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_units_tenant_select" ON "core"."search_structured_units" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_units"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_units_tenant_insert" ON "core"."search_structured_units" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_units"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_structured_units"."serving_epoch" = 0 and "core"."search_structured_units"."building_epoch" is null);--> statement-breakpoint
CREATE POLICY "core_search_structured_units_tenant_delete" ON "core"."search_structured_units" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_units"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_value_segments_tenant_select" ON "core"."search_structured_value_segments" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_value_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_value_segments_tenant_insert" ON "core"."search_structured_value_segments" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_value_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_segments"."tenant_id" and s.scope_id = "core"."search_structured_value_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_value_segments_tenant_update" ON "core"."search_structured_value_segments" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_value_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_segments"."tenant_id" and s.scope_id = "core"."search_structured_value_segments"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_value_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_segments"."tenant_id" and s.scope_id = "core"."search_structured_value_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_value_segments_tenant_delete" ON "core"."search_structured_value_segments" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_value_segments"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_segments"."tenant_id" and s.scope_id = "core"."search_structured_value_segments"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_value_summaries_tenant_select" ON "core"."search_structured_value_summaries" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_value_summaries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_value_summaries_tenant_insert" ON "core"."search_structured_value_summaries" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_value_summaries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_summaries"."tenant_id" and s.scope_id = "core"."search_structured_value_summaries"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_value_summaries_tenant_update" ON "core"."search_structured_value_summaries" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_value_summaries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_summaries"."tenant_id" and s.scope_id = "core"."search_structured_value_summaries"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_value_summaries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_summaries"."tenant_id" and s.scope_id = "core"."search_structured_value_summaries"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
CREATE POLICY "core_search_structured_value_summaries_tenant_delete" ON "core"."search_structured_value_summaries" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_value_summaries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_value_summaries"."tenant_id" and s.scope_id = "core"."search_structured_value_summaries"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_codes_tenant_insert" ON "core"."search_structured_codes" TO "ontos_runtime" WITH CHECK ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_codes"."tenant_id" and s.scope_id = "core"."search_structured_codes"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_codes_tenant_update" ON "core"."search_structured_codes" TO "ontos_runtime" USING ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_codes"."tenant_id" and s.scope_id = "core"."search_structured_codes"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_codes"."tenant_id" and s.scope_id = "core"."search_structured_codes"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_codes_tenant_delete" ON "core"."search_structured_codes" TO "ontos_runtime" USING ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_codes"."tenant_id" and s.scope_id = "core"."search_structured_codes"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_entries_tenant_insert" ON "core"."search_structured_entries" TO "ontos_runtime" WITH CHECK ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_structured_entries"."unit_id" is null);--> statement-breakpoint
ALTER POLICY "core_search_structured_entries_tenant_update" ON "core"."search_structured_entries" TO "ontos_runtime" USING ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_structured_entries"."unit_id" is null) WITH CHECK ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_structured_entries"."unit_id" is null);--> statement-breakpoint
ALTER POLICY "core_search_structured_entries_tenant_delete" ON "core"."search_structured_entries" TO "ontos_runtime" USING ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_structured_entries"."unit_id" is null);--> statement-breakpoint
ALTER POLICY "core_search_structured_keys_tenant_insert" ON "core"."search_structured_keys" TO "ontos_runtime" WITH CHECK ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keys"."tenant_id" and s.scope_id = "core"."search_structured_keys"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_keys_tenant_update" ON "core"."search_structured_keys" TO "ontos_runtime" USING ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keys"."tenant_id" and s.scope_id = "core"."search_structured_keys"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keys"."tenant_id" and s.scope_id = "core"."search_structured_keys"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_keys_tenant_delete" ON "core"."search_structured_keys" TO "ontos_runtime" USING ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_keys"."tenant_id" and s.scope_id = "core"."search_structured_keys"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_members_tenant_insert" ON "core"."search_structured_members" TO "ontos_runtime" WITH CHECK ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_members"."tenant_id" and s.scope_id = "core"."search_structured_members"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_members_tenant_update" ON "core"."search_structured_members" TO "ontos_runtime" USING ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_members"."tenant_id" and s.scope_id = "core"."search_structured_members"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_members"."tenant_id" and s.scope_id = "core"."search_structured_members"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_members_tenant_delete" ON "core"."search_structured_members" TO "ontos_runtime" USING ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_members"."tenant_id" and s.scope_id = "core"."search_structured_members"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_typo_terms_tenant_insert" ON "core"."search_structured_typo_terms" TO "ontos_runtime" WITH CHECK ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_typo_terms"."tenant_id" and s.scope_id = "core"."search_structured_typo_terms"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_typo_terms_tenant_update" ON "core"."search_structured_typo_terms" TO "ontos_runtime" USING ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_typo_terms"."tenant_id" and s.scope_id = "core"."search_structured_typo_terms"."scope_id" and s.corpus_kind = 'public')) WITH CHECK ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_typo_terms"."tenant_id" and s.scope_id = "core"."search_structured_typo_terms"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
ALTER POLICY "core_search_structured_typo_terms_tenant_delete" ON "core"."search_structured_typo_terms" TO "ontos_runtime" USING ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from core.search_structured_scopes as s where s.tenant_id = "core"."search_structured_typo_terms"."tenant_id" and s.scope_id = "core"."search_structured_typo_terms"."scope_id" and s.corpus_kind = 'public'));--> statement-breakpoint
-- Drizzle emits ENABLE only. The staff definer routines write members, codes and dictionary keys as
-- the table owner, so those three are no longer forced; like entries and typo terms, row security
-- still binds every other role. Scopes stay forced: no routine reads or writes a scope (staff ids
-- come from search_structured_staff_id_seq). The new tables the routines read or write (units,
-- staff versions, text segments, occurrences, value summaries, value segments, keyed sets and their
-- segments) stay enabled and not forced. Member postings are read and written by the runtime only
-- and are forced.
ALTER TABLE "core"."search_structured_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_member_postings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_text_segments" ALTER COLUMN "lexemes" SET COMPRESSION lz4;--> statement-breakpoint
-- The corpus kind of a scope is fixed when the scope is created. The foreign keys that include the
-- kind protect it only while a unit or an entry references the scope; the keys and typo terms of a
-- staff scope outlive its last unit, so no update, by any role, may move a scope to another corpus.
CREATE FUNCTION core.guard_search_structured_scope_corpus_kind() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.corpus_kind IS DISTINCT FROM OLD.corpus_kind THEN
    RAISE EXCEPTION 'the corpus kind of a structured search scope is fixed at creation' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION core.guard_search_structured_scope_corpus_kind() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER core_search_structured_scopes_corpus_kind_guard
BEFORE UPDATE ON core.search_structured_scopes
FOR EACH ROW EXECUTE FUNCTION core.guard_search_structured_scope_corpus_kind();--> statement-breakpoint
-- The registration of a staff unit is fixed for the life of the unit row, so it holds for every
-- epoch of the unit: the company scope (F-8: the legalEntityScope of its owner's staff LIST read)
-- and the registration fingerprint (the unit identity, declaration, field mapping and governed LIST
-- read under the index profile). Core re-registers a unit whose registration changed instead of
-- updating it, and the new unit serves nothing until its owner rebuilds it.
CREATE FUNCTION core.guard_search_structured_unit_registration() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.legal_entity_scope IS DISTINCT FROM OLD.legal_entity_scope
    OR NEW.registration_fingerprint IS DISTINCT FROM OLD.registration_fingerprint THEN
    RAISE EXCEPTION 'the registration of a staff search unit is fixed at registration' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION core.guard_search_structured_unit_registration() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER core_search_structured_units_registration_guard
BEFORE UPDATE ON core.search_structured_units
FOR EACH ROW EXECUTE FUNCTION core.guard_search_structured_unit_registration();--> statement-breakpoint
-- The admission of a staff corpus writer, for the staff routines only (no EXECUTE for anyone
-- else). The tenant is the established gateway scope; only the two session identities (the shared
-- runtime and the Party Registry worker) may instead name it by the session setting. A gateway
-- identity (the Party Registry and Assortment request logins) always needs an established scope,
-- whether or not its gateway enrollment exists, so a missing enrollment fails closed. The writer
-- is bound to the database identity: a dedicated identity writes only as its owner module, the
-- shared runtime never as a module that has a dedicated identity. Returns the admitted tenant and
-- the established legal entity (null = the whole tenant).
CREATE FUNCTION core.search_structured_staff_admit(p_tenant_id uuid, p_writer_module_key text)
RETURNS TABLE(tenant_id uuid, legal_entity_id uuid) LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tenant_id uuid := trust.current_tenant_id();
  v_legal_entity_id uuid := trust.current_legal_entity_id();
  v_bound_module_key text;
BEGIN
  IF v_tenant_id IS NULL THEN
    IF SESSION_USER::text NOT IN ('ontos_runtime', 'party_registry_worker') THEN
      RAISE EXCEPTION 'staff search write requires an established gateway scope' USING ERRCODE = '42501';
    END IF;
    v_tenant_id := NULLIF(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid;
    v_legal_entity_id := NULLIF(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid;
  END IF;
  IF p_tenant_id IS NULL OR v_tenant_id IS NULL OR v_tenant_id <> p_tenant_id THEN
    RAISE EXCEPTION 'staff search write is outside the established tenant scope' USING ERRCODE = '42501';
  END IF;
  v_bound_module_key := CASE SESSION_USER::text
    WHEN 'party_registry_runtime' THEN 'party.registry'
    WHEN 'party_registry_worker' THEN 'party.registry'
    WHEN 'assortment_runtime' THEN 'commerce.assortment'
  END;
  IF p_writer_module_key IS NULL
    OR (SESSION_USER::text = 'ontos_runtime' AND p_writer_module_key IN ('party.registry', 'commerce.assortment'))
    OR (SESSION_USER::text <> 'ontos_runtime' AND v_bound_module_key IS DISTINCT FROM p_writer_module_key) THEN
    RAISE EXCEPTION 'staff search writer is not bound to this database identity' USING ERRCODE = '42501';
  END IF;
  tenant_id := v_tenant_id;
  legal_entity_id := v_legal_entity_id;
  RETURN NEXT;
END $$;--> statement-breakpoint
-- The staff corpus scope of a writer, for the writer itself (same admission as every staff routine):
-- the scope of every unit Core provisioned for the writer in the tenant in the named corpus
-- generation under the expected index profile (one row per scope). The generation and the profile
-- of a unit are its scope's, bound by the unit's foreign key, so a generation rollover that keeps
-- the profile never answers the scope of the other generation. A dedicated owner login reads no
-- Core table: this is how its writer finds its scope. No row means Core has not provisioned the
-- writer's units in that generation (CoreSearchStaffNotProvisioned).
CREATE FUNCTION core.search_structured_staff_scope(
  p_tenant_id uuid,
  p_writer_module_key text,
  p_generation_key text,
  p_profile_fingerprint text
) RETURNS TABLE(scope_id bigint) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM 1 FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key);
  IF p_generation_key IS NULL OR p_profile_fingerprint IS NULL THEN
    RAISE EXCEPTION 'staff search scope request names no corpus generation or index profile' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT DISTINCT u.scope_id FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.writer_module_key = p_writer_module_key
     AND u.generation_key = p_generation_key AND u.profile_fingerprint = p_profile_fingerprint
   ORDER BY u.scope_id;
END $$;--> statement-breakpoint
-- The dictionary keys of a staff scope, for the registered writer of a unit of that scope (same
-- admission as core.search_structured_staff_write), under the registration the writer was deployed
-- with: the unit row is held FOR SHARE and a writer of another registration than the unit's is
-- refused (55000) before any key is allocated, so a stale deployment never allocates against a
-- replacement unit of the same identity. p_keys is a JSON array of {kind, facet_key, value_key,
-- unit_key}; the answer maps every key_ordinal (the 0-based array index) to its key id.
-- Insert only: the missing keys are inserted in sorted order with ids from
-- core.search_structured_staff_id_seq (ON CONFLICT DO NOTHING, so concurrent writers of one key
-- end with one row). An f: marker in lex_full and every stored value id are such a key id.
CREATE FUNCTION core.search_structured_staff_keys(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_keys jsonb
) RETURNS TABLE(key_ordinal integer, key_id integer) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_found integer;
  v_registration_fingerprint text;
BEGIN
  PERFORM 1 FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key);
  IF p_scope_id IS NULL OR p_registration_fingerprint IS NULL OR p_keys IS NULL
    OR pg_catalog.jsonb_typeof(p_keys) <> 'array' THEN
    RAISE EXCEPTION 'staff search key request is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT u.registration_fingerprint INTO v_registration_fingerprint FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_registration_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another registration than its unit' USING ERRCODE = '55000';
  END IF;
  INSERT INTO core.search_structured_keys (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key)
  SELECT p_tenant_id, p_scope_id, pg_catalog.nextval('core.search_structured_staff_id_seq')::integer, w.kind, w.facet_key,
         w.value_key, w.unit_key
    FROM (SELECT DISTINCT (k.item ->> 'kind')::smallint AS kind, k.item ->> 'facet_key' AS facet_key,
                 coalesce(k.item ->> 'value_key', '') AS value_key, coalesce(k.item ->> 'unit_key', '') AS unit_key
            FROM pg_catalog.jsonb_array_elements(p_keys) AS k(item)) AS w
   WHERE NOT EXISTS (SELECT 1 FROM core.search_structured_keys AS e
                      WHERE e.tenant_id = p_tenant_id AND e.scope_id = p_scope_id AND e.kind = w.kind
                        AND e.facet_key = w.facet_key AND e.value_key = w.value_key AND e.unit_key = w.unit_key)
   ORDER BY w.kind, w.facet_key COLLATE "C", w.value_key COLLATE "C", w.unit_key COLLATE "C"
  ON CONFLICT (tenant_id, scope_id, kind, facet_key, value_key, unit_key) DO NOTHING;
  RETURN QUERY
  SELECT (k.ordinality - 1)::integer, e.key_id
    FROM pg_catalog.jsonb_array_elements(p_keys) WITH ORDINALITY AS k(item, ordinality)
    JOIN core.search_structured_keys AS e
      ON e.tenant_id = p_tenant_id AND e.scope_id = p_scope_id AND e.kind = (k.item ->> 'kind')::smallint
     AND e.facet_key = k.item ->> 'facet_key' AND e.value_key = coalesce(k.item ->> 'value_key', '')
     AND e.unit_key = coalesce(k.item ->> 'unit_key', '')
   ORDER BY k.ordinality;
  GET DIAGNOSTICS v_found = ROW_COUNT;
  IF v_found <> pg_catalog.jsonb_array_length(p_keys) THEN
    RAISE EXCEPTION 'staff search keys changed concurrently' USING ERRCODE = '40001';
  END IF;
END $$;--> statement-breakpoint
-- The typo dictionary keys of one staff vocabulary term (no EXECUTE for anyone else: the staff write
-- routine calls it as the table owner), derived on the trusted side from the scope and the term so
-- that no writer decides how another writer's entries are found. The same rule as `typoIndexKeys`
-- (structured/typo.ts): every distinct string reachable from the term by at most one code point
-- deletion below 9 code points and two from 9, the term itself included; the key of a delete string
-- is the 64-bit FNV-1a hash (offset basis 0xcbf29ce484222325, prime 2^40 + 0x1b3) of UTF-8 of the
-- decimal scope id, one zero byte and UTF-8 of the delete string, reinterpreted as a signed bigint.
-- The zero byte is hashed as a byte; no text value holds it. The state is two 32-bit halves in
-- bigint arithmetic, so every intermediate value is exact. Answers the distinct keys in ascending
-- order. A term outside the vocabulary domain (5 to 32 code points) is refused (22023) before any
-- delete string is built.
CREATE FUNCTION core.search_structured_typo_index_keys(p_scope_id bigint, p_term text)
RETURNS bigint[] LANGUAGE plpgsql STABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_points text[] := pg_catalog.regexp_split_to_array(p_term, '');
  v_count integer := pg_catalog.char_length(p_term);
  v_scope bytea := pg_catalog.convert_to(p_scope_id::text, 'UTF8');
  v_scope_high bigint := 3421674724;
  v_scope_low bigint := 2216829733;
  v_high bigint;
  v_low bigint;
  v_product bigint;
  v_bytes bytea;
  v_index integer;
  v_string text;
  v_keys bigint[] := '{}';
BEGIN
  IF v_count < 5 OR v_count > 32 THEN
    RAISE EXCEPTION 'staff search typo term is outside the vocabulary domain' USING ERRCODE = '22023';
  END IF;
  v_bytes := v_scope || '\x00'::bytea;
  FOR v_index IN 0 .. pg_catalog.length(v_bytes) - 1 LOOP
    v_scope_low := v_scope_low # pg_catalog.get_byte(v_bytes, v_index)::bigint;
    v_product := v_scope_low * 435;
    v_scope_high := (v_scope_high * 435 + v_scope_low * 256 + (v_product >> 32)) & 4294967295;
    v_scope_low := v_product & 4294967295;
  END LOOP;
  FOR v_string IN
    SELECT p_term
    UNION
    SELECT pg_catalog.array_to_string(v_points[1:i - 1] || v_points[i + 1:v_count], '')
      FROM pg_catalog.generate_series(1, v_count) AS i
    UNION
    SELECT pg_catalog.array_to_string(v_points[1:i - 1] || v_points[i + 1:j - 1] || v_points[j + 1:v_count], '')
      FROM pg_catalog.generate_series(1, v_count) AS i, pg_catalog.generate_series(i + 1, v_count) AS j
     WHERE v_count >= 9
  LOOP
    v_high := v_scope_high;
    v_low := v_scope_low;
    v_bytes := pg_catalog.convert_to(v_string, 'UTF8');
    FOR v_index IN 0 .. pg_catalog.length(v_bytes) - 1 LOOP
      v_low := v_low # pg_catalog.get_byte(v_bytes, v_index)::bigint;
      v_product := v_low * 435;
      v_high := (v_high * 435 + v_low * 256 + (v_product >> 32)) & 4294967295;
      v_low := v_product & 4294967295;
    END LOOP;
    v_keys := v_keys || CASE WHEN v_high >= 2147483648 THEN (v_high - 4294967296) * 4294967296 + v_low
                             ELSE v_high * 4294967296 + v_low END;
  END LOOP;
  RETURN ARRAY(SELECT DISTINCT k.key FROM pg_catalog.unnest(v_keys) AS k(key) ORDER BY k.key);
END $$;--> statement-breakpoint
-- The judgement of one staff write, shared by core.search_structured_staff_prepare and
-- core.search_structured_staff_write (no EXECUTE for anyone else: both call it as the table owner).
-- p_registration_fingerprint is the registration the writer was deployed with; p_fingerprint is the
-- logical fingerprint of an upsert, null for a tombstone; p_legal_entity_id is the company that owns
-- the resource (null: owned by the tenant), for an upsert and a tombstone alike.
-- p_expected_profile_fingerprint, when given, must be the index profile of the unit's scope (55000
-- otherwise).
--   1. Admission (core.search_structured_staff_admit). A backfill needs a tenant-wide session
--      (42501 with an established legal entity), like an epoch change: it writes every company's
--      resources of the unit. With an established legal entity a write must name that legal entity
--      or none (42501). A malformed call is refused (22023).
--   2. The unit row of the registered writer is held FOR SHARE (P7S01 without one: Core has not
--      provisioned the unit), so an epoch change waits for the write. A writer deployed with
--      another registration than the unit's is refused (55000): an old incarnation of a unit is
--      never written. A write whose legal entity presence contradicts the unit's company scope is
--      refused (22023): a required unit's resource names one, a forbidden unit's none, an optional
--      unit's either. The target epochs come from that locked row only:
--        live write (p_rebuild_epoch null): the serving epoch when it is above 0 and the building
--          epoch when one is open; a unit with neither takes nothing;
--        backfill (p_rebuild_epoch set, upserts only): exactly the building epoch (else 55000).
--   3. Writes of one resource of one unit are serialized by a transaction advisory lock on (tenant,
--      scope, unit, resource), taken before any ledger row is read, so a first write of a resource
--      that has no ledger row yet waits for a concurrent write of it and then judges what it left.
--   4. Ownership first: every target epoch's ledger row is locked (FOR UPDATE). With an established
--      legal entity every stored owner must be that legal entity or the tenant (42501), for an
--      upsert and a tombstone alike, so a company never takes over another company's resource by
--      advancing its version. A tombstone must name the stored owner of every target epoch that has
--      a row (22023); a first seen tombstone keeps the owner it names. With an established legal
--      entity a write must also keep the stored owner of every target epoch that has a row (42501):
--      it moves neither a tenant-owned resource to its company nor its company's resource to the
--      tenant. Only a tenant-wide upsert moves a resource to another owner.
--   5. Then versions, in ascending epoch order: no row or a lower stored version takes the write;
--      an equal version with the same live flag, fingerprint and owner keeps it (a replay); an equal
--      version with other content is refused (22023); a higher stored version refuses a live write
--      (22023) and keeps a backfill.
-- A refusal leaves nothing applied in any epoch. Returns one row per taking epoch, ascending, with
-- the epoch's existing entry id (null when it has no ledger row yet). Nothing is written here.
CREATE FUNCTION core.search_structured_staff_judge(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_expected_profile_fingerprint text,
  p_rebuild_epoch bigint,
  p_resource_id text,
  p_version bigint,
  p_fingerprint text,
  p_legal_entity_id uuid
) RETURNS TABLE(target_unit_id integer, target_epoch bigint, target_entry_id uuid)
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_admitted_legal_entity_id uuid;
  v_live boolean := p_fingerprint IS NOT NULL;
  v_unit core.search_structured_units%ROWTYPE;
  v_ledger core.search_structured_staff_versions%ROWTYPE;
  v_targets bigint[];
  v_epoch bigint;
BEGIN
  SELECT a.legal_entity_id INTO v_admitted_legal_entity_id
    FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key) AS a;
  IF v_admitted_legal_entity_id IS NOT NULL AND p_rebuild_epoch IS NOT NULL THEN
    RAISE EXCEPTION 'staff search backfill requires a tenant-wide session' USING ERRCODE = '42501';
  END IF;
  IF v_admitted_legal_entity_id IS NOT NULL AND p_legal_entity_id IS NOT NULL
    AND v_admitted_legal_entity_id <> p_legal_entity_id THEN
    RAISE EXCEPTION 'staff search entry is outside the established legal entity' USING ERRCODE = '42501';
  END IF;
  IF p_scope_id IS NULL OR p_registration_fingerprint IS NULL OR p_resource_id IS NULL OR p_version IS NULL
    OR p_version < 1 OR (p_rebuild_epoch IS NOT NULL AND (p_rebuild_epoch < 1 OR NOT v_live)) THEN
    RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT u.* INTO v_unit FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_unit.registration_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another registration than its unit' USING ERRCODE = '55000';
  END IF;
  IF v_unit.legal_entity_scope <> 'optional'
    AND (v_unit.legal_entity_scope = 'required') <> (p_legal_entity_id IS NOT NULL) THEN
    RAISE EXCEPTION 'staff search write contradicts the company scope of its unit' USING ERRCODE = '22023';
  END IF;
  IF p_expected_profile_fingerprint IS NOT NULL AND p_expected_profile_fingerprint <> v_unit.profile_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another index profile than its scope' USING ERRCODE = '55000';
  END IF;
  IF p_rebuild_epoch IS NOT NULL THEN
    IF p_rebuild_epoch IS DISTINCT FROM v_unit.building_epoch THEN
      RAISE EXCEPTION 'staff search backfill names an epoch its unit is not building' USING ERRCODE = '55000';
    END IF;
    v_targets := ARRAY[p_rebuild_epoch];
  ELSE
    v_targets := CASE WHEN v_unit.serving_epoch > 0 THEN ARRAY[v_unit.serving_epoch] ELSE '{}'::bigint[] END
      || CASE WHEN v_unit.building_epoch IS NULL THEN '{}'::bigint[] ELSE ARRAY[v_unit.building_epoch] END;
  END IF;
  -- One resource of one unit is written by one transaction at a time, so a missing ledger row
  -- stays missing until this write commits.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'ontos.search-structured-staff-resource:' || p_tenant_id::text || ':' || p_scope_id::text || ':'
      || v_unit.unit_id::text || ':' || p_resource_id, 0));
  -- Ownership of every target before any version.
  FOREACH v_epoch IN ARRAY v_targets LOOP
    SELECT l.* INTO v_ledger FROM core.search_structured_staff_versions AS l
     WHERE l.tenant_id = p_tenant_id AND l.scope_id = p_scope_id AND l.unit_id = v_unit.unit_id
       AND l.unit_epoch = v_epoch AND l.resource_id = p_resource_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_admitted_legal_entity_id IS NOT NULL AND v_ledger.legal_entity_id IS NOT NULL
        AND v_ledger.legal_entity_id <> v_admitted_legal_entity_id THEN
        RAISE EXCEPTION 'staff search entry is outside the established legal entity' USING ERRCODE = '42501';
      END IF;
      IF NOT v_live AND v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search tombstone names another owner than the stored one of its resource'
          USING ERRCODE = '22023';
      END IF;
      IF v_admitted_legal_entity_id IS NOT NULL AND v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search write of a company-selected session changes the owner of its resource'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END LOOP;
  -- Then the version of every target; the rows are locked above.
  FOREACH v_epoch IN ARRAY v_targets LOOP
    SELECT l.* INTO v_ledger FROM core.search_structured_staff_versions AS l
     WHERE l.tenant_id = p_tenant_id AND l.scope_id = p_scope_id AND l.unit_id = v_unit.unit_id
       AND l.unit_epoch = v_epoch AND l.resource_id = p_resource_id;
    IF NOT FOUND THEN
      target_unit_id := v_unit.unit_id;
      target_epoch := v_epoch;
      target_entry_id := NULL;
      RETURN NEXT;
    ELSIF v_ledger.version < p_version THEN
      target_unit_id := v_unit.unit_id;
      target_epoch := v_epoch;
      target_entry_id := v_ledger.entry_id;
      RETURN NEXT;
    ELSIF v_ledger.version = p_version THEN
      IF v_ledger.live IS DISTINCT FROM v_live OR v_ledger.fingerprint IS DISTINCT FROM p_fingerprint
        OR v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search write repeats a stored version with other content' USING ERRCODE = '22023';
      END IF;
    ELSIF p_rebuild_epoch IS NULL THEN
      RAISE EXCEPTION 'staff search write is older than the stored version of the resource' USING ERRCODE = '22023';
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- The preparation of one staff write, inside the owner's business transaction, before the owner
-- builds the entry, allocates dictionary keys or resolves its lexicon: the same admission, locks
-- and judgement as core.search_structured_staff_write (core.search_structured_staff_judge), for the
-- writer's bound scope, its registration and its expected index profile (required).
-- p_fingerprint is the logical fingerprint of an upsert (null = tombstone) and p_legal_entity_id the
-- company that owns the resource (null: the tenant), for an upsert and a tombstone alike. takes_write
-- says whether any target epoch would take the write; a refusal raises exactly what the write would
-- raise. Nothing is written: the locks it takes are the ones the write takes next, in the same
-- order, so the judgement still holds when it runs.
CREATE FUNCTION core.search_structured_staff_prepare(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_expected_profile_fingerprint text,
  p_rebuild_epoch bigint,
  p_resource_id text,
  p_version bigint,
  p_fingerprint text,
  p_legal_entity_id uuid
) RETURNS TABLE(takes_write boolean) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_expected_profile_fingerprint IS NULL THEN
    RAISE EXCEPTION 'staff search preparation names no index profile' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT EXISTS (
    SELECT 1 FROM core.search_structured_staff_judge(p_tenant_id, p_scope_id, p_source_module_key,
      p_source_resource_type, p_writer_module_key, p_registration_fingerprint, p_expected_profile_fingerprint,
      p_rebuild_epoch, p_resource_id, p_version, p_fingerprint, p_legal_entity_id));
END $$;--> statement-breakpoint
-- The one write of an owner to its staff unit, inside the owner's own business transaction
-- (CoreSearchStaffEntryWriteSchema): an upsert (p_entry is the built entry) or a tombstone (p_entry
-- is null) of one resource. No caller names a target epoch. The complete judgement is
-- core.search_structured_staff_judge (admission, unit lock, registration, resource lock, ownership
-- of every target before any version, then versions), whether or not the owner prepared the write.
-- Refused unless the tenant is admitted and the writer is the registered writer of a unit in the
-- scope under p_registration_fingerprint (a unit exists only in a staff scope, so a public scope is
-- refused here). p_legal_entity_id is the company that owns the resource (null: the tenant), for an
-- upsert and a tombstone alike: the ledger keeps it, and an upsert's entry carries it. A taking epoch
-- sets its ledger row (version, live, fingerprint, owner, the next corpus revision), deletes its old
-- entry (its child rows cascade) and, for an upsert, inserts the entry and all child rows under its
-- own entry_id, every summary header before its value segments; a live tombstone is stored in the
-- building epoch even when it had no row. applied = at least one epoch took the write; revision =
-- the last revision taken (null when none). The routine never deletes the rows of an abandoned or
-- previous epoch: readers filter on the serving epoch. An upsert is refused (22023) before anything
-- is read or written unless p_entry is an object whose summaries and typo_terms are arrays ([] when
-- the entry has none) and every typo term is a bare {term} of the vocabulary domain: 5 to 32 code
-- points of the folded form `normalizeLexicalText` produces (NFKD, combining marks removed, root
-- lowercase, NFC). The trusted side checks what that fold guarantees independently of any locale
-- provider: the term is NFKC normalized, has no ASCII capital and its NFKD form carries no mark of
-- the combining diacritical blocks, so a term such as WAREHOUSE or a precomposed accented letter is
-- refused while every folded term is taken, spaces included (U+FDFA folds to four words). The full
-- Unicode lowercase belongs to the producer. New typo terms are insert only with
-- ids from core.search_structured_staff_id_seq and dictionary keys derived here
-- (core.search_structured_typo_index_keys), so every writer of a term stores the same keys (the
-- scope row is never written; staff term statistics come from the caller-visible population at
-- query time). Dictionary key ids come from core.search_structured_staff_keys. Lexemes are built by
-- the application; p_entry carries them as tsvector text:
--   member_count, title_sort, title_key, segmented, lex_short, lex_full (null when segmented),
--   role_spans, has_member_text, product_value_ids, product_num_ids, product_num_values,
--   values_segmented, product_metrics, structured_fingerprint, source_revision,
--   record_key, assigned {kind, id}, entrusted {kind, id}, team_ids, amount {currency, minor},
--   typo_terms [{term}], members [{ordinal, member_key, segmented, lexemes, role_spans,
--   value_ids, num_ids, num_values, values_segmented, metrics}], codes [{ordinal, kind, value, state,
--   member_ordinal, target}], segments [{vector_kind, member_ordinal, ordinal, base_position,
--   lexemes}], summaries [{kind, key, state, value_count, metric}], value_segments [{value_level,
--   member_ordinal, value_kind, facet_key, first_slot, key_ids, num_values}], keyed_sets [{key,
--   basis, value_count}], keyed_set_segments [{key, first_slot, values}], occurrences [{ordinal,
--   member_from, member_to, target_kind, field_level, field_role, field_slot, position_from,
--   position_to, code_ordinal, fact, fact_revision, locale, locus, match_granted, display_granted}].
CREATE FUNCTION core.search_structured_staff_write(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_rebuild_epoch bigint,
  p_resource_id text,
  p_version bigint,
  p_legal_entity_id uuid,
  p_entry jsonb
) RETURNS TABLE(applied boolean, revision bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_doc record;
  v_live boolean := p_entry IS NOT NULL AND pg_catalog.jsonb_typeof(p_entry) <> 'null';
  v_fingerprint text;
  v_target record;
  v_taken boolean := false;
  v_entry_id uuid;
  v_term_ids integer[];
  v_term_found integer;
  v_term_count integer;
  v_revision bigint;
BEGIN
  IF v_live THEN
    IF pg_catalog.jsonb_typeof(p_entry) <> 'object'
      OR pg_catalog.jsonb_typeof(p_entry -> 'summaries') IS DISTINCT FROM 'array'
      OR pg_catalog.jsonb_typeof(p_entry -> 'typo_terms') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_array_elements(p_entry -> 'typo_terms') AS t(item)
       WHERE CASE WHEN pg_catalog.jsonb_typeof(t.item) <> 'object'
                    OR pg_catalog.jsonb_typeof(t.item -> 'term') IS DISTINCT FROM 'string' THEN true
                  ELSE (t.item - 'term') <> '{}'::jsonb
                    OR pg_catalog.char_length(t.item ->> 'term') NOT BETWEEN 5 AND 32
                    OR (t.item ->> 'term') IS NOT NFKC NORMALIZED
                    OR (t.item ->> 'term') COLLATE "C" ~ '[A-Z]'
                    OR pg_catalog.normalize(t.item ->> 'term', NFKD)
                       ~ '[\u0300-\u036F\u0483-\u0489\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]' END) THEN
      RAISE EXCEPTION 'staff search typo term is outside the vocabulary domain' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_doc FROM pg_catalog.jsonb_to_record(p_entry) AS d(
      member_count integer, title_sort text, title_key text, segmented boolean, lex_short tsvector, lex_full tsvector,
      role_spans integer[], has_member_text boolean, product_value_ids integer[], product_num_ids integer[],
      product_num_values numeric[], values_segmented boolean, product_metrics numeric[], structured_fingerprint text,
      source_revision text, record_key text, assigned jsonb, entrusted jsonb, team_ids uuid[],
      amount jsonb, typo_terms jsonb, members jsonb, codes jsonb, segments jsonb, summaries jsonb, value_segments jsonb,
      keyed_sets jsonb, keyed_set_segments jsonb, occurrences jsonb);
    v_fingerprint := v_doc.structured_fingerprint;
    IF v_fingerprint IS NULL THEN
      RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
    END IF;
  END IF;
  FOR v_target IN
    SELECT j.target_unit_id, j.target_epoch, j.target_entry_id
      FROM core.search_structured_staff_judge(p_tenant_id, p_scope_id, p_source_module_key, p_source_resource_type,
        p_writer_module_key, p_registration_fingerprint, NULL, p_rebuild_epoch, p_resource_id, p_version, v_fingerprint,
        p_legal_entity_id) AS j
     ORDER BY j.target_epoch
  LOOP
    IF v_live AND NOT v_taken THEN
      INSERT INTO core.search_structured_typo_terms (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys)
      SELECT p_tenant_id, p_scope_id, pg_catalog.nextval('core.search_structured_staff_id_seq')::integer, w.term, 1,
             core.search_structured_typo_index_keys(p_scope_id, w.term)
        FROM (SELECT DISTINCT x.term FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS x(term text)) AS w
       WHERE NOT EXISTS (SELECT 1 FROM core.search_structured_typo_terms AS t
                          WHERE t.tenant_id = p_tenant_id AND t.scope_id = p_scope_id AND t.term = w.term)
       ORDER BY w.term COLLATE "C"
      ON CONFLICT (tenant_id, scope_id, term) DO NOTHING;
      SELECT coalesce(pg_catalog.array_agg(t.term_id ORDER BY t.term_id), '{}'), count(*)::integer
        INTO v_term_ids, v_term_found
        FROM core.search_structured_typo_terms AS t
       WHERE t.tenant_id = p_tenant_id AND t.scope_id = p_scope_id
         AND t.term IN (SELECT w.term FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS w(term text));
      SELECT count(DISTINCT w.term)::integer INTO v_term_count
        FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS w(term text);
      IF v_term_found <> v_term_count THEN
        RAISE EXCEPTION 'staff search typo terms changed concurrently' USING ERRCODE = '40001';
      END IF;
    END IF;
    v_taken := true;
    v_entry_id := v_target.target_entry_id;
    v_revision := pg_catalog.nextval('core.search_structured_staff_revision_seq');
    IF v_entry_id IS NULL THEN
      v_entry_id := pg_catalog.gen_random_uuid();
      INSERT INTO core.search_structured_staff_versions
        (tenant_id, scope_id, unit_id, unit_epoch, resource_id, entry_id, version, revision, live, fingerprint,
         legal_entity_id)
      VALUES (p_tenant_id, p_scope_id, v_target.target_unit_id, v_target.target_epoch, p_resource_id, v_entry_id,
        p_version, v_revision, v_live, v_fingerprint, p_legal_entity_id)
      ON CONFLICT (tenant_id, scope_id, unit_id, unit_epoch, resource_id) DO NOTHING;
      -- Under the resource lock only a snapshot taken before the lock (repeatable read or
      -- serializable) can miss the row a concurrent write committed: the caller retries.
      IF NOT FOUND THEN
        RAISE EXCEPTION 'staff search write read a snapshot older than a concurrent write of the resource' USING ERRCODE = '40001';
      END IF;
    ELSE
      UPDATE core.search_structured_staff_versions AS l
         SET version = p_version, revision = v_revision, live = v_live, fingerprint = v_fingerprint,
             legal_entity_id = p_legal_entity_id
       WHERE l.entry_id = v_entry_id;
      DELETE FROM core.search_structured_entries AS e WHERE e.entry_id = v_entry_id;
    END IF;
    IF v_live THEN
      INSERT INTO core.search_structured_entries (
        entry_id, tenant_id, scope_id, resource_id, entry_ordinal, member_count, title_sort, title_key, segmented,
        lex_short, lex_full, role_spans, has_member_text, product_value_ids, product_num_ids, product_num_values,
        values_segmented, product_metrics, typo_term_ids, structured_fingerprint, source_revision, unit_id, unit_epoch,
        legal_entity_id, record_key, assigned_kind, assigned_id, entrusted_kind, entrusted_id, team_ids, amount_currency,
        amount_minor)
      VALUES (
        v_entry_id, p_tenant_id, p_scope_id, p_resource_id, NULL, v_doc.member_count, v_doc.title_sort,
        v_doc.title_key, v_doc.segmented, v_doc.lex_short, v_doc.lex_full, v_doc.role_spans, v_doc.has_member_text,
        v_doc.product_value_ids, v_doc.product_num_ids, v_doc.product_num_values, v_doc.values_segmented,
        v_doc.product_metrics, v_term_ids, v_fingerprint, v_doc.source_revision, v_target.target_unit_id,
        v_target.target_epoch, p_legal_entity_id, v_doc.record_key, v_doc.assigned ->> 'kind',
        (v_doc.assigned ->> 'id')::uuid, v_doc.entrusted ->> 'kind', (v_doc.entrusted ->> 'id')::uuid, v_doc.team_ids,
        v_doc.amount ->> 'currency', (v_doc.amount ->> 'minor')::bigint);
      INSERT INTO core.search_structured_members (
        entry_id, ordinal, tenant_id, scope_id, member_key, segmented, lexemes, role_spans, value_ids, num_ids,
        num_values, values_segmented, metrics)
      SELECT v_entry_id, m.ordinal, p_tenant_id, p_scope_id, m.member_key, m.segmented, m.lexemes, m.role_spans,
             m.value_ids, m.num_ids, m.num_values, m.values_segmented, m.metrics
        FROM pg_catalog.jsonb_to_recordset(v_doc.members) AS m(
          ordinal integer, member_key text, segmented boolean, lexemes tsvector, role_spans integer[],
          value_ids integer[], num_ids integer[], num_values numeric[], values_segmented boolean, metrics numeric[]);
      INSERT INTO core.search_structured_codes (
        entry_id, code_ordinal, tenant_id, scope_id, code_kind, code_value, state, member_ordinal, target)
      SELECT v_entry_id, c.ordinal, p_tenant_id, p_scope_id, c.kind, c.value, c.state, c.member_ordinal, c.target
        FROM pg_catalog.jsonb_to_recordset(v_doc.codes) AS c(
          ordinal integer, kind text, value text, state text, member_ordinal integer, target text);
      INSERT INTO core.search_structured_text_segments (
        entry_id, vector_kind, member_ordinal, segment_ordinal, tenant_id, scope_id, base_position, lexemes)
      SELECT v_entry_id, g.vector_kind, g.member_ordinal, g.ordinal, p_tenant_id, p_scope_id, g.base_position, g.lexemes
        FROM pg_catalog.jsonb_to_recordset(v_doc.segments) AS g(
          vector_kind smallint, member_ordinal integer, ordinal integer, base_position integer, lexemes tsvector);
      INSERT INTO core.search_structured_value_summaries (
        entry_id, summary_kind, summary_key, tenant_id, scope_id, state, value_count, metric_value)
      SELECT v_entry_id, y.kind, y.key, p_tenant_id, p_scope_id, y.state, y.value_count, y.metric
        FROM pg_catalog.jsonb_to_recordset(v_doc.summaries) AS y(
          kind text, key text, state text, value_count integer, metric numeric);
      INSERT INTO core.search_structured_value_segments (
        entry_id, value_level, member_ordinal, value_kind, facet_key, first_slot, tenant_id, scope_id, key_ids, num_values)
      SELECT v_entry_id, s.value_level, s.member_ordinal, s.value_kind, s.facet_key, s.first_slot, p_tenant_id,
             p_scope_id, s.key_ids, s.num_values
        FROM pg_catalog.jsonb_to_recordset(v_doc.value_segments) AS s(
          value_level smallint, member_ordinal integer, value_kind smallint, facet_key text, first_slot integer,
          key_ids integer[], num_values numeric[]);
      INSERT INTO core.search_structured_keyed_sets (entry_id, set_key, tenant_id, scope_id, basis, value_count)
      SELECT v_entry_id, k.key, p_tenant_id, p_scope_id, k.basis, k.value_count
        FROM pg_catalog.jsonb_to_recordset(v_doc.keyed_sets) AS k(key text, basis text, value_count integer);
      INSERT INTO core.search_structured_keyed_set_segments (entry_id, set_key, first_slot, tenant_id, scope_id, set_values)
      SELECT v_entry_id, k.key, k.first_slot, p_tenant_id, p_scope_id, k."values"
        FROM pg_catalog.jsonb_to_recordset(v_doc.keyed_set_segments) AS k(key text, first_slot integer, "values" text[]);
      INSERT INTO core.search_structured_occurrences (
        entry_id, occurrence_ordinal, tenant_id, scope_id, member_from, member_to, target_kind, field_level, field_role,
        field_slot, position_from, position_to, code_ordinal, fact, fact_revision, locale, locus, match_granted,
        display_granted)
      SELECT v_entry_id, o.ordinal, p_tenant_id, p_scope_id, o.member_from, o.member_to, o.target_kind, o.field_level,
             o.field_role, o.field_slot, o.position_from, o.position_to, o.code_ordinal, o.fact, o.fact_revision,
             o.locale, o.locus, o.match_granted, o.display_granted
        FROM pg_catalog.jsonb_to_recordset(v_doc.occurrences) AS o(
          ordinal integer, member_from integer, member_to integer, target_kind text, field_level text, field_role text,
          field_slot integer, position_from integer, position_to integer, code_ordinal integer, fact text,
          fact_revision text, locale text, locus text, match_granted boolean, display_granted boolean);
    END IF;
  END LOOP;
  IF NOT v_taken THEN
    RETURN QUERY SELECT false, NULL::bigint;
    RETURN;
  END IF;
  RETURN QUERY SELECT true, v_revision;
END $$;--> statement-breakpoint
-- Rebuild of one staff unit by its registered writer (CoreSearchStaffEpochCommandSchema), under the
-- FOR UPDATE lock of the unit row, for the registration the writer was deployed with (55000 for an
-- old incarnation of the unit, 22023 without one). 'begin' takes no epoch (p_epoch and
-- p_expected_epoch are null): it opens the next value of core.search_structured_staff_epoch_seq as
-- the building epoch, so an epoch is never reused by any unit, incarnation or corpus generation and
-- no caller reads core.search_structured_units; an exhausted sequence refuses the begin and changes
-- nothing. Live writes then go to the serving and the building epoch. 'flip' makes the building epoch serving by compare-and-set on
-- (p_expected_epoch = serving_epoch, p_epoch = building_epoch), else 55000. Neither deletes the rows
-- of an abandoned or previous epoch: readers filter on the serving epoch, so they are invisible, and
-- the runtime retires them. An epoch change affects every legal entity of the unit, so it needs a
-- tenant-wide session (42501 with an established legal entity). Returns the epochs after the command.
CREATE FUNCTION core.search_structured_staff_change_epoch(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_command text,
  p_epoch bigint,
  p_expected_epoch bigint
) RETURNS TABLE(serving_epoch bigint, building_epoch bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_admitted_legal_entity_id uuid;
  v_unit core.search_structured_units%ROWTYPE;
BEGIN
  SELECT a.legal_entity_id INTO v_admitted_legal_entity_id
    FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key) AS a;
  IF v_admitted_legal_entity_id IS NOT NULL THEN
    RAISE EXCEPTION 'staff search epoch change requires a tenant-wide session' USING ERRCODE = '42501';
  END IF;
  IF p_registration_fingerprint IS NULL THEN
    RAISE EXCEPTION 'staff search epoch change names no registration' USING ERRCODE = '22023';
  END IF;
  SELECT u.* INTO v_unit FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_unit.registration_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another registration than its unit' USING ERRCODE = '55000';
  END IF;
  IF p_command = 'begin' THEN
    IF p_epoch IS NOT NULL OR p_expected_epoch IS NOT NULL THEN
      RAISE EXCEPTION 'staff search begin takes no epoch' USING ERRCODE = '22023';
    END IF;
    UPDATE core.search_structured_units AS u
       SET building_epoch = pg_catalog.nextval('core.search_structured_staff_epoch_seq')
     WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
  ELSIF p_command = 'flip' THEN
    IF p_epoch IS NULL OR p_expected_epoch IS DISTINCT FROM v_unit.serving_epoch OR p_epoch IS DISTINCT FROM v_unit.building_epoch THEN
      RAISE EXCEPTION 'staff search unit epoch changed' USING ERRCODE = '55000';
    END IF;
    UPDATE core.search_structured_units AS u SET serving_epoch = p_epoch, building_epoch = NULL
     WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
  ELSE
    RAISE EXCEPTION 'staff search epoch command is unknown' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT u.serving_epoch, u.building_epoch FROM core.search_structured_units AS u
   WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
END $$;--> statement-breakpoint
-- Candidate prefilter over the full-vector segments of segmented entries (GIN), under the tenant
-- check of core.search_structured_candidates. A row is one segment whose vector satisfies the
-- query; the caller combines segments of one entry (a lexeme holds in any segment, a positional
-- operator inside one).
CREATE FUNCTION core.search_structured_segment_candidates(p_tenant_id uuid, p_scope_id bigint, p_query tsquery)
RETURNS TABLE(entry_id uuid, segment_ordinal integer) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp ROWS 200 AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'structured search is outside current tenant scope' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY EXECUTE
    'select s.entry_id, s.segment_ordinal from core.search_structured_text_segments s
      where s.tenant_id = $1 and s.scope_id = $2 and s.vector_kind = 1 and s.lexemes @@ $3'
    USING p_tenant_id, p_scope_id, p_query;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION core.search_structured_staff_admit(uuid, text), core.search_structured_staff_judge(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid), core.search_structured_typo_index_keys(bigint, text) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION core.search_structured_staff_scope(uuid, text, text, text), core.search_structured_staff_prepare(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid), core.search_structured_staff_write(uuid, bigint, text, text, text, text, bigint, text, bigint, uuid, jsonb), core.search_structured_staff_change_epoch(uuid, bigint, text, text, text, text, text, bigint, bigint), core.search_structured_staff_keys(uuid, bigint, text, text, text, text, jsonb), core.search_structured_segment_candidates(uuid, bigint, tsquery) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_staff_scope(uuid, text, text, text), core.search_structured_staff_prepare(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid), core.search_structured_staff_write(uuid, bigint, text, text, text, text, bigint, text, bigint, uuid, jsonb), core.search_structured_staff_change_epoch(uuid, bigint, text, text, text, text, text, bigint, bigint), core.search_structured_staff_keys(uuid, bigint, text, text, text, text, jsonb) TO ontos_runtime, party_registry_runtime, assortment_runtime;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_segment_candidates(uuid, bigint, tsquery) TO ontos_runtime;
