ALTER TABLE "core"."media_asset_renditions" ADD COLUMN "storage_provider" text;--> statement-breakpoint
ALTER TABLE "core"."media_asset_renditions" ADD COLUMN "storage_key" text;--> statement-breakpoint
ALTER TABLE "core"."media_asset_renditions" ALTER COLUMN "bytes" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "core"."media_asset_renditions" ADD CONSTRAINT "core_media_asset_renditions_storage_ck" CHECK (("bytes" is not null and "storage_provider" is null and "storage_key" is null)
        or ("bytes" is null and "storage_provider" is not null and "storage_provider" ~ '[^[:space:]]'
          and "storage_key" is not null and "storage_key" ~ '[^[:space:]]'));