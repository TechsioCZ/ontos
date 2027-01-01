-- Homepage product sections of each company (#2466): the sections, the shops they are shown in and their manual items.
-- Every company gets the default „Nejprodávanější“ exactly once: companies that exist now below, a new one with its
-- catalog head. Nothing else creates it, so a section the operator deleted or changed stays so. It starts inactive: the
-- homepage changes only when a manager activates a section.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "demo_merchandise"."homepage_section_domains" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"domain" text,
	"section_id" uuid,
	CONSTRAINT "homepage_section_domains_pkey" PRIMARY KEY("tenant_id","legal_entity_id","section_id","domain")
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_domains" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "demo_merchandise"."homepage_section_items" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"position" integer,
	"product_id" text NOT NULL,
	"section_id" uuid,
	"variant_id" text NOT NULL,
	CONSTRAINT "homepage_section_items_pkey" PRIMARY KEY("tenant_id","legal_entity_id","section_id","position"),
	CONSTRAINT "demo_merchandise_homepage_item_position" CHECK ("position" >= 1)
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "demo_merchandise"."homepage_sections" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"active" boolean NOT NULL,
	"automatic" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"id" uuid,
	"maximum_cards" integer NOT NULL,
	"minimum_stock" double precision,
	"mode" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_until" timestamp with time zone,
	CONSTRAINT "homepage_sections_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id"),
	CONSTRAINT "demo_merchandise_homepage_section_mode" CHECK ("mode" in ('manual', 'automatic', 'combined') and ("mode" = 'manual') = ("automatic" is null)),
	CONSTRAINT "demo_merchandise_homepage_section_position" CHECK ("position" >= 1),
	CONSTRAINT "demo_merchandise_homepage_section_revision" CHECK ("revision" >= 1),
	CONSTRAINT "demo_merchandise_homepage_section_validity" CHECK ("valid_from" < "valid_until")
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_sections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "demo_merchandise_homepage_items_variant" ON "demo_merchandise"."homepage_section_items" ("tenant_id","legal_entity_id","section_id","variant_id");--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_domains" ADD CONSTRAINT "demo_merchandise_homepage_domain_section" FOREIGN KEY ("tenant_id","legal_entity_id","section_id") REFERENCES "demo_merchandise"."homepage_sections"("tenant_id","legal_entity_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_items" ADD CONSTRAINT "demo_merchandise_homepage_item_section" FOREIGN KEY ("tenant_id","legal_entity_id","section_id") REFERENCES "demo_merchandise"."homepage_sections"("tenant_id","legal_entity_id","id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_domain_scope_select" ON "demo_merchandise"."homepage_section_domains" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_domains"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_domains"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_domain_scope_insert" ON "demo_merchandise"."homepage_section_domains" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."homepage_section_domains"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_domains"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_domain_scope_update" ON "demo_merchandise"."homepage_section_domains" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_domains"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_domains"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."homepage_section_domains"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_domains"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_domain_scope_delete" ON "demo_merchandise"."homepage_section_domains" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_domains"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_domains"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_item_scope_select" ON "demo_merchandise"."homepage_section_items" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_item_scope_insert" ON "demo_merchandise"."homepage_section_items" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."homepage_section_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_item_scope_update" ON "demo_merchandise"."homepage_section_items" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."homepage_section_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_item_scope_delete" ON "demo_merchandise"."homepage_section_items" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."homepage_section_items"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_section_items"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_section_scope_select" ON "demo_merchandise"."homepage_sections" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."homepage_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_sections"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_section_scope_insert" ON "demo_merchandise"."homepage_sections" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."homepage_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_sections"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_section_scope_update" ON "demo_merchandise"."homepage_sections" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."homepage_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_sections"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."homepage_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_sections"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_homepage_section_scope_delete" ON "demo_merchandise"."homepage_sections" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."homepage_sections"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."homepage_sections"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_sections" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_domains" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "demo_merchandise"."homepage_section_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."homepage_sections" TO ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."homepage_section_domains" TO ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."homepage_section_items" TO ontos_runtime;--> statement-breakpoint
CREATE FUNCTION "demo_merchandise"."add_default_homepage_section"(p_tenant_id uuid, p_legal_entity_id uuid) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
  AS $$
  WITH section AS (
    INSERT INTO "demo_merchandise"."homepage_sections" (
      "tenant_id", "legal_entity_id", "id", "active", "automatic", "created_at", "maximum_cards", "mode", "name",
      "position", "updated_at"
    )
    SELECT p_tenant_id, p_legal_entity_id, gen_random_uuid(), false,
      '{"filters": {}, "sort": {"by": "bestselling", "salesPeriod": {"days": 30, "kind": "last-days"}}}'::jsonb,
      now(), 8, 'automatic', 'Nejprodávanější', coalesce(max(s."position"), 0) + 1, now()
    FROM "demo_merchandise"."homepage_sections" s
    WHERE s."tenant_id" = p_tenant_id AND s."legal_entity_id" = p_legal_entity_id
    RETURNING "id"
  )
  INSERT INTO "demo_merchandise"."homepage_section_domains" ("tenant_id", "legal_entity_id", "section_id", "domain")
  SELECT p_tenant_id, p_legal_entity_id, section."id", shop."domain"
  FROM section, (VALUES ('akros-storefront'), ('akros-b2b')) AS shop("domain")
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "demo_merchandise"."add_default_homepage_section"(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "demo_merchandise"."add_default_homepage_section"(uuid, uuid) TO ontos_runtime;--> statement-breakpoint
CREATE FUNCTION "demo_merchandise"."add_homepage_section_to_new_company"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM "demo_merchandise"."add_default_homepage_section"(NEW."tenant_id", NEW."legal_entity_id");
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "catalog_heads_homepage_section"
  AFTER INSERT ON "demo_merchandise"."catalog_heads"
  FOR EACH ROW EXECUTE FUNCTION "demo_merchandise"."add_homepage_section_to_new_company"();--> statement-breakpoint
-- Every tenant's companies. `row_security = off` lifts no policy: an administrator bound by one gets an error instead of
-- silently leaving other tenants without the section.
SET LOCAL row_security = off;--> statement-breakpoint
SELECT "demo_merchandise"."add_default_homepage_section"("tenant_id", "legal_entity_id")
FROM "demo_merchandise"."catalog_heads";--> statement-breakpoint
SET LOCAL row_security TO DEFAULT;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
