CREATE TABLE "commerce_search"."configuration_activations" (
	"action_invocation_id" uuid NOT NULL,
	"activation_id" uuid DEFAULT gen_random_uuid(),
	"basis_fingerprint" text NOT NULL,
	"generation" integer NOT NULL,
	"operation" text NOT NULL,
	"previous_activation_id" uuid,
	"previous_generation" integer,
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision_id" uuid NOT NULL,
	"source_activation_id" uuid,
	"source_generation" integer,
	"target" jsonb NOT NULL,
	"tenant_id" uuid,
	"validation_id" uuid NOT NULL,
	"validation_outcome" text GENERATED ALWAYS AS ('READY') STORED NOT NULL,
	CONSTRAINT "commerce_search_configuration_activations_pk" PRIMARY KEY("tenant_id","activation_id"),
	CONSTRAINT "commerce_search_configuration_activations_generation_uk" UNIQUE("tenant_id","generation"),
	CONSTRAINT "commerce_search_configuration_activations_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "commerce_search_configuration_activations_position_uk" UNIQUE("tenant_id","activation_id","generation"),
	CONSTRAINT "commerce_search_configuration_activations_receipt_uk" UNIQUE("tenant_id","activation_id","action_invocation_id"),
	CONSTRAINT "commerce_search_configuration_activations_chain_ck" CHECK ("generation" > 0 and (("generation" = 1 and "previous_activation_id" is null and "previous_generation" is null) or ("generation" > 1 and "previous_activation_id" is not null and "previous_generation" is not null and "previous_generation" = "generation" - 1))),
	CONSTRAINT "commerce_search_configuration_activations_fingerprint_ck" CHECK ("basis_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "commerce_search_configuration_activations_operation_ck" CHECK ("operation" in ('ACTIVATE', 'ROLLBACK', 'RESET', 'ADOPT_DEFAULTS')),
	CONSTRAINT "commerce_search_configuration_activations_source_ck" CHECK (("operation" = 'ROLLBACK' and "source_activation_id" is not null and "source_generation" is not null and "source_generation" < "generation") or ("operation" <> 'ROLLBACK' and "source_activation_id" is null and "source_generation" is null)),
	CONSTRAINT "commerce_search_configuration_activations_target_ck" CHECK (("target" = '{"kind":"TENANT"}'::jsonb or ("target" = jsonb_build_object('kind', 'STOREFRONT', 'storefrontAppId', "target"->>'storefrontAppId') and "target"->>'storefrontAppId' ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("target"->>'storefrontAppId') <= 100)) is true)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_activations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."configuration_heads" (
	"active_generation" integer DEFAULT 0 NOT NULL,
	"draft_version" integer DEFAULT 0 NOT NULL,
	"tenant_id" uuid PRIMARY KEY,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commerce_search_configuration_heads_counters_ck" CHECK ("active_generation" >= 0 and "draft_version" >= 0)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."configuration_revisions" (
	"action_invocation_id" uuid NOT NULL,
	"based_on_revision_id" uuid,
	"business_defaults_version" text NOT NULL,
	"edited_section" text NOT NULL,
	"edited_target" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"lexicon_fingerprint" text NOT NULL,
	"lexicon_kind" text GENERATED ALWAYS AS ('LEXICON') STORED NOT NULL,
	"merchandising_fingerprint" text NOT NULL,
	"merchandising_kind" text GENERATED ALWAYS AS ('MERCHANDISING') STORED NOT NULL,
	"options_fingerprint" text NOT NULL,
	"options_kind" text GENERATED ALWAYS AS ('OPTIONS') STORED NOT NULL,
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision_id" uuid DEFAULT gen_random_uuid(),
	"revision_number" integer NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "commerce_search_configuration_revisions_pk" PRIMARY KEY("tenant_id","revision_id"),
	CONSTRAINT "commerce_search_configuration_revisions_content_uk" UNIQUE("tenant_id","revision_id","fingerprint"),
	CONSTRAINT "commerce_search_configuration_revisions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "commerce_search_configuration_revisions_number_uk" UNIQUE("tenant_id","revision_number"),
	CONSTRAINT "commerce_search_configuration_revisions_defaults_ck" CHECK ("business_defaults_version" = btrim("business_defaults_version") and length("business_defaults_version") between 1 and 200),
	CONSTRAINT "commerce_search_configuration_revisions_fingerprint_ck" CHECK ("fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "commerce_search_configuration_revisions_number_ck" CHECK ("revision_number" > 0),
	CONSTRAINT "commerce_search_configuration_revisions_section_ck" CHECK ("edited_section" in ('OPTIONS', 'LEXICON', 'MERCHANDISING', 'DEFAULTS_ADOPTION')),
	CONSTRAINT "commerce_search_configuration_revisions_target_ck" CHECK (("edited_target" = '{"kind":"TENANT"}'::jsonb or ("edited_target" = jsonb_build_object('kind', 'STOREFRONT', 'storefrontAppId', "edited_target"->>'storefrontAppId') and "edited_target"->>'storefrontAppId' ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("edited_target"->>'storefrontAppId') <= 100)) is true)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."configuration_sections" (
	"body" jsonb NOT NULL,
	"fingerprint" text,
	"kind" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "commerce_search_configuration_sections_pk" PRIMARY KEY("tenant_id","kind","fingerprint"),
	CONSTRAINT "commerce_search_configuration_sections_body_ck" CHECK (jsonb_typeof("body") = 'object'),
	CONSTRAINT "commerce_search_configuration_sections_fingerprint_ck" CHECK ("fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "commerce_search_configuration_sections_kind_ck" CHECK ("kind" in ('OPTIONS', 'LEXICON', 'MERCHANDISING'))
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_sections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."configuration_validations" (
	"action_invocation_id" uuid NOT NULL,
	"basis" jsonb NOT NULL,
	"basis_fingerprint" text NOT NULL,
	"observed_generation" integer NOT NULL,
	"outcome" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"problems" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revision_fingerprint" text NOT NULL,
	"revision_id" uuid NOT NULL,
	"tenant_id" uuid,
	"validation_id" uuid DEFAULT gen_random_uuid(),
	"warnings" jsonb NOT NULL,
	CONSTRAINT "commerce_search_configuration_validations_pk" PRIMARY KEY("tenant_id","validation_id"),
	CONSTRAINT "commerce_search_configuration_validations_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "commerce_search_configuration_validations_outcome_uk" UNIQUE("tenant_id","validation_id","revision_id","outcome"),
	CONSTRAINT "commerce_search_configuration_validations_basis_ck" CHECK (jsonb_typeof("basis") = 'object' and jsonb_typeof("warnings") = 'array'),
	CONSTRAINT "commerce_search_configuration_validations_fingerprint_ck" CHECK ("basis_fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "commerce_search_configuration_validations_generation_ck" CHECK ("observed_generation" >= 0),
	CONSTRAINT "commerce_search_configuration_validations_outcome_ck" CHECK ("outcome" in ('READY', 'BLOCKED')),
	CONSTRAINT "commerce_search_configuration_validations_problems_ck" CHECK (jsonb_typeof("problems") = 'array' and ("outcome" = 'BLOCKED') = (jsonb_array_length("problems") > 0))
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_validations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."lexicon_rule_retirements" (
	"action_invocation_id" uuid NOT NULL,
	"principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_in_activation_id" uuid NOT NULL,
	"rule_id" text,
	"tenant_id" uuid,
	CONSTRAINT "commerce_search_lexicon_rule_retirements_pk" PRIMARY KEY("tenant_id","rule_id"),
	CONSTRAINT "commerce_search_lexicon_rule_retirements_rule_ck" CHECK ("rule_id" = btrim("rule_id") and length("rule_id") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."lexicon_rule_retirements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "commerce_search_configuration_validations_revision_idx" ON "commerce_search"."configuration_validations" ("tenant_id","revision_id","recorded_at","validation_id");--> statement-breakpoint
CREATE INDEX "commerce_search_lexicon_rule_retirements_activation_idx" ON "commerce_search"."lexicon_rule_retirements" ("tenant_id","retired_in_activation_id");--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_activations" ADD CONSTRAINT "commerce_search_configuration_activations_previous_fk" FOREIGN KEY ("tenant_id","previous_activation_id","previous_generation") REFERENCES "commerce_search"."configuration_activations"("tenant_id","activation_id","generation") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_activations" ADD CONSTRAINT "commerce_search_configuration_activations_source_fk" FOREIGN KEY ("tenant_id","source_activation_id","source_generation") REFERENCES "commerce_search"."configuration_activations"("tenant_id","activation_id","generation") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_activations" ADD CONSTRAINT "commerce_search_configuration_activations_validation_fk" FOREIGN KEY ("tenant_id","validation_id","revision_id","validation_outcome") REFERENCES "commerce_search"."configuration_validations"("tenant_id","validation_id","revision_id","outcome") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" ADD CONSTRAINT "commerce_search_configuration_revisions_based_on_fk" FOREIGN KEY ("tenant_id","based_on_revision_id") REFERENCES "commerce_search"."configuration_revisions"("tenant_id","revision_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" ADD CONSTRAINT "commerce_search_configuration_revisions_lexicon_fk" FOREIGN KEY ("tenant_id","lexicon_kind","lexicon_fingerprint") REFERENCES "commerce_search"."configuration_sections"("tenant_id","kind","fingerprint") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" ADD CONSTRAINT "commerce_search_configuration_revisions_merchandising_fk" FOREIGN KEY ("tenant_id","merchandising_kind","merchandising_fingerprint") REFERENCES "commerce_search"."configuration_sections"("tenant_id","kind","fingerprint") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" ADD CONSTRAINT "commerce_search_configuration_revisions_options_fk" FOREIGN KEY ("tenant_id","options_kind","options_fingerprint") REFERENCES "commerce_search"."configuration_sections"("tenant_id","kind","fingerprint") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_validations" ADD CONSTRAINT "commerce_search_configuration_validations_revision_fk" FOREIGN KEY ("tenant_id","revision_id","revision_fingerprint") REFERENCES "commerce_search"."configuration_revisions"("tenant_id","revision_id","fingerprint") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."lexicon_rule_retirements" ADD CONSTRAINT "commerce_search_lexicon_rule_retirements_activation_fk" FOREIGN KEY ("tenant_id","retired_in_activation_id","action_invocation_id") REFERENCES "commerce_search"."configuration_activations"("tenant_id","activation_id","action_invocation_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_activations_tenant_select" ON "commerce_search"."configuration_activations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."configuration_activations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_activations_tenant_insert" ON "commerce_search"."configuration_activations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."configuration_activations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_activations_tenant_update" ON "commerce_search"."configuration_activations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."configuration_activations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."configuration_activations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_activations_tenant_delete" ON "commerce_search"."configuration_activations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."configuration_activations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_heads_tenant_select" ON "commerce_search"."configuration_heads" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."configuration_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_heads_tenant_insert" ON "commerce_search"."configuration_heads" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."configuration_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_heads_tenant_update" ON "commerce_search"."configuration_heads" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."configuration_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."configuration_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_heads_tenant_delete" ON "commerce_search"."configuration_heads" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."configuration_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_revisions_tenant_select" ON "commerce_search"."configuration_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."configuration_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_revisions_tenant_insert" ON "commerce_search"."configuration_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."configuration_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_revisions_tenant_update" ON "commerce_search"."configuration_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."configuration_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."configuration_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_revisions_tenant_delete" ON "commerce_search"."configuration_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."configuration_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_sections_tenant_select" ON "commerce_search"."configuration_sections" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."configuration_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_sections_tenant_insert" ON "commerce_search"."configuration_sections" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."configuration_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_sections_tenant_update" ON "commerce_search"."configuration_sections" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."configuration_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."configuration_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_sections_tenant_delete" ON "commerce_search"."configuration_sections" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."configuration_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_validations_tenant_select" ON "commerce_search"."configuration_validations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."configuration_validations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_validations_tenant_insert" ON "commerce_search"."configuration_validations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."configuration_validations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_validations_tenant_update" ON "commerce_search"."configuration_validations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."configuration_validations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."configuration_validations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_configuration_validations_tenant_delete" ON "commerce_search"."configuration_validations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."configuration_validations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_lexicon_rule_retirements_tenant_select" ON "commerce_search"."lexicon_rule_retirements" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."lexicon_rule_retirements"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_lexicon_rule_retirements_tenant_insert" ON "commerce_search"."lexicon_rule_retirements" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_search"."lexicon_rule_retirements"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_lexicon_rule_retirements_tenant_update" ON "commerce_search"."lexicon_rule_retirements" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_search"."lexicon_rule_retirements"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("commerce_search"."lexicon_rule_retirements"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_lexicon_rule_retirements_tenant_delete" ON "commerce_search"."lexicon_rule_retirements" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_search"."lexicon_rule_retirements"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_activations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_heads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_sections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."configuration_validations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."lexicon_rule_retirements" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."configuration_activations" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."configuration_heads" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."configuration_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."configuration_sections" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."configuration_validations" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."lexicon_rule_retirements" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "commerce_search"."configuration_activations" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "commerce_search"."configuration_heads" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "commerce_search"."configuration_revisions" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "commerce_search"."configuration_sections" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "commerce_search"."configuration_validations" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "commerce_search"."lexicon_rule_retirements" TO ontos_runtime;
