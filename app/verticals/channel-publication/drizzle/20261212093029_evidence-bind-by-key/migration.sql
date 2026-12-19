-- One revision can hold as many evidence rows as its sources have items (a sitemap of 50,000 addresses has twice that),
-- all inserted before any statistics describe them. The lookup names the evidence by its primary key alone: with the
-- attempt in the same predicate the planner reads every evidence row of the attempt once per inserted row. The rule is
-- unchanged.
CREATE OR REPLACE FUNCTION "channel_publication"."revision_evidence_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "channel_publication"."publication_revision" AS r
    WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.revision_id
      AND r.attempt_id = (
        SELECT e.attempt_id FROM "channel_publication"."source_evidence" AS e
        WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.evidence_id
      )
  ) THEN
    RAISE EXCEPTION 'revision evidence belongs to the attempt that built the revision' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "channel_publication"."issuance" AS i WHERE i.tenant_id = NEW.tenant_id AND i.revision_id = NEW.revision_id) THEN
    RAISE EXCEPTION 'the evidence of an issued revision is closed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."revision_evidence_bind"() FROM PUBLIC;
