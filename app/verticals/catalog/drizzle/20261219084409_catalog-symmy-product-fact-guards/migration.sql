-- Supplementary Product facts keep their identity, and every stated revision is append-only.
ALTER TABLE "catalog"."product_supplementary_facts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_fact_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION "catalog"."protect_product_supplementary_facts_identity"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.current_revision IS DISTINCT FROM OLD.current_revision + 1 THEN
    RAISE EXCEPTION 'catalog supplementary Product fact identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "catalog_product_supplementary_facts_identity_immutable" BEFORE UPDATE OR DELETE ON "catalog"."product_supplementary_facts" FOR EACH ROW EXECUTE FUNCTION "catalog"."protect_product_supplementary_facts_identity"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_supplementary_fact_revisions_append_only" BEFORE UPDATE OR DELETE ON "catalog"."product_supplementary_fact_revisions" FOR EACH ROW EXECUTE FUNCTION "catalog"."reject_ledger_mutation"();
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON TABLE "catalog"."product_supplementary_facts" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."product_supplementary_facts" TO ontos_runtime;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "catalog"."product_supplementary_fact_revisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "catalog"."product_supplementary_fact_revisions" TO ontos_runtime;
--> statement-breakpoint
-- A Variant's selling Unit follows the source's current statement; the target itself stays fixed and every
-- replacement is kept in the append-only divisibility revisions.
CREATE OR REPLACE FUNCTION "catalog"."protect_variant_unit_target_identity"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.variant_id IS DISTINCT FROM OLD.variant_id THEN
    RAISE EXCEPTION 'catalog Variant Unit target identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
