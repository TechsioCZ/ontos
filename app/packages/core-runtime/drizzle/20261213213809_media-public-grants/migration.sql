CREATE TABLE "core"."media_public_grants" (
	"public_id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"media_asset_id" uuid NOT NULL,
	"granted_by_principal_id" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by_principal_id" uuid,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "core_media_public_grants_current_uk" ON "core"."media_public_grants" ("tenant_id","media_asset_id") WHERE "revoked_at" is null;--> statement-breakpoint
ALTER TABLE "core"."media_public_grants" ADD CONSTRAINT "media_public_grants_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_public_grants" ADD CONSTRAINT "core_media_public_grants_tenant_asset_fk" FOREIGN KEY ("tenant_id","media_asset_id") REFERENCES "core"."media_assets"("tenant_id","media_asset_id") ON DELETE RESTRICT;