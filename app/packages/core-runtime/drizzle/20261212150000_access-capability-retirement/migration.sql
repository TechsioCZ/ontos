-- Declared capability retirement (src/install/release-full-access.ts, docs/architecture/AUTHORIZATION.md "Releases"):
-- a release may retire capabilities it no longer declares, each with its reason and origin, stored with the release.
-- Activation then removes their cells from every role through the tenant's release actor, so the database accepts
-- two release-actor writes: the "Plný přístup" follow, which may now drop the cells of retired capabilities, and a
-- retirement successor of any role, which drops exactly such cells and nothing else.
ALTER TABLE "core"."access_catalog_snapshots" ADD COLUMN "retired_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION core.require_role_revision_author() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $function$
DECLARE
  v_kind text;
  v_platform_role text;
  v_untouched boolean;
  v_previous jsonb;
  v_newest uuid;
  v_invalid_added boolean;
  v_retired text[];
  v_previous_row record;
BEGIN
  EXECUTE format('SELECT p.kind, p.platform_role FROM %I.principals p WHERE p.tenant_id = $1 AND p.principal_id = $2',
                 TG_TABLE_SCHEMA)
    INTO v_kind, v_platform_role USING NEW.tenant_id, NEW.created_by;
  IF v_kind = 'human' THEN
    RETURN NEW;
  END IF;
  IF v_platform_role IS DISTINCT FROM 'access_release_actor' THEN
    RAISE EXCEPTION 'Core access subject %.created_by must be a human principal or the tenant''s release actor',
      TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  -- The newest release, and the capabilities it retires.
  EXECUTE format(
    'SELECT s.catalog_snapshot_id,
            ARRAY(SELECT r->>''key'' FROM jsonb_array_elements(s.retired_json) AS r) AS retired
       FROM %I.access_catalog_snapshots s
      ORDER BY s.published_at DESC, s.catalog_snapshot_id DESC LIMIT 1',
    TG_TABLE_SCHEMA)
    INTO v_newest, v_retired;
  EXECUTE format(
    'SELECT x.cells_json, x.catalog_snapshot_id, x.provenance, x.template_key
       FROM %I.access_role_revisions x WHERE x.tenant_id = $1 AND x.role_id = $2 AND x.revision = $3',
    TG_TABLE_SCHEMA)
    INTO v_previous_row USING NEW.tenant_id, NEW.role_id, NEW.revision - 1;
  -- A retirement successor, of any role: pinned where the role was, its provenance and template kept, and exactly
  -- the previous cells less at least one cell of a capability the newest release retires — nothing added, nothing
  -- else removed.
  IF v_previous_row.cells_json IS NOT NULL
     AND NEW.catalog_snapshot_id IS NOT DISTINCT FROM v_previous_row.catalog_snapshot_id
     AND NEW.provenance IS NOT DISTINCT FROM v_previous_row.provenance
     AND NEW.template_key IS NOT DISTINCT FROM v_previous_row.template_key THEN
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.cells_json) AS n(cell)
                    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_previous_row.cells_json) AS p(cell)
                                       WHERE p.cell = n.cell))
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_previous_row.cells_json) AS p(cell)
                        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.cells_json) AS n(cell)
                                           WHERE n.cell = p.cell)
                          AND NOT ((p.cell->>'capabilityKey') = ANY (v_retired)))
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_previous_row.cells_json) AS p(cell)
                    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.cells_json) AS n(cell)
                                       WHERE n.cell = p.cell)) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A release retirement successor drops only cells of capabilities the newest release retires'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.provenance IS DISTINCT FROM 'template' OR NEW.template_key IS DISTINCT FROM 'full_access'
     OR NEW.revision <= 1 THEN
    RAISE EXCEPTION 'The release actor only extends the full-access template preset' USING ERRCODE = '23514';
  END IF;
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM %1$I.access_roles r
                     WHERE r.tenant_id = $1 AND r.role_id = $2 AND r.legal_entity_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM %1$I.access_role_revisions x
                         WHERE x.tenant_id = $1 AND x.role_id = $2
                           AND (x.provenance <> ''template'' OR x.template_key IS DISTINCT FROM ''full_access''
                                OR (x.revision > 1 AND x.created_by <> $3)))',
    TG_TABLE_SCHEMA)
    INTO v_untouched USING NEW.tenant_id, NEW.role_id, NEW.created_by;
  IF NOT v_untouched THEN
    RAISE EXCEPTION 'The release actor only extends a tenant-wide full-access preset no person has changed'
      USING ERRCODE = '23514';
  END IF;
  EXECUTE format(
    'SELECT x.cells_json FROM %I.access_role_revisions x WHERE x.tenant_id = $1 AND x.role_id = $2 AND x.revision = $3',
    TG_TABLE_SCHEMA)
    INTO v_previous USING NEW.tenant_id, NEW.role_id, NEW.revision - 1;
  IF v_previous IS NULL THEN
    RAISE EXCEPTION 'A release follow succeeds the revision before it' USING ERRCODE = '23514';
  END IF;
  EXECUTE format(
    'SELECT s.catalog_snapshot_id FROM %I.access_catalog_snapshots s
      ORDER BY s.published_at DESC, s.catalog_snapshot_id DESC LIMIT 1',
    TG_TABLE_SCHEMA)
    INTO v_newest;
  IF NEW.catalog_snapshot_id IS DISTINCT FROM v_newest THEN
    RAISE EXCEPTION 'A release follow is pinned to the newest published release' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_previous) AS p(cell)
              WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.cells_json) AS n(cell) WHERE n.cell = p.cell)
                AND NOT ((p.cell->>'capabilityKey') = ANY (v_retired))) THEN
    RAISE EXCEPTION 'A release follow keeps every cell the preset held, field for field, but those of retired capabilities'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.cells_json) AS n(cell)
              GROUP BY n.cell->>'capabilityKey', n.cell->>'mode', n.cell->'selector'->>'_tag'
              HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'A release follow holds every slot once' USING ERRCODE = '23514';
  END IF;
  EXECUTE format(
    'SELECT EXISTS (
       SELECT 1 FROM jsonb_array_elements($1) AS a(cell)
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($2) AS p(cell) WHERE p.cell = a.cell)
          AND NOT (
            jsonb_typeof(a.cell) = ''object''
            AND (a.cell - ''capabilityKey'' - ''mode'' - ''selector'') = ''{}''::jsonb
            AND jsonb_typeof(a.cell->''capabilityKey'') = ''string''
            AND jsonb_typeof(a.cell->''mode'') = ''string''
            AND jsonb_typeof(a.cell->''selector'') = ''object''
            AND ((a.cell->''selector'') - ''_tag'') = ''{}''::jsonb
            AND jsonb_typeof(a.cell->''selector''->''_tag'') = ''string''
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements($2) AS p(cell)
                             WHERE p.cell->>''capabilityKey'' = a.cell->>''capabilityKey''
                               AND p.cell->>''mode'' = a.cell->>''mode''
                               AND p.cell->''selector''->>''_tag'' = a.cell->''selector''->>''_tag'')
            AND EXISTS (SELECT 1 FROM %1$I.access_catalog_entries e
                         WHERE e.catalog_snapshot_id = $3
                           AND e.capability_key = a.cell->>''capabilityKey''
                           AND jsonb_typeof(e.entry_json->''modes'') = ''array''
                           AND jsonb_typeof(e.entry_json->''selectors'') = ''array''
                           AND (e.entry_json->''modes'') ? (a.cell->>''mode'')
                           AND ((e.entry_json->''selectors'') ? (a.cell->''selector''->>''_tag'')
                                OR (a.cell->''selector''->>''_tag'' = ''all''
                                    AND jsonb_array_length(e.entry_json->''selectors'') = 0)))))',
    TG_TABLE_SCHEMA)
    INTO v_invalid_added USING NEW.cells_json, v_previous, NEW.catalog_snapshot_id;
  IF v_invalid_added THEN
    RAISE EXCEPTION 'A release follow adds only full-access cells of capabilities the newest release declares'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

