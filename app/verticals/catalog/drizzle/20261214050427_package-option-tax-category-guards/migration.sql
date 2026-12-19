-- A stated tax category is never rewritten, and it moves the publication source epoch as every other fact a
-- publication answer reads does.
--> statement-breakpoint
ALTER TABLE "catalog"."package_option_tax_category_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER "catalog_package_option_tax_category_revisions_append_only" BEFORE UPDATE OR DELETE ON "catalog"."package_option_tax_category_revisions" FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."package_option_tax_category_revisions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "catalog"."package_option_tax_category_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."package_option_tax_category_revisions" TO ontos_runtime;
