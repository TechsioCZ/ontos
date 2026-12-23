CREATE TABLE "symmy_integration"."media_assets" (
	"asset_id" uuid NOT NULL,
	"content_sha256" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"route_id" uuid,
	"tenant_id" uuid,
	"url" text NOT NULL,
	"url_digest" text,
	CONSTRAINT "symmy_media_assets_pk" PRIMARY KEY("tenant_id","route_id","url_digest"),
	CONSTRAINT "symmy_media_assets_url_digest_ck" CHECK ("url_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "symmy_media_assets_content_ck" CHECK ("content_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "symmy_integration"."media_assets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "symmy_media_assets_tenant_select" ON "symmy_integration"."media_assets" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("symmy_integration"."media_assets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_media_assets_tenant_insert" ON "symmy_integration"."media_assets" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("symmy_integration"."media_assets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_media_assets_tenant_update" ON "symmy_integration"."media_assets" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("symmy_integration"."media_assets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("symmy_integration"."media_assets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_media_assets_tenant_delete" ON "symmy_integration"."media_assets" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("symmy_integration"."media_assets"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);
--> statement-breakpoint
-- Which Media Asset an image URL of a route became. The worker reads and writes it only through the two routines below,
-- and a row is written once: the ERP signals a changed picture by a new URL, and two jobs that fetched the same URL at
-- the same time both use the asset recorded first.
ALTER TABLE symmy_integration.media_assets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE symmy_integration.media_assets FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION symmy_integration.find_symmy_media_asset(p_tenant uuid, p_route uuid, p_url_digest text)
RETURNS TABLE(asset_id uuid) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT m.asset_id FROM symmy_integration.media_assets m
    WHERE m.tenant_id = p_tenant AND m.route_id = p_route AND m.url_digest = p_url_digest;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION symmy_integration.record_symmy_media_asset(
  p_tenant uuid, p_route uuid, p_url_digest text, p_url text, p_asset uuid, p_content_sha256 text
) RETURNS TABLE(asset_id uuid) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  INSERT INTO symmy_integration.media_assets (tenant_id, route_id, url_digest, url, asset_id, content_sha256)
    VALUES (p_tenant, p_route, p_url_digest, p_url, p_asset, p_content_sha256)
    ON CONFLICT (tenant_id, route_id, url_digest) DO NOTHING;
  RETURN QUERY SELECT m.asset_id FROM symmy_integration.media_assets m
    WHERE m.tenant_id = p_tenant AND m.route_id = p_route AND m.url_digest = p_url_digest;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.find_symmy_media_asset(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.record_symmy_media_asset(uuid, uuid, text, text, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.find_symmy_media_asset(uuid, uuid, text) TO ontos_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.record_symmy_media_asset(uuid, uuid, text, text, uuid, text) TO ontos_runtime;
