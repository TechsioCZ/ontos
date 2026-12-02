CREATE TABLE "storefront_registry"."storefront_client_binding_revisions" (
	"tenant_id" uuid,
	"principal_id" uuid,
	"revision_number" integer,
	"storefront_application_id" uuid NOT NULL,
	"allowed_channels" jsonb NOT NULL,
	"status" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"effective_to" timestamp with time zone,
	"reason" text NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"command" jsonb NOT NULL,
	CONSTRAINT "storefront_client_binding_revisions_pkey" PRIMARY KEY("tenant_id","principal_id","revision_number"),
	CONSTRAINT "storefront_client_binding_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "storefront_client_binding_revision_ck" CHECK ("revision_number" > 0),
	CONSTRAINT "storefront_client_binding_status_ck" CHECK ("status" in ('ACTIVE', 'REVOKED')),
	CONSTRAINT "storefront_client_binding_period_ck" CHECK ("effective_to" is null or "effective_to" > "effective_from"),
	CONSTRAINT "storefront_client_binding_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 500),
	CONSTRAINT "storefront_client_binding_channels_ck" CHECK (jsonb_typeof("allowed_channels") = 'array' and jsonb_array_length("allowed_channels") between 1 and 2)
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_binding_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "storefront_registry"."storefront_client_bindings" (
	"tenant_id" uuid,
	"principal_id" uuid,
	"current_revision" integer NOT NULL,
	CONSTRAINT "storefront_client_bindings_pkey" PRIMARY KEY("tenant_id","principal_id"),
	CONSTRAINT "storefront_client_bindings_revision_ck" CHECK ("current_revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_binding_revisions" ADD CONSTRAINT "storefront_client_binding_head_fk" FOREIGN KEY ("tenant_id","principal_id") REFERENCES "storefront_registry"."storefront_client_bindings"("tenant_id","principal_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "storefront_registry"."storefront_client_binding_revisions" ADD CONSTRAINT "storefront_client_binding_application_fk" FOREIGN KEY ("tenant_id","storefront_application_id") REFERENCES "storefront_registry"."storefront_applications"("tenant_id","storefront_application_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "storefront_client_binding_revisions_tenant_select" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_binding_revisions_tenant_insert" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_binding_revisions_tenant_update" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_binding_revisions_tenant_delete" ON "storefront_registry"."storefront_client_binding_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_binding_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_bindings_tenant_select" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_bindings_tenant_insert" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_bindings_tenant_update" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "storefront_client_bindings_tenant_delete" ON "storefront_registry"."storefront_client_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("storefront_registry"."storefront_client_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE storefront_registry.storefront_client_bindings FORCE ROW LEVEL SECURITY;
ALTER TABLE storefront_registry.storefront_client_binding_revisions FORCE ROW LEVEL SECURITY;
CREATE TRIGGER storefront_client_binding_revisions_append_only
BEFORE UPDATE OR DELETE ON storefront_registry.storefront_client_binding_revisions
FOR EACH ROW EXECUTE FUNCTION storefront_registry.reject_revision_mutation();
REVOKE ALL ON storefront_registry.storefront_client_bindings FROM PUBLIC, ontos_runtime;
REVOKE ALL ON storefront_registry.storefront_client_binding_revisions FROM PUBLIC, ontos_runtime;

--> statement-breakpoint
CREATE FUNCTION storefront_registry.configure_storefront_client_binding(p_tenant_id uuid, p_payload jsonb)
RETURNS TABLE (payload jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_principal uuid := (p_payload->'principalRef'->>'principalId')::uuid;
  v_invocation uuid := (p_payload->>'actionInvocationId')::uuid;
  v_app_id uuid := (p_payload->'storefrontApplicationRef'->>'resourceId')::uuid;
  v_expected integer := (p_payload->>'expectedRevision')::integer;
  v_head integer;
  v_revision integer;
  v_replay storefront_registry.storefront_client_binding_revisions%rowtype;
  v_app storefront_registry.storefront_applications%rowtype;
  v_app_revision storefront_registry.storefront_application_revisions%rowtype;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_tenant_id IS DISTINCT FROM (p_payload->'principalRef'->>'tenantId')::uuid
    OR p_tenant_id IS DISTINCT FROM (p_payload->'storefrontApplicationRef'->>'tenantId')::uuid THEN
    RAISE EXCEPTION 'Tenant scope mismatch';
  END IF;
  IF v_principal IS NULL OR v_invocation IS NULL OR v_app_id IS NULL OR v_expected IS NULL OR v_expected < 0
    OR p_payload->>'status' IS NULL OR p_payload->>'status' NOT IN ('ACTIVE','REVOKED')
    OR p_payload->'storefrontApplicationRef'->>'moduleId' IS DISTINCT FROM 'commerce.storefront-registry'
    OR p_payload->'storefrontApplicationRef'->>'resourceType' IS DISTINCT FROM 'commerce.storefront-registry.storefront-application'
    OR (p_payload->>'principalId')::uuid IS NULL OR (p_payload->>'recordedAt')::timestamptz IS NULL THEN
    RAISE EXCEPTION 'Invalid Storefront client binding command';
  END IF;
  PERFORM storefront_registry.assert_revision_payload(p_payload || jsonb_build_object('lifecycle','ACTIVE'), false);
  -- The invocation lock also serializes conflicting replays targeting different Principals.
  PERFORM pg_advisory_xact_lock(hashtextextended('storefront-client-invocation:' || p_tenant_id || ':' || v_invocation, 0));
  SELECT * INTO v_replay FROM storefront_registry.storefront_client_binding_revisions
    WHERE tenant_id=p_tenant_id AND action_invocation_id=v_invocation;
  IF FOUND THEN
    IF v_replay.command IS DISTINCT FROM p_payload - 'recordedAt' THEN
      RETURN QUERY SELECT jsonb_build_object('_tag','binding_request_conflict');
    ELSE
      RETURN QUERY SELECT jsonb_build_object('_tag','reused','revision',v_replay.revision_number);
    END IF;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('storefront-client-principal:' || p_tenant_id || ':' || v_principal, 0));
  SELECT current_revision INTO v_head FROM storefront_registry.storefront_client_bindings
    WHERE tenant_id=p_tenant_id AND principal_id=v_principal FOR UPDATE;
  IF coalesce(v_head,0) <> v_expected THEN
    RETURN QUERY SELECT jsonb_build_object('_tag','binding_revision_conflict','actualRevision',coalesce(v_head,0)); RETURN;
  END IF;
  -- Existing application writers take FOR UPDATE on this same row. Its head cannot change during this command.
  SELECT * INTO v_app FROM storefront_registry.storefront_applications
    WHERE tenant_id=p_tenant_id AND storefront_application_id=v_app_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('_tag','binding_application_not_current'); RETURN;
  END IF;
  SELECT * INTO STRICT v_app_revision FROM storefront_registry.storefront_application_revisions
    WHERE tenant_id=p_tenant_id AND storefront_application_id=v_app_id AND revision_number=v_app.current_revision;
  v_now := clock_timestamp();
  IF p_payload->>'status' = 'ACTIVE' THEN
    IF v_app_revision.lifecycle <> 'ACTIVE' OR v_app_revision.effective_from > v_now
      OR (v_app_revision.effective_to IS NOT NULL AND v_now >= v_app_revision.effective_to) THEN
      RETURN QUERY SELECT jsonb_build_object('_tag','binding_application_not_current'); RETURN;
    END IF;
    IF NOT (p_payload->'allowedChannels' <@ v_app_revision.allowed_channels) THEN
      RETURN QUERY SELECT jsonb_build_object('_tag','binding_channel_not_allowed'); RETURN;
    END IF;
  END IF;
  v_revision := coalesce(v_head,0)+1;
  INSERT INTO storefront_registry.storefront_client_bindings(tenant_id,principal_id,current_revision)
    VALUES(p_tenant_id,v_principal,v_revision)
    ON CONFLICT(tenant_id,principal_id) DO UPDATE SET current_revision=excluded.current_revision;
  INSERT INTO storefront_registry.storefront_client_binding_revisions(
    tenant_id,principal_id,revision_number,storefront_application_id,allowed_channels,status,
    effective_from,effective_to,reason,action_invocation_id,acting_principal_id,recorded_at,command
  ) VALUES (
    p_tenant_id,v_principal,v_revision,v_app_id,p_payload->'allowedChannels',p_payload->>'status',
    (p_payload->'effectiveInterval'->>'effectiveFrom')::timestamptz,
    nullif(p_payload->'effectiveInterval'->>'effectiveTo','')::timestamptz,
    p_payload->>'reason',v_invocation,(p_payload->>'principalId')::uuid,v_now,p_payload-'recordedAt'
  );
  RETURN QUERY SELECT jsonb_build_object('_tag','written','revision',v_revision);
END;
$$;
REVOKE ALL ON FUNCTION storefront_registry.configure_storefront_client_binding(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION storefront_registry.configure_storefront_client_binding(uuid,jsonb) TO ontos_runtime;

--> statement-breakpoint
CREATE FUNCTION storefront_registry.read_current_storefront_client_binding(p_tenant_id uuid,p_payload jsonb)
RETURNS TABLE (payload jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_fact jsonb;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true),'')::uuid
    OR p_tenant_id IS DISTINCT FROM (p_payload->'principalRef'->>'tenantId')::uuid THEN
    RAISE EXCEPTION 'Tenant scope mismatch';
  END IF;
  -- One statement snapshot joins both CURRENT heads; no independent cached registration or binding is accepted.
  SELECT jsonb_build_object(
    'principalRef',p_payload->'principalRef','storefrontAppId',a.storefront_app_id,
    'requestedChannel',p_payload->>'requestedChannel','allowedChannels',
      (SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements_text(r.allowed_channels) c(value)
        WHERE ar.allowed_channels ? value),
    'bindingRevision',r.revision_number,'applicationRevision',ar.revision_number,
    'storefrontApplicationId',a.storefront_application_id,
    'effectiveAt',to_char(v_now AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'observedAt',to_char(v_now AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'effectiveInterval',jsonb_strip_nulls(jsonb_build_object(
      'effectiveFrom',to_char(greatest(r.effective_from,ar.effective_from) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'effectiveTo',to_char(least(r.effective_to,ar.effective_to) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
  ) INTO v_fact
  FROM storefront_registry.storefront_client_bindings h
  JOIN storefront_registry.storefront_client_binding_revisions r
    ON (r.tenant_id,r.principal_id,r.revision_number)=(h.tenant_id,h.principal_id,h.current_revision)
  JOIN storefront_registry.storefront_applications a
    ON (a.tenant_id,a.storefront_application_id)=(r.tenant_id,r.storefront_application_id)
  JOIN storefront_registry.storefront_application_revisions ar
    ON (ar.tenant_id,ar.storefront_application_id,ar.revision_number)=(a.tenant_id,a.storefront_application_id,a.current_revision)
  WHERE h.tenant_id=p_tenant_id AND h.principal_id=(p_payload->'principalRef'->>'principalId')::uuid
    AND a.storefront_app_id=p_payload->>'storefrontAppId'
    AND r.status='ACTIVE' AND ar.lifecycle='ACTIVE'
    AND r.allowed_channels ? (p_payload->>'requestedChannel') AND ar.allowed_channels ? (p_payload->>'requestedChannel')
    AND r.effective_from <= v_now AND ar.effective_from <= v_now
    AND (r.effective_to IS NULL OR v_now < r.effective_to)
    AND (ar.effective_to IS NULL OR v_now < ar.effective_to);
  IF v_fact IS NULL THEN
    RETURN QUERY SELECT jsonb_build_object('outcome','NOT_CURRENT');
  ELSE
    RETURN QUERY SELECT jsonb_build_object('outcome','CURRENT','fact',v_fact);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION storefront_registry.read_current_storefront_client_binding(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION storefront_registry.read_current_storefront_client_binding(uuid,jsonb) TO ontos_runtime;
