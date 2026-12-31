CREATE TABLE "core"."media_proposal_images" (
	"tenant_id" uuid,
	"media_asset_id" uuid NOT NULL,
	"proposal_invocation_id" uuid,
	"binding_hash" text NOT NULL,
	"writer_id" uuid NOT NULL,
	"proposal_id" uuid,
	"execution_invocation_id" uuid,
	"reader_id" uuid,
	"released_at" timestamp with time zone,
	CONSTRAINT "core_media_proposal_images_pk" PRIMARY KEY("tenant_id","proposal_invocation_id"),
	CONSTRAINT "core_media_proposal_images_identity_ck" CHECK ("binding_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "core_media_proposal_images_lifecycle_ck" CHECK (("execution_invocation_id" is null) = ("reader_id" is null) and
      ("reader_id" is null or ("proposal_id" is not null and "released_at" is null)) and
      ("released_at" is null or "proposal_id" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "core_media_proposal_images_proposal_uk" ON "core"."media_proposal_images" ("tenant_id","proposal_id");--> statement-breakpoint
CREATE INDEX "core_media_proposal_images_active_idx" ON "core"."media_proposal_images" ("tenant_id","media_asset_id") WHERE "released_at" is null;--> statement-breakpoint
ALTER TABLE "core"."media_proposal_images" ADD CONSTRAINT "media_proposal_images_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_proposal_images" ADD CONSTRAINT "core_media_proposal_images_asset_fk" FOREIGN KEY ("tenant_id","media_asset_id") REFERENCES "core"."media_assets"("tenant_id","media_asset_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_proposal_images" ADD CONSTRAINT "core_media_proposal_images_invocation_fk" FOREIGN KEY ("tenant_id","proposal_invocation_id") REFERENCES "core"."action_invocations"("tenant_id","action_invocation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "core"."media_proposal_images" ADD CONSTRAINT "core_media_proposal_images_frozen_fk" FOREIGN KEY ("tenant_id","proposal_id") REFERENCES "core"."access_frozen_commands"("tenant_id","proposal_id") ON DELETE RESTRICT;