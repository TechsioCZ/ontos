ALTER TABLE "catalog"."package_content_revisions" ADD COLUMN "defined_by" text;--> statement-breakpoint
ALTER TABLE "catalog"."package_content_revisions" ADD COLUMN "identical_item_count" integer;--> statement-breakpoint
ALTER TABLE "catalog"."set_composition_revisions" ADD COLUMN "defined_by" text;--> statement-breakpoint
ALTER TABLE "catalog"."package_content_revisions" ADD CONSTRAINT "catalog_package_content_revisions_origin_ck" CHECK ("defined_by" in ('MANUFACTURER', 'MERCHANT'));--> statement-breakpoint
ALTER TABLE "catalog"."package_content_revisions" ADD CONSTRAINT "catalog_package_content_revisions_count_ck" CHECK ("identical_item_count" is null or ("defined_by" is not null and "defined_by" = 'MERCHANT' and "identical_item_count" >= 2));--> statement-breakpoint
ALTER TABLE "catalog"."set_composition_revisions" ADD CONSTRAINT "catalog_set_composition_revisions_origin_ck" CHECK ("defined_by" in ('MANUFACTURER', 'MERCHANT'));