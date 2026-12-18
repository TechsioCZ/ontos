-- What the public path would answer for one target now, asked from inside the Tenant's own scope (the first argument is
-- the installed Tenant, as every owner routine invoked through Core receives it). The address of a
-- document is kept only as a digest, so the withdrawal worker cannot call the anonymous routines for a key it does not
-- know; this routine runs the same serving decision for the target's own digest and counts the chunks that decision would
-- let the public chunk routine answer. It reads no bytes and states nothing about a path past this database. The reason
-- is always stated: `SERVING` when the decision serves.
CREATE FUNCTION "channel_publication"."probe_public_serving"(p_tenant_id uuid, p_target_id uuid)
RETURNS TABLE(serve boolean, reason text, readable_chunks bigint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  scope_tenant uuid;
  t "channel_publication"."publication_target"%ROWTYPE;
  d record;
  readable bigint := 0;
BEGIN
  scope_tenant := nullif(current_setting('ontos.tenant_id', true), '')::uuid;
  IF scope_tenant IS NULL OR scope_tenant IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'a serving probe runs inside a Tenant scope' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO t FROM "channel_publication"."publication_target" AS x WHERE x.tenant_id = scope_tenant AND x.id = p_target_id;
  IF t.id IS NULL THEN
    RETURN;
  END IF;
  SELECT * INTO d FROM "channel_publication"."public_serving_decision"(t.public_key_digest);
  IF d.serve THEN
    SELECT count(*) INTO readable FROM "channel_publication"."artifact_chunk" AS c
     WHERE c.tenant_id = t.tenant_id AND c.target_id = t.id AND c.revision_id = d.revision_id;
  END IF;
  RETURN QUERY SELECT coalesce(d.serve, false), coalesce(d.reason, 'SERVING'), readable;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."probe_public_serving"(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."probe_public_serving"(uuid, uuid) TO "ontos_runtime";
