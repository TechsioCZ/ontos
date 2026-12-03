CREATE TABLE "assortment"."assortment_guest_browse_contexts" (
	"guest_browse_context_id" text,
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"channel_resource_id" text NOT NULL,
	"market_association_revision" integer NOT NULL,
	"market_definition_revision_resource_id" text NOT NULL,
	"market_owner_revision" text NOT NULL,
	"market_resource_id" text NOT NULL,
	"storefront_app_id" text NOT NULL,
	"storefront_owner_revision" text NOT NULL,
	"storefront_resource_id" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assortment_guest_browse_contexts_pk" PRIMARY KEY("tenant_id","legal_entity_id","guest_browse_context_id"),
	CONSTRAINT "assortment_guest_browse_contexts_id_ck" CHECK ("guest_browse_context_id" ~ '^v1-[0-9a-f]{64}$'),
	CONSTRAINT "assortment_guest_browse_contexts_channel_ck" CHECK ("channel_resource_id" = 'B2C'),
	CONSTRAINT "assortment_guest_browse_contexts_association_ck" CHECK ("market_association_revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "assortment"."assortment_guest_browse_contexts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "assortment_guest_browse_contexts_scope_select" ON "assortment"."assortment_guest_browse_contexts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("assortment"."assortment_guest_browse_contexts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_guest_browse_contexts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_guest_browse_contexts_scope_insert" ON "assortment"."assortment_guest_browse_contexts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("assortment"."assortment_guest_browse_contexts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_guest_browse_contexts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_guest_browse_contexts_scope_update" ON "assortment"."assortment_guest_browse_contexts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("assortment"."assortment_guest_browse_contexts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_guest_browse_contexts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("assortment"."assortment_guest_browse_contexts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_guest_browse_contexts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_guest_browse_contexts_scope_delete" ON "assortment"."assortment_guest_browse_contexts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("assortment"."assortment_guest_browse_contexts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_guest_browse_contexts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);