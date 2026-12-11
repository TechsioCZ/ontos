-- Every Brand, Product Brand and manufacturer relation update failed: PL/pgSQL does not short-circuit
-- `TG_TABLE_NAME = 'x' AND NEW.column ...`, so a `brands` row was read for `product_id`. Each table's identity
-- columns are now read only under that table's own branch.
CREATE OR REPLACE FUNCTION "catalog"."protect_404_identity"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'catalog identity is immutable' USING ERRCODE = '55000';
  END IF;
  IF TG_TABLE_NAME = 'brands' THEN
    IF NEW.brand_id IS DISTINCT FROM OLD.brand_id THEN
      RAISE EXCEPTION 'catalog brand identity is immutable' USING ERRCODE = '55000';
    END IF;
  ELSIF TG_TABLE_NAME = 'product_brand_assignments' THEN
    IF NEW.product_id IS DISTINCT FROM OLD.product_id THEN
      RAISE EXCEPTION 'catalog Product brand subject is immutable' USING ERRCODE = '55000';
    END IF;
  ELSIF TG_TABLE_NAME = 'manufacturer_relations' THEN
    IF NEW.relation_id IS DISTINCT FROM OLD.relation_id OR NEW.product_id IS DISTINCT FROM OLD.product_id
      OR NEW.variant_id IS DISTINCT FROM OLD.variant_id THEN
      RAISE EXCEPTION 'catalog manufacturer relation identity is immutable' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF NEW.current_revision <= OLD.current_revision THEN
    RAISE EXCEPTION 'catalog current revision must advance' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
