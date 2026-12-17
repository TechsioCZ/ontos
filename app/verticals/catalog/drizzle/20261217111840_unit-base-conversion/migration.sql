ALTER TABLE "catalog"."configuration_unit_revisions" ADD COLUMN "base_unit_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog"."configuration_unit_revisions" ADD COLUMN "base_unit_revision" integer;--> statement-breakpoint
ALTER TABLE "catalog"."configuration_unit_revisions" ADD COLUMN "base_numerator" text;--> statement-breakpoint
ALTER TABLE "catalog"."configuration_unit_revisions" ADD COLUMN "base_denominator" text;--> statement-breakpoint
ALTER TABLE "catalog"."configuration_unit_revisions" ADD CONSTRAINT "catalog_configuration_unit_revisions_base_fk" FOREIGN KEY ("tenant_id","base_unit_id","base_unit_revision") REFERENCES "catalog"."configuration_unit_revisions"("tenant_id","unit_id","revision") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."configuration_unit_revisions" ADD CONSTRAINT "catalog_configuration_unit_revisions_base_ck" CHECK (("base_unit_id" is null and "base_unit_revision" is null and "base_numerator" is null
        and "base_denominator" is null) or ("base_unit_id" is not null and "base_unit_id" <> "unit_id"
        and "base_unit_revision" > 0
        and "base_numerator" ~ '^(0|[1-9][0-9]{0,63})([.][0-9]{1,64})?$' and "base_numerator" !~ '^0([.]0+)?$'
        and "base_denominator" ~ '^(0|[1-9][0-9]{0,63})([.][0-9]{1,64})?$' and "base_denominator" !~ '^0([.]0+)?$'));