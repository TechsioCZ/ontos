-- The fresh admissibility check of a document a response is already streaming. A response reads its bytes in one
-- repeatable-read snapshot so a switch of the published revision never tears it; this routine is asked outside that
-- snapshot, before every further chunk, whether the revision the response announced may still be answered. It is the
-- serving rule without the pointer test: a revision that was merely replaced by a valid successor is finished, while a
-- withdrawal, an invalidation newer than its evidence or an expired bound stops the response.
CREATE FUNCTION "channel_publication"."public_revision_admissible"(p_public_key text, p_revision_id uuid)
RETURNS TABLE(serve boolean, reason text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t "channel_publication"."publication_target"%ROWTYPE;
  r "channel_publication"."publication_revision"%ROWTYPE;
BEGIN
  PERFORM "channel_publication"."assert_no_operational_scope"();
  IF p_public_key IS NULL OR p_public_key !~ '^[A-Za-z0-9_-]{32,128}$' THEN
    RETURN;
  END IF;
  SELECT * INTO t FROM "channel_publication"."publication_target" AS x WHERE x.public_key_digest = sha256(convert_to(p_public_key, 'UTF8'));
  IF t.id IS NULL THEN
    RETURN;
  END IF;
  IF t.intent_state = 'WITHDRAWN' THEN
    RETURN QUERY SELECT false, 'WITHDRAWN'::text;
    RETURN;
  END IF;
  SELECT * INTO r FROM "channel_publication"."publication_revision" AS x
   WHERE x.tenant_id = t.tenant_id AND x.id = p_revision_id AND x.target_id = t.id;
  IF r.id IS NULL OR NOT EXISTS (
    SELECT 1 FROM "channel_publication"."issuance" AS i WHERE i.tenant_id = r.tenant_id AND i.revision_id = r.id
  ) THEN
    RETURN QUERY SELECT false, 'NOT_ISSUED'::text;
  ELSIF t.intent_state <> 'ACTIVE' OR t.activation_epoch <> r.activation_epoch THEN
    RETURN QUERY SELECT false, 'NOT_ACTIVE'::text;
  ELSIF r.invalidation_sequence_seen < t.invalidation_sequence THEN
    RETURN QUERY SELECT false, 'INVALIDATED'::text;
  ELSIF r.valid_until IS NOT NULL AND r.valid_until <= clock_timestamp() THEN
    RETURN QUERY SELECT false, 'EVIDENCE_EXPIRED'::text;
  ELSE
    RETURN QUERY SELECT true, NULL::text;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."public_revision_admissible"(text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."public_revision_admissible"(text, uuid) TO "ontos_runtime";
--> statement-breakpoint
-- The routine owner reads the issuance log through a policy that exists for it alone, as it reads the other tables of
-- the public path.
DO $$
DECLARE
  routine_owner text := current_user;
BEGIN
  EXECUTE format('CREATE POLICY %I ON "channel_publication".%I FOR SELECT TO %I USING (true)', 'issuance_public_routines_select', 'issuance', routine_owner);
END;
$$;
