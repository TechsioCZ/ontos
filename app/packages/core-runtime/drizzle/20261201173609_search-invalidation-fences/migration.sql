CREATE TABLE "core"."search_projection_invalidations" (
	"tenant_id" uuid,
	"source_module_key" text,
	"source_resource_type" text,
	"writer_module_key" text,
	"projection_key" text,
	"slice_key" text,
	"change_key" text,
	"revision" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "core_search_projection_invalidations_pk" PRIMARY KEY("tenant_id","source_module_key","source_resource_type","writer_module_key","projection_key","slice_key","change_key"),
	CONSTRAINT "core_search_projection_invalidations_revision_ck" CHECK ("revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "core"."search_projection_invalidations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_projection_invalidations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" ADD COLUMN "coverage_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" ADD COLUMN "latest_projection_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" ADD COLUMN "invalidation_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" ADD COLUMN "covered_invalidation_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."search_projection_invalidations" ADD CONSTRAINT "search_projection_invalidations_c4eF1fomym8C_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."search_projection_rebuilds" DROP CONSTRAINT "core_search_projection_rebuilds_version_ck", ADD CONSTRAINT "core_search_projection_rebuilds_version_ck" CHECK ("rebuild_version" >= 0 and "active_revision" >= 0 and "invalidation_revision" >= "covered_invalidation_revision" and "covered_invalidation_revision" >= 0);--> statement-breakpoint
CREATE POLICY "core_search_projection_invalidations_tenant_select" ON "core"."search_projection_invalidations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_projection_invalidations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_invalidations"."writer_module_key" <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_projection_invalidations_tenant_insert" ON "core"."search_projection_invalidations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_projection_invalidations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_invalidations"."writer_module_key" <> 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_invalidations_party_registry_worker_select" ON "core"."search_projection_invalidations" AS PERMISSIVE FOR SELECT TO "party_registry_worker" USING ("core"."search_projection_invalidations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_invalidations"."writer_module_key" = 'party.registry' and "core"."search_projection_invalidations"."source_module_key" = 'party.registry');--> statement-breakpoint
CREATE POLICY "core_search_invalidations_party_registry_worker_insert" ON "core"."search_projection_invalidations" AS PERMISSIVE FOR INSERT TO "party_registry_worker" WITH CHECK ("core"."search_projection_invalidations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_invalidations"."writer_module_key" = 'party.registry' and "core"."search_projection_invalidations"."source_module_key" = 'party.registry');--> statement-breakpoint
ALTER POLICY "core_search_projection_generations_party_registry_worker_select" ON "core"."search_projection_generations" TO "party_registry_worker" USING ("core"."search_projection_generations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_generations"."source_module_key" = 'party.registry');--> statement-breakpoint
ALTER POLICY "core_search_projection_generations_party_registry_worker_insert" ON "core"."search_projection_generations" TO "party_registry_worker" WITH CHECK ("core"."search_projection_generations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_generations"."source_module_key" = 'party.registry');--> statement-breakpoint
ALTER POLICY "core_search_projection_generations_party_registry_worker_update" ON "core"."search_projection_generations" TO "party_registry_worker" USING ("core"."search_projection_generations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_generations"."source_module_key" = 'party.registry') WITH CHECK ("core"."search_projection_generations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "core"."search_projection_generations"."source_module_key" = 'party.registry');
