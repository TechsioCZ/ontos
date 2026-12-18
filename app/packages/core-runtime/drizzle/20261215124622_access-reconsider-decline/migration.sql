-- Reconsideration appends an Adoption for the same tenant and item. Existing decisions stay immutable.
CREATE OR REPLACE FUNCTION core.keep_access_change_item_status() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $function$
BEGIN
  IF NEW.item_id <> OLD.item_id
     OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.catalog_snapshot_id <> OLD.catalog_snapshot_id
     OR NEW.capability_key <> OLD.capability_key
     OR NEW.kind <> OLD.kind
     OR NEW.risk <> OLD.risk
     OR NEW.lineage_from IS DISTINCT FROM OLD.lineage_from
     OR NEW.suggested_role_ids IS DISTINCT FROM OLD.suggested_role_ids
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'An access change item keeps the release identity it describes' USING ERRCODE = '55000';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status IN ('adopted', 'declined'))
    OR (OLD.status = 'adopted' AND NEW.status = 'undone')
    OR (OLD.status = 'declined' AND NEW.status = 'adopted' AND EXISTS (
      SELECT 1 FROM core.access_change_decisions AS prior
      WHERE prior.tenant_id = OLD.tenant_id AND prior.item_id = OLD.item_id AND prior.decision = 'decline'
    ))
  ) THEN
    RAISE EXCEPTION 'Invalid access change item transition' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$function$;
