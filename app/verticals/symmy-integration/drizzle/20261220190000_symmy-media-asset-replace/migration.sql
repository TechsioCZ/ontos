-- An image whose recorded asset can no longer be served is stored again, and the mapping moves to the new asset. The
-- caller names the asset it found unusable, so of two jobs that replace it the first one wins and both use its asset.
CREATE FUNCTION symmy_integration.replace_symmy_media_asset(
  p_tenant uuid, p_route uuid, p_url_digest text, p_replaced uuid, p_asset uuid, p_content_sha256 text
) RETURNS TABLE(asset_id uuid) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  UPDATE symmy_integration.media_assets AS m
    SET asset_id = p_asset, content_sha256 = p_content_sha256, fetched_at = now()
    WHERE m.tenant_id = p_tenant AND m.route_id = p_route AND m.url_digest = p_url_digest
      AND m.asset_id = p_replaced;
  RETURN QUERY SELECT m.asset_id FROM symmy_integration.media_assets m
    WHERE m.tenant_id = p_tenant AND m.route_id = p_route AND m.url_digest = p_url_digest;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.replace_symmy_media_asset(uuid, uuid, text, uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.replace_symmy_media_asset(uuid, uuid, text, uuid, uuid, text) TO ontos_runtime;
