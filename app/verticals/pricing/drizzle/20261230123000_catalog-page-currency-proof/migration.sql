-- One trip, still three distinct instants: requested time, statement time and proof issuance.
-- The receipt routine checks the schedule and generation at both endpoints before writing.
CREATE FUNCTION pricing.catalog_page_currency_proof_v1(p_tenant_id uuid, p_input jsonb)
RETURNS TABLE(historical jsonb, revalidated jsonb, proof jsonb)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  SELECT answer.payload INTO STRICT historical
    FROM pricing.read_tenant_currency_support_v1(p_tenant_id, p_input) AS answer;
  SELECT answer.payload INTO STRICT revalidated
    FROM pricing.revalidate_tenant_currency_support_v1(p_tenant_id) AS answer;
  IF historical->>'outcome' = 'CURRENCY_SUPPORT_CURRENT' THEN
    SELECT answer.payload INTO STRICT proof
      FROM pricing.issue_tenant_currency_support_proof_v1(p_tenant_id, jsonb_build_object(
        'effectiveAt', p_input->>'effectiveAt',
        'generation', historical->'generation',
        'scheduleRevision', historical->'scheduleRevision',
        'supportId', historical->'supportId',
        'supportRevisionId', historical->'supportRevisionId'
      )) AS answer;
  END IF;
  RETURN NEXT;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION pricing.catalog_page_currency_proof_v1(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION pricing.catalog_page_currency_proof_v1(uuid, jsonb) TO ontos_runtime;
