CREATE TABLE "storefront_registry"."storefront_address_revisions" (
	"address_revision_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"host" text NOT NULL,
	"path" text NOT NULL,
	"language" text NOT NULL,
	"target" jsonb NOT NULL,
	"disposition" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_address_path_revision_uk" UNIQUE("host","path","revision"),
	CONSTRAINT "storefront_address_revision_ck" CHECK ("revision" > 0),
	CONSTRAINT "storefront_address_disposition_ck" CHECK ("disposition" in ('CANONICAL','PERMANENT','TEMPORARY','RESERVED','GONE'))
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_address_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "storefront_address_scope_idx" ON "storefront_registry"."storefront_address_revisions" ("tenant_id","storefront_application_id","revision");--> statement-breakpoint
CREATE INDEX "storefront_address_invocation_idx" ON "storefront_registry"."storefront_address_revisions" ("tenant_id","action_invocation_id");--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_address_revisions" ADD CONSTRAINT "storefront_address_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "storefront_address_tenant_select" ON "storefront_registry"."storefront_address_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_address_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_address_tenant_insert" ON "storefront_registry"."storefront_address_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_address_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_address_tenant_update" ON "storefront_registry"."storefront_address_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_address_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_address_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_address_tenant_delete" ON "storefront_registry"."storefront_address_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_address_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);