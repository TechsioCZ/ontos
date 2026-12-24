-- A source's head keeps its record and fact, and never moves back to an earlier statement of that source.
ALTER TABLE "catalog"."catalog_source_fact_heads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION "catalog"."protect_catalog_source_fact_head"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
    OR ROW(NEW.tenant_id, NEW.issuer_id, NEW.route_scope, NEW.record_namespace, NEW.entity_kind, NEW.record_id, NEW.fact)
      IS DISTINCT FROM ROW(OLD.tenant_id, OLD.issuer_id, OLD.route_scope, OLD.record_namespace, OLD.entity_kind, OLD.record_id, OLD.fact)
    OR NEW.source_order < OLD.source_order
    OR NEW.fact_revision < OLD.fact_revision THEN
    RAISE EXCEPTION 'catalog source fact head only moves forward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "catalog_source_fact_heads_forward_only" BEFORE UPDATE OR DELETE ON "catalog"."catalog_source_fact_heads" FOR EACH ROW EXECUTE FUNCTION "catalog"."protect_catalog_source_fact_head"();
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON TABLE "catalog"."catalog_source_fact_heads" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "catalog"."catalog_source_fact_heads" TO ontos_runtime;
