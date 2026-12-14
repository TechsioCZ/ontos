CREATE TABLE "catalog"."sellable_staff_entry_revisions" (
	"tenant_id" uuid,
	"resource_kind" text,
	"resource_id" uuid,
	"revision" bigint NOT NULL,
	CONSTRAINT "catalog_sellable_staff_entry_revisions_pk" PRIMARY KEY("tenant_id","resource_kind","resource_id"),
	CONSTRAINT "catalog_sellable_staff_entry_revisions_kind_ck" CHECK ("resource_kind" in ('VARIANT', 'PACKAGE_DEFINITION')),
	CONSTRAINT "catalog_sellable_staff_entry_revisions_revision_ck" CHECK ("revision" > 1)
);
--> statement-breakpoint
ALTER TABLE "catalog"."sellable_staff_entry_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "catalog_sellable_staff_entry_revisions_tenant_select" ON "catalog"."sellable_staff_entry_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."sellable_staff_entry_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_sellable_staff_entry_revisions_tenant_insert" ON "catalog"."sellable_staff_entry_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."sellable_staff_entry_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_sellable_staff_entry_revisions_tenant_update" ON "catalog"."sellable_staff_entry_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."sellable_staff_entry_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."sellable_staff_entry_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_sellable_staff_entry_revisions_tenant_delete" ON "catalog"."sellable_staff_entry_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."sellable_staff_entry_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "catalog"."sellable_staff_entry_revisions" FORCE ROW LEVEL SECURITY;
