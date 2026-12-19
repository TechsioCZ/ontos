-- Custom SQL migration file, put your code below! --
-- The publication source fence covers what the discovery fence does not. A Tenant without an epoch row is at epoch
--> statement-breakpoint
-- zero and nothing is backfilled: a reader compares positions, it never reads history from them.
--> statement-breakpoint
LOCK TABLE "catalog"."catalog_media_assignment_sets",
  "catalog"."catalog_media_assignments",
  "catalog"."configuration_units",
  "catalog"."package_unit_divisibility",
  "catalog"."product_configuration_choice_options",
  "catalog"."product_configuration_choices",
  "catalog"."product_configuration_compatibility_rules",
  "catalog"."product_configuration_definition_revisions",
  "catalog"."product_configuration_definitions",
  "catalog"."product_configuration_measured_rules",
  "catalog"."product_configuration_option_allowances",
  "catalog"."product_configuration_revision_activations",
  "catalog"."product_type_untyped_decisions",
  "catalog"."product_unit_rule_revisions",
  "catalog"."product_units",
  "catalog"."set_composition_components",
  "catalog"."set_composition_revisions",
  "catalog"."set_compositions",
  "catalog"."variant_unit_divisibility"
IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE "catalog"."publication_source_epochs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION "catalog"."advance_publication_source_epoch"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  INSERT INTO "catalog"."publication_source_epochs" AS publication ("tenant_id", "epoch")
  VALUES (CASE WHEN TG_OP = 'DELETE' THEN OLD."tenant_id" ELSE NEW."tenant_id" END, 1)
  ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = publication."epoch" + 1;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."advance_publication_source_epoch"() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."catalog_media_assignment_sets"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."catalog_media_assignments"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."configuration_units"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."package_unit_divisibility"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_choice_options"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_choices"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_compatibility_rules"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_definition_revisions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_definitions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_measured_rules"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_option_allowances"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_configuration_revision_activations"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_type_untyped_decisions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_unit_rule_revisions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."product_units"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."set_composition_components"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."set_composition_revisions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."set_compositions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "catalog_publication_source_fence"
AFTER INSERT OR UPDATE OR DELETE ON "catalog"."variant_unit_divisibility"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "catalog"."advance_publication_source_epoch"();
--> statement-breakpoint
-- Only the fence function writes the epoch; a truncated source would change the answer without moving it.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE "catalog"."publication_source_epochs" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."publication_source_epochs" TO ontos_runtime;
--> statement-breakpoint
REVOKE TRUNCATE ON TABLE "catalog"."catalog_media_assignment_sets",
  "catalog"."catalog_media_assignments",
  "catalog"."configuration_units",
  "catalog"."package_unit_divisibility",
  "catalog"."product_configuration_choice_options",
  "catalog"."product_configuration_choices",
  "catalog"."product_configuration_compatibility_rules",
  "catalog"."product_configuration_definition_revisions",
  "catalog"."product_configuration_definitions",
  "catalog"."product_configuration_measured_rules",
  "catalog"."product_configuration_option_allowances",
  "catalog"."product_configuration_revision_activations",
  "catalog"."product_type_untyped_decisions",
  "catalog"."product_unit_rule_revisions",
  "catalog"."product_units",
  "catalog"."set_composition_components",
  "catalog"."set_composition_revisions",
  "catalog"."set_compositions",
  "catalog"."variant_unit_divisibility"
FROM PUBLIC, ontos_runtime;
