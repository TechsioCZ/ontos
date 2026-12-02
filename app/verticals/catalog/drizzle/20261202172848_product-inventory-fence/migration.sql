-- Custom SQL migration file, put your code below! --
-- Drain prior Product writers before exposing the new fence boundary. Existing Products and empty
-- Tenants start at epoch zero (no epoch row); no inventory backfill or timestamp ordering is needed.
LOCK TABLE "catalog"."products" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE "catalog"."product_inventory_epochs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION "catalog"."advance_product_inventory_epoch"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO "catalog"."product_inventory_epochs" AS inventory ("tenant_id", "epoch")
  VALUES (NEW."tenant_id", 1)
  ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = inventory."epoch" + 1;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."advance_product_inventory_epoch"() FROM PUBLIC;
--> statement-breakpoint
-- Both the Product mutation and fence become visible in the same commit, or neither rolls forward.
-- The upsert's Tenant row lock is held until settlement. SET CONSTRAINTS IMMEDIATE may acquire it
-- earlier than commit, so this is not a promise of an always-short critical section.
CREATE CONSTRAINT TRIGGER "catalog_products_inventory_insert"
AFTER INSERT ON "catalog"."products"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_product_inventory_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_products_inventory_lifecycle"
AFTER UPDATE ON "catalog"."products"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (OLD."lifecycle_state" IS DISTINCT FROM NEW."lifecycle_state")
EXECUTE FUNCTION "catalog"."advance_product_inventory_epoch"();
--> statement-breakpoint
-- Existing catalog_products_identity_immutable continues to reject DELETE and Tenant/Product rekey.
-- Revision, description, name, type and child-fact changes deliberately do NOT advance this fence.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE "catalog"."product_inventory_epochs" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."product_inventory_epochs" TO ontos_runtime;
--> statement-breakpoint
REVOKE TRUNCATE ON TABLE "catalog"."products" FROM PUBLIC, ontos_runtime;
