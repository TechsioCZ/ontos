CREATE TABLE "assortment"."guest_coverage_builds" (
	"build_id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"build_kind" text NOT NULL,
	"build_version" bigint NOT NULL,
	"catalog_basis" text NOT NULL,
	"channel" text NOT NULL,
	"language_tag" text NOT NULL,
	"market_id" text NOT NULL,
	"storefront_app_id" text NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"slice_basis_key" text NOT NULL,
	"previous_set_id" uuid,
	"previous_digest" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guest_coverage_builds_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","build_id"),
	CONSTRAINT "guest_coverage_builds_kind_ck" CHECK (("build_kind" = 'COVER' and "previous_set_id" is null and "previous_digest" is null) or ("build_kind" = 'PATCH' and "previous_set_id" is not null and "previous_digest" is not null and "previous_digest" ~ '^v1-[0-9a-f]{64}$')),
	CONSTRAINT "guest_coverage_builds_version_ck" CHECK ("build_version" between 1 and 9007199254740991),
	CONSTRAINT "guest_coverage_builds_channel_ck" CHECK ("channel" = 'B2C'),
	CONSTRAINT "guest_coverage_builds_catalog_basis_ck" CHECK ("catalog_basis" = btrim("catalog_basis") and length("catalog_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_builds_language_tag_ck" CHECK ("language_tag" = btrim("language_tag") and length("language_tag") between 1 and 1000),
	CONSTRAINT "guest_coverage_builds_market_ck" CHECK ("market_id" = btrim("market_id") and length("market_id") between 1 and 1000),
	CONSTRAINT "guest_coverage_builds_storefront_ck" CHECK ("storefront_app_id" = btrim("storefront_app_id") and length("storefront_app_id") between 1 and 1000),
	CONSTRAINT "guest_coverage_builds_slice_basis_key_ck" CHECK ("slice_basis_key" = btrim("slice_basis_key") and length("slice_basis_key") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_builds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assortment"."guest_coverage_members" (
	"build_id" uuid,
	"product_ref" uuid,
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"page_ordinal" bigint NOT NULL,
	"coverage_ref" text NOT NULL,
	"classification_basis" text NOT NULL,
	"policy_epoch" text NOT NULL,
	"slice_basis_key" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guest_coverage_members_pk" PRIMARY KEY("build_id","product_ref"),
	CONSTRAINT "guest_coverage_members_coverage_ref_ck" CHECK ("coverage_ref" = "build_id"::text || ':' || "product_ref"::text),
	CONSTRAINT "guest_coverage_members_classification_basis_ck" CHECK ("classification_basis" = btrim("classification_basis") and length("classification_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_members_policy_epoch_ck" CHECK ("policy_epoch" = btrim("policy_epoch") and length("policy_epoch") between 1 and 1000),
	CONSTRAINT "guest_coverage_members_slice_basis_key_ck" CHECK ("slice_basis_key" = btrim("slice_basis_key") and length("slice_basis_key") between 1 and 1000),
	CONSTRAINT "guest_coverage_members_validity_ck" CHECK ("valid_until" > "valid_from")
);
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assortment"."guest_coverage_pages" (
	"build_id" uuid,
	"page_ordinal" bigint,
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"catalog_basis" text NOT NULL,
	"classification_basis" text NOT NULL,
	"policy_epoch" text NOT NULL,
	"slice_basis_key" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"after_product_id" uuid,
	"through_product_id" uuid,
	"terminal" boolean NOT NULL,
	"changed_product_ids" uuid[],
	"request_digest" text NOT NULL,
	"positives_digest" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guest_coverage_pages_pk" PRIMARY KEY("build_id","page_ordinal"),
	CONSTRAINT "guest_coverage_pages_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","build_id","page_ordinal"),
	CONSTRAINT "guest_coverage_pages_ordinal_ck" CHECK ("page_ordinal" between 0 and 9007199254740991),
	CONSTRAINT "guest_coverage_pages_interval_ck" CHECK (("changed_product_ids" is not null and cardinality("changed_product_ids") <= 30 and array_position("changed_product_ids", null) is null and "after_product_id" is null and "through_product_id" is null) or ("changed_product_ids" is null and ("page_ordinal" = 0) = ("after_product_id" is null) and (("through_product_id" is null and "terminal") or ("through_product_id" is not null and ("after_product_id" is null or "after_product_id" < "through_product_id"))))),
	CONSTRAINT "guest_coverage_pages_catalog_basis_ck" CHECK ("catalog_basis" = btrim("catalog_basis") and length("catalog_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_pages_classification_basis_ck" CHECK ("classification_basis" = btrim("classification_basis") and length("classification_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_pages_policy_epoch_ck" CHECK ("policy_epoch" = btrim("policy_epoch") and length("policy_epoch") between 1 and 1000),
	CONSTRAINT "guest_coverage_pages_slice_basis_key_ck" CHECK ("slice_basis_key" = btrim("slice_basis_key") and length("slice_basis_key") between 1 and 1000),
	CONSTRAINT "guest_coverage_pages_validity_ck" CHECK ("valid_until" > "valid_from"),
	CONSTRAINT "guest_coverage_pages_request_digest_ck" CHECK ("request_digest" ~ '^v1-[0-9a-f]{64}$'),
	CONSTRAINT "guest_coverage_pages_positives_digest_ck" CHECK ("positives_digest" ~ '^v1-[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assortment"."guest_coverage_seals" (
	"set_id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"build_id" uuid NOT NULL CONSTRAINT "guest_coverage_seals_build_uk" UNIQUE,
	"digest" text NOT NULL,
	"catalog_basis" text NOT NULL,
	"classification_basis" text NOT NULL,
	"policy_epoch" text NOT NULL,
	"slice_basis_key" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"page_count" bigint NOT NULL,
	"member_count" bigint NOT NULL,
	"sealed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guest_coverage_seals_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","set_id"),
	CONSTRAINT "guest_coverage_seals_scope_digest_uk" UNIQUE("tenant_id","legal_entity_id","set_id","digest"),
	CONSTRAINT "guest_coverage_seals_digest_ck" CHECK ("digest" ~ '^v1-[0-9a-f]{64}$'),
	CONSTRAINT "guest_coverage_seals_catalog_basis_ck" CHECK ("catalog_basis" = btrim("catalog_basis") and length("catalog_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_seals_classification_basis_ck" CHECK ("classification_basis" = btrim("classification_basis") and length("classification_basis") between 1 and 1000),
	CONSTRAINT "guest_coverage_seals_policy_epoch_ck" CHECK ("policy_epoch" = btrim("policy_epoch") and length("policy_epoch") between 1 and 1000),
	CONSTRAINT "guest_coverage_seals_slice_basis_key_ck" CHECK ("slice_basis_key" = btrim("slice_basis_key") and length("slice_basis_key") between 1 and 1000),
	CONSTRAINT "guest_coverage_seals_validity_ck" CHECK ("valid_until" > "valid_from"),
	CONSTRAINT "guest_coverage_seals_page_count_ck" CHECK ("page_count" between 1 and 9007199254740991),
	CONSTRAINT "guest_coverage_seals_member_count_ck" CHECK ("member_count" between 0 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_seals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_builds" ADD CONSTRAINT "guest_coverage_builds_previous_seal_fk" FOREIGN KEY ("tenant_id","legal_entity_id","previous_set_id","previous_digest") REFERENCES "assortment"."guest_coverage_seals"("tenant_id","legal_entity_id","set_id","digest") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_members" ADD CONSTRAINT "guest_coverage_members_page_fk" FOREIGN KEY ("tenant_id","legal_entity_id","build_id","page_ordinal") REFERENCES "assortment"."guest_coverage_pages"("tenant_id","legal_entity_id","build_id","page_ordinal") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_pages" ADD CONSTRAINT "guest_coverage_pages_build_fk" FOREIGN KEY ("tenant_id","legal_entity_id","build_id") REFERENCES "assortment"."guest_coverage_builds"("tenant_id","legal_entity_id","build_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_seals" ADD CONSTRAINT "guest_coverage_seals_build_fk" FOREIGN KEY ("tenant_id","legal_entity_id","build_id") REFERENCES "assortment"."guest_coverage_builds"("tenant_id","legal_entity_id","build_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "assortment_admission_entries_scope_request_select" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_entries_scope_request_insert" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_request_select" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_request_insert" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_binding_end_facts_scope_request_select" ON "assortment"."assortment_applicability_binding_end_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_applicability_binding_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_binding_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_binding_end_facts_scope_request_insert" ON "assortment"."assortment_applicability_binding_end_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_applicability_binding_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_binding_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_bindings_scope_request_select" ON "assortment"."assortment_applicability_bindings" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_bindings_scope_request_insert" ON "assortment"."assortment_applicability_bindings" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()) and "assortment"."assortment_applicability_bindings"."fixture_scope_version" is null and not starts_with("assortment"."assortment_applicability_bindings"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_closed_boundaries_scope_request_select" ON "assortment"."assortment_closed_boundaries" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_closed_boundaries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundaries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_closed_boundaries_scope_request_insert" ON "assortment"."assortment_closed_boundaries" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_closed_boundaries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundaries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_boundary_end_facts_scope_request_select" ON "assortment"."assortment_closed_boundary_end_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_closed_boundary_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundary_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_boundary_end_facts_scope_request_insert" ON "assortment"."assortment_closed_boundary_end_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_closed_boundary_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundary_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_request_select" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_request_insert" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_commitment_confirmations_scope_request_select" ON "assortment"."assortment_commitment_confirmations" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_commitment_confirmations"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_commitment_confirmations"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_commitment_confirmations_scope_request_insert" ON "assortment"."assortment_commitment_confirmations" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_commitment_confirmations"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_commitment_confirmations"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_decision_evidence_scope_request_select" ON "assortment"."assortment_decision_evidence" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_decision_evidence"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_decision_evidence"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_decision_evidence_scope_request_insert" ON "assortment"."assortment_decision_evidence" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_decision_evidence"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_decision_evidence"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_builds_scope_request_select" ON "assortment"."guest_coverage_builds" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."guest_coverage_builds"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_builds"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_builds_scope_request_insert" ON "assortment"."guest_coverage_builds" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."guest_coverage_builds"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_builds"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_members_scope_request_select" ON "assortment"."guest_coverage_members" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."guest_coverage_members"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_members"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_members_scope_request_insert" ON "assortment"."guest_coverage_members" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."guest_coverage_members"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_members"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_pages_scope_request_select" ON "assortment"."guest_coverage_pages" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."guest_coverage_pages"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_pages"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_pages_scope_request_insert" ON "assortment"."guest_coverage_pages" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."guest_coverage_pages"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_pages"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_seals_scope_request_select" ON "assortment"."guest_coverage_seals" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."guest_coverage_seals"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_seals"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "guest_coverage_seals_scope_request_insert" ON "assortment"."guest_coverage_seals" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."guest_coverage_seals"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."guest_coverage_seals"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_retirement_facts_scope_request_select" ON "assortment"."assortment_rule_retirement_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_rule_retirement_facts"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_retirement_facts_scope_request_insert" ON "assortment"."assortment_rule_retirement_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_retirement_facts"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null);--> statement-breakpoint
CREATE POLICY "assortment_rule_revisions_scope_request_select" ON "assortment"."assortment_rule_revisions" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_revisions_scope_request_insert" ON "assortment"."assortment_rule_revisions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null and not starts_with("assortment"."assortment_rule_revisions"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_scope_request_select" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_scope_request_insert" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null and "assortment"."assortment_stable_rules"."stable_code" !~ '^symmy-[0-9a-f]{64}$' and not starts_with("assortment"."assortment_stable_rules"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_request_lock" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR UPDATE TO "assortment_runtime" USING ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id())) WITH CHECK (false);--> statement-breakpoint
ALTER POLICY "assortment_bindings_c14_fixture_insert" ON "assortment"."assortment_applicability_bindings" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_applicability_bindings"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
ALTER POLICY "assortment_decision_set_fences_owner_routine" ON "assortment"."assortment_decision_set_fences" TO public USING ("assortment"."assortment_decision_set_fences"."tenant_id" = case when session_user = 'assortment_runtime' then (select trust.current_tenant_id()) else nullif(current_setting('ontos.tenant_id', true), '')::uuid end) WITH CHECK ("assortment"."assortment_decision_set_fences"."tenant_id" = case when session_user = 'assortment_runtime' then (select trust.current_tenant_id()) else nullif(current_setting('ontos.tenant_id', true), '')::uuid end);--> statement-breakpoint
ALTER POLICY "assortment_rule_revisions_c14_fixture_insert" ON "assortment"."assortment_rule_revisions" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_rule_revisions"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and true);--> statement-breakpoint
ALTER POLICY "assortment_stable_rules_c14_fixture_insert" ON "assortment"."assortment_stable_rules" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_stable_rules"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and true);