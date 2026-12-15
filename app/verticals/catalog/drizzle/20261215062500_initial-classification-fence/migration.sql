-- A Product creation attested by its immutable first revision establishes a Catalog even before the
-- first Category write. Persist the owner's initial pair, never infer it on a Guest or build read.
-- Categories cannot be deleted, and assignments and events reference a Category of the same Tenant.
-- Even a retired Category therefore rules out initializing a missing pair.
CREATE FUNCTION "catalog"."initialize_classification_fence"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "catalog"."product_category_hierarchy_revisions" WHERE "tenant_id" = NEW."tenant_id")
    AND NOT EXISTS (SELECT 1 FROM "catalog"."product_categories" WHERE "tenant_id" = NEW."tenant_id")
    AND EXISTS (
      SELECT 1 FROM "catalog"."products" AS p
      WHERE p."tenant_id" = NEW."tenant_id" AND p."product_id" = NEW."product_id"
        AND p."created_by_action_invocation_id" = NEW."action_invocation_id"
        AND p."created_by_principal_id" = NEW."acting_principal_id"
    )
  THEN
    -- The first Category writer takes the same unique key before advancing its counters.
    INSERT INTO "catalog"."product_category_hierarchy_revisions" ("tenant_id")
    VALUES (NEW."tenant_id") ON CONFLICT ("tenant_id") DO NOTHING;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."initialize_classification_fence"() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER "catalog_product_creation_classification_fence"
AFTER INSERT ON "catalog"."product_revisions"
FOR EACH ROW WHEN (NEW."revision" = 1 AND NEW."change_kind" = 'CREATED')
EXECUTE FUNCTION "catalog"."initialize_classification_fence"();
--> statement-breakpoint
-- Refuse a partial backfill if the migrator cannot see all tenants under forced RLS.
SET LOCAL row_security = off;
--> statement-breakpoint
-- Installing the trigger drains earlier creation writers before the backfill. The normal discovery
-- impact trigger records each new fence in the same commit, just as on a new Product creation.
INSERT INTO "catalog"."product_category_hierarchy_revisions" ("tenant_id")
SELECT DISTINCT p."tenant_id"
FROM "catalog"."products" AS p
JOIN "catalog"."product_revisions" AS r
  ON r."tenant_id" = p."tenant_id" AND r."product_id" = p."product_id"
  AND r."action_invocation_id" = p."created_by_action_invocation_id"
  AND r."acting_principal_id" = p."created_by_principal_id"
WHERE r."revision" = 1 AND r."change_kind" = 'CREATED'
  AND NOT EXISTS (SELECT 1 FROM "catalog"."product_categories" AS c WHERE c."tenant_id" = p."tenant_id")
ON CONFLICT ("tenant_id") DO NOTHING;
--> statement-breakpoint
RESET row_security;
