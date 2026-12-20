-- A Category keeps the source identity it was created under.
ALTER TABLE "catalog"."catalog_category_source_correlations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER "catalog_category_source_correlations_append_only" BEFORE UPDATE OR DELETE ON "catalog"."catalog_category_source_correlations" FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "catalog"."catalog_category_source_correlations" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."catalog_category_source_correlations" TO ontos_runtime;
--> statement-breakpoint
-- A publication states the tax category the Catalog holds, so a changed supplementary fact moves the source position.
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_supplementary_facts"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
