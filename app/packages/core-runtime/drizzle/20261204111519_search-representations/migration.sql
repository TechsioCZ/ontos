CREATE TABLE "core"."search_representation_sources" (
	"admission" text NOT NULL,
	"fence" bigint NOT NULL,
	"snapshot" text NOT NULL,
	"source_key" text,
	"tenant_id" uuid,
	CONSTRAINT "core_search_representation_sources_pk" PRIMARY KEY("tenant_id","source_key"),
	CONSTRAINT "core_search_representation_sources_key_ck" CHECK ("source_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "core_search_representation_sources_fence_ck" CHECK ("fence" >= 0),
	CONSTRAINT "core_search_representation_sources_admission_ck" CHECK ("admission" in ('current', 'unavailable', 'invalidated', 'restricted'))
);
--> statement-breakpoint
ALTER TABLE "core"."search_representation_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "core"."search_representations" (
	"identity_key" text,
	"snapshot" text NOT NULL,
	"source_key" text NOT NULL,
	"status" text NOT NULL,
	"tenant_id" uuid,
	CONSTRAINT "core_search_representations_pk" PRIMARY KEY("tenant_id","identity_key"),
	CONSTRAINT "core_search_representations_identity_ck" CHECK ("identity_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "core_search_representations_status_ck" CHECK ("status" in ('pending', 'processing', 'ready', 'unsupported', 'failed', 'invalidated'))
);
--> statement-breakpoint
ALTER TABLE "core"."search_representations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "core_search_representations_source_idx" ON "core"."search_representations" ("tenant_id","source_key");--> statement-breakpoint
ALTER TABLE "core"."search_representation_sources" ADD CONSTRAINT "search_representation_sources_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."search_representations" ADD CONSTRAINT "core_search_representations_source_fk" FOREIGN KEY ("tenant_id","source_key") REFERENCES "core"."search_representation_sources"("tenant_id","source_key") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "core_search_representation_sources_tenant_select" ON "core"."search_representation_sources" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_representation_sources"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_representation_sources_tenant_insert" ON "core"."search_representation_sources" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_representation_sources"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_representation_sources_tenant_update" ON "core"."search_representation_sources" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_representation_sources"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_representation_sources"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_representations_tenant_select" ON "core"."search_representations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_representations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_representations_tenant_insert" ON "core"."search_representations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."search_representations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "core_search_representations_tenant_update" ON "core"."search_representations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."search_representations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."search_representations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "core"."search_representation_sources" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_representations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "core"."search_representation_sources", "core"."search_representations" FROM PUBLIC, ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "core"."search_representation_sources", "core"."search_representations" TO ontos_runtime;--> statement-breakpoint
GRANT UPDATE (admission, fence, snapshot) ON TABLE "core"."search_representation_sources" TO ontos_runtime;--> statement-breakpoint
GRANT UPDATE (status, snapshot) ON TABLE "core"."search_representations" TO ontos_runtime;
