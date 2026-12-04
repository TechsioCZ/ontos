CREATE TABLE "commerce_search"."discovery_slices" (
	"channel" text NOT NULL,
	"language_tag" text NOT NULL,
	"market_id" text NOT NULL,
	"planned_from" jsonb NOT NULL,
	"retired_at" timestamp with time zone,
	"selling_legal_entity_id" uuid NOT NULL,
	"serving_lane_id" uuid,
	"slice_id" uuid,
	"state" text NOT NULL,
	"storefront_app_id" text NOT NULL,
	"subject_class" text NOT NULL,
	"tenant_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version_counter" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "commerce_search_discovery_slices_pk" PRIMARY KEY("tenant_id","slice_id"),
	CONSTRAINT "commerce_search_discovery_slices_natural_uk" UNIQUE("tenant_id","storefront_app_id","market_id","channel","selling_legal_entity_id","language_tag","subject_class"),
	CONSTRAINT "commerce_search_discovery_slices_channel_ck" CHECK ("channel" in ('B2C')),
	CONSTRAINT "commerce_search_discovery_slices_subject_ck" CHECK ("subject_class" in ('GUEST')),
	CONSTRAINT "commerce_search_discovery_slices_state_ck" CHECK ("state" in ('PLANNED', 'BUILDING', 'ACTIVE', 'RETIRED')),
	CONSTRAINT "commerce_search_discovery_slices_version_ck" CHECK ("version_counter" >= 0),
	CONSTRAINT "commerce_search_discovery_slices_active_lane_ck" CHECK (not ("state" in ('ACTIVE')) or "serving_lane_id" is not null),
	CONSTRAINT "commerce_search_discovery_slices_retired_lane_ck" CHECK ("state" <> 'RETIRED' or "serving_lane_id" is null),
	CONSTRAINT "commerce_search_discovery_slices_retired_at_ck" CHECK (("state" in ('RETIRED')) = ("retired_at" is not null)),
	CONSTRAINT "commerce_search_discovery_slices_storefront_ck" CHECK ("storefront_app_id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length("storefront_app_id") <= 100),
	CONSTRAINT "commerce_search_discovery_slices_language_ck" CHECK (length("language_tag") between 2 and 35 and "language_tag" = btrim("language_tag", U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff')),
	CONSTRAINT "commerce_search_discovery_slices_market_ck" CHECK (length("market_id") + regexp_count("market_id", U&'[\+010000-\+10ffff]') between 1 and 300 and "market_id" = btrim("market_id", U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff'))
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."projection_runners" (
	"heartbeat_at" timestamp with time zone NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"lease_owner" text NOT NULL,
	"next_reconcile_at" timestamp with time zone,
	"requested" jsonb DEFAULT '[]' NOT NULL,
	"selling_legal_entity_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "commerce_search_projection_runners_pk" PRIMARY KEY("tenant_id","selling_legal_entity_id")
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."projection_runners" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."slice_lanes" (
	"analyzer_identity" text,
	"attribute_role_bindings" jsonb NOT NULL,
	"catalog_basis" jsonb,
	"classification_basis" text,
	"coverage_digest" text,
	"coverage_set_id" uuid,
	"lane_id" uuid,
	"policy_epoch" text,
	"profile_fingerprint" text NOT NULL,
	"seal_revision" bigint DEFAULT 0 NOT NULL,
	"slice_basis_key" text,
	"slice_id" uuid NOT NULL,
	"state" text NOT NULL,
	"tenant_id" uuid,
	"valid_from" timestamp with time zone,
	"valid_until" timestamp with time zone,
	CONSTRAINT "commerce_search_slice_lanes_pk" PRIMARY KEY("tenant_id","lane_id"),
	CONSTRAINT "commerce_search_slice_lanes_slice_lane_uk" UNIQUE("tenant_id","slice_id","lane_id"),
	CONSTRAINT "commerce_search_slice_lanes_state_ck" CHECK ("state" in ('REQUESTED', 'VERIFIED', 'SERVING', 'RETIRED')),
	CONSTRAINT "commerce_search_slice_lanes_revision_ck" CHECK ("seal_revision" >= 0),
	CONSTRAINT "commerce_search_slice_lanes_serving_stamps_ck" CHECK (not ("state" in ('VERIFIED', 'SERVING')) or (
        "analyzer_identity" is not null and "catalog_basis" is not null
        and "classification_basis" is not null and "coverage_digest" is not null
        and "coverage_set_id" is not null and "policy_epoch" is not null
        and "slice_basis_key" is not null and "valid_from" is not null
        and "valid_until" is not null and "valid_from" < "valid_until"
      )),
	CONSTRAINT "commerce_search_slice_lanes_attribute_role_bindings_ck" CHECK (case when jsonb_typeof("attribute_role_bindings") = 'object' then
        jsonb_array_length(jsonb_path_query_array("attribute_role_bindings", '$.keyvalue()')) <= 32
        and not jsonb_path_exists("attribute_role_bindings", '$.keyvalue() ? (!(@.key like_regex "^a[.][0-9a-f]{12}$") || @.value.type() != "string" || !(@.value like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))')
        else false end)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."slice_run_pages" (
	"cursor_after" jsonb,
	"document_count" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"page_index" integer,
	"run_id" uuid,
	"tenant_id" uuid,
	CONSTRAINT "commerce_search_slice_run_pages_pk" PRIMARY KEY("tenant_id","run_id","page_index"),
	CONSTRAINT "commerce_search_slice_run_pages_counts_ck" CHECK ("page_index" >= 0 and "document_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_run_pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "commerce_search"."slice_runs" (
	"documents_staged" integer DEFAULT 0 NOT NULL,
	"generation_key" uuid NOT NULL,
	"lane_id" uuid NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"lease_owner" text NOT NULL,
	"owner_cursor" jsonb,
	"pages_staged" integer DEFAULT 0 NOT NULL,
	"rebuild_version" bigint NOT NULL,
	"run_id" uuid,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"tenant_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commerce_search_slice_runs_pk" PRIMARY KEY("tenant_id","run_id"),
	CONSTRAINT "commerce_search_slice_runs_status_ck" CHECK ("status" in ('RUNNING', 'ACTIVATED', 'ABANDONED')),
	CONSTRAINT "commerce_search_slice_runs_progress_ck" CHECK ("rebuild_version" >= 0 and "pages_staged" >= 0 and "documents_staged" >= 0)
);
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_search_slice_lanes_non_retired_uk" ON "commerce_search"."slice_lanes" ("tenant_id","slice_id","profile_fingerprint","attribute_role_bindings") WHERE "state" <> 'RETIRED';--> statement-breakpoint
CREATE UNIQUE INDEX "commerce_search_slice_runs_running_uk" ON "commerce_search"."slice_runs" ("tenant_id","lane_id") WHERE "status" = 'RUNNING';--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" ADD CONSTRAINT "commerce_search_discovery_slices_serving_fk" FOREIGN KEY ("tenant_id","slice_id","serving_lane_id") REFERENCES "commerce_search"."slice_lanes"("tenant_id","slice_id","lane_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD CONSTRAINT "commerce_search_slice_lanes_slice_fk" FOREIGN KEY ("tenant_id","slice_id") REFERENCES "commerce_search"."discovery_slices"("tenant_id","slice_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_run_pages" ADD CONSTRAINT "commerce_search_slice_run_pages_run_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "commerce_search"."slice_runs"("tenant_id","run_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD CONSTRAINT "commerce_search_slice_runs_lane_fk" FOREIGN KEY ("tenant_id","lane_id") REFERENCES "commerce_search"."slice_lanes"("tenant_id","lane_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "commerce_search_discovery_slices_seller_select" ON "commerce_search"."discovery_slices" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."discovery_slices"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_search"."discovery_slices"."selling_legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_projection_runners_seller_select" ON "commerce_search"."projection_runners" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."projection_runners"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_search"."projection_runners"."selling_legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "commerce_search_slice_lanes_seller_select" ON "commerce_search"."slice_lanes" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."slice_lanes"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from "commerce_search"."discovery_slices" where "commerce_search"."discovery_slices"."tenant_id" = "commerce_search"."slice_lanes"."tenant_id" and "commerce_search"."discovery_slices"."slice_id" = "commerce_search"."slice_lanes"."slice_id"));--> statement-breakpoint
CREATE POLICY "commerce_search_slice_run_pages_seller_select" ON "commerce_search"."slice_run_pages" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."slice_run_pages"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from "commerce_search"."slice_runs" where "commerce_search"."slice_runs"."tenant_id" = "commerce_search"."slice_run_pages"."tenant_id" and "commerce_search"."slice_runs"."run_id" = "commerce_search"."slice_run_pages"."run_id"));--> statement-breakpoint
CREATE POLICY "commerce_search_slice_runs_seller_select" ON "commerce_search"."slice_runs" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_search"."slice_runs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and exists (select 1 from "commerce_search"."slice_lanes" where "commerce_search"."slice_lanes"."tenant_id" = "commerce_search"."slice_runs"."tenant_id" and "commerce_search"."slice_lanes"."lane_id" = "commerce_search"."slice_runs"."lane_id"));
--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_slices" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."projection_runners" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_run_pages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."discovery_slices" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."projection_runners" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."slice_lanes" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."slice_run_pages" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_search"."slice_runs" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."discovery_slices" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."projection_runners" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."slice_lanes" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."slice_run_pages" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "commerce_search"."slice_runs" TO ontos_runtime;
