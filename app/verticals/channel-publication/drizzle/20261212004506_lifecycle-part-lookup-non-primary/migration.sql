-- A part is addressed by name and a primary document (the sitemap index, a feed) by the address of its target. The
-- lookup by name used to match every artifact of the published revision, so a later revision whose primary document
-- carried the name an earlier revision's part had would answer the old part link with the new primary document, the mix
-- of two revisions that the part-name rule exists to prevent. A name now selects a part only. The part-name index
-- already makes a part name unique per target for good. The signature, the result and the grants are unchanged.
CREATE OR REPLACE FUNCTION "channel_publication"."find_public_document"(p_public_key text, p_artifact_name text DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, target_id uuid, revision_id uuid, serve boolean, reason text, artifact_id uuid, artifact_name text, byte_length bigint, chunk_count integer, sha256 bytea, valid_until timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  d record;
BEGIN
  PERFORM "channel_publication"."assert_no_operational_scope"();
  IF p_public_key IS NULL OR p_public_key !~ '^[A-Za-z0-9_-]{32,128}$' THEN
    RETURN;
  END IF;
  SELECT * INTO d FROM "channel_publication"."public_serving_decision"(sha256(convert_to(p_public_key, 'UTF8')));
  IF d.target_id IS NULL THEN
    RETURN;
  END IF;
  IF NOT d.serve THEN
    RETURN QUERY SELECT d.tenant_id, d.target_id, d.revision_id, false, d.reason, NULL::uuid, NULL::text, NULL::bigint, NULL::integer, NULL::bytea, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT d.tenant_id, d.target_id, d.revision_id, true, NULL::text, a.id, a.name, a.byte_length, a.chunk_count, a.sha256, r.valid_until
    FROM "channel_publication"."revision_artifact" AS a
    JOIN "channel_publication"."publication_revision" AS r ON r.tenant_id = a.tenant_id AND r.id = a.revision_id
    WHERE a.tenant_id = d.tenant_id AND a.revision_id = d.revision_id
      AND CASE WHEN p_artifact_name IS NULL THEN a.is_primary ELSE (NOT a.is_primary AND a.name = p_artifact_name) END;
END;
$$;
