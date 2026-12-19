CREATE TABLE "storefront_registry"."storefront_dispatch_times" (
	"storefront_dispatch_time_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"variant_id" uuid,
	"dispatch_days" integer NOT NULL,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "storefront_registry_dispatch_times_subject_uk" UNIQUE NULLS NOT DISTINCT("tenant_id","storefront_application_id","variant_id"),
	CONSTRAINT "storefront_registry_dispatch_times_days_ck" CHECK ("dispatch_days" between 0 and 365)
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_dispatch_times" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_dispatch_times" ADD CONSTRAINT "storefront_registry_dispatch_times_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "storefront_registry_dispatch_times_tenant_select" ON "storefront_registry"."storefront_dispatch_times" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_dispatch_times"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_dispatch_times_tenant_insert" ON "storefront_registry"."storefront_dispatch_times" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_dispatch_times"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_dispatch_times_tenant_update" ON "storefront_registry"."storefront_dispatch_times" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_dispatch_times"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_dispatch_times"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_dispatch_times_tenant_delete" ON "storefront_registry"."storefront_dispatch_times" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_dispatch_times"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);