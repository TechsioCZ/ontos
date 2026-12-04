CREATE TABLE "core"."search_structured_codes" (
	"entry_id" uuid,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"code_kind" text,
	"code_value" text,
	"state" text,
	"member_ordinal" integer,
	"target" text,
	CONSTRAINT "core_search_structured_codes_pk" PRIMARY KEY("entry_id","code_kind","code_value","state","target"),
	CONSTRAINT "core_search_structured_codes_state_ck" CHECK ("state" in ('current', 'historical'))
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_entries" (
	"entry_id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"resource_id" text NOT NULL,
	"title_sort" text NOT NULL,
	"title_key" text NOT NULL,
	"lex_short" tsvector NOT NULL,
	"lex_full" tsvector NOT NULL,
	"role_spans" integer[] NOT NULL,
	"has_member_text" boolean NOT NULL,
	"product_value_ids" integer[] NOT NULL,
	"product_metrics" numeric[] NOT NULL,
	"typo_term_ids" integer[] NOT NULL,
	"structured_fingerprint" text NOT NULL,
	CONSTRAINT "core_search_structured_entries_order_key_ck" CHECK (octet_length("title_key") <= 900 and octet_length("title_sort") <= 900 and octet_length("resource_id") <= 840)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_keys" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"key_id" integer,
	"kind" smallint NOT NULL,
	"facet_key" text NOT NULL,
	"value_key" text DEFAULT '' NOT NULL,
	"unit_key" text DEFAULT '' NOT NULL,
	"member_level" boolean DEFAULT false NOT NULL,
	CONSTRAINT "core_search_structured_keys_pk" PRIMARY KEY("tenant_id","scope_id","key_id"),
	CONSTRAINT "core_search_structured_keys_kind_ck" CHECK ("kind" in (2, 3))
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_members" (
	"entry_id" uuid,
	"ordinal" integer,
	"tenant_id" uuid NOT NULL,
	"scope_id" bigint NOT NULL,
	"member_key" text,
	"lexemes" tsvector,
	"role_spans" integer[] NOT NULL,
	"value_ids" integer[] NOT NULL,
	"num_ids" integer[] NOT NULL,
	"num_values" numeric[] NOT NULL,
	"metrics" numeric[] NOT NULL,
	CONSTRAINT "core_search_structured_members_pk" PRIMARY KEY("entry_id","ordinal"),
	CONSTRAINT "core_search_structured_members_ordinal_ck" CHECK ("ordinal" >= 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_scopes" (
	"scope_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "core"."search_structured_scopes_scope_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tenant_id" uuid NOT NULL,
	"source_module_key" text NOT NULL,
	"source_resource_type" text NOT NULL,
	"writer_module_key" text NOT NULL,
	"projection_key" text NOT NULL,
	"slice_key" text NOT NULL,
	"generation_key" text NOT NULL,
	"profile_fingerprint" text NOT NULL,
	"profile_json" jsonb NOT NULL,
	"next_key_id" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "core_search_structured_scopes_fingerprint_ck" CHECK ("profile_fingerprint" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_structured_typo_terms" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"term_id" integer,
	"term" text NOT NULL,
	"doc_frequency" integer NOT NULL,
	"delete_keys" bigint[] NOT NULL,
	CONSTRAINT "core_search_structured_typo_terms_pk" PRIMARY KEY("tenant_id","scope_id","term_id"),
	CONSTRAINT "core_search_structured_typo_terms_frequency_ck" CHECK ("doc_frequency" >= 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_typo_terms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_index_entries" ADD COLUMN "structured_scope_id" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_index_entries_structured_uk" ON "core"."search_index_entries" ("tenant_id","search_index_entry_id","structured_scope_id","source_resource_id");--> statement-breakpoint
CREATE INDEX "core_search_index_entries_generation_idx" ON "core"."search_index_entries" ("tenant_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","generation_key");--> statement-breakpoint
CREATE INDEX "core_search_structured_codes_lookup_idx" ON "core"."search_structured_codes" ("tenant_id","scope_id","code_value");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_entries_resource_uk" ON "core"."search_structured_entries" ("tenant_id","scope_id","resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_entries_scope_entry_uk" ON "core"."search_structured_entries" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE INDEX "core_search_structured_entries_lex_gin" ON "core"."search_structured_entries" USING gin ("lex_full") WITH (fastupdate=true, gin_pending_list_limit=512);--> statement-breakpoint
CREATE INDEX "core_search_structured_entries_order_idx" ON "core"."search_structured_entries" ("tenant_id","scope_id","title_key" collate "C","title_sort" collate "C","resource_id" collate "C");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_keys_uk" ON "core"."search_structured_keys" ("tenant_id","scope_id","kind","facet_key","value_key","unit_key");--> statement-breakpoint
CREATE INDEX "core_search_structured_members_scope_idx" ON "core"."search_structured_members" ("tenant_id","scope_id","entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_scopes_unit_uk" ON "core"."search_structured_scopes" ("tenant_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","generation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_scopes_tenant_uk" ON "core"."search_structured_scopes" ("tenant_id","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_scopes_generation_uk" ON "core"."search_structured_scopes" ("tenant_id","scope_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","generation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "core_search_structured_typo_terms_uk" ON "core"."search_structured_typo_terms" ("tenant_id","scope_id","term");--> statement-breakpoint
CREATE INDEX "core_search_structured_typo_terms_gin" ON "core"."search_structured_typo_terms" USING gin ("delete_keys");--> statement-breakpoint
ALTER TABLE "core"."search_index_entries" ADD CONSTRAINT "core_search_index_entries_structured_scope_fk" FOREIGN KEY ("tenant_id","structured_scope_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","generation_key") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","generation_key");--> statement-breakpoint
ALTER TABLE "core"."search_structured_codes" ADD CONSTRAINT "core_search_structured_codes_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_tenant_entry_fk" FOREIGN KEY ("tenant_id","entry_id","scope_id","resource_id") REFERENCES "core"."search_index_entries"("tenant_id","search_index_entry_id","structured_scope_id","source_resource_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_entries" ADD CONSTRAINT "core_search_structured_entries_tenant_scope_fk" FOREIGN KEY ("tenant_id","scope_id") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_keys" ADD CONSTRAINT "core_search_structured_keys_tenant_scope_fk" FOREIGN KEY ("tenant_id","scope_id") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_members" ADD CONSTRAINT "core_search_structured_members_tenant_entry_fk" FOREIGN KEY ("tenant_id","scope_id","entry_id") REFERENCES "core"."search_structured_entries"("tenant_id","scope_id","entry_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "core"."search_structured_scopes" ADD CONSTRAINT "search_structured_scopes_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."search_structured_typo_terms" ADD CONSTRAINT "core_search_structured_typo_terms_tenant_scope_fk" FOREIGN KEY ("tenant_id","scope_id") REFERENCES "core"."search_structured_scopes"("tenant_id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "core_search_structured_codes_tenant_select" ON "core"."search_structured_codes" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_codes_tenant_insert" ON "core"."search_structured_codes" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_codes_tenant_update" ON "core"."search_structured_codes" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_codes_tenant_delete" ON "core"."search_structured_codes" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_codes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_entries_tenant_select" ON "core"."search_structured_entries" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_entries_tenant_insert" ON "core"."search_structured_entries" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_entries_tenant_update" ON "core"."search_structured_entries" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_entries_tenant_delete" ON "core"."search_structured_entries" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_entries"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keys_tenant_select" ON "core"."search_structured_keys" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keys_tenant_insert" ON "core"."search_structured_keys" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keys_tenant_update" ON "core"."search_structured_keys" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_keys_tenant_delete" ON "core"."search_structured_keys" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_keys"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_members_tenant_select" ON "core"."search_structured_members" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_members_tenant_insert" ON "core"."search_structured_members" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_members_tenant_update" ON "core"."search_structured_members" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_members_tenant_delete" ON "core"."search_structured_members" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_scopes_tenant_select" ON "core"."search_structured_scopes" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_scopes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and coalesce(nullif("core"."search_structured_scopes"."writer_module_key", ''), "core"."search_structured_scopes"."source_module_key") <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_structured_scopes_tenant_insert" ON "core"."search_structured_scopes" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_scopes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and coalesce(nullif("core"."search_structured_scopes"."writer_module_key", ''), "core"."search_structured_scopes"."source_module_key") <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_structured_scopes_tenant_update" ON "core"."search_structured_scopes" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_scopes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and coalesce(nullif("core"."search_structured_scopes"."writer_module_key", ''), "core"."search_structured_scopes"."source_module_key") <> 'party.registry') WITH CHECK ("core"."search_structured_scopes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and coalesce(nullif("core"."search_structured_scopes"."writer_module_key", ''), "core"."search_structured_scopes"."source_module_key") <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_structured_scopes_tenant_delete" ON "core"."search_structured_scopes" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_scopes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and coalesce(nullif("core"."search_structured_scopes"."writer_module_key", ''), "core"."search_structured_scopes"."source_module_key") <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_structured_typo_terms_tenant_select" ON "core"."search_structured_typo_terms" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_typo_terms_tenant_insert" ON "core"."search_structured_typo_terms" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_typo_terms_tenant_update" ON "core"."search_structured_typo_terms" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_structured_typo_terms_tenant_delete" ON "core"."search_structured_typo_terms" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."search_structured_typo_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);