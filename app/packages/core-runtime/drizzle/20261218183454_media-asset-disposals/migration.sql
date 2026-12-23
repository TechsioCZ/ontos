CREATE TABLE "core"."media_asset_disposals" (
	"tenant_id" uuid,
	"media_asset_id" uuid,
	"decision_ref" text NOT NULL,
	"decision_revision" integer NOT NULL,
	"blocker_assessed_by_ref" text NOT NULL,
	"requested_by_principal_id" uuid NOT NULL,
	"request_action_invocation_id" uuid NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"executed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "core_media_asset_disposals_pk" PRIMARY KEY("tenant_id","media_asset_id"),
	CONSTRAINT "core_media_asset_disposals_decision_revision_ck" CHECK ("decision_revision" >= 1),
	CONSTRAINT "core_media_asset_disposals_status_ck" CHECK ("status" in ('requested', 'succeeded', 'partial', 'blocked', 'technical_failed', 'indeterminate'))
);
--> statement-breakpoint
ALTER TABLE "core"."media_assets" ADD COLUMN "content_disposal_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."media_asset_disposals" ADD CONSTRAINT "media_asset_disposals_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_asset_disposals" ADD CONSTRAINT "core_media_asset_disposals_tenant_asset_fk" FOREIGN KEY ("tenant_id","media_asset_id") REFERENCES "core"."media_assets"("tenant_id","media_asset_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_asset_disposals" ADD CONSTRAINT "core_media_asset_disposals_tenant_principal_fk" FOREIGN KEY ("tenant_id","requested_by_principal_id") REFERENCES "core"."principals"("tenant_id","principal_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_asset_disposals" ADD CONSTRAINT "core_media_asset_disposals_tenant_invocation_fk" FOREIGN KEY ("tenant_id","request_action_invocation_id") REFERENCES "core"."action_invocations"("tenant_id","action_invocation_id") ON DELETE RESTRICT;