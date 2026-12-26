CREATE TABLE "catalog"."listing_group_categories" (
	"tenant_id" uuid,
	"group_id" text,
	"category_id" uuid,
	"position" integer NOT NULL,
	CONSTRAINT "catalog_listing_categories_pk" PRIMARY KEY("tenant_id","group_id","category_id"),
	CONSTRAINT "catalog_listing_categories_position_uk" UNIQUE("tenant_id","group_id","position"),
	CONSTRAINT "catalog_listing_categories_position_ck" CHECK ("position" between 0 and 23)
);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_categories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."listing_group_images" (
	"tenant_id" uuid,
	"group_id" text,
	"member_id" text,
	"assignment_id" uuid,
	"position" integer NOT NULL,
	CONSTRAINT "catalog_listing_images_pk" PRIMARY KEY("tenant_id","group_id","member_id","assignment_id"),
	CONSTRAINT "catalog_listing_images_position_uk" UNIQUE("tenant_id","group_id","member_id","position"),
	CONSTRAINT "catalog_listing_images_position_ck" CHECK ("position" between 0 and 11)
);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."listing_group_members" (
	"tenant_id" uuid,
	"group_id" text,
	"member_id" text,
	"product_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "catalog_listing_members_pk" PRIMARY KEY("tenant_id","group_id","member_id"),
	CONSTRAINT "catalog_listing_members_position_uk" UNIQUE("tenant_id","group_id","position"),
	CONSTRAINT "catalog_listing_members_variant_uk" UNIQUE("tenant_id","variant_id"),
	CONSTRAINT "catalog_listing_members_position_ck" CHECK ("position" between 0 and 399)
);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."listing_group_texts" (
	"tenant_id" uuid,
	"group_id" text,
	"locale" text,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	CONSTRAINT "catalog_listing_texts_pk" PRIMARY KEY("tenant_id","group_id","locale"),
	CONSTRAINT "catalog_listing_texts_slug_uk" UNIQUE("tenant_id","locale","slug"),
	CONSTRAINT "catalog_listing_texts_name_ck" CHECK ("name" = btrim("name") and length("name") between 1 and 240),
	CONSTRAINT "catalog_listing_texts_locale_ck" CHECK (length("locale") between 2 and 64),
	CONSTRAINT "catalog_listing_texts_slug_ck" CHECK (length("slug") <= 240 and "slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_texts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."listing_groups" (
	"tenant_id" uuid,
	"group_id" text,
	"revision" integer NOT NULL,
	"retired" boolean DEFAULT false NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	CONSTRAINT "catalog_listing_groups_pk" PRIMARY KEY("tenant_id","group_id"),
	CONSTRAINT "catalog_listing_groups_revision_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_listing_groups_id_ck" CHECK ("group_id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$')
);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "catalog_listing_categories_page_idx" ON "catalog"."listing_group_categories" ("tenant_id","category_id","group_id");--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_categories" ADD CONSTRAINT "catalog_listing_categories_group_fk" FOREIGN KEY ("tenant_id","group_id") REFERENCES "catalog"."listing_groups"("tenant_id","group_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_categories" ADD CONSTRAINT "catalog_listing_categories_category_fk" FOREIGN KEY ("tenant_id","category_id") REFERENCES "catalog"."product_categories"("tenant_id","category_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_images" ADD CONSTRAINT "catalog_listing_images_member_fk" FOREIGN KEY ("tenant_id","group_id","member_id") REFERENCES "catalog"."listing_group_members"("tenant_id","group_id","member_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_images" ADD CONSTRAINT "catalog_listing_images_assignment_fk" FOREIGN KEY ("tenant_id","assignment_id") REFERENCES "catalog"."catalog_media_assignments"("tenant_id","assignment_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_members" ADD CONSTRAINT "catalog_listing_members_group_fk" FOREIGN KEY ("tenant_id","group_id") REFERENCES "catalog"."listing_groups"("tenant_id","group_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_members" ADD CONSTRAINT "catalog_listing_members_selection_fk" FOREIGN KEY ("tenant_id","product_id","variant_id") REFERENCES "catalog"."product_variants"("tenant_id","product_id","variant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_texts" ADD CONSTRAINT "catalog_listing_texts_group_fk" FOREIGN KEY ("tenant_id","group_id") REFERENCES "catalog"."listing_groups"("tenant_id","group_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "catalog_listing_group_categories_tenant_select" ON "catalog"."listing_group_categories" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."listing_group_categories"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_categories_tenant_insert" ON "catalog"."listing_group_categories" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."listing_group_categories"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_categories_tenant_update" ON "catalog"."listing_group_categories" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."listing_group_categories"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."listing_group_categories"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_categories_tenant_delete" ON "catalog"."listing_group_categories" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."listing_group_categories"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_images_tenant_select" ON "catalog"."listing_group_images" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."listing_group_images"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_images_tenant_insert" ON "catalog"."listing_group_images" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."listing_group_images"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_images_tenant_update" ON "catalog"."listing_group_images" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."listing_group_images"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."listing_group_images"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_images_tenant_delete" ON "catalog"."listing_group_images" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."listing_group_images"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_members_tenant_select" ON "catalog"."listing_group_members" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."listing_group_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_members_tenant_insert" ON "catalog"."listing_group_members" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."listing_group_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_members_tenant_update" ON "catalog"."listing_group_members" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."listing_group_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."listing_group_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_members_tenant_delete" ON "catalog"."listing_group_members" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."listing_group_members"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_texts_tenant_select" ON "catalog"."listing_group_texts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."listing_group_texts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_texts_tenant_insert" ON "catalog"."listing_group_texts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."listing_group_texts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_texts_tenant_update" ON "catalog"."listing_group_texts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."listing_group_texts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."listing_group_texts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_group_texts_tenant_delete" ON "catalog"."listing_group_texts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."listing_group_texts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_groups_tenant_select" ON "catalog"."listing_groups" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."listing_groups"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_groups_tenant_insert" ON "catalog"."listing_groups" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."listing_groups"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_groups_tenant_update" ON "catalog"."listing_groups" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."listing_groups"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."listing_groups"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_listing_groups_tenant_delete" ON "catalog"."listing_groups" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."listing_groups"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "catalog"."listing_groups" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."listing_groups" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."listing_groups" TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_categories" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."listing_group_categories" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "catalog"."listing_group_categories" TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_images" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."listing_group_images" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "catalog"."listing_group_images" TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_members" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."listing_group_members" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "catalog"."listing_group_members" TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE "catalog"."listing_group_texts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."listing_group_texts" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "catalog"."listing_group_texts" TO ontos_runtime;
