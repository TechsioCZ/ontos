ALTER TABLE "commerce_search"."projection_runners" ADD COLUMN "discovery_tuples" jsonb DEFAULT '[]' NOT NULL;
--> statement-breakpoint
UPDATE commerce_search.projection_runners runner
SET discovery_tuples = coalesce((
  SELECT jsonb_agg(DISTINCT jsonb_build_object('languageTag', s.language_tag, 'marketId', s.market_id, 'storefrontAppId', s.storefront_app_id))
  FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = runner.tenant_id AND s.selling_legal_entity_id = runner.selling_legal_entity_id
), '[]'::jsonb);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_discovery_tuple(uuid, uuid, text, text, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $4 IS NULL OR $5 IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.projection_runners runner
    SET discovery_tuples = CASE WHEN runner.discovery_tuples @> jsonb_build_array(jsonb_build_object('languageTag', $5, 'marketId', $4, 'storefrontAppId', $3))
      THEN runner.discovery_tuples ELSE runner.discovery_tuples || jsonb_build_array(jsonb_build_object('languageTag', $5, 'marketId', $4, 'storefrontAppId', $3)) END
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_discovery_tuple(uuid, uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_discovery_tuple(uuid, uuid, text, text, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_discovery_tuples(uuid, uuid)
RETURNS TABLE ("languageTag" text, "marketId" text, "storefrontAppId" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT known.item->>'languageTag', known.item->>'marketId', known.item->>'storefrontAppId'
    FROM commerce_search.projection_runners runner
    CROSS JOIN LATERAL jsonb_array_elements(runner.discovery_tuples) AS known(item)
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    ORDER BY 3, 2, 1;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_discovery_tuples(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_discovery_tuples(uuid, uuid) TO ontos_runtime;
