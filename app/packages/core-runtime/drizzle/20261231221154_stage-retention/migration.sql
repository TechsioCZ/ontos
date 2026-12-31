ALTER TABLE "core"."media_assets" ADD COLUMN "image_stage_writer_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."media_assets" ADD COLUMN "image_stage_invocation_id" uuid;--> statement-breakpoint
ALTER TABLE "core"."media_assets" ADD COLUMN "image_stage_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "core"."media_assets" ADD CONSTRAINT "core_media_assets_image_writer_ck" CHECK (("image_stage_writer_id" is null and "image_stage_invocation_id" is null and "image_stage_verified_at" is null) or
          ("image_stage_writer_id" is not null and "image_stage_invocation_id" is not null and
           "image_stage_provider" is not null and "image_stage_provider" = "storage_provider" and
           "image_stage_owner" <> 'migration' and not "image_stage_repeated" and
           "sealed_at" is null and "processing_status" = 'uploaded' and "ingested_by_principal_id" is null));