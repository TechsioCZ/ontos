CREATE TABLE "storefront_registry"."storefront_client_binding_revisions" (
	"storefront_client_binding_revision_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"storefront_client_binding_id" uuid NOT NULL,
	"revision_number" integer NOT NULL,
	"lifecycle" text NOT NULL,
	"selling_legal_entity_ids" jsonb NOT NULL,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_registry_client_binding_revisions_number_uk" UNIQUE("tenant_id","storefront_client_binding_id","revision_number"),
	CONSTRAINT "storefront_registry_client_binding_revisions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "storefront_registry_client_binding_revisions_number_ck" CHECK ("revision_number" > 0),
	CONSTRAINT "storefront_registry_client_binding_revisions_lifecycle_ck" CHECK ("lifecycle" in ('ACTIVE', 'REVOKED')),
	CONSTRAINT "storefront_registry_client_binding_revisions_entities_ck" CHECK (jsonb_typeof("selling_legal_entity_ids") = 'array' and jsonb_array_length("selling_legal_entity_ids") > 0),
	CONSTRAINT "storefront_registry_client_binding_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_binding_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "storefront_registry"."storefront_client_bindings" (
	"storefront_client_binding_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"principal_id" uuid NOT NULL,
	"storefront_application_id" uuid NOT NULL,
	"lifecycle" text NOT NULL,
	"current_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storefront_registry_client_bindings_scope_id_uk" UNIQUE("tenant_id","storefront_client_binding_id"),
	CONSTRAINT "storefront_registry_client_bindings_principal_uk" UNIQUE("tenant_id","principal_id"),
	CONSTRAINT "storefront_registry_client_bindings_revision_ck" CHECK ("current_revision" > 0),
	CONSTRAINT "storefront_registry_client_bindings_lifecycle_ck" CHECK ("lifecycle" in ('ACTIVE', 'REVOKED'))
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "storefront_registry_client_bindings_active_application_uk" ON "storefront_registry"."storefront_client_bindings" ("tenant_id","storefront_application_id") WHERE "lifecycle" = 'ACTIVE';--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_binding_revisions" ADD CONSTRAINT "storefront_registry_client_binding_revisions_binding_fk" FOREIGN KEY ("tenant_id","storefront_client_binding_id") REFERENCES "storefront_registry"."storefront_client_bindings"("tenant_id","storefront_client_binding_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_bindings" ADD CONSTRAINT "storefront_registry_client_bindings_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "storefront_registry_client_binding_revisions_tenant_select" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_binding_revisions_tenant_insert" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_binding_revisions_tenant_update" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_binding_revisions_tenant_delete" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_bindings_tenant_select" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_bindings_tenant_insert" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_bindings_tenant_update" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_registry_client_bindings_tenant_delete" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);