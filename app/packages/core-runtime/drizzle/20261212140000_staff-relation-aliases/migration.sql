-- A staff unit's records may be named by alias keys (a Counterparty names its Party): a related entry that names an
-- alias finds the record's entry in the staff page statement. The unit's writer writes the aliases through
-- core.search_structured_staff_alias, under the same admission as its entries, and records when its first alias
-- build is complete.
CREATE TABLE "core"."search_structured_staff_aliases" (
	"tenant_id" uuid,
	"scope_id" bigint,
	"unit_id" integer,
	"alias_key" text,
	"record_key" text NOT NULL,
	CONSTRAINT "core_search_structured_staff_aliases_pk" PRIMARY KEY("tenant_id","scope_id","unit_id","alias_key"),
	CONSTRAINT "core_search_structured_staff_aliases_keys_ck" CHECK (length("alias_key") between 1 and 500 and length("record_key") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "core"."search_structured_staff_aliases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."search_structured_units" ADD COLUMN "aliases_complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "core_search_structured_staff_aliases_record_idx" ON "core"."search_structured_staff_aliases" ("tenant_id","scope_id","unit_id","record_key");--> statement-breakpoint
ALTER TABLE "core"."search_structured_staff_aliases" ADD CONSTRAINT "core_search_structured_staff_aliases_unit_fk" FOREIGN KEY ("tenant_id","scope_id","unit_id") REFERENCES "core"."search_structured_units"("tenant_id","scope_id","unit_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "core_search_structured_staff_aliases_tenant_select" ON "core"."search_structured_staff_aliases" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."search_structured_staff_aliases"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
CREATE FUNCTION core.search_structured_staff_alias(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_alias_keys text[],
  p_record_keys text[],
  p_moved_from text,
  p_moved_to text,
  p_complete boolean
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_unit core.search_structured_units%ROWTYPE;
  v_pairs integer := coalesce(pg_catalog.cardinality(p_alias_keys), 0);
BEGIN
  PERFORM 1 FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key);
  IF p_scope_id IS NULL OR p_registration_fingerprint IS NULL OR p_complete IS NULL
    OR v_pairs <> coalesce(pg_catalog.cardinality(p_record_keys), 0) OR v_pairs > 1000
    OR (p_moved_from IS NULL) <> (p_moved_to IS NULL)
    OR EXISTS (SELECT 1 FROM pg_catalog.unnest(coalesce(p_alias_keys, '{}') || coalesce(p_record_keys, '{}')
                 || CASE WHEN p_moved_from IS NULL THEN '{}'::text[] ELSE ARRAY[p_moved_from, p_moved_to] END) AS k(key)
                WHERE k.key IS NULL OR pg_catalog.length(k.key) NOT BETWEEN 1 AND 500)
    OR (SELECT count(DISTINCT k.key) FROM pg_catalog.unnest(coalesce(p_alias_keys, '{}')) AS k(key)) <> v_pairs THEN
    RAISE EXCEPTION 'staff search alias write is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT u.* INTO v_unit FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_unit.registration_fingerprint THEN
    RAISE EXCEPTION 'staff search unit is provisioned under another registration' USING ERRCODE = 'P7S01';
  END IF;
  IF v_pairs > 0 THEN
    INSERT INTO core.search_structured_staff_aliases AS a (tenant_id, scope_id, unit_id, alias_key, record_key)
    SELECT p_tenant_id, p_scope_id, v_unit.unit_id, k.alias_key, k.record_key
      FROM ROWS FROM (pg_catalog.unnest(p_alias_keys), pg_catalog.unnest(p_record_keys)) AS k(alias_key, record_key)
    ON CONFLICT (tenant_id, scope_id, unit_id, alias_key) DO UPDATE SET record_key = excluded.record_key;
  END IF;
  IF p_moved_from IS NOT NULL THEN
    UPDATE core.search_structured_staff_aliases AS a SET record_key = p_moved_to
     WHERE a.tenant_id = p_tenant_id AND a.scope_id = p_scope_id AND a.unit_id = v_unit.unit_id
       AND a.record_key = p_moved_from;
  END IF;
  IF p_complete AND NOT v_unit.aliases_complete THEN
    UPDATE core.search_structured_units AS u SET aliases_complete = true
     WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.unit_id = v_unit.unit_id;
  END IF;
  RETURN v_unit.aliases_complete OR p_complete;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.search_structured_staff_alias(uuid, bigint, text, text, text, text, text[], text[], text, text, boolean) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_staff_alias(uuid, bigint, text, text, text, text, text[], text[], text, text, boolean) TO ontos_runtime, party_registry_runtime, assortment_runtime;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.search_structured_staff_alias(uuid, bigint, text, text, text, text, text[], text[], text, text, boolean) TO party_registry_worker, assortment_worker;
